// 播放器核心：播放队列、播放模式、歌词、听歌记录、相似歌曲续播
import { markRaw, reactive, watch } from 'vue'
import { api, formatTime, on, qualityName, type Song } from './api'
import { REC_MODES, settings, type RecMode } from './settings'
import { toast, type ToastAction } from './ui'
import { buildLyric, type LyricLine } from './lyricFx'
import { isAndroid } from './platform'
import { NativeAudio } from './nativeAudio'
import { getList, isLoved, loveList, onSongAdded, toggleLove } from './lists'

export interface QueueSource { type: string, name: string, route?: { name: string, params: Record<string, any> } }
export type { LyricLine }

interface RecStreamResult {
  mode: RecMode
  songs: Song[]
  buckets?: string[]
  poolSize?: number
  emptyReason?: string
}

export interface DislikeResult {
  ok?: boolean
  token?: string
  affectedBuckets?: string[]
  seedKey?: string
  playlistId?: string
  singer?: string
}

export const COMFORT_REASONS = new Set(['我喜欢', '曲库重温', '好久没听的爱歌'])
const BROAD_NEG_BUCKETS = new Set(['lang_zh', 'genre_pop'])

const isRecMode = (v: any): v is RecMode => v == 'comfort' || v == 'recommend' || v == 'explore'
const labelFor = (mode: RecMode) => REC_MODES.find(m => m.id == mode)?.label ?? '推荐模式'
const radioSourceFor = (mode: RecMode): QueueSource => ({
  type: 'radio',
  name: labelFor(mode),
  route: { name: 'discover', params: {} },
})
const singersOf = (singer: string | undefined) =>
  String(singer ?? '').split(/、|&|;|；|\/|,|，|\|/).map(s => s.trim().toLowerCase()).filter(Boolean)
const mainSingerOf = (song: Song) =>
  String(song.singer ?? '').split(/、|&|;|；|\/|,|，|\|/)[0]?.trim() ?? ''
const normSongKey = (song: Song) =>
  `${String(song.name ?? '').replace(/[（(【\[].*?[）)】\]]/g, '').replace(/\s+/g, '').toLowerCase()}|${mainSingerOf(song).toLowerCase()}`
const bucketsOf = (song: Song): string[] => {
  const out: string[] = []
  if (Array.isArray(song._bucketIds)) {
    for (const b of song._bucketIds) if (typeof b == 'string' && b) out.push(b)
  }
  if (typeof song._bucketId == 'string' && song._bucketId && !out.includes(song._bucketId)) {
    out.push(song._bucketId)
  }
  return out
}
const isProtectedRevisit = (song: Song | null | undefined): boolean =>
  !!song && (!!song._comfort || !!song._revisit || isLoved(song) || (!!song._reason && COMFORT_REASONS.has(song._reason)))
const resolveSource = (from?: string | QueueSource): QueueSource => {
  if (!from) return { type: 'normal', name: '单曲播放' }
  if (typeof from == 'string') {
    return { type: from, name: from == 'search' ? '搜索' : from == 'remote' ? '设备推送' : '单曲播放' }
  }
  return from
}

export const player = reactive({
  queue: [] as Song[],
  index: -1,
  song: null as Song | null,
  cover: '',
  playing: false,
  loading: false,
  time: 0,
  duration: 0,
  source: null as QueueSource | null,
  radio: false,
  radioMode: null as RecMode | null,
  extending: false,
  lyric: [] as LyricLine[],
  lyricIndex: -1,
  lyricState: '' as '' | 'loading' | 'none',
  info: null as null | { quality: string, scriptName: string, scriptId: string, switched: boolean, unverified?: boolean, song: Song },
  showNowPlaying: false,
  showQueue: false,
  lyricWindow: false,
  suppressAutoContinue: false,
})

export const isDislikeable = (song: Song | null | undefined): boolean => {
  if (!song || song._comfort || song._revisit || isLoved(song)) return false
  if (player.radio && player.radioMode === 'comfort') return false
  if (song._reason && COMFORT_REASONS.has(song._reason)) return false
  return (player.radio && player.radioMode !== 'comfort') || !!song._rec || !!song._reason || player.source?.type == 'daily'
}

// 手机版：原生播放器（后台、锁屏、通知栏都能控制），接口和 audio 元素一样
const nativeAudio = isAndroid ? new NativeAudio((window as any).__veyaNativePlayer) : null
const audio: HTMLAudioElement = (nativeAudio as any) ?? new Audio()
audio.preload = 'auto'
// 律动效果要读音频数据，跨域的音频必须按 CORS 方式加载（主进程会给音频响应补上允许跨域的响应头）
audio.crossOrigin = 'anonymous'

// ---------------- 频谱（播放页的律动效果用） ----------------
let actx: AudioContext | null = null
let analyser: AnalyserNode | null = null
let analyserFailed = false
const ensureAnalyser = () => {
  if (analyser || analyserFailed) return analyser
  try {
    actx = new AudioContext()
    const src = actx.createMediaElementSource(audio)
    analyser = actx.createAnalyser()
    analyser.fftSize = 512
    analyser.smoothingTimeConstant = 0.8
    src.connect(analyser)
    analyser.connect(actx.destination)
  } catch {
    if (actx) void actx.close().catch(() => {})
    actx = null
    analyserFailed = true
    analyser = null
  }
  return analyser
}
/** 把当前的频谱（0~255，低频在前）写进 out；拿不到时返回 false */
export const readSpectrum = (out: Uint8Array<ArrayBuffer>) => {
  const a = ensureAnalyser()
  if (!a || !actx) return false
  if (actx.state == 'suspended') void actx.resume().catch(() => {})
  a.getByteFrequencyData(out)
  return true
}
audio.addEventListener('play', () => { if (actx?.state == 'suspended') void actx.resume().catch(() => {}) })
// 自动化巡检用：当前频谱的总能量（-1 = 读不到）
;(window as any).__veyaSpectrum = () => { const a = new Uint8Array(256); return readSpectrum(a) ? a.reduce((n, v) => n + v, 0) : -1 }
let token = 0
let lyricToken = 0
let queueVer = 0
let extendPromise: Promise<boolean> | null = null
let extendVer = 0
let radioReq = 0
let switchPending = 0
let stableBeforeSwitch: { radio: boolean, radioMode: RecMode | null, source: QueueSource | null, recMode: RecMode } | null = null
let radioAnchorSeed: Song | null = null
let failCount = 0
let errorRetries = 0
let started = false
let listened = 0
let wallListened = 0
let playingSince = 0
let lastTick = 0
/** 本次会话中真正听完（或点了喜欢）的歌曲，绝不混入跳过的歌，用于推荐续播锚定口味 */
const completedInSession: Song[] = []
/** 本次会话已播过 / 已标记不喜欢的歌曲 id，用于续播与切模式防重复 */
const sessionSeenIds: string[] = []
// 时长校验：音源给的音频和歌曲信息的时长差太多（给错歌 / 只有试听片段）时，自动换下一个音源
let mismatchScripts: string[] = []
let mismatchFallback: any = null
let wantPlay = true
const shuffleHistory: number[] = []
const stopListeners = new Set<() => void>()
export const onStop = (fn: () => void) => { stopListeners.add(fn) }
const dislikeListeners = new Set<() => void>()
export const onDislike = (fn: () => void) => { dislikeListeners.add(fn) }
export const notifyDislike = () => { for (const fn of dislikeListeners) fn() }

const pushCompleted = (song: Song | null | undefined) => {
  if (!song?.id) return
  const idx = completedInSession.findIndex(s => s.id == song.id)
  if (idx > -1) completedInSession.splice(idx, 1)
  completedInSession.push(markRaw(song))
  if (completedInSession.length > 12) completedInSession.shift()
}

const recordSessionSeen = (song: Song | null | undefined) => {
  if (!song?.id) return
  const idx = sessionSeenIds.indexOf(song.id)
  if (idx > -1) sessionSeenIds.splice(idx, 1)
  sessionSeenIds.push(song.id)
  if (sessionSeenIds.length > 200) sessionSeenIds.shift()
}

const sessionExcludes = (includeTail = true): string[] => {
  const set = new Set<string>(sessionSeenIds)
  const limit = includeTail ? player.queue.length : Math.max(0, player.index + 1)
  for (let i = 0; i < limit; i++) {
    const id = player.queue[i]?.id
    if (id) set.add(id)
  }
  if (player.song?.id) set.add(player.song.id)
  return [...set]
}

const goodSeedsForMode = (mode: RecMode): Song[] | undefined => {
  if (mode != 'recommend') return undefined
  // 相似电台自始至终围着那首歌转（只给一首种子，引擎才会按单曲电台处理）
  if (radioAnchorSeed) return [radioAnchorSeed]
  const seeds = completedInSession.slice(-5)
  return seeds.length ? seeds : undefined
}

const flushWallListened = () => {
  if (playingSince > 0) {
    const dt = (Date.now() - playingSince) / 1000
    if (dt > 0 && dt < 1800) wallListened += dt
    playingSince = 0
  }
}

const getEffectiveListened = () => {
  let wall = wallListened
  if (playingSince > 0) {
    const dt = (Date.now() - playingSince) / 1000
    if (dt > 0 && dt < 1800) wall += dt
  }
  const raw = Math.max(listened, wall)
  const cap = player.duration > 0 ? player.duration + 2 : Infinity
  return Math.min(raw, cap)
}

const clearAudioSrc = () => {
  flushWallListened()
  audio.pause()
  audio.removeAttribute('src')
  ;(audio as any).load?.()
}

const parseInterval = (interval: string | undefined) => {
  if (!interval) return 0
  return String(interval).split(':').reduce((n, p) => n * 60 + (parseInt(p) || 0), 0)
}

// ---------------- 歌词 ----------------
const loadLyric = async(song: Song, ltk: number) => {
  player.lyric = []
  player.lyricIndex = -1
  player.lyricState = 'loading'
  if (isAndroid) void api('lyric.lines', []).catch(() => {})
  try {
    const data = await api('music.lyric', song)
    if (ltk != lyricToken) return
    player.lyric = markRaw(buildLyric(data))
    player.lyricState = player.lyric.length ? '' : 'none'
    updateLyricIndex(false)
    if (isAndroid) sendLinesToNative()
  } catch {
    if (ltk != lyricToken) return
    player.lyricState = 'none'
  }
  pushDesktopLyric()
}

const updateLyricIndex = (push = true) => {
  const lines = player.lyric
  if (!lines.length) return
  const t = player.time + 0.2
  let lo = 0
  let hi = lines.length - 1
  let idx = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (lines[mid].time <= t) { idx = mid; lo = mid + 1 } else hi = mid - 1
  }
  while (idx > 0 && lines[idx - 1].time == lines[idx].time) idx--
  if (idx != player.lyricIndex) {
    player.lyricIndex = idx
    if (push) pushDesktopLyric()
  }
}

/** 精确的当前播放时间（player.time 一秒只更新几次，做逐字动效不够用） */
export const getTime = () => audio.src && !audio.paused ? audio.currentTime : player.time

let lastLyricPush = 0
const pushDesktopLyric = () => {
  if (!player.lyricWindow) return
  const line = player.lyric[player.lyricIndex]
  const next = player.lyric[player.lyricIndex + 1]
  const title = player.song ? `${player.song.name} - ${player.song.singer}` : ''
  lastLyricPush = Date.now()
  void api('lyric.push', {
    title,
    playing: player.playing && !audio.paused,
    // 逐字动效用：桌面歌词窗口拿到当前播放位置后自己按时间往下走
    pos: audio.src ? audio.currentTime : player.time,
    index: player.lyricIndex,
    line: line ? { start: line.time, dur: line.dur, words: line.words ?? null, text: line.text } : null,
    nextLine: next ? { start: next.time, dur: next.dur, words: next.words ?? null, text: next.text } : null,
    text: line?.text ?? (player.song ? (player.lyricState == 'none' ? title : (player.lyric.length ? title : '')) : 'Veya Music'),
    trans: settings.showTranslation ? (line?.trans ?? '') : '',
    next: next?.text ?? '',
  }).catch(() => {})
}

/** 手机版：整首歌词交给原生层，悬浮歌词和锁屏歌词在后台也能自己跟着走 */
const sendLinesToNative = () => {
  const lines = player.lyric.map(l => ({ t: l.time, d: l.dur, x: l.text, r: settings.showTranslation ? (l.trans ?? '') : '', w: l.words?.map(w => [w.t, w.d, w.s]) ?? null }))
  void api('lyric.lines', { id: player.song?.id ?? '', lines }).catch(() => {})
}

// ---------------- 听歌记录 ----------------
/** 结算当前这首的听歌记录；返回 true 表示这次算「没听完就切掉」 */
const settleStats = (manualSkip: boolean, ended = false): boolean => {
  const song = player.song
  if (!song || !started) return false
  let skipped = false
  flushWallListened()
  const dur = player.duration || parseInterval(song.interval) || 240
  const eff = getEffectiveListened()
  const from = player.source?.type
  if (ended || eff >= dur * 0.8) {
    void api('stats.record', song, { type: 'done', from, auto: ended && player.radio })
    for (const o of originsOf(song)) originSkips.delete(o)
    // 防止挂机自动播完的陌生歌进入种子池滚雪球：仅已在「我喜欢」里的歌自动入会话正向种子
    if (isLoved(song)) pushCompleted(song)
  } else if (manualSkip && eff < dur * 0.6) {
    void api('stats.record', song, { type: 'skip', from, partial: eff >= 15 })
    skipped = true
  }
  started = false
  return skipped
}

/** 本次随心听里，各个推荐来源（同一张歌单 / 同一首种子歌）被连着切掉几首；听完一首就清零 */
const originSkips = new Map<string, number>()
const originsOf = (song: Song): string[] => {
  if (song._revisit || song._comfort) return []
  return [song._playlistId ? `p:${song._playlistId}` : '', song._seedKey ? `s:${song._seedKey}` : ''].filter(Boolean)
}
/** 同一来源切掉两首：说明这一路跑偏了，把队列里还没放的同来源歌曲一起撤掉（不够了会自动补新的） */
const pruneSkippedOrigin = (song: Song | null) => {
  if (!song || !player.radio || player.radioMode != 'recommend') return
  const bad = new Set<string>()
  for (const o of originsOf(song)) {
    const n = (originSkips.get(o) ?? 0) + 1
    originSkips.set(o, n)
    if (n >= 2) bad.add(o)
  }
  if (!bad.size) return
  for (let i = player.queue.length - 1; i > player.index; i--) {
    if (originsOf(player.queue[i]).some(o => bad.has(o))) player.queue.splice(i, 1)
  }
}

// ---------------- 加载与播放 ----------------
const loadSong = async(song: Song, autoplay = true, startAt = 0, refresh = false, recheck = false) => {
  const tk = ++token
  wantPlay = autoplay
  if (nativeAudio) {
    // 取消上一首正在进行的预加载并清空旧预取表（下方 prepareSwitch/clearAudioSrc 会清原生队列），避免在途事件与旧预取串台
    prefetchToken++
    prefetchRunning = false
    clearPrefetchRetry()
    activePrefetchKey = ''
    prefetchedQueue = []
    lastPrefetched = null
  }
  if (!recheck) {
    mismatchScripts = []
    mismatchFallback = null
  }
  player.song = song
  player.loading = true
  player.info = null
  player.time = startAt
  player.duration = parseInterval(song.interval)
  player.cover = song.img ?? ''
  if (!refresh) {
    started = false
    listened = 0
    wallListened = 0
    playingSince = 0
    errorRetries = 0
  }
  if (nativeAudio && autoplay) {
    flushWallListened()
    nativeAudio.prepareSwitch()
  } else {
    clearAudioSrc()
  }
  if (!refresh) void loadLyric(song, ++lyricToken)
  else if (isAndroid && player.lyric.length) sendLinesToNative()
  if (!song.img) {
    void api<string>('music.pic', song).then(url => {
      if (player.song?.id == song.id && url) {
        song.img = url
        player.cover = url
        updateMediaSession()
      }
    }).catch(() => {})
  }
  updateMediaSession()
  syncState()
  let srcSet = false
  try {
    let info: any
    try {
      info = await api('music.url', song, settings.quality, { refresh, allowSwitch: settings.autoSwitchSource, exclude: mismatchScripts })
    } catch (err) {
      // 换遍了也没有时长吻合的：可能是歌曲信息本身不准，退回第一个结果并提醒
      if (tk != token || !mismatchFallback) throw err
      info = { ...mismatchFallback, unverified: true }
      toast(`没有找到与《${song.name}》时长吻合的音源，现在播放的内容可能不是这首歌`, 'error', 5000)
    }
    if (tk != token) return
    player.info = info
    audio.src = info.url
    srcSet = true
    if (startAt > 0) audio.currentTime = startAt
    if (wantPlay) {
      await audio.play()
      if (tk != token) return
      if (info.switched) toast(`已自动换源：${info.song.name}（${info.scriptName}）`)
    } else player.loading = false
  } catch (err: any) {
    if (tk != token) return
    if (err?.name == 'AbortError') return
    if (srcSet && (audio.error || err?.name == 'NotSupportedError')) {
      handleMediaError(err?.message || '音频加载失败')
      return
    }
    token++
    onPlayFail(err?.message ?? String(err), wantPlay)
  }
}

const onPlayFail = (message: string, autoNext = true) => {
  player.loading = false
  player.playing = false
  failCount++
  toast(`《${player.song?.name ?? ''}》播放失败：${message}`, 'error')
  syncState()
  if (!autoNext) {
    nativeAudio?.cancelSwitch()
    return
  }
  if (failCount >= 4 || player.queue.length < 2) {
    if (failCount >= 4) toast('连续多首歌曲播放失败，已停止。请检查网络或到设置里更换音源', 'error', 5000)
    failCount = 0
    nativeAudio?.cancelSwitch()
    return
  }
  const tk = token
  setTimeout(() => { if (tk == token) void next(true, true) }, 1200)
}

const handleMediaError = (message = '音频加载失败') => {
  if (!audio.src || !player.song) return
  // 链接过期或这个音源给的文件放不了：换别的音源重新取链接，最多换 3 次
  if (errorRetries < 3) {
    errorRetries++
    const info: any = player.info
    const song = player.song
    if (info?.scriptId) {
      void api('music.playFail', info.song ?? song, info.scriptId).catch(() => {})
      mismatchScripts.push(`${info.scriptId}|${(info.song ?? song).id}`)
    }
    void loadSong(song, wantPlay, player.time > 3 ? player.time : 0, true, true)
    return
  }
  token++
  if (nativeAudio && wantPlay && failCount < 3 && player.queue.length >= 2) {
    flushWallListened()
    nativeAudio.prepareSwitch()
  } else {
    clearAudioSrc()
  }
  onPlayFail(message, wantPlay)
}

audio.addEventListener('playing', () => {
  player.playing = true
  player.loading = false
  failCount = 0
  lastTick = audio.currentTime
  if (playingSince == 0) playingSince = Date.now()
  if (playerInited && !started && player.song) {
    started = true
    recordSessionSeen(player.song)
    void api('stats.record', player.song, { type: 'play', from: player.source?.type })
    if (nativeAudio) void prefetchNext(true)
  }
  syncState()
})
audio.addEventListener('pause', () => {
  flushWallListened()
  player.playing = false
  syncState()
})
audio.addEventListener('waiting', () => {
  flushWallListened()
  if (player.playing) player.loading = true
})
audio.addEventListener('canplay', () => { if (audio.src) player.loading = false })
audio.addEventListener('loadedmetadata', () => {
  const info: any = player.info
  const song = player.song
  if (!audio.src || !info || !song || info.unverified || !Number.isFinite(audio.duration)) return
  const expected = parseInterval(info.song?.interval ?? song.interval)
  if (expected < 30 || Math.abs(audio.duration - expected) <= Math.max(10, expected * 0.06)) return
  void api('music.mismatch', info.song ?? song, info.scriptId).catch(() => {})
  mismatchScripts.push(`${info.scriptId}|${(info.song ?? song).id}`)
  mismatchFallback ??= info
  toast(`「${info.scriptName}」给的音频时长对不上（${formatTime(audio.duration)} / 应为 ${formatTime(expected)}），正在换其他音源…`)
  void loadSong(song, wantPlay, 0, true, true)
})
audio.addEventListener('durationchange', () => {
  if (audio.src && Number.isFinite(audio.duration) && audio.duration > 0) player.duration = audio.duration
})
audio.addEventListener('timeupdate', () => {
  const t = audio.currentTime
  const delta = t - lastTick
  if (delta > 0 && delta < 1.5) listened += delta
  lastTick = t
  player.time = t
  updateLyricIndex()
  // 定时给桌面歌词对一下表（拖动进度、卡顿之后不会跑偏）
  if (player.lyricWindow && Date.now() - lastLyricPush > 1500) pushDesktopLyric()
})
/** 定时关闭选了「放完这首再停」：这首放完就停（电脑版用，手机版由原生播放器处理） */
let stopAfterCurrent: (() => void) | null = null
export const setStopAfterCurrent = (on: boolean, cb: () => void = () => {}) => { stopAfterCurrent = on ? cb : null }

audio.addEventListener('ended', () => {
  settleStats(false, true)
  if (stopAfterCurrent) {
    const cb = stopAfterCurrent
    stopAfterCurrent = null
    player.playing = false
    syncState()
    cb()
    return
  }
  void next(true)
})
audio.addEventListener('error', () => { handleMediaError('音频加载失败') })

// ---------------- 手机版：多首预加载 + 失败重试 + 原生催促 ----------------
// 页面切到后台 / 熄屏后 WebView 可能受系统省电策略限速：提前把后续 2 首的链接交给原生 ExoPlayer，
// 放完无缝接上，切歌时保留已预加载的下一首并补充队尾；遇到网络抖动自动退避重试，并响应原生 needNext 催促。
interface PrefetchItem { index: number, song: Song, info: any, loadId: number, fetchedAt: number }
const PREFETCH_AHEAD = 2
const PREFETCH_REUSE_MS = 12 * 60_000
const PREFETCH_RETRY_DELAYS = [5_000, 12_000, 25_000, 45_000]
let playerInited = false
let prefetchedQueue: PrefetchItem[] = []
let lastPrefetched: PrefetchItem | null = null
let prefetchToken = 0
let prefetchRunning = false
let prefetchRetryCount = 0
let prefetchRetryTimer: any = null
let activePrefetchKey = ''

const clearPrefetchRetry = () => {
  if (prefetchRetryTimer) {
    clearTimeout(prefetchRetryTimer)
    prefetchRetryTimer = null
  }
}

const syncNativeNextQueue = () => {
  if (!nativeAudio) return
  nativeAudio.setNextQueue(prefetchedQueue.map(it => ({
    url: it.info.url,
    id: it.song.id,
    loadId: it.loadId,
    meta: metaOf(it.song),
  })))
}

const clearPrefetch = (resetNative = true) => {
  prefetchToken++
  prefetchRunning = false
  prefetchRetryCount = 0
  clearPrefetchRetry()
  activePrefetchKey = ''
  prefetchedQueue = []
  lastPrefetched = null
  if (resetNative && nativeAudio) nativeAudio.setNextQueue([])
}

const schedulePrefetchRetry = (reason: string) => {
  if (!nativeAudio || !started || !player.playing) return
  if (prefetchRetryCount >= PREFETCH_RETRY_DELAYS.length) {
    console.warn('[prefetch] retries exhausted:', reason)
    return
  }
  const delay = PREFETCH_RETRY_DELAYS[prefetchRetryCount++]
  console.warn(`[prefetch] retry #${prefetchRetryCount} in ${delay}ms (${reason})`)
  clearPrefetchRetry()
  const tk = prefetchToken
  prefetchRetryTimer = setTimeout(() => {
    prefetchRetryTimer = null
    if (tk != prefetchToken || !started || !player.playing) return
    void prefetchNext(true, true)
  }, delay)
}

const predictNextIndices = (count = PREFETCH_AHEAD): number[] => {
  const len = player.queue.length
  if (!len || settings.playMode == 'single') return []
  if (settings.playMode == 'shuffle' && !player.radio) {
    if (len < 2) return []
    const out: number[] = []
    // 先沿用已预加载且仍有效的随机目标，避免每次切歌或状态变动都白白重算
    for (const p of prefetchedQueue) {
      if (out.length >= count) break
      const idx = player.queue[p.index]?.id == p.song.id ? p.index : player.queue.findIndex(s => s.id == p.song.id)
      if (idx > -1 && idx != player.index && !out.includes(idx)) out.push(idx)
    }
    const maxCount = Math.min(count, len - 1)
    let guard = 0
    while (out.length < maxCount && guard++ < 40) {
      const idx = Math.floor(Math.random() * len)
      if (idx != player.index && !out.includes(idx)) out.push(idx)
    }
    return out
  }
  const out: number[] = []
  for (let step = 1; step <= count; step++) {
    const raw = player.index + step
    if (raw < len) {
      out.push(raw)
    } else if (settings.playMode == 'loop' && !player.radio) {
      const wrapped = raw % len
      if (wrapped != player.index && !out.includes(wrapped)) out.push(wrapped)
      else break
    } else {
      break
    }
  }
  return out
}

const prefetchNext = async(force = false, fromRetry = false) => {
  if (!nativeAudio) return
  const next1 = player.queue[player.index + 1]?.id ?? ''
  const next2 = player.queue[player.index + 2]?.id ?? ''
  const key = `${settings.playMode}|${player.radio ? (player.radioMode ?? 'r') : ''}|${settings.quality}|${player.queue.length}|${player.index}|${player.song?.id ?? ''}|${next1}|${next2}`
  const expected = predictNextIndices(PREFETCH_AHEAD)
  if (!force && key == activePrefetchKey && (prefetchRunning || prefetchedQueue.length >= expected.length)) return
  activePrefetchKey = key
  if (!fromRetry) {
    prefetchRetryCount = 0
    clearPrefetchRetry()
  }

  // 电台 / 自动续播快接近队尾时提前拉下一批，防止预加载队列见底
  const nearRadioEnd = player.radio && player.index >= 0 && player.queue.length - 1 - player.index <= 3
  const nearAutoContinueEnd = !player.radio && !player.suppressAutoContinue && settings.autoContinueMode != 'off' && settings.playMode == 'order' && player.index >= 0 && player.queue.length - 1 - player.index <= 2
  if (nearRadioEnd || nearAutoContinueEnd) {
    void extendQueue().then(ok => { if (ok && prefetchedQueue.length < PREFETCH_AHEAD) void prefetchNext(true) })
  }

  const tk = ++prefetchToken
  if (!expected.length) {
    prefetchRunning = false
    prefetchedQueue = []
    lastPrefetched = null
    syncNativeNextQueue()
    return
  }

  // 尽量复用已经取好链接且未过期的预加载歌曲（比如刚切到第 2 首时，第 3 首已在 ExoPlayer 中缓冲好，直接保留）
  const now = Date.now()
  const reusable = new Map<string, PrefetchItem>()
  for (const it of prefetchedQueue) {
    if (it.song?.id && it.info?.url && now - it.fetchedAt < PREFETCH_REUSE_MS) reusable.set(it.song.id, it)
  }
  const built: PrefetchItem[] = []
  let reusedCount = 0
  let minLoadId = nativeAudio.currentLoadId
  for (const idx of expected) {
    const song = player.queue[idx]
    if (!song) continue
    const hit = reusable.get(song.id)
    if (hit) {
      const loadId = hit.loadId > minLoadId ? hit.loadId : nativeAudio.allocLoadId()
      minLoadId = loadId
      built.push({ ...hit, index: idx, song, loadId })
      reusedCount++
    } else {
      break
    }
  }
  prefetchedQueue = built
  lastPrefetched = built[0] ?? null
  syncNativeNextQueue()

  if (built.length >= expected.length) {
    prefetchRunning = false
    prefetchRetryCount = 0
    clearPrefetchRetry()
    return
  }

  const curSongId = player.song?.id ?? ''
  prefetchRunning = true
  let lastErr = ''
  try {
    for (let i = reusedCount; i < expected.length; i++) {
      const idx = expected[i]
      const song = player.queue[idx]
      if (!song) continue
      try {
        const info = await api('music.url', song, settings.quality, { allowSwitch: settings.autoSwitchSource })
        if (tk != prefetchToken || (player.song?.id ?? '') != curSongId || player.queue[idx]?.id != song.id) return
        const item: PrefetchItem = { index: idx, song, info, loadId: nativeAudio.allocLoadId(), fetchedAt: Date.now() }
        prefetchedQueue = [...prefetchedQueue, item]
        lastPrefetched = prefetchedQueue[0] ?? item
        syncNativeNextQueue()
      } catch (err: any) {
        if (tk != prefetchToken) return
        lastErr = `${song.name}: ${err?.message ?? err}`
        console.warn('[prefetch] failed:', lastErr)
        break
      }
    }
  } finally {
    if (tk == prefetchToken) prefetchRunning = false
  }
  if (tk != prefetchToken) return
  if (lastErr && prefetchedQueue.length < expected.length) {
    schedulePrefetchRetry(lastErr)
  } else {
    prefetchRetryCount = 0
    clearPrefetchRetry()
  }
}

nativeAudio?.addEventListener('needNext', (ev: Event) => {
  const detail = (ev as CustomEvent).detail
  console.log('[prefetch] native needNext', detail)
  if (!playerInited || !player.song || !started || settings.playMode == 'single') return
  if (detail?.ahead === 0 && detail?.urgent) {
    // 即将播完但原生侧队列为空：清掉可能失步的本地预加载记录，立刻重新拉取
    prefetchedQueue = []
    lastPrefetched = null
    void prefetchNext(true)
    return
  }
  if (detail?.ahead === 0 && prefetchedQueue.length > 0) {
    // 页面里已有预取记录但原生侧缺失：先重推一次并检查补满
    syncNativeNextQueue()
    if (prefetchedQueue.length < PREFETCH_AHEAD && !prefetchRunning) void prefetchNext(true)
    return
  }
  if (!prefetchRunning) void prefetchNext(true)
})

let pendingAdvanced: any = null
const handleNativeAdvanced = (detail: any) => {
  if (!nativeAudio) return
  const url = detail?.url
  const detailLoadId = detail?.loadId
  const detailSongId = detail?.songId

  // 刚切到单曲循环但原生已切走：不采纳下一首，立即保活暂停错歌并由 next(true) 重播当前曲
  if (settings.playMode == 'single') {
    clearPrefetch(false)
    if (player.song && player.queue.length) {
      flushWallListened()
      nativeAudio.prepareSwitch()
      updateMediaSession()
      settleStats(false, true)
      void next(true)
    } else {
      stop()
    }
    return
  }

  let pf: PrefetchItem | null = null
  const matchPos = prefetchedQueue.findIndex(p =>
    (detailLoadId && p.loadId == detailLoadId) ||
    (url && p.info?.url == url) ||
    (detailSongId && p.song?.id == detailSongId),
  )
  if (matchPos > -1) {
    pf = prefetchedQueue[matchPos]
    prefetchedQueue = prefetchedQueue.slice(matchPos + 1)
  } else if (lastPrefetched && ((detailLoadId && lastPrefetched.loadId == detailLoadId) || (url && lastPrefetched.info?.url == url) || (detailSongId && lastPrefetched.song?.id == detailSongId))) {
    pf = lastPrefetched
    prefetchedQueue = []
  } else if (detailSongId) {
    // 渲染进程曾在后台重建导致内存里的 prefetchedQueue 丢失：按原生上报的 songId 从当前队列直接对齐，绝不中断播放
    const idx = player.queue.findIndex(s => s.id == detailSongId)
    if (idx > -1) {
      pf = { index: idx, song: player.queue[idx], info: { url: url ?? '', song: player.queue[idx], quality: settings.quality, scriptId: '', scriptName: '', switched: false }, loadId: detailLoadId ?? 0, fetchedAt: Date.now() }
      prefetchedQueue = []
    }
  }
  const nextIdx = pf
    ? (player.queue[pf.index]?.id == pf.song.id
        ? pf.index
        : player.queue.findIndex(s => s.id == pf!.song.id))
    : -1
  if (!pf || nextIdx < 0) {
    // 预加载刚被失效或该曲已从队列移除时原生已切走：上一首已经放完，立刻保活暂停错歌并按队列正常前进到下一首；
    // 绝不采纳不在队列中的歌，也不能重新加载刚放完的 player.song
    clearPrefetch(false)
    if (player.song && player.queue.length) {
      flushWallListened()
      nativeAudio.prepareSwitch()
      updateMediaSession()
      settleStats(false, true)
      void next(true)
    } else {
      stop()
    }
    return
  }
  lastPrefetched = prefetchedQueue[0] ?? null
  settleStats(false, true)
  if (settings.playMode == 'shuffle' && !player.radio && player.index > -1) shuffleHistory.push(player.index)
  // 和 loadSong 一样更新状态，但不再请求链接、也不动播放器（原生层已经在放了）
  token++
  const ltk = ++lyricToken
  wantPlay = true
  mismatchScripts = []
  mismatchFallback = null
  listened = 0
  wallListened = 0
  playingSince = Date.now()
  lastTick = 0
  errorRetries = 0
  player.playing = true
  player.loading = false
  player.index = nextIdx
  player.song = pf.song
  player.info = pf.info
  player.time = 0
  player.duration = parseInterval(pf.song.interval)
  player.cover = pf.song.img ?? ''
  void loadLyric(pf.song, ltk)
  if (!pf.song.img) {
    const song = pf.song
    void api<string>('music.pic', song).then(picUrl => {
      if (player.song?.id == song.id && picUrl) {
        song.img = picUrl
        player.cover = picUrl
        updateMediaSession()
      }
    }).catch(() => {})
  }
  updateMediaSession()
  // 原生播放器一直在放，不会再有 playing 事件：这里直接记一次播放，并把预加载队列补满到 2 首
  started = true
  recordSessionSeen(pf.song)
  void api('stats.record', pf.song, { type: 'play', from: player.source?.type })
  syncState()
  // 安卓后台电台 / 自动续播：快放完这一批时提前续播并重新预加载，防止后台停播
  const nearRadioEnd = player.radio && nextIdx >= 0 && player.queue.length - 1 - nextIdx <= 3
  const nearAutoContinueEnd = !player.radio && !player.suppressAutoContinue && settings.autoContinueMode != 'off' && settings.playMode == 'order' && nextIdx >= 0 && player.queue.length - 1 - nextIdx <= 2
  if (nearRadioEnd || nearAutoContinueEnd) {
    void extendQueue().then(ok => { if (ok && prefetchedQueue.length < PREFETCH_AHEAD) void prefetchNext(true) })
  }
  void prefetchNext(true)
}

nativeAudio?.addEventListener('advanced', (ev: Event) => {
  const detail = (ev as CustomEvent).detail
  if (!playerInited) {
    pendingAdvanced = detail
    return
  }
  handleNativeAdvanced(detail)
})
// 队列、播放模式、电台模式变了：重新预加载
watch(
  () => [settings.playMode, settings.quality, player.radio, player.radioMode, player.queue.length, player.index, player.queue[player.index + 1]?.id, player.queue[player.index + 2]?.id],
  () => { if (nativeAudio && started) void prefetchNext() },
)

const playIndex = (index: number, autoplay = true, startAt = 0) => {
  const song = player.queue[index]
  if (!song) return
  player.index = index
  void loadSong(song, autoplay, startAt)
}

/** 播放一个列表（替换当前队列） */
export const playList = (songs: Song[], index = 0, source: QueueSource | null = null, startAt = 0, autoplay = true, radioMode: RecMode | null = null) => {
  if (!songs.length) return
  settleStats(source?.type != 'together')
  radioReq++
  stableBeforeSwitch = null
  queueVer++
  extendPromise = null
  player.extending = false
  player.queue = songs.map(s => markRaw(s))
  player.source = source
  player.radio = source?.type == 'radio'
  player.radioMode = player.radio ? (radioMode ?? (isRecMode(settings.recMode) ? settings.recMode : 'recommend')) : null
  if (!player.radio) radioAnchorSeed = null
  originSkips.clear()
  shuffleHistory.length = 0
  failCount = 0
  playIndex(Math.max(0, Math.min(index, songs.length - 1)), autoplay, startAt)
}

/** 播放队列里的某一首 */
export const playQueueIndex = (index: number) => {
  if (index == player.index && player.song) return void toggle()
  settleStats(true)
  if (settings.playMode == 'shuffle' && !player.radio && player.index > -1) shuffleHistory.push(player.index)
  playIndex(index)
}

const leaveRadio = () => {
  radioReq++
  queueVer++
  stableBeforeSwitch = null
  extendPromise = null
  player.extending = false
  player.radio = false
  player.radioMode = null
  radioAnchorSeed = null
}

/** 立即播放单曲：插到当前歌曲后面并切过去 */
export const playSong = (song: Song, from?: string | QueueSource) => {
  const nextSource = resolveSource(from)
  const exist = player.queue.findIndex(s => s.id == song.id)
  if (exist > -1) {
    if (exist == player.index && player.song) return void toggle()
    settleStats(true)
    if (settings.playMode == 'shuffle' && !player.radio && player.index > -1) shuffleHistory.push(player.index)
    player.source = nextSource
    if (nextSource.type != 'radio') leaveRadio()
    return playIndex(exist)
  }
  settleStats(true)
  shuffleHistory.length = 0
  player.source = nextSource
  if (nextSource.type != 'radio') leaveRadio()
  player.queue.splice(player.index + 1, 0, markRaw(song))
  playIndex(player.index + 1)
}

export const addNext = (songs: Song[]) => {
  const ids = new Set(songs.map(s => s.id))
  const cur = player.song
  const rest = player.queue.filter(s => !ids.has(s.id) || s.id == cur?.id)
  const curIdx = cur ? rest.findIndex(s => s.id == cur.id) : -1
  rest.splice(curIdx + 1, 0, ...songs.filter(s => s.id != cur?.id).map(s => markRaw(s)))
  shuffleHistory.length = 0
  player.queue = rest
  player.index = curIdx
  if (!cur) playIndex(0)
  toast(`已添加 ${songs.length} 首到下一首播放`)
}

export const enqueue = (songs: Song[]) => {
  const ids = new Set(player.queue.map(s => s.id))
  const fresh = songs.filter(s => !ids.has(s.id)).map(s => markRaw(s))
  player.queue.push(...fresh)
  if (!player.song && player.queue.length) playIndex(0)
  toast(fresh.length ? `已添加 ${fresh.length} 首到播放队列` : '歌曲已在播放队列中')
}

export const removeFromQueue = (index: number) => {
  if (index < 0 || index >= player.queue.length) return
  const isCurrent = index == player.index
  if (isCurrent) settleStats(false)
  player.queue.splice(index, 1)
  shuffleHistory.length = 0
  if (index < player.index) player.index--
  if (isCurrent) {
    if (!player.queue.length) return stop()
    player.index = Math.min(player.index, player.queue.length - 1)
    playIndex(player.index, player.playing)
  }
}

export const clearQueue = () => {
  player.queue = []
  stop()
}

const stop = () => {
  token++
  lyricToken++
  radioReq++
  stableBeforeSwitch = null
  radioAnchorSeed = null
  completedInSession.length = 0
  queueVer++
  extendPromise = null
  player.extending = false
  shuffleHistory.length = 0
  wantPlay = false
  started = false
  listened = 0
  wallListened = 0
  playingSince = 0
  stopAfterCurrent = null
  for (const fn of stopListeners) fn()
  if (nativeAudio) clearPrefetch(true)
  clearAudioSrc()
  Object.assign(player, { index: -1, song: null, cover: '', playing: false, loading: false, time: 0, duration: 0, lyric: [], lyricIndex: -1, lyricState: '', info: null, radio: false, radioMode: null, source: null })
  if (isAndroid) void api('lyric.lines', []).catch(() => {})
  syncState()
  pushDesktopLyric()
}

export const toggle = () => {
  if (!player.song) {
    if (player.queue.length) playIndex(Math.max(0, player.index))
    return
  }
  if (audio.src && !audio.error) {
    if (audio.paused) {
      wantPlay = true
      void audio.play().catch(() => {})
    } else {
      wantPlay = false
      audio.pause()
    }
  } else if (player.loading) {
    // 正在获取链接：按暂停/空格取消自动开播，而不是重新请求一遍
    wantPlay = !wantPlay
    if (!wantPlay) {
      player.loading = false
      nativeAudio?.cancelSwitch()
      syncState()
    }
  } else {
    void loadSong(player.song, true, player.time)
  }
}

/** 只暂停 / 只继续（设备联动用，不像 toggle 那样会反过来） */
export const pause = () => {
  wantPlay = false
  if (audio.src && !audio.paused) audio.pause()
  else if (player.loading) {
    player.loading = false
    nativeAudio?.cancelSwitch()
    syncState()
  }
}
export const resume = () => {
  if (player.playing) return
  if (player.song && player.loading && !audio.src) {
    wantPlay = true
    return
  }
  toggle()
}

export const seek = (time: number) => {
  if (!player.song) return
  player.time = time
  if (audio.src) {
    audio.currentTime = time
    lastTick = time
  }
  updateLyricIndex()
  pushDesktopLyric()
}

/** 按当前随心听 / 自动续播模式追加下一批歌曲（绝不使用被跳过的歌曲作种子） */
const extendQueue = async(): Promise<boolean> => {
  if (extendPromise && extendVer == queueVer) return extendPromise
  const qv = queueVer
  extendVer = qv
  player.extending = true
  const mode: RecMode = player.radio
    ? (player.radioMode || (isRecMode(settings.recMode) ? settings.recMode : 'recommend'))
    : (settings.autoContinueMode != 'off' ? settings.autoContinueMode : 'recommend')
  const seeds = goodSeedsForMode(mode)
  const excludeIds = sessionExcludes(true)
  const p = (async() => {
    try {
      const res = await api<RecStreamResult>('rec.stream', mode, {
        seeds,
        excludeIds,
        count: 15,
      })
      if (qv != queueVer || !res?.songs?.length) return false
      const ids = new Set(player.queue.map(s => s.id))
      let added = res.songs.filter(s => s?.id && !ids.has(s.id)).map(s => markRaw(s))
      // 舒适模式曲库很小、全部歌曲都在已播队列里时：清理早期已播副本，再把新一轮接到队尾
      if (!added.length && mode == 'comfort') {
        const curId = player.song?.id
        const fresh = res.songs.filter(s => s?.id && s.id != curId)
        if (fresh.length) {
          const freshIds = new Set(fresh.map(s => s.id))
          let removedBefore = 0
          for (let i = player.queue.length - 1; i >= 0; i--) {
            if (i < player.index && freshIds.has(player.queue[i].id)) {
              player.queue.splice(i, 1)
              removedBefore++
            }
          }
          if (removedBefore) player.index = Math.max(0, player.index - removedBefore)
          const afterIds = new Set(player.queue.map(s => s.id))
          added = fresh.filter(s => !afterIds.has(s.id)).map(s => markRaw(s))
        }
      }
      if (!added.length) return false
      player.queue.push(...added)
      if (nativeAudio) void prefetchNext()
      return true
    } catch {
      return false
    } finally {
      if (extendPromise === p) {
        extendPromise = null
        player.extending = false
      }
    }
  })()
  extendPromise = p
  return p
}

export const next = async(auto = false, afterFail = false) => {
  if (!player.queue.length) return
  if (!auto && settleStats(true)) pruneSkippedOrigin(player.song)
  const len = player.queue.length
  if (auto && !afterFail && settings.playMode == 'single') return playIndex(player.index)

  // 非电台且处于随机模式才随机跳；电台流本身已由引擎做好排序与歌手打散，按顺序前进并无限续播
  if (settings.playMode == 'shuffle' && !player.radio && len > 1) {
    let idx = player.index
    while (idx == player.index) idx = Math.floor(Math.random() * len)
    if (player.index > -1) shuffleHistory.push(player.index)
    if (shuffleHistory.length > 200) shuffleHistory.shift()
    return playIndex(idx)
  }

  let idx = player.index + 1
  if (idx >= len) {
    const autoMode = settings.autoContinueMode
    const canExtend = !player.suppressAutoContinue && (player.radio || (autoMode != 'off' && settings.playMode == 'order'))
    if (canExtend) {
      const tk = token
      const qv = queueVer
      player.loading = true
      const ok = await extendQueue()
      if (tk != token || qv != queueVer) return
      player.loading = false
      const nextIdx = player.index + 1
      if (ok && nextIdx < player.queue.length) {
        if (!player.radio && autoMode != 'off') toast(`列表播放完了，已为你按${labelFor(autoMode)}续播`, 'success')
        return playIndex(nextIdx)
      }
    }
    if (settings.playMode == 'order' && auto && !player.radio) {
      // 顺序播放到头：停在最后一首（若此前因原生错歌已 prepareSwitch 清空了 _src，则释放过渡锁并归零进度，避免复播错歌）
      if (nativeAudio && !audio.src) {
        nativeAudio.cancelSwitch()
        player.time = 0
      } else {
        audio.pause()
      }
      player.playing = false
      updateMediaSession()
      syncState()
      return
    }
    idx = 0
  }
  playIndex(idx)
  if (player.radio && player.queue.length - idx <= 3) void extendQueue()
}

export const prev = () => {
  const len = player.queue.length
  if (!len) return
  if (player.time > 6) return seek(0)
  settleStats(true)
  if (settings.playMode == 'shuffle' && !player.radio && shuffleHistory.length) return playIndex(shuffleHistory.pop()!)
  playIndex((player.index - 1 + len) % len)
}

/** 随心听三模式（舒适 / 推荐 / 探索）：按模式生成并立即播放 */
export async function startSmartRadio(mode?: RecMode): Promise<void> {
  const target: RecMode = isRecMode(mode) ? mode : (isRecMode(settings.recMode) ? settings.recMode : 'recommend')
  const req = ++radioReq
  const tk = token
  const qv = queueVer
  const label = labelFor(target)
  if (target != 'comfort') toast(`正在开启${label}…`)
  try {
    const res = await api<RecStreamResult>('rec.stream', target, { count: 20, excludeIds: [...sessionSeenIds] })
    if (req != radioReq || tk != token || qv != queueVer) return
    if (!res?.songs?.length) {
      toast(res?.emptyReason || '暂无可推荐的歌曲')
      return
    }
    settings.recMode = target
    playList(res.songs, 0, radioSourceFor(target), 0, true, target)
    completedInSession.length = 0
    radioAnchorSeed = null
  } catch {
    if (req == radioReq) {
      toast('暂时没有拿到推荐，稍后再试', 'error')
    }
  }
}

/** 播放中实时切换随心听模式：当前歌曲不中断，立即替换后续队列，下一首起生效 */
export async function switchRadioMode(mode: RecMode): Promise<void> {
  if (!player.song || !player.queue.length) return startSmartRadio(mode)
  if (switchPending == 0) {
    stableBeforeSwitch = {
      radio: player.radio,
      radioMode: player.radioMode,
      source: player.source,
      recMode: isRecMode(settings.recMode) ? settings.recMode : 'recommend',
    }
  }
  switchPending++
  const req = ++radioReq
  // 取消旧模式正在进行中的续播，避免旧模式歌曲在切换后拼进队尾
  queueVer++
  extendPromise = null
  player.extending = false
  const qv = queueVer

  settings.recMode = mode
  player.radio = true
  player.radioMode = mode
  player.source = radioSourceFor(mode)
  radioAnchorSeed = null

  const revert = () => {
    if (!stableBeforeSwitch) return
    player.radio = stableBeforeSwitch.radio
    player.radioMode = stableBeforeSwitch.radioMode
    player.source = stableBeforeSwitch.source
    settings.recMode = stableBeforeSwitch.recMode
    stableBeforeSwitch = null
  }

  try {
    const res = await api<RecStreamResult>('rec.stream', mode, {
      seeds: goodSeedsForMode(mode),
      excludeIds: sessionExcludes(false),
      count: 20,
    })
    if (req != radioReq || qv != queueVer) return
    if (!res?.songs?.length) {
      revert()
      toast(res?.emptyReason || '暂无可推荐的歌曲')
      return
    }
    const curId = player.song?.id
    const headIds = new Set<string>()
    for (let i = 0; i <= player.index && i < player.queue.length; i++) {
      const id = player.queue[i]?.id
      if (id) headIds.add(id)
    }
    if (curId) headIds.add(curId)

    const seenNew = new Set<string>()
    let filtered = res.songs.filter(s => {
      if (!s?.id || headIds.has(s.id) || seenNew.has(s.id)) return false
      seenNew.add(s.id)
      return true
    })

    // 舒适模式曲库很小且全部已在当前队列前半段时：清理早期已播副本，让后续队列仍能顺畅接上
    if (!filtered.length && mode == 'comfort') {
      const seenFallback = new Set<string>()
      const fresh = res.songs.filter(s => {
        if (!s?.id || s.id == curId || seenFallback.has(s.id)) return false
        seenFallback.add(s.id)
        return true
      })
      if (fresh.length) {
        const freshIds = new Set(fresh.map(s => s.id))
        let removedBefore = 0
        for (let i = player.index - 1; i >= 0; i--) {
          if (freshIds.has(player.queue[i]?.id)) {
            player.queue.splice(i, 1)
            removedBefore++
          }
        }
        if (removedBefore) player.index = Math.max(0, player.index - removedBefore)
        filtered = fresh
      }
    }

    if (!filtered.length) {
      revert()
      toast(res.emptyReason || '暂无可推荐的歌曲')
      return
    }

    player.queue.splice(player.index + 1, Infinity, ...filtered.map(s => markRaw(s)))
    shuffleHistory.length = 0
    stableBeforeSwitch = null
    if (isAndroid) void prefetchNext(true)
    saveQueue()
    toast(`已切到${labelFor(mode)}，下一首起生效`)
  } catch {
    if (req == radioReq && qv == queueVer) {
      revert()
      toast('暂时没有拿到推荐，稍后再试', 'error')
    }
  } finally {
    switchPending = Math.max(0, switchPending - 1)
    if (switchPending == 0) stableBeforeSwitch = null
  }
}

/** 相似歌曲电台：从一首歌出发无限播放 */
export const startRadio = async(seed: Song) => {
  playList([seed], 0, { type: 'radio', name: `《${seed.name}》的相似电台` }, 0, true, 'recommend')
  completedInSession.length = 0
  radioAnchorSeed = markRaw(seed)
  toast('正在生成相似歌曲电台…')
  const req = ++radioReq
  const qv = queueVer
  try {
    const res = await api<RecStreamResult>('rec.stream', 'recommend', {
      seeds: [seed],
      excludeIds: [seed.id],
      count: 20,
    })
    if (req != radioReq || qv != queueVer || !res?.songs?.length) return
    const ids = new Set(player.queue.map(s => s.id))
    const added = res.songs.filter(s => s?.id && !ids.has(s.id)).map(s => markRaw(s))
    if (added.length) {
      player.queue.push(...added)
      if (nativeAudio) void prefetchNext(true)
      saveQueue()
    }
  } catch {}
}

/** 私人电台（兼容旧入口）：按当前随心听模式启动 */
export const startPersonalRadio = () => startSmartRadio(settings.recMode || 'recommend')

const canExtendQueue = () =>
  !player.suppressAutoContinue && (player.radio || (settings.autoContinueMode != 'off' && settings.playMode == 'order'))

const removeDislikedFromSessionSeeds = (song: Song, wholeSinger: boolean, singerOverride?: string) => {
  const singerLower = (singerOverride || mainSingerOf(song)).trim().toLowerCase()
  const songKey = normSongKey(song)
  for (let i = completedInSession.length - 1; i >= 0; i--) {
    const c = completedInSession[i]
    if (c.id == song.id || normSongKey(c) == songKey || (wholeSinger && singerLower && singersOf(c.singer).includes(singerLower))) {
      completedInSession.splice(i, 1)
    }
  }
}

/** 净化队列中 afterIdx 之后的待播歌曲（跳过曲库重温 / 舒适模式歌） */
const purgeQueueAfter = (afterIdx: number, song: Song, wholeSinger: boolean, res?: DislikeResult | null): number => {
  const singerLower = (res?.singer || mainSingerOf(song)).trim().toLowerCase()
  const songSingers = new Set(singersOf(song.singer))
  if (singerLower) songSingers.add(singerLower)
  const songKey = normSongKey(song)
  const targetPlaylistId = res?.playlistId || song._playlistId || ''
  const targetSeedKey = res?.seedKey || song._seedKey || ''
  const rawBuckets = res?.affectedBuckets ?? bucketsOf(song)
  const negBuckets = new Set(rawBuckets.filter(b => b && !BROAD_NEG_BUCKETS.has(b)))
  let removed = 0
  for (let i = player.queue.length - 1; i > afterIdx; i--) {
    const t = player.queue[i]
    const tSingers = singersOf(t.singer)
    const matchSong = t.id == song.id || normSongKey(t) == songKey
    const matchMainSinger = !!singerLower && tSingers.includes(singerLower)
    if (wholeSinger && (matchSong || matchMainSinger)) {
      player.queue.splice(i, 1)
      removed++
      continue
    }
    if (isProtectedRevisit(t)) {
      if (matchSong) {
        player.queue.splice(i, 1)
        removed++
      }
      continue
    }
    const matchAnySinger = wholeSinger && songSingers.size > 0 && tSingers.some(s => songSingers.has(s))
    const matchPlaylist = !!targetPlaylistId && t._playlistId == targetPlaylistId
    const matchSeed = !!targetSeedKey && t._seedKey == targetSeedKey
    const matchBucket = negBuckets.size > 0 && bucketsOf(t).some(b => negBuckets.has(b))
    if (matchSong || matchMainSinger || matchAnySinger || matchPlaylist || matchSeed || matchBucket) {
      player.queue.splice(i, 1)
      removed++
    }
  }
  if (removed > 0) shuffleHistory.length = 0
  return removed
}

const purgeSingerFromQueue = (singerName: string): number => {
  const singerLower = singerName.trim().toLowerCase()
  if (!singerLower) return 0
  for (let i = completedInSession.length - 1; i >= 0; i--) {
    if (singersOf(completedInSession[i].singer).includes(singerLower)) completedInSession.splice(i, 1)
  }
  let removed = 0
  for (let i = player.queue.length - 1; i > player.index; i--) {
    if (singersOf(player.queue[i].singer).includes(singerLower)) {
      player.queue.splice(i, 1)
      removed++
    }
  }
  if (removed > 0) {
    shuffleHistory.length = 0
    queueVer++
    extendPromise = null
    player.extending = false
    if (nativeAudio && started) void prefetchNext(true)
    if (canExtendQueue() && player.queue.length - 1 - player.index <= 4) void extendQueue()
  }
  return removed
}

export const undoDislikeSong = async(song: Song, dislikeToken?: string, wholeSinger = false): Promise<boolean> => {
  const res = await api<{ ok?: boolean }>('rec.undoDislike', song, dislikeToken, wholeSinger).catch(() => null)
  if (!res || res.ok === false) {
    toast('撤销失败，请稍后再试', 'error')
    return false
  }
  const seenIdx = sessionSeenIds.indexOf(song.id)
  if (seenIdx > -1) sessionSeenIds.splice(seenIdx, 1)
  notifyDislike()
  toast('已撤销不喜欢', 'success')
  return true
}

const escalateDislikeSinger = async(song: Song, singerName: string, mode?: RecMode) => {
  const res = await api<DislikeResult>('rec.dislike', song, true, mode).catch(() => null)
  if (!res || res.ok === false) {
    toast('操作失败，请稍后再试', 'error')
    return
  }
  const resolvedSinger = res.singer || singerName || mainSingerOf(song)
  purgeSingerFromQueue(resolvedSinger)
  notifyDislike()
  showDislikeToast(song, true, res, mode)
}

export const showDislikeToast = (
  song: Song,
  wholeSinger: boolean,
  res: DislikeResult | null,
  mode?: RecMode,
  withSongTitle = false,
) => {
  const singer = res?.singer || mainSingerOf(song)
  const actions: ToastAction[] = []
  if (!wholeSinger && singer) {
    actions.push({
      label: `不再推荐 ${singer}`,
      onClick: () => void escalateDislikeSinger(song, singer, mode),
    })
  }
  actions.push({
    label: '撤销',
    primary: true,
    onClick: () => void undoDislikeSong(song, res?.token, wholeSinger),
  })
  const text = wholeSinger
    ? (singer ? `不再推荐 ${singer}` : '不再推荐这位歌手')
    : (withSongTitle ? `已不喜欢《${song.name}》，将减少此类推荐` : '已不喜欢，将减少此类推荐')
  toast(text, { type: 'info', ms: 4500, actions })
}

/** 外部入口（如日推/最近播放）标记非当前播放歌曲不喜欢时，同步净化当前队列待播项 */
export const purgeQueueForDislike = (song: Song, wholeSinger: boolean, res?: DislikeResult | null) => {
  recordSessionSeen(song)
  removeDislikedFromSessionSeeds(song, wholeSinger, res?.singer)
  if (player.queue.length && player.index >= -1) {
    const purged = purgeQueueAfter(player.index, song, wholeSinger, res)
    if (purged > 0) {
      queueVer++
      extendPromise = null
      player.extending = false
      if (nativeAudio && started) void prefetchNext(true)
      if (canExtendQueue() && player.queue.length - 1 - player.index <= 4) void extendQueue()
    }
  }
}

let dislikingId = ''

/** 标记当前播放歌曲（或该歌手）为不喜欢：即时净化待播队列并切到下一首 */
export async function dislikeCurrent(wholeSinger = false): Promise<void> {
  const song = player.song
  if (!song || dislikingId == song.id) return
  dislikingId = song.id
  const mode = player.radio ? (player.radioMode || undefined) : undefined

  flushWallListened()
  started = false
  recordSessionSeen(song)
  removeDislikedFromSessionSeeds(song, wholeSinger)

  let res: DislikeResult | null = null
  try {
    res = await api<DislikeResult>('rec.dislike', song, wholeSinger, mode).catch(() => null)
  } finally {
    if (dislikingId == song.id) dislikingId = ''
  }
  const ok = !!res && res.ok !== false
  if (ok) notifyDislike()
  if (player.song?.id != song.id) return

  if (ok) showDislikeToast(song, wholeSinger, res, mode, false)
  else toast('操作失败，请稍后再试', 'error')

  const curIdx = player.queue[player.index]?.id == song.id
    ? player.index
    : player.queue.findIndex(s => s.id == song.id)

  if (nativeAudio) clearPrefetch(true)

  // 让旧权重进行中的续播失效，确保新补歌立刻应用刚写入的负向权重
  queueVer++
  extendPromise = null
  player.extending = false

  if (curIdx > -1) {
    purgeQueueAfter(curIdx, song, wholeSinger, res)
    player.queue.splice(curIdx, 1)
    shuffleHistory.length = 0
  }

  const canExtend = canExtendQueue()
  const nextIdx = curIdx > -1 ? curIdx : Math.max(0, player.index + 1)
  if (nextIdx < player.queue.length) {
    playIndex(nextIdx, true)
    if (canExtend && player.queue.length - 1 - nextIdx <= 4) void extendQueue()
    return
  }

  if (canExtend) {
    if (nativeAudio) {
      flushWallListened()
      nativeAudio.prepareSwitch()
    } else {
      clearAudioSrc()
    }
    player.playing = false
    player.index = player.queue.length - 1
    const tk = token
    const qv = queueVer
    player.loading = true
    const ok = await extendQueue()
    if (tk != token || qv != queueVer) return
    player.loading = false
    const targetIdx = player.index + 1
    if (ok && targetIdx < player.queue.length) {
      playIndex(targetIdx, true)
      return
    }
  }

  if (settings.playMode == 'loop' && player.queue.length) playIndex(0, true)
  else stop()
}

/** 队列面板事后补救：不喜欢队列里的任意一首（当前曲走切歌，已播/待播移除并净化后续队列） */
export async function dislikeQueueIndex(index: number, wholeSinger = false): Promise<void> {
  const song = player.queue[index]
  if (!song) return
  if (index == player.index && player.song?.id == song.id) {
    await dislikeCurrent(wholeSinger)
    return
  }
  const mode = player.radio ? (player.radioMode || undefined) : undefined
  recordSessionSeen(song)
  removeDislikedFromSessionSeeds(song, wholeSinger)

  const res = await api<DislikeResult>('rec.dislike', song, wholeSinger, mode).catch(() => null)
  if (!res || res.ok === false) {
    toast('操作失败，请稍后再试', 'error')
    return
  }
  notifyDislike()

  const targetIdx = player.queue[index]?.id == song.id ? index : player.queue.findIndex(s => s.id == song.id)
  let removedUpcoming = false
  if (targetIdx > -1 && targetIdx != player.index) {
    player.queue.splice(targetIdx, 1)
    shuffleHistory.length = 0
    if (targetIdx < player.index) player.index--
    else removedUpcoming = true
  }

  if (player.index >= -1) {
    const purged = purgeQueueAfter(player.index, song, wholeSinger, res)
    if (purged > 0 || removedUpcoming) {
      queueVer++
      extendPromise = null
      player.extending = false
      if (nativeAudio && started) void prefetchNext(true)
      if (canExtendQueue() && player.queue.length - 1 - player.index <= 4) void extendQueue()
    }
  }
  showDislikeToast(song, wholeSinger, res, mode, true)
}

const modes = ['order', 'loop', 'shuffle', 'single'] as const
export const modeNames: Record<string, string> = { order: '顺序播放', loop: '列表循环', shuffle: '随机播放', single: '单曲循环' }
export const playModes = modes
const modeToast = (mode: typeof modes[number]) =>
  mode == 'order' && settings.autoContinueMode != 'off'
    ? `${modeNames[mode]}（播完自动按${labelFor(settings.autoContinueMode)}续播）`
    : modeNames[mode]
export const setMode = (mode: typeof modes[number]) => {
  settings.playMode = mode
  toast(modeToast(mode))
}
export const cycleMode = () => {
  settings.playMode = modes[(modes.indexOf(settings.playMode) + 1) % modes.length]
  toast(modeToast(settings.playMode))
}

export const setQuality = (quality: string) => {
  if (settings.quality == quality) return
  settings.quality = quality
  toast(`音质已切换为 ${qualityName(quality)}`)
  if (player.song) void loadSong(player.song, player.playing || (player.loading && wantPlay), player.time, true)
}

export const toggleDesktopLyric = () => void api('lyric.toggle')

// ---------------- 系统集成 ----------------
const metaOf = (song: Song) => ({ songId: song.id, title: song.name, artist: song.singer, album: song.albumName, artwork: song.img ?? '', canDislike: isDislikeable(song) })
const updateMediaSession = () => {
  if (nativeAudio) {
    if (player.song) {
      nativeAudio.setMeta({
        ...metaOf(player.song),
        artwork: player.cover || player.song.img || '',
        liked: isLoved(player.song),
        lyricOn: !!player.lyricWindow,
        playMode: settings.playMode,
        canDislike: isDislikeable(player.song),
      })
    }
    return
  }
  if (!('mediaSession' in navigator)) return
  const song = player.song
  navigator.mediaSession.metadata = song
    ? new MediaMetadata({ title: song.name, artist: song.singer, album: song.albumName, artwork: player.cover ? [{ src: player.cover }] : [] })
    : null
}
const syncState = () => {
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = player.playing ? 'playing' : 'paused'
  void api('player.state', { playing: player.playing, title: player.song ? `${player.song.name} - ${player.song.singer}` : '' }).catch(() => {})
  pushDesktopLyric()
}

let saveTimer: any = null
const saveQueue = () => {
  clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    void api('data.save', 'queue', {
      songs: player.queue.slice(0, 2000),
      index: player.index,
      time: Math.floor(player.time),
      source: player.source,
      radio: player.radio,
      radioMode: player.radioMode,
      anchor: player.radio ? radioAnchorSeed : null,
    }).catch(() => {})
  }, 1200)
}

export const initPlayer = async() => {
  audio.volume = settings.volume
  watch(() => settings.volume, v => { audio.volume = Math.max(0, Math.min(1, v)) })

  const saved = await api<any>('data.load', 'queue', null)
  if (saved?.songs?.length) {
    player.queue = saved.songs.map((s: Song) => markRaw(s))
    player.source = saved.source ?? null
    player.radio = !!saved.radio
    player.radioMode = player.radio
      ? (isRecMode(saved.radioMode) ? saved.radioMode : (isRecMode(settings.recMode) ? settings.recMode : 'recommend'))
      : null
    radioAnchorSeed = player.radio && saved.anchor?.id ? markRaw(saved.anchor) : null
    const idx = Math.max(0, Math.min(saved.index ?? 0, player.queue.length - 1))
    player.index = idx
    const song = player.queue[idx]
    // 恢复上次的歌曲但不自动播放，也不提前请求链接
    player.song = song
    player.cover = song.img ?? ''
    player.time = saved.time ?? 0
    player.duration = parseInterval(song.interval)
    token++
    void loadLyric(song, ++lyricToken)
  }
  playerInited = true

  // 手机版：渲染进程重建时，原生播放器可能已经在播（且 sync 可能早于 initPlayer 到达）——在这里补对齐并立刻恢复预加载
  const applyNativeSync = (s: NonNullable<NativeAudio['lastSync']>, prefetch = true) => {
    if (!s.playing) return
    if (s.songId && player.song?.id != s.songId) {
      const idx = player.queue.findIndex(x => x.id == s.songId)
      if (idx > -1) {
        const song = player.queue[idx]
        player.index = idx
        player.song = song
        player.cover = song.img ?? ''
        player.duration = parseInterval(song.interval)
        void loadLyric(song, ++lyricToken)
      }
    }
    if (typeof s.pos == 'number') player.time = s.pos
    if (typeof s.dur == 'number' && s.dur > 0) player.duration = s.dur
    player.playing = true
    player.loading = !!s.buffering
    wantPlay = true
    started = true
    if (playingSince == 0) playingSince = Date.now()
    updateMediaSession()
    syncState()
    if (prefetch) void prefetchNext(true)
  }
  if (nativeAudio) {
    nativeAudio.addEventListener('sync', (ev: Event) => {
      const detail = (ev as CustomEvent).detail
      if (detail) applyNativeSync(detail)
    })
    const queuedAdv = pendingAdvanced
    pendingAdvanced = null
    const hasNewerAdv = !!queuedAdv && (!nativeAudio.lastSync || (queuedAdv.loadId ?? 0) > nativeAudio.lastSync.loadId)
    if (nativeAudio.lastSync) applyNativeSync(nativeAudio.lastSync, !hasNewerAdv)
    if (hasNewerAdv) handleNativeAdvanced(queuedAdv)
  }

  watch(() => [player.queue.length, player.index, player.song?.id, player.radio, player.radioMode], saveQueue)
  setInterval(() => { if (player.playing) saveQueue() }, 15_000)

  // 播放中给当前歌曲点了喜欢或加入未排除推荐的歌单：纳入本次会话正向种子
  watch(() => [player.song?.id, isLoved(player.song)] as const, ([id, loved], [prevId, prevLoved]) => {
    if (id && id == prevId && loved && !prevLoved && player.song) pushCompleted(player.song)
  })
  onSongAdded((songs, listId) => {
    const cur = player.song
    if (!cur || !songs.some(s => s.id == cur.id)) return
    const targetList = getList(listId)
    if (!targetList?.excludeRecommend) pushCompleted(cur)
  })

  // 手机版：同步当前队列 / 我喜欢 / 本地下载快照给原生 MediaLibraryService（供 vivo 原子随身听列表浏览）
  let localDoneSongs: Song[] = []
  const toBrowseItems = (songs: Song[], start = 0) => songs.slice(start, start + 200).map(s => ({
    id: s.id,
    title: s.name,
    artist: s.singer,
    album: s.albumName ?? '',
    artwork: s.img ?? '',
  }))
  let browseTimer: any = null
  const pendingBrowseParts = new Set<'queue' | 'favorites' | 'local'>()
  const scheduleBrowseSync = (part: 'queue' | 'favorites' | 'local') => {
    if (!nativeAudio) return
    pendingBrowseParts.add(part)
    if (browseTimer) return
    browseTimer = setTimeout(() => {
      browseTimer = null
      const payload: { queue?: any[], favorites?: any[], local?: any[] } = {}
      if (pendingBrowseParts.has('queue')) {
        const start = player.queue.length > 200 ? Math.max(0, player.index - 20) : 0
        payload.queue = toBrowseItems(player.queue, start)
      }
      if (pendingBrowseParts.has('favorites')) {
        payload.favorites = toBrowseItems(loveList.value?.songs ?? [])
      }
      if (pendingBrowseParts.has('local')) {
        payload.local = toBrowseItems(localDoneSongs)
      }
      pendingBrowseParts.clear()
      nativeAudio.setLists(payload)
    }, 400)
  }
  const updateLocalSongs = (tasks: any[]) => {
    const seen = new Set<string>()
    const out: Song[] = []
    for (const t of tasks ?? []) {
      if (t?.status == 'done' && t.song?.id && !seen.has(t.song.id)) {
        seen.add(t.song.id)
        out.push(markRaw(t.song as Song))
      }
    }
    localDoneSongs = out
    scheduleBrowseSync('local')
  }
  if (nativeAudio) {
    nativeAudio.setMode(settings.playMode)
    watch(() => settings.playMode, m => { nativeAudio.setMode(m) })
    watch(() => [player.queue.length, player.index, player.queue[0]?.id, player.queue[player.queue.length - 1]?.id], () => scheduleBrowseSync('queue'))
    watch(() => [loveList.value?.songs.length ?? 0, loveList.value?.songs[0]?.id ?? ''], () => scheduleBrowseSync('favorites'))
    on('downloads:changed', (tasks: any[]) => updateLocalSongs(tasks))
    void api<any[]>('dl.list').then(updateLocalSongs).catch(() => {})
    scheduleBrowseSync('queue')
    scheduleBrowseSync('favorites')
  }

  const handlePlayMediaId = (mediaId: string) => {
    if (!mediaId) return
    if (mediaId.startsWith('veya:q:')) {
      const rest = mediaId.slice('veya:q:'.length)
      const sep = rest.indexOf(':')
      const hintIdx = sep > 0 ? Number(rest.slice(0, sep)) : -1
      const songId = sep > 0 ? rest.slice(sep + 1) : rest
      const idx = (hintIdx >= 0 && player.queue[hintIdx]?.id == songId)
        ? hintIdx
        : player.queue.findIndex(s => s.id == songId)
      if (idx > -1) playQueueIndex(idx)
    } else if (mediaId.startsWith('veya:fav:')) {
      const songId = mediaId.slice('veya:fav:'.length)
      const favs = loveList.value?.songs ?? []
      const idx = favs.findIndex(s => s.id == songId)
      if (idx > -1) playList(favs, idx, { type: 'list', name: '我喜欢' })
    } else if (mediaId.startsWith('veya:dl:')) {
      const songId = mediaId.slice('veya:dl:'.length)
      const idx = localDoneSongs.findIndex(s => s.id == songId)
      if (idx > -1) playList(localDoneSongs, idx, { type: 'downloads', name: '本地下载' })
    }
  }

  if ('mediaSession' in navigator) {
    navigator.mediaSession.setActionHandler('play', resume)
    navigator.mediaSession.setActionHandler('pause', pause)
    navigator.mediaSession.setActionHandler('nexttrack', () => void next())
    navigator.mediaSession.setActionHandler('previoustrack', prev)
  }
  on('player:command', (cmd: string, payload?: any) => {
    if (cmd == 'toggle') toggle()
    else if (cmd == 'play') resume()
    else if (cmd == 'pause') pause()
    else if (cmd == 'next') void next()
    else if (cmd == 'prev') prev()
    // 通知栏 / vivo 原子随身听按钮：喜欢、桌面歌词、播放模式、列表选歌
    else if (cmd == 'like') { if (player.song) toggleLove(player.song) }
    else if (cmd == 'setLike') {
      if (player.song && typeof payload?.liked == 'boolean' && isLoved(player.song) != payload.liked) toggleLove(player.song)
    } else if (cmd == 'dislike') void dislikeCurrent(false)
    else if (cmd == 'lyric') toggleDesktopLyric()
    else if (cmd == 'cycleMode') cycleMode()
    else if (cmd == 'setMode' && modes.includes(payload?.mode)) setMode(payload.mode)
    else if (cmd == 'playMedia' && typeof payload?.mediaId == 'string') handlePlayMediaId(payload.mediaId)
  })
  player.lyricWindow = await api<boolean>('lyric.visible')
  on('lyric:visible', (v: boolean) => {
    player.lyricWindow = v
    if (v) pushDesktopLyric()
    if (nativeAudio) updateMediaSession()
  })
  // 喜欢状态 / 不喜欢可用性（切歌或模式变化）变动：通知栏上的按钮跟着更新
  if (nativeAudio) watch(() => [player.song?.id, isLoved(player.song), isDislikeable(player.song), player.radio, player.radioMode], updateMediaSession)
  on('lyric:request', pushDesktopLyric)
  watch(() => settings.showTranslation, () => {
    pushDesktopLyric()
    if (isAndroid) sendLinesToNative()
  })
  updateMediaSession()
  syncState()
}
