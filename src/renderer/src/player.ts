// 播放器核心：播放队列、播放模式、歌词、听歌记录、相似歌曲续播
import { markRaw, reactive, watch } from 'vue'
import { api, formatTime, on, qualityName, type Song } from './api'
import { REC_MODES, settings, type RecMode } from './settings'
import { toast } from './ui'
import { buildLyric, type LyricLine } from './lyricFx'
import { isAndroid } from './platform'
import { NativeAudio } from './nativeAudio'
import { isLoved, toggleLove } from './lists'

export interface QueueSource { type: string, name: string, route?: { name: string, params: Record<string, any> } }
export type { LyricLine }

interface RecStreamResult {
  mode: RecMode
  songs: Song[]
  buckets?: string[]
  poolSize?: number
  emptyReason?: string
}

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
  const seeds = completedInSession.slice(-5)
  if (radioAnchorSeed && !seeds.some(s => s.id == radioAnchorSeed!.id)) {
    seeds.unshift(radioAnchorSeed)
  }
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
const settleStats = (manualSkip: boolean, ended = false) => {
  const song = player.song
  if (!song || !started) return
  flushWallListened()
  const dur = player.duration || parseInterval(song.interval) || 240
  const eff = getEffectiveListened()
  const from = player.source?.type
  if (ended || eff >= dur * 0.8) {
    void api('stats.record', song, { type: 'done', from })
    pushCompleted(song)
  } else if (manualSkip && eff < Math.min(45, dur * 0.5)) {
    void api('stats.record', song, { type: 'skip', from, partial: eff >= 15 })
  }
  started = false
}

// ---------------- 加载与播放 ----------------
const loadSong = async(song: Song, autoplay = true, startAt = 0, refresh = false, recheck = false) => {
  const tk = ++token
  wantPlay = autoplay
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
  clearAudioSrc()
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
  if (!autoNext) return
  if (failCount >= 4 || player.queue.length < 2) {
    if (failCount >= 4) toast('连续多首歌曲播放失败，已停止。请检查网络或到设置里更换音源', 'error', 5000)
    failCount = 0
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
  clearAudioSrc()
  onPlayFail(message, wantPlay)
}

audio.addEventListener('playing', () => {
  player.playing = true
  player.loading = false
  failCount = 0
  lastTick = audio.currentTime
  if (playingSince == 0) playingSince = Date.now()
  if (!started && player.song) {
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

// ---------------- 手机版：预加载下一首 ----------------
// 页面切到后台后定时器会被系统限速；提前把下一首的链接交给原生播放器，放完直接接上，不用等页面
let prefetched: { index: number, song: Song, info: any } | null = null
let lastPrefetched: { index: number, song: Song, info: any } | null = null
let prefetchToken = 0
let activePrefetchKey = ''
const predictNextIndex = () => {
  const len = player.queue.length
  if (!len || settings.playMode == 'single') return -1
  if (settings.playMode == 'shuffle' && !player.radio) {
    if (len < 2) return -1
    let idx = player.index
    while (idx == player.index) idx = Math.floor(Math.random() * len)
    return idx
  }
  if (player.index + 1 < len) return player.index + 1
  return settings.playMode == 'loop' ? 0 : -1
}
const prefetchNext = async(force = false) => {
  if (!nativeAudio) return
  const nextPreviewId = player.queue[player.index + 1]?.id ?? ''
  const key = `${settings.playMode}|${player.radio ? (player.radioMode ?? 'r') : ''}|${settings.quality}|${player.queue.length}|${player.index}|${player.song?.id ?? ''}|${nextPreviewId}`
  if (!force && key == activePrefetchKey) return
  activePrefetchKey = key
  const tk = ++prefetchToken
  prefetched = null
  nativeAudio.setNext(null)
  const index = predictNextIndex()
  const song = player.queue[index]
  if (!song) return
  try {
    const info = await api('music.url', song, settings.quality, { allowSwitch: settings.autoSwitchSource })
    if (tk != prefetchToken || player.queue[index]?.id != song.id) return
    prefetched = { index, song, info }
    lastPrefetched = prefetched
    nativeAudio.setNext({ url: info.url, id: song.id, meta: metaOf(song) })
  } catch {}
}
nativeAudio?.addEventListener('advanced', (ev: Event) => {
  const detail = (ev as CustomEvent).detail
  const url = detail?.url
  let pf = prefetched
  prefetched = null
  if (pf && url && pf.info?.url && pf.info.url != url) pf = null
  if (!pf && lastPrefetched && (!url || lastPrefetched.info?.url == url)) pf = lastPrefetched
  if (!pf) {
    // 预加载刚被失效时原生已切走：把原生重新同步回当前歌曲，避免 UI 与音频脱节
    if (player.song) void loadSong(player.song, true, 0)
    else stop()
    return
  }
  lastPrefetched = null
  const nextIdx = player.queue[pf.index]?.id == pf.song.id
    ? pf.index
    : player.queue.findIndex(s => s.id == pf!.song.id)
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
  // 原生播放器一直在放，不会再有 playing 事件：这里直接记一次播放，并预加载再下一首
  started = true
  recordSessionSeen(pf.song)
  void api('stats.record', pf.song, { type: 'play', from: player.source?.type })
  syncState()
  // 安卓后台电台 / 自动续播：快放完这一批时提前续播并重新预加载，防止后台停播
  const nearRadioEnd = player.radio && nextIdx >= 0 && player.queue.length - 1 - nextIdx <= 3
  const nearAutoContinueEnd = !player.radio && !player.suppressAutoContinue && settings.autoContinueMode != 'off' && settings.playMode == 'order' && nextIdx >= 0 && player.queue.length - 1 - nextIdx <= 1
  if (nearRadioEnd || nearAutoContinueEnd) {
    void extendQueue().then(ok => { if (ok && !prefetched) void prefetchNext(true) })
  }
  void prefetchNext(true)
})
// 队列、播放模式、电台模式变了：重新预加载
watch(
  () => [settings.playMode, settings.quality, player.radio, player.radioMode, player.queue.length, player.index, player.queue[player.index + 1]?.id],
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
  if (nativeAudio) {
    prefetchToken++
    prefetched = null
    lastPrefetched = null
    activePrefetchKey = ''
    nativeAudio.setNext(null)
  }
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
  const len = player.queue.length
  if (!len) return
  if (!auto) settleStats(true)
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
      // 顺序播放到头：停在最后一首
      audio.pause()
      player.playing = false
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
    const res = await api<RecStreamResult>('rec.stream', target, { count: 20 })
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

/** 标记当前播放歌曲（或该歌手）为不喜欢：从后续队列移除并切到下一首 */
export async function dislikeCurrent(wholeSinger = false): Promise<void> {
  const song = player.song
  if (!song) return
  const singer = mainSingerOf(song)
  const singerLower = singer.toLowerCase()
  const songKey = normSongKey(song)
  const mode = player.radio ? (player.radioMode || undefined) : undefined

  flushWallListened()
  started = false
  recordSessionSeen(song)
  for (let i = completedInSession.length - 1; i >= 0; i--) {
    const c = completedInSession[i]
    if (c.id == song.id || normSongKey(c) == songKey || (wholeSinger && singerLower && singersOf(c.singer).includes(singerLower))) {
      completedInSession.splice(i, 1)
    }
  }

  let disliked = true
  await api('rec.dislike', song, wholeSinger, mode).catch(() => { disliked = false })
  if (disliked) for (const fn of dislikeListeners) fn()
  if (player.song?.id != song.id) return

  toast(wholeSinger && singer ? `不再推荐 ${singer}` : '已标记不喜欢，后续不再推荐')

  const curIdx = player.queue[player.index]?.id == song.id
    ? player.index
    : player.queue.findIndex(s => s.id == song.id)

  if (nativeAudio) {
    prefetchToken++
    prefetched = null
    lastPrefetched = null
    activePrefetchKey = ''
    nativeAudio.setNext(null)
  }

  if (curIdx > -1) {
    for (let i = player.queue.length - 1; i > curIdx; i--) {
      const t = player.queue[i]
      const matchSong = t.id == song.id || normSongKey(t) == songKey
      const matchSinger = wholeSinger && !!singerLower && singersOf(t.singer).includes(singerLower)
      if (matchSong || matchSinger) player.queue.splice(i, 1)
    }
    player.queue.splice(curIdx, 1)
    shuffleHistory.length = 0
  }

  if (!player.queue.length) {
    stop()
    return
  }

  const nextIdx = curIdx > -1 ? curIdx : Math.max(0, player.index + 1)
  if (nextIdx < player.queue.length) {
    playIndex(nextIdx, true)
    if (player.radio && player.queue.length - nextIdx <= 3) void extendQueue()
    return
  }

  const canExtend = !player.suppressAutoContinue && (player.radio || (settings.autoContinueMode != 'off' && settings.playMode == 'order'))
  if (canExtend) {
    clearAudioSrc()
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

  if (settings.playMode == 'loop') playIndex(0, true)
  else stop()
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
const metaOf = (song: Song) => ({ title: song.name, artist: song.singer, album: song.albumName, artwork: song.img ?? '' })
const updateMediaSession = () => {
  if (nativeAudio) {
    if (player.song) nativeAudio.setMeta({ ...metaOf(player.song), artwork: player.cover || player.song.img || '', liked: isLoved(player.song), lyricOn: !!player.lyricWindow })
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
  watch(() => [player.queue.length, player.index, player.song?.id, player.radio, player.radioMode], saveQueue)
  setInterval(() => { if (player.playing) saveQueue() }, 15_000)

  // 播放中给当前歌曲点了喜欢：纳入本次会话正向种子
  watch(() => [player.song?.id, isLoved(player.song)] as const, ([id, loved], [prevId, prevLoved]) => {
    if (id && id == prevId && loved && !prevLoved && player.song) pushCompleted(player.song)
  })

  if ('mediaSession' in navigator) {
    navigator.mediaSession.setActionHandler('play', resume)
    navigator.mediaSession.setActionHandler('pause', pause)
    navigator.mediaSession.setActionHandler('nexttrack', () => void next())
    navigator.mediaSession.setActionHandler('previoustrack', prev)
  }
  on('player:command', (cmd: string) => {
    if (cmd == 'toggle') toggle()
    else if (cmd == 'play') resume()
    else if (cmd == 'pause') pause()
    else if (cmd == 'next') void next()
    else if (cmd == 'prev') prev()
    // 通知栏上的「喜欢」「桌面歌词」按钮
    else if (cmd == 'like') { if (player.song) toggleLove(player.song) } else if (cmd == 'lyric') toggleDesktopLyric()
  })
  player.lyricWindow = await api<boolean>('lyric.visible')
  on('lyric:visible', (v: boolean) => {
    player.lyricWindow = v
    if (v) pushDesktopLyric()
    if (nativeAudio) updateMediaSession()
  })
  // 在别处点了喜欢 / 取消喜欢：通知栏上的爱心跟着变
  if (nativeAudio) watch(() => isLoved(player.song), updateMediaSession)
  on('lyric:request', pushDesktopLyric)
  watch(() => settings.showTranslation, () => {
    pushDesktopLyric()
    if (isAndroid) sendLinesToNative()
  })
  updateMediaSession()
  syncState()
}
