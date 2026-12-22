// 新一代免登录推荐引擎：
// - 舒适模式（comfort）：100% 本地、零联网、离线可用，严格限定在「我喜欢」与未排除的歌单内
// - 推荐模式（recommend / daily）：80% 四路混合召回新歌 + 20% 遗忘曲库爱歌穿插
// - 探索模式（explore）：全维度正交反舒适圈发现（语种 × 曲风 × 年代 × 独立原创），严格排除曲库与已知歌手
import { load, save } from './store'
import { boardDetail, getSourceScores, searchSongLists, songListDetail, songLists } from './music'
import {
  BUCKET_MAP,
  EXPLORABLE_BUCKETS,
  cleanSingerName,
  cleanTitle,
  detectSongLanguage,
  isHardPlaylistNoiseTag,
  isNoiseTag,
  isNoisySong,
  isNoisyTitle,
  isSingleArtistDump,
  mainSinger,
  mapTxMetaToBuckets,
  matchBucketsFromTag,
  matchBucketsFromText,
  nameKey,
  singersOf,
  singersOverlap,
  type TaxonomyBucket,
} from './recTaxonomy'
import {
  artistTopSongs,
  fetchBucketCandidates,
  fetchWyPlaylistTracks,
  getAllHarvestedTxMeta,
  getHarvestedTxMeta,
  searchCoOccurrencePlaylists,
  similarSingers,
  sortSourcesByPreference,
  txSimilar,
  txSimilarById,
  wyHighQuality,
  wySimiPlaylists,
  wySimilar,
} from './recSources'

export type RecMode = 'comfort' | 'recommend' | 'explore'

export interface StreamOptions {
  seeds?: any[]
  excludeIds?: string[]
  count?: number
}

export interface StreamResult {
  mode: RecMode
  songs: any[]
  buckets?: string[]
  poolSize?: number
  emptyReason?: string
}

export interface RecordEvent {
  type: 'play' | 'done' | 'skip'
  from?: string
  partial?: boolean
  auto?: boolean
}

const DAY = 86400_000
const HOUR = 3600_000
/** 口味指纹的算法版本：改了算法就换，旧缓存自动作废重算 */
const TASTE_VER = 'v3_'

/** sp = 从搜索结果点开播放的次数；days = 在多少个不同日子里听过；lastSkip / skipStreak / quickSkips / partialSkips = 跳过负反馈；autoDone / manualPlays = 区分主动点播与挂机自然播完 */
export interface SongStat {
  s: any
  plays: number
  done: number
  skips: number
  last: number
  first: number
  sp?: number
  days?: number
  day?: string
  lastSkip?: number
  skipStreak?: number
  partialSkips?: number
  autoDone?: number
  manualPlays?: number
  quickSkips?: number
}

interface Stats {
  songs: Record<string, SongStat>
  recent: Array<{ id: string, t: number }>
}

export interface NegWeightEntry {
  w: number
  t: number
}

export interface RecMemory {
  shown: Record<string, number>
  explored: Record<string, number>
  dislikedBuckets?: Record<string, number>
  negBuckets?: Record<string, NegWeightEntry>
  negSingers?: Record<string, NegWeightEntry>
  negSeeds?: Record<string, NegWeightEntry>
  negPlaylists?: Record<string, NegWeightEntry>
  negNeighbors?: Record<string, NegWeightEntry>
}

export interface DislikeResult {
  ok: boolean
  token: string
  affectedBuckets: string[]
  seedKey?: string
  playlistId?: string
  singer?: string
}

const SONG_META_KEYS = ['_reason', '_playedAt', '_rec', '_revisit', '_bucketId', '_bucketIds', '_comfort', '_channel', '_seedKey', '_playlistId', '_pop'] as const
const stripSongMeta = (song: any) => {
  if (!song || typeof song != 'object' || !SONG_META_KEYS.some(k => k in song)) return song
  const rest = { ...song }
  for (const k of SONG_META_KEYS) delete rest[k]
  return rest
}

interface TasteFingerprint {
  updatedAt: number
  sig: string
  languageDist: Record<string, number>
  genreDist: Record<string, number>
  eraDist: Record<string, number>
  exposure: Record<string, number>
}

export const getStats = () => load<Stats>('stats', { songs: {}, recent: [] })

/**
 * 本机 + 同步来的其他设备的听歌记录合在一起（只读，用来算推荐和「最近播放」）。
 * 每台设备只写自己的那份，所以这里把次数相加、时间取最近的。
 */
export const mergedStats = (): Stats => {
  const own = getStats()
  const remote = load<Record<string, Record<string, SongStat>>>('statsRemote', {}) ?? {}
  const devices = Object.values(remote).filter(d => d && Object.keys(d).length)
  if (!devices.length) return own
  const songs: Record<string, SongStat> = {}
  for (const [id, st] of Object.entries(own.songs)) songs[id] = { ...st }
  for (const dev of devices) {
    for (const [id, st] of Object.entries(dev)) {
      if (!st?.s) continue
      const cur = songs[id]
      if (!cur) {
        songs[id] = { ...st }
        continue
      }
      cur.plays += st.plays ?? 0
      cur.done += st.done ?? 0
      cur.skips += st.skips ?? 0
      cur.sp = (cur.sp ?? 0) + (st.sp ?? 0) || undefined
      cur.days = (cur.days ?? 0) + (st.days ?? 0) || undefined
      cur.partialSkips = (cur.partialSkips ?? 0) + (st.partialSkips ?? 0) || undefined
      cur.autoDone = (cur.autoDone ?? 0) + (st.autoDone ?? 0) || undefined
      cur.manualPlays = (cur.manualPlays ?? 0) + (st.manualPlays ?? 0) || undefined
      cur.quickSkips = (cur.quickSkips ?? 0) + (st.quickSkips ?? 0) || undefined
      const lastSkip = Math.max(cur.lastSkip ?? 0, st.lastSkip ?? 0)
      if (lastSkip > 0) cur.lastSkip = lastSkip
      // 哪台设备最近一次操作更晚，skipStreak 就更能反映最新态度（否则取较大值防漏罚）
      const curActivity = Math.max(cur.last ?? 0, cur.lastSkip ?? 0)
      const stActivity = Math.max(st.last ?? 0, st.lastSkip ?? 0)
      if (stActivity > curActivity) {
        cur.skipStreak = st.skipStreak ?? 0
      } else if (stActivity === curActivity) {
        cur.skipStreak = Math.max(cur.skipStreak ?? 0, st.skipStreak ?? 0)
      }
      if ((st.last ?? 0) > cur.last) {
        cur.last = st.last
        cur.s = st.s
      }
      cur.first = Math.min(cur.first || Infinity, st.first || Infinity)
    }
  }
  const ownRecent = new Map(own.recent.map(r => [r.id, r.t]))
  const recent = Object.entries(songs)
    .map(([id, st]) => ({ id, t: Math.max(ownRecent.get(id) ?? 0, st.last ?? 0) }))
    .filter(r => r.t > 0 && (ownRecent.has(r.id) || songs[r.id].plays > 0))
    .sort((a, b) => b.t - a.t)
    .slice(0, 300)
  return { songs, recent }
}

const getDislikes = () => load<{ songs: Record<string, any>, singers: string[] }>('dislikes', { songs: {}, singers: [] })
const dislikedInfos = () => Object.values(getDislikes().songs ?? {}).filter(v => v && typeof v === 'object' && v.name) as any[]

// ---------- 曝光记忆、探索冷却 & 四层负向画像（落盘 recMemory，通过 Veya Sync 键 R 同步） ----------

const MAX_SHOWN = 250
const MAX_EXPLORED = 30
const SHOWN_TTL = 7 * DAY
const EXPLORED_COOLDOWN = 3 * DAY
const DISLIKED_BUCKET_COOLDOWN = 7 * DAY

const NEG_BUCKET_CAP = 40
const NEG_BUCKET_HALF_LIFE = 21 * DAY
const NEG_BUCKET_TTL = 60 * DAY

const NEG_SINGER_CAP = 100
const NEG_SINGER_HALF_LIFE = 30 * DAY
const NEG_SINGER_TTL = 90 * DAY

const NEG_SEED_CAP = 80
const NEG_SEED_HALF_LIFE = 14 * DAY
const NEG_SEED_TTL = 45 * DAY

const NEG_PLAYLIST_CAP = 80
const NEG_PLAYLIST_HALF_LIFE = 30 * DAY
const NEG_PLAYLIST_TTL = 60 * DAY

const NEG_NEIGHBOR_CAP = 400
const NEG_NEIGHBOR_HALF_LIFE = 21 * DAY
const NEG_NEIGHBOR_TTL = 45 * DAY

const emptyRecMemory = (): RecMemory => ({
  shown: {},
  explored: {},
  dislikedBuckets: {},
  negBuckets: {},
  negSingers: {},
  negSeeds: {},
  negPlaylists: {},
  negNeighbors: {},
})

const effectiveNegWeight = (
  map: Record<string, NegWeightEntry> | undefined,
  key: string,
  halfLifeMs: number,
  now = Date.now(),
): number => {
  if (!map || !key) return 0
  const e = map[key]
  if (!e || typeof e.w !== 'number' || !Number.isFinite(e.w) || e.w <= 0) return 0
  if (typeof e.t !== 'number' || !Number.isFinite(e.t)) return 0
  const age = Math.max(0, now - e.t)
  return e.w * Math.pow(0.5, age / halfLifeMs)
}

interface NegDeltaRecord {
  key: string
  prev: NegWeightEntry | undefined
  delta: number
  writtenT: number
  writtenW: number
}

const addNegWeight = (
  map: Record<string, NegWeightEntry>,
  key: string,
  delta: number,
  halfLifeMs: number,
  now: number,
  maxW = 8,
): NegDeltaRecord | null => {
  if (!key || !Number.isFinite(delta) || delta <= 0) return null
  const prevRaw = map[key] ? { ...map[key] } : undefined
  const prevEff = effectiveNegWeight(map, key, halfLifeMs, now)
  const nextW = Number(Math.min(maxW, prevEff + delta).toFixed(4))
  map[key] = { w: nextW, t: now }
  return { key, prev: prevRaw, delta, writtenT: now, writtenW: nextW }
}

const pruneRecMemory = (mem: RecMemory, now = Date.now()): RecMemory => {
  const cleanRecord = (rec: Record<string, number> | undefined, ttl: number, cap: number) => {
    const entries = Object.entries(rec ?? {})
      .filter(([k, t]) => k && typeof t === 'number' && Number.isFinite(t) && now - t < ttl)
      .sort((a, b) => b[1] - a[1])
      .slice(0, cap)
    return Object.fromEntries(entries)
  }
  const cleanWeighted = (
    rec: Record<string, NegWeightEntry> | undefined,
    ttl: number,
    halfLife: number,
    cap: number,
  ): Record<string, NegWeightEntry> => {
    const entries = Object.entries(rec ?? {})
      .filter(([k, v]) =>
        k && v && typeof v === 'object' &&
        typeof v.w === 'number' && Number.isFinite(v.w) && v.w > 0.01 &&
        typeof v.t === 'number' && Number.isFinite(v.t) && now - v.t < ttl,
      )
      .map(([k, v]) => {
        const eff = v.w * Math.pow(0.5, Math.max(0, now - v.t) / halfLife)
        return [k, { w: Number(v.w.toFixed(4)), t: v.t }, eff] as const
      })
      .filter(([, , eff]) => eff > 0.02)
      .sort((a, b) => b[2] - a[2] || b[1].t - a[1].t)
      .slice(0, cap)
      .map(([k, v]) => [k, v] as [string, NegWeightEntry])
    return Object.fromEntries(entries)
  }
  return {
    shown: cleanRecord(mem?.shown, SHOWN_TTL, MAX_SHOWN),
    explored: cleanRecord(mem?.explored, 7 * DAY, MAX_EXPLORED),
    dislikedBuckets: cleanRecord(mem?.dislikedBuckets, 14 * DAY, MAX_EXPLORED),
    negBuckets: cleanWeighted(mem?.negBuckets, NEG_BUCKET_TTL, NEG_BUCKET_HALF_LIFE, NEG_BUCKET_CAP),
    negSingers: cleanWeighted(mem?.negSingers, NEG_SINGER_TTL, NEG_SINGER_HALF_LIFE, NEG_SINGER_CAP),
    negSeeds: cleanWeighted(mem?.negSeeds, NEG_SEED_TTL, NEG_SEED_HALF_LIFE, NEG_SEED_CAP),
    negPlaylists: cleanWeighted(mem?.negPlaylists, NEG_PLAYLIST_TTL, NEG_PLAYLIST_HALF_LIFE, NEG_PLAYLIST_CAP),
    negNeighbors: cleanWeighted(mem?.negNeighbors, NEG_NEIGHBOR_TTL, NEG_NEIGHBOR_HALF_LIFE, NEG_NEIGHBOR_CAP),
  }
}

const getRecMemory = (): RecMemory => {
  const raw = load<RecMemory>('recMemory', emptyRecMemory())
  return pruneRecMemory(raw)
}

const saveRecMemory = (mem: RecMemory) => {
  save('recMemory', pruneRecMemory(mem))
}

/** 计算应受保护的核心口味桶（始终保护 genre_pop，以及主力语种/风格/年代占比 >= 0.10 的桶，避免点几次不喜欢导致核心口味整类连坐） */
export const getProtectedCoreBuckets = (
  langDist: Record<string, number> | undefined,
  genreDist: Record<string, number> | undefined,
  eraDist: Record<string, number> | undefined,
): Set<string> => {
  const protectedSet = new Set<string>(['genre_pop'])
  for (const dist of [langDist, genreDist, eraDist]) {
    if (!dist) continue
    for (const [id, share] of Object.entries(dist)) {
      if (id && typeof share === 'number' && Number.isFinite(share) && share >= 0.10) {
        protectedSet.add(id)
      }
    }
  }
  return protectedSet
}

/** 自动自愈已中毒的 recMemory：剔除 negBuckets 里的保护集桶并安全落盘 */
const healProtectedNegBuckets = (mem: RecMemory, protectedBuckets: Set<string>): boolean => {
  if (!mem.negBuckets) return false
  const toRemove: string[] = []
  for (const bid of protectedBuckets) {
    if (bid in mem.negBuckets) {
      delete mem.negBuckets[bid]
      toRemove.push(bid)
    }
  }
  if (!toRemove.length) return false
  // 重读磁盘最新 recMemory 后再删除并落盘，避免覆盖异步请求期间写入的 shown / dislike 记录
  const latest = getRecMemory()
  if (latest.negBuckets) {
    let diskChanged = false
    for (const bid of toRemove) {
      if (bid in latest.negBuckets) {
        delete latest.negBuckets[bid]
        diskChanged = true
      }
    }
    if (diskChanged) saveRecMemory(latest)
  }
  return true
}

/** 大歌单跨段深挖偏移（对齐 20，利于缓存命中；>100 首时 70% 概率跳过前 60 首去挖中后段） */
const pickPlaylistOffset = (trackCount: number, cap = 100): number => {
  if (!Number.isFinite(trackCount) || trackCount <= cap) return 0
  const effectiveTotal = Math.min(Math.floor(trackCount), 1000)
  const maxOffset = Math.max(0, effectiveTotal - cap)
  if (maxOffset < 20) return 0
  let minOffset = 0
  if (maxOffset >= 60 && Math.random() < 0.7) minOffset = 60
  const steps = Math.floor((maxOffset - minOffset) / 20)
  const picked = minOffset + Math.floor(Math.random() * (steps + 1)) * 20
  return Math.min(maxOffset, Math.max(0, picked))
}

/** 识别候选歌曲的真实语种（优先歌曲自身脚本/QQ曲目元数据，避免歌单标签遮蔽真实语种） */
const detectCandidateLanguage = (song: any, key: string, bucketIds: Set<string>): string | null => {
  const detected = detectSongLanguage(song)
  const meta = getHarvestedTxMeta(key)
  const txLang = meta ? mapTxMetaToBuckets(meta).find(id => BUCKET_MAP.get(id)?.dim === 'language') : undefined
  if (detected === 'lang_kr' || detected === 'lang_jp' || detected === 'lang_minor') return detected
  if (txLang) return txLang
  if (detected) return detected
  for (const id of bucketIds) {
    if (BUCKET_MAP.get(id)?.dim === 'language') return id
  }
  return null
}

const pickTopBucketIds = (raw: Iterable<string>, limit = 4): string[] => {
  const uniq = new Set<string>()
  for (const id of raw) {
    if (id && BUCKET_MAP.has(id)) uniq.add(id)
  }
  const rank = (id: string) => {
    if (id === 'genre_pop') return 3
    if (id === 'lang_zh') return 2
    const dim = BUCKET_MAP.get(id)?.dim
    if (dim === 'genre') return 0
    if (dim === 'era') return 1
    return 1.5
  }
  return [...uniq].sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : 1)).slice(0, limit)
}

const recordImpressions = (songs: any[]) => {
  if (!songs.length) return
  const mem = getRecMemory()
  const now = Date.now()
  let changed = false
  for (const s of songs) {
    if (!s || s._revisit) continue
    const k = nameKey(s)
    if (!k || k.startsWith('|')) continue
    mem.shown[k] = now
    changed = true
  }
  if (changed) saveRecMemory(mem)
}

const recordExploredBuckets = (bucketIds: string[]) => {
  if (!bucketIds.length) return
  const mem = getRecMemory()
  const now = Date.now()
  for (const id of bucketIds) mem.explored[id] = now
  saveRecMemory(mem)
}

/**
 * 推荐来的歌被切掉：对「把它推出来的」种子歌、歌单和歌手轻度降权（力度约为点「不喜欢」的三分之一，过几周自动淡化）。
 * 以前切歌只影响这一首，同一张歪掉的歌单会接着推。
 */
const noteRecSkip = (song: any, partial: boolean, now: number) => {
  if (!song?._rec || song._revisit || song._comfort) return
  const k = partial ? 0.6 : 1
  const mem = getRecMemory()
  if (typeof song._seedKey === 'string') addNegWeight(mem.negSeeds ??= {}, song._seedKey, 0.35 * k, NEG_SEED_HALF_LIFE, now, 2)
  if (typeof song._playlistId === 'string') addNegWeight(mem.negPlaylists ??= {}, song._playlistId, 0.6 * k, NEG_PLAYLIST_HALF_LIFE, now, 3)
  addNegWeight(mem.negSingers ??= {}, cleanSingerName(mainSinger(song)), 0.35 * k, NEG_SINGER_HALF_LIFE, now, 2)
  saveRecMemory(mem)
}

// ---------- 记录听歌行为（兼容旧签名 record(song, type, from) 与新签名 record(song, { type, from, partial, auto })） ----------

export const record = (song: any, evOrType: 'play' | 'done' | 'skip' | RecordEvent, legacyFrom?: string) => {
  if (!song?.id) return
  const type = typeof evOrType === 'string' ? evOrType : evOrType?.type
  const from = typeof evOrType === 'string' ? legacyFrom : evOrType?.from
  const partial = typeof evOrType === 'object' && evOrType ? !!evOrType.partial : false
  const auto = typeof evOrType === 'object' && evOrType ? !!evOrType.auto : false
  if (type !== 'play' && type !== 'done' && type !== 'skip') return

  const stats = getStats()
  const now = Date.now()
  // 必须在修改 stats.songs[song.id] 之前触发冷回填，否则首次播放会被 loadPlayDays() 计一次、bumpPlayDay() 再计一次
  const pendingPlayDays = type === 'play' ? loadPlayDays() : null
  const cleanSong = stripSongMeta(song)
  const st = stats.songs[song.id] ??= { s: cleanSong, plays: 0, done: 0, skips: 0, last: 0, first: now }
  st.s = cleanSong

  if (type === 'play') {
    st.last = now
    st.plays++
    if (from !== 'radio') st.manualPlays = (st.manualPlays ?? 0) + 1
    if (from === 'search') st.sp = (st.sp ?? 0) + 1
    const day = new Date(now).toDateString()
    if (st.day !== day) {
      st.day = day
      st.days = (st.days ?? 0) + 1
    }
    stats.recent = stats.recent.filter(r => r.id !== song.id)
    stats.recent.unshift({ id: song.id, t: now })
    if (stats.recent.length > 300) stats.recent.length = 300
    bumpPlayDay(now, pendingPlayDays!)
  } else if (type === 'done') {
    st.last = now
    st.done++
    if (auto || from === 'radio') st.autoDone = (st.autoDone ?? 0) + 1
    st.skipStreak = 0
  } else if (type === 'skip') {
    // 关键修复：跳过绝不覆盖 st.last，防止把跳过歌顶到「最近播放」顶部并刷新衰减
    st.skips++
    st.lastSkip = now
    st.skipStreak = (st.skipStreak ?? 0) + 1
    if (partial) st.partialSkips = (st.partialSkips ?? 0) + 1
    else st.quickSkips = (st.quickSkips ?? 0) + 1
    noteRecSkip(song, partial, now)
  }

  const ids = Object.keys(stats.songs)
  if (ids.length > 6000) {
    ids.sort((a, b) => Math.max(stats.songs[a].last, stats.songs[a].lastSkip ?? 0) - Math.max(stats.songs[b].last, stats.songs[b].lastSkip ?? 0))
    const keep = new Set(stats.recent.map(r => r.id))
    for (const id of ids.slice(0, 1000)) if (!keep.has(id)) delete stats.songs[id]
  }
  save('stats', stats)
}

// ---------- 听歌趋势：每天听了多少首（本机记录，不参与同步） ----------
interface PlayDays { days: Record<string, number>, since: string }
const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/
const isValidTs = (t: any): t is number => typeof t === 'number' && Number.isFinite(t) && t > 946684800_000 && t < 4102444800_000
const dayKey = (t: number) => {
  const d = new Date(t)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
/** 第一次用到时从每首歌「第一次 / 最近一次」播放的日子粗略补出以前的趋势（以前没有按天记录） */
const loadPlayDays = (): PlayDays => {
  const saved = load<PlayDays | null>('playDays', null)
  if (saved && saved.days && typeof saved.days == 'object' && typeof saved.since == 'string') return saved
  const days: Record<string, number> = {}
  for (const st of Object.values(getStats().songs)) {
    if (!st || !(st.plays > 0)) continue
    const fk = isValidTs(st.first) ? dayKey(st.first) : ''
    const lk = isValidTs(st.last) ? dayKey(st.last) : ''
    if (fk) days[fk] = (days[fk] ?? 0) + 1
    if (lk && lk != fk) days[lk] = (days[lk] ?? 0) + 1
  }
  if (!Object.keys(days).length) return { days, since: '' }
  const pd = { days, since: dayKey(Date.now()) }
  save('playDays', pd)
  return pd
}
const bumpPlayDay = (now: number, existing?: PlayDays) => {
  if (!isValidTs(now)) return
  const pd = existing ?? loadPlayDays()
  const k = dayKey(now)
  pd.days[k] = (pd.days[k] ?? 0) + 1
  for (const key of Object.keys(pd.days)) if (!DAY_KEY_RE.test(key)) delete pd.days[key]
  const keys = Object.keys(pd.days)
  if (keys.length > 400) for (const old of keys.sort().slice(0, keys.length - 400)) delete pd.days[old]
  save('playDays', pd)
}
/** 最近 n 天每天的播放次数（从早到晚）；estimatedBefore 之前的日子是估算出来的 */
export const playTrend = (n = 60) => {
  const pd = loadPlayDays()
  const rawN = Math.floor(Number(n))
  const count = Math.max(7, Math.min(370, Number.isFinite(rawN) ? rawN : 60))
  const out: Array<{ date: string, plays: number }> = []
  const today = new Date()
  today.setHours(12, 0, 0, 0)
  for (let i = count - 1; i >= 0; i--) {
    const k = dayKey(today.getTime() - i * 86400_000)
    out.push({ date: k, plays: pd.days[k] ?? 0 })
  }
  const hasEstimated = !!pd.since && out.some(d => d.date < pd.since && d.plays > 0)
  return { days: out, estimatedBefore: hasEstimated ? pd.since : '' }
}

export const recentSongs = () => {
  const stats = mergedStats()
  return stats.recent.map(r => stats.songs[r.id] && { ...stripSongMeta(stats.songs[r.id].s), _playedAt: r.t }).filter(Boolean)
}

/** 每首歌听了几次、最近一次什么时候（所有设备合计）：我的歌单按「听得最多 / 最近听过」排序用 */
export const songCounts = () => {
  const out: Record<string, { p: number, l: number }> = {}
  for (const [id, s] of Object.entries(mergedStats().songs)) if (s?.plays || s?.last) out[id] = { p: s.plays ?? 0, l: s.last ?? 0 }
  return out
}

let tasteMemCache: TasteFingerprint | null = null

export const clearStats = () => {
  save('stats', { songs: {}, recent: [] }, true)
  save('playDays', { days: {}, since: '' }, true)
  save('statsRemote', {}, true)
  save('daily', null, true)
  save('recMemory', emptyRecMemory(), true)
  save('recTaste', null, true)
  save('recIds', { tx: {}, wy: {} }, true)
  save('recReserve', [], true)
  tasteMemCache = null
  dislikeUndoHistory.clear()
}

// ---------- 画像与统一过滤集合 ----------

interface ScoredEntry {
  key: string
  song: any
  w: number
  baseLib: number
  playScore: number
  skipPenalty: number
  searched: boolean
  inLove: boolean
  inCustom: boolean
  inCollected: boolean
  inExcludedRec: boolean
  excludedFromRecommend: boolean
  qualifiedHistory: boolean
  inComfort: boolean
  primaryListName: string
  listCount: number
  downloaded: boolean
  plays: number
  done: number
  autoDone: number
  manualPlays: number
  skips: number
  quickSkips: number
  partialSkips: number
  sp: number
  days: number
  last: number
  lastSkip: number
  skipStreak: number
  ids: Set<string>
}

interface UserProfile {
  entries: ScoredEntry[]
  byKey: Map<string, ScoredEntry>
  seeds: ScoredEntry[]
  lovePool: ScoredEntry[]
  heardListPool: ScoredEntry[]
  unheardListPool: ScoredEntry[]
  listPool: ScoredEntry[]
  historyPool: ScoredEntry[]
  comfortPool: ScoredEntry[]
  artists: Map<string, number>
  topArtists: Array<[string, number]>
  libraryIds: Set<string>
  libraryKeys: Set<string>
  libraryTitleSingers: Map<string, Set<string>>
  /** 收藏 / 听过 / 切过 / 不喜欢的歌：歌名 → 歌手。同一首歌各平台的歌手顺序可能不同，只比第一位歌手会漏 */
  seenTitleSingers: Map<string, string[]>
  recLibraryCount: number
  knownSongKeys: Set<string>
  knownArtists: Set<string>
  dislikedIds: Set<string>
  dislikedKeys: Set<string>
  dislikedSingers: Set<string>
  removedIds: Set<string>
  removedKeys: Set<string>
  allowLive: boolean
  allowInstrumental: boolean
  sourceScores: Record<string, number>
  preferredSources: string[]
  totalListsSongCount: number
}

const isUserDownloaded = () => {
  const tasks = load<any[]>('downloads', []) ?? []
  const ids = new Set<string>()
  const keys = new Set<string>()
  for (const t of tasks) {
    if (t?.status === 'done' && t.song?.id) {
      ids.add(t.song.id)
      const k = nameKey(t.song)
      if (k && !k.startsWith('|')) keys.add(k)
    }
  }
  return { ids, keys }
}

export const buildProfile = (): UserProfile => {
  const stats = mergedStats()
  const lists = load<any[]>('lists', []) ?? []
  const dislikes = getDislikes()
  const downloaded = isUserDownloaded()
  const sourceScores = getSourceScores()
  const preferredSources = sortSourcesByPreference(sourceScores)
  const now = Date.now()

  // 1. 构建屏蔽集：dislikes（ID + nameKey + 全部歌手）与所有歌单的 removed
  const dislikedIds = new Set<string>(Object.keys(dislikes.songs ?? {}))
  const dislikedKeys = new Set<string>()
  for (const info of dislikedInfos()) {
    const k = nameKey(info)
    if (k && !k.startsWith('|')) dislikedKeys.add(k)
  }
  const dislikedSingers = new Set<string>((dislikes.singers ?? []).map(cleanSingerName).filter(Boolean))

  const removedIds = new Set<string>()
  const removedKeys = new Set<string>()
  for (const l of lists) {
    for (const rid of l?.removed ?? []) {
      if (!rid) continue
      removedIds.add(String(rid))
      const st = stats.songs[String(rid)]
      if (st?.s) {
        const k = nameKey(st.s)
        if (k && !k.startsWith('|')) removedKeys.add(k)
      }
    }
  }

  const isDislikedSong = (song: any, key: string): boolean => {
    if (!song?.id) return true
    if (dislikedIds.has(song.id) || (key && dislikedKeys.has(key))) return true
    if (singersOf(song.singer).some(n => dislikedSingers.has(cleanSingerName(n)))) return true
    return false
  }
  const isRemovedSong = (song: any, key: string): boolean =>
    removedIds.has(song.id) || (!!key && removedKeys.has(key))

  const pickBetterCopy = (cur: any, next: any, nextDownloaded: boolean, curDownloaded: boolean) => {
    if (!cur) return next
    if (nextDownloaded && !curDownloaded) return next
    if (curDownloaded && !nextDownloaded) return cur
    const scCur = sourceScores[cur.source] ?? 0.45
    const scNext = sourceScores[next.source] ?? 0.45
    if (scNext > scCur + 0.08) return next
    return cur
  }

  // 2. 跨平台按 nameKey 归并曲库与播放统计
  const byKey = new Map<string, ScoredEntry>()
  const libraryIds = new Set<string>()
  const libraryKeys = new Set<string>()
  const libraryTitleSingers = new Map<string, Set<string>>()
  const knownSongKeys = new Set<string>()
  const knownArtists = new Set<string>()
  let totalListsSongCount = 0

  const ensureEntry = (song: any): ScoredEntry | null => {
    if (!song?.id || !song.name) return null
    const k = nameKey(song)
    const key = k && !k.startsWith('|') ? k : `id:${song.id}`
    let entry = byKey.get(key)
    const dl = downloaded.ids.has(song.id) || downloaded.keys.has(key)
    if (!entry) {
      entry = {
        key,
        song,
        w: 0,
        baseLib: 0,
        playScore: 0,
        skipPenalty: 0,
        searched: false,
        inLove: false,
        inCustom: false,
        inCollected: false,
        inExcludedRec: false,
        excludedFromRecommend: false,
        qualifiedHistory: false,
        inComfort: false,
        primaryListName: '',
        listCount: 0,
        downloaded: dl,
        plays: 0,
        done: 0,
        autoDone: 0,
        manualPlays: 0,
        skips: 0,
        quickSkips: 0,
        partialSkips: 0,
        sp: 0,
        days: 0,
        last: 0,
        lastSkip: 0,
        skipStreak: 0,
        ids: new Set([song.id]),
      }
      byKey.set(key, entry)
    } else {
      entry.ids.add(song.id)
      entry.song = pickBetterCopy(entry.song, song, dl, entry.downloaded)
      if (dl) entry.downloaded = true
    }
    return entry
  }

  // 聚合播放统计（按 nameKey 合并不同平台的同一首歌）
  for (const [id, st] of Object.entries(stats.songs)) {
    if (!st?.s) continue
    const entry = ensureEntry(stripSongMeta(st.s))
    if (!entry) continue
    entry.ids.add(id)
    entry.plays += st.plays ?? 0
    entry.done += st.done ?? 0
    entry.autoDone += st.autoDone ?? 0
    entry.manualPlays += st.manualPlays ?? 0
    entry.skips += st.skips ?? 0
    entry.quickSkips += st.quickSkips ?? 0
    entry.partialSkips += st.partialSkips ?? 0
    entry.sp += st.sp ?? 0
    entry.days += st.days ?? 0
    if ((st.last ?? 0) > entry.last) entry.last = st.last
    if ((st.lastSkip ?? 0) > entry.lastSkip) entry.lastSkip = st.lastSkip
    if ((st.skipStreak ?? 0) > entry.skipStreak) entry.skipStreak = st.skipStreak ?? 0

    if (st.plays > 0 || st.done > 0 || st.skips > 0) {
      knownSongKeys.add(entry.key)
      for (const a of singersOf(st.s.singer)) {
        const ca = cleanSingerName(a)
        if (ca) knownArtists.add(ca)
      }
    }
  }

  // 聚合「我喜欢」+ 自建/收藏歌单
  for (const l of lists) {
    if (!l || !Array.isArray(l.songs)) continue
    const isLove = l.id === 'love'
    const isCollected = !isLove && !!(l.source || l.sourceListId)
    const isCustom = !isLove && !isCollected
    const allowComfort = isLove || l.excludeComfort !== true
    const excludeRec = !isLove && l.excludeRecommend === true
    const listRemoved = new Set<string>((l.removed ?? []).map(String))
    const seenInList = new Set<string>()
    for (const song of l.songs) {
      if (!song?.id || listRemoved.has(String(song.id))) continue
      totalListsSongCount++
      libraryIds.add(song.id)
      const entry = ensureEntry(song)
      if (!entry) continue
      libraryKeys.add(entry.key)
      knownSongKeys.add(entry.key)
      const ct = cleanTitle(song.name)
      if (ct.length >= 2 && song.singer) {
        let sset = libraryTitleSingers.get(ct)
        if (!sset) libraryTitleSingers.set(ct, sset = new Set())
        sset.add(String(song.singer))
      }
      for (const a of singersOf(song.singer)) {
        const ca = cleanSingerName(a)
        if (ca) knownArtists.add(ca)
      }
      if (seenInList.has(entry.key)) continue
      seenInList.add(entry.key)
      if (excludeRec) {
        entry.inExcludedRec = true
      } else {
        entry.listCount++
        if (isLove) entry.inLove = true
        else if (isCustom) entry.inCustom = true
        else if (isCollected) entry.inCollected = true
      }
      if (allowComfort) {
        entry.inComfort = true
        if (!entry.primaryListName && !isLove && l.name) entry.primaryListName = String(l.name)
      }
    }
  }

  for (const info of dislikedInfos()) {
    const k = nameKey(info)
    if (k && !k.startsWith('|')) knownSongKeys.add(k)
    for (const a of singersOf(info.singer)) {
      const ca = cleanSingerName(a)
      if (ca) knownArtists.add(ca)
    }
  }
  for (const s of dislikedSingers) knownArtists.add(s)

  // 3. 计算最终分（分层曲库权重 + 陌生歌防漂移铁律 + 跳过惩罚）
  let liveCount = 0
  let instCount = 0
  let libTotal = 0
  let recLibraryCount = 0

  const artists = new Map<string, number>()
  const entries: ScoredEntry[] = []

  for (const e of byKey.values()) {
    const inRecList = e.inLove || e.inCustom || e.inCollected
    const inAnyList = inRecList || e.inExcludedRec
    e.excludedFromRecommend = e.inExcludedRec && !inRecList
    // dislikes 全局生效；list.removed 仅在歌曲不属于任何当前歌单时生效（避免从导入歌单删歌误伤「我喜欢」）
    const banned = isDislikedSong(e.song, e.key) || (!inAnyList && isRemovedSong(e.song, e.key))
    const sp = e.sp
    const days = e.days || 1

    if (inRecList) {
      libTotal++
      recLibraryCount++
      if (isNoisyTitle(e.song.name, { allowLive: false, allowInstrumental: true }) && !isNoisyTitle(e.song.name, { allowLive: true, allowInstrumental: true })) liveCount++
      if (isNoisyTitle(e.song.name, { allowLive: true, allowInstrumental: false }) && !isNoisyTitle(e.song.name, { allowLive: true, allowInstrumental: true })) instCount++
    }

    // 对数缩放播放分（半衰期 30 天；被动挂机完播权重远低于主动点播）
    const ageDays = e.last > 0 ? Math.max(0, (now - e.last) / DAY) : 365
    const decay = 0.25 + 0.75 * Math.pow(0.5, ageDays / 30)
    const manualDone = Math.max(0, e.done - e.autoDone)
    let playScore = Math.log1p(manualDone * 1.2 + e.autoDone * 0.45 + e.plays * 0.2 + e.manualPlays * 0.15) * decay

    // 主动搜索听歌信号：只搜一次没听完且未收藏当好奇点击；听完/收藏给明确加分
    if (sp > 0) {
      if (!e.done && !inRecList) {
        playScore = 0
      } else if (inRecList || e.done > e.skips) {
        e.searched = inRecList || e.done >= 2 || days >= 2
        playScore += e.searched ? 1.1 : 0.35
      }
    }

    // 曲库权重分层（严格保证任何用户手动收藏/喜欢的歌曲权重 > 挂机播完的陌生歌）
    let baseLib = 0
    if (e.inLove) baseLib += 3.4
    else if (e.inCustom) baseLib += 2.4
    else if (e.inCollected) baseLib += e.done > 0 ? 1.8 : 0.95
    else if (e.inExcludedRec) baseLib += 1.5
    if (e.listCount > 1) baseLib += Math.min(1.2, (e.listCount - 1) * 0.4)
    if (e.downloaded) baseLib += 0.5

    // 跳过惩罚扣在曲库加分之后：15s 内秒切惩罚更重，半途切温和惩罚
    const partialCount = e.partialSkips
    const quickCount = Math.max(e.quickSkips, e.skips - partialCount)
    let skipPenalty = quickCount * 1.15 + partialCount * 0.45 + e.skipStreak * 0.6
    if (e.lastSkip > 0 && now - e.lastSkip < 48 * HOUR) skipPenalty += 1.5

    // 陌生歌防漂移铁律（兼容 0.1.20 前缺少 autoDone 的旧挂机统计）
    const isStranger = !inAnyList && !e.downloaded
    const isPassiveOnlyStranger = isStranger && e.manualPlays === 0 && sp === 0
    const qualifiedHistory = isPassiveOnlyStranger
      ? (days >= 3 && e.done >= 3)
      : (
          (days >= 2 && e.done >= 2) ||
          (e.manualPlays >= 1 && e.done >= 2) ||
          (sp > 0 && e.done >= 1)
        )
    e.qualifiedHistory = qualifiedHistory
    const passiveOnceStranger =
      isStranger && e.done <= 1 && (e.autoDone >= 1 || e.manualPlays === 0) && days < 2 && !(sp > 0 && e.done >= 1)

    e.playScore = playScore
    e.baseLib = baseLib
    e.skipPenalty = skipPenalty
    e.w = playScore + baseLib - skipPenalty

    if (passiveOnceStranger || (isStranger && !qualifiedHistory)) {
      if (e.w > 0.2) e.w = 0.2
    } else if (isPassiveOnlyStranger && qualifiedHistory) {
      // 纯挂机/旧版无主动点播记录的陌生歌一律封顶在 0.85，严格低于未听收藏歌 0.95
      if (e.w > 0.85) e.w = 0.85
    }

    if (banned) continue

    // 更新歌手亲和度（跳过「不参与推荐」歌单的独占歌，以及未达标的陌生歌正向加分）
    if (!e.excludedFromRecommend && !(isStranger && !qualifiedHistory && e.w > 0)) {
      for (const singer of singersOf(e.song.singer)) {
        const delta = e.w >= 0 ? e.w : Math.max(-2.0, e.w * 0.5)
        artists.set(singer, (artists.get(singer) ?? 0) + delta)
      }
    }

    entries.push(e)
  }

  // 点过「不喜欢」的歌：对其全部参与歌手扣分
  for (const s of dislikedInfos()) {
    for (const singer of singersOf(s.singer)) {
      artists.set(singer, (artists.get(singer) ?? 0) - 1.5)
    }
  }
  for (const [name] of [...artists.entries()]) {
    if (dislikedSingers.has(cleanSingerName(name))) artists.delete(name)
  }

  const allSeedCandidates = entries
    .filter(e =>
      !e.excludedFromRecommend &&
      e.w > 0.35 &&
      e.skipStreak === 0 &&
      (e.lastSkip === 0 || now - e.lastSkip > 24 * HOUR) &&
      (e.inLove || e.inCustom || e.inCollected || e.downloaded || e.qualifiedHistory),
    )
    .sort((a, b) => b.w - a.w)

  const lovePool = allSeedCandidates.filter(e => e.inLove)
  const heardListPool = allSeedCandidates.filter(e => !e.inLove && (e.inCustom || e.inCollected) && (e.done > 0 || e.plays > 0))
  const unheardListPool = allSeedCandidates.filter(e => !e.inLove && (e.inCustom || e.inCollected) && e.done === 0 && e.plays === 0)
  const listPool = allSeedCandidates.filter(e => !e.inLove && (e.inCustom || e.inCollected))
  const historyPool = allSeedCandidates.filter(e => !e.inLove && !e.inCustom && !e.inCollected && (e.downloaded ? e.done >= 1 : e.qualifiedHistory))
  const verifiedSeeds = allSeedCandidates.filter(e => e.inLove || e.done > 0 || e.plays > 0 || e.downloaded || e.qualifiedHistory)
  const seeds = (lovePool.length + heardListPool.length + historyPool.length) >= 6 ? verifiedSeeds : allSeedCandidates
  const comfortPool = entries.filter(e => e.inComfort)

  const topArtists = [...artists.entries()].filter(([, w]) => w > 0.3).sort((a, b) => b[1] - a[1])

  const seenTitleSingers = new Map<string, string[]>()
  const markSeen = (song: any) => {
    const ct = cleanTitle(song?.name)
    if (!ct || !song.singer) return
    const arr = seenTitleSingers.get(ct)
    if (arr) arr.push(String(song.singer))
    else seenTitleSingers.set(ct, [String(song.singer)])
  }
  for (const e of byKey.values()) {
    if (libraryKeys.has(e.key) || e.plays >= 2 || e.done >= 1 || e.skips >= 1) markSeen(e.song)
  }
  for (const info of dislikedInfos()) markSeen(info)

  return {
    entries,
    byKey,
    seeds,
    lovePool,
    heardListPool,
    unheardListPool,
    listPool,
    historyPool,
    comfortPool,
    artists,
    topArtists,
    libraryIds,
    libraryKeys,
    libraryTitleSingers,
    seenTitleSingers,
    recLibraryCount,
    knownSongKeys,
    knownArtists,
    dislikedIds,
    dislikedKeys,
    dislikedSingers,
    removedIds,
    removedKeys,
    allowLive: libTotal >= 10 && liveCount / libTotal > 0.25,
    allowInstrumental: libTotal >= 10 && instCount / libTotal > 0.25,
    sourceScores,
    preferredSources,
    totalListsSongCount,
  }
}

const alreadySeen = (profile: UserProfile, song: any): boolean =>
  !!profile.seenTitleSingers.get(cleanTitle(song?.name))?.some(s => singersOverlap(s, song.singer))

// ---------- 辅助：并发控制 & 分层抽样（彻底打破前 50 首悬崖） ----------

const mapLimit = async<T, R>(items: T[], limit: number, fn: (item: T, idx: number) => Promise<R>): Promise<R[]> => {
  const out: R[] = new Array(items.length)
  let i = 0
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async() => {
    while (i < items.length) {
      const idx = i++
      out[idx] = await fn(items[idx], idx)
    }
  }))
  return out
}

/** 平时很少听的语种（占比不到 10%）每批最多占几个种子，免得抽到一首外语歌就带出一串 */
interface MinorLangQuota { left: number, is: (song: any) => boolean }

const weightedPickUniqueArtist = (
  pool: ScoredEntry[],
  count: number,
  usedKeys: Set<string>,
  usedArtists: Set<string>,
  recMem?: RecMemory,
  now = Date.now(),
  minor?: MinorLangQuota,
): ScoredEntry[] => {
  const avail = pool.filter(e => !usedKeys.has(e.key) && !usedArtists.has(cleanSingerName(mainSinger(e.song))))
  const picked: ScoredEntry[] = []
  while (avail.length && picked.length < count) {
    // 亚线性权重 + 负向种子降权（Math.pow(0.55, effNegSeedW)）
    const weights = avail.map(e => {
      const effNeg = effectiveNegWeight(recMem?.negSeeds, e.key, NEG_SEED_HALF_LIFE, now)
      const negMult = effNeg > 0 ? Math.pow(0.55, effNeg) : 1
      return Math.max(0.01, Math.pow(Math.max(0.1, e.w), 0.7) * negMult)
    })
    const total = weights.reduce((a, b) => a + b, 0)
    let r = Math.random() * total
    let idx = 0
    for (; idx < avail.length - 1; idx++) {
      r -= weights[idx]
      if (r <= 0) break
    }
    const chosen = avail.splice(idx, 1)[0]
    if (minor?.is(chosen.song)) {
      if (minor.left <= 0) continue
      minor.left--
    }
    const artist = cleanSingerName(mainSinger(chosen.song))
    usedKeys.add(chosen.key)
    if (artist) {
      usedArtists.add(artist)
      for (let i = avail.length - 1; i >= 0; i--) {
        if (cleanSingerName(mainSinger(avail[i].song)) === artist) avail.splice(i, 1)
      }
    }
    picked.push(chosen)
  }
  return picked
}

const allocateQuotas = (total: number, ratios: number[]): number[] => {
  if (total <= 0) return ratios.map(() => 0)
  const exact = ratios.map(r => total * r)
  const floors = exact.map(Math.floor)
  let rem = total - floors.reduce((a, b) => a + b, 0)
  const order = exact.map((v, i) => ({ i, frac: v - floors[i] })).sort((a, b) => b.frac - a.frac || a.i - b.i)
  for (let k = 0; k < rem && k < order.length; k++) floors[order[k].i]++
  return floors
}

/** 分层抽样：65% 我喜欢 + 25% 听过的自建/收藏歌单 + 10% 达标历史（纯冷启动时才启用未听歌单），每歌手最多 1 首 */
const sampleStratifiedSeeds = (
  profile: UserProfile,
  totalCount: number,
  explicitSeeds?: any[],
  recMem?: RecMemory,
  langDist?: Record<string, number>,
): Array<{ song: any, w: number, searched?: boolean, explicit?: boolean }> => {
  const out: Array<{ song: any, w: number, searched?: boolean, explicit?: boolean }> = []
  const usedKeys = new Set<string>()
  const usedArtists = new Set<string>()
  const now = Date.now()

  // 1. 优先纳入有效显式种子（自动剔除拉黑、已删、刚跳过的歌）
  const baseExplicit = (explicitSeeds ?? []).filter(s => {
    if (!s?.id || !s.name) return false
    const k = nameKey(s)
    if (profile.dislikedIds.has(s.id) || profile.dislikedKeys.has(k)) return false
    const inLib = profile.libraryIds.has(s.id) || profile.libraryKeys.has(k)
    if (!inLib && (profile.removedIds.has(s.id) || profile.removedKeys.has(k))) return false
    if (singersOf(s.singer).some(n => profile.dislikedSingers.has(cleanSingerName(n)))) return false
    const entry = profile.byKey.get(k)
    // 单曲电台是用户点名要的，哪怕刚切过这首也照样以它为准
    if (explicitSeeds!.length > 1 && entry && (entry.skipStreak > 0 || (entry.lastSkip > 0 && now - entry.lastSkip < 24 * HOUR))) return false
    return true
  })

  // 单曲相似电台：显式传入恰好 1 首且有效，仍强锚定该曲
  const isSingleRadio = (explicitSeeds?.length ?? 0) === 1 && baseExplicit.length === 1

  // 普通随心听兜底：不在曲库且不满足“真喜欢”（done < 2 && manualPlays === 0）直接丢弃，且最多占 2 个名额
  const cleanExplicit = isSingleRadio
    ? baseExplicit
    : baseExplicit.filter(s => {
        const k = nameKey(s)
        const inLib = profile.libraryIds.has(s.id) || profile.libraryKeys.has(k)
        const entry = profile.byKey.get(k)
        if (entry?.excludedFromRecommend) return false
        if (!inLib && (!entry || (entry.done < 2 && entry.manualPlays === 0))) return false
        const effNeg = effectiveNegWeight(recMem?.negSeeds, k, NEG_SEED_HALF_LIFE, now)
        if (effNeg >= 1.0) return false
        return true
      })

  const maxExplicit = isSingleRadio ? 1 : Math.min(2, cleanExplicit.length)
  for (const s of cleanExplicit.slice(-maxExplicit)) {
    const k = nameKey(s)
    if (usedKeys.has(k)) continue
    usedKeys.add(k)
    const artist = cleanSingerName(mainSinger(s))
    if (artist) usedArtists.add(artist)
    const entry = profile.byKey.get(k)
    const effNeg = isSingleRadio ? 0 : effectiveNegWeight(recMem?.negSeeds, k, NEG_SEED_HALF_LIFE, now)
    const negMult = effNeg > 0 ? Math.pow(0.55, effNeg) : 1
    out.push({ song: s, w: Math.max(3.5, (entry?.w ?? 2.5) * 1.35) * negMult, searched: entry?.searched, explicit: true })
  }

  // 单曲电台（只给 1 首显式种子）：补 2~3 首同语种的画像种子垫底（权重压得很低，那首歌自己的候选不够时才轮到）
  const targetTotal = isSingleRadio ? Math.min(totalCount, 4) : totalCount
  const remain = Math.max(0, targetTotal - out.length)
  if (!remain) return out

  const [loveTarget, heardTarget, histTarget] = allocateQuotas(remain, [0.65, 0.25, 0.10])
  const anchorLang = isSingleRadio ? detectSongLanguage(baseExplicit[0]) : null
  const minor: MinorLangQuota | undefined = anchorLang ? { left: 0, is: song => detectSongLanguage(song) !== anchorLang } : langDist && Object.keys(langDist).length
    ? {
        left: Math.max(1, Math.round(remain / 8)),
        is: song => {
          const lang = detectSongLanguage(song)
          return !!lang && (langDist[lang] ?? 0) < 0.1
        },
      }
    : undefined

  const pLove = weightedPickUniqueArtist(profile.lovePool, loveTarget, usedKeys, usedArtists, recMem, now, minor)
  const pHeard = weightedPickUniqueArtist(profile.heardListPool, heardTarget, usedKeys, usedArtists, recMem, now, minor)
  const pHist = weightedPickUniqueArtist(profile.historyPool, histTarget, usedKeys, usedArtists, recMem, now, minor)
  const picked = [...pLove, ...pHeard, ...pHist]

  // 若某一层不足，优先从「我喜欢/听过/已下载/达标历史」高置信种子补齐，绝不把未听大歌单抽作种子
  const verifiedSeedCount = profile.lovePool.length + profile.heardListPool.length + profile.historyPool.length
  if (picked.length < remain) {
    const verifiedSeeds = profile.seeds.filter(
      e => e.inLove || e.done > 0 || e.plays > 0 || e.downloaded || e.qualifiedHistory,
    )
    picked.push(...weightedPickUniqueArtist(verifiedSeeds, remain - picked.length, usedKeys, usedArtists, recMem, now, minor))
  }
  // 仅纯冷启动曲库（我喜欢 + 听过歌单 + 达标历史 < 6 首）才允许从 unheardListPool 补齐
  if (picked.length < remain && verifiedSeedCount < 6) {
    picked.push(...weightedPickUniqueArtist(profile.unheardListPool, remain - picked.length, usedKeys, usedArtists, recMem, now))
  }

  for (const e of picked) {
    const effNeg = effectiveNegWeight(recMem?.negSeeds, e.key, NEG_SEED_HALF_LIFE, now)
    const negMult = effNeg > 0 ? Math.pow(0.55, effNeg) : 1
    out.push({ song: e.song, w: isSingleRadio ? out[0].w * 0.2 : Math.max(0.2, e.w * negMult), searched: e.searched })
  }
  return out
}

// ---------- 自动「口味指纹」（本地零延迟层 + 7 天惰性网易云标签补全） ----------

const normalizeDist = (raw: Record<string, number>): Record<string, number> => {
  const total = Object.values(raw).reduce((a, b) => a + b, 0)
  if (total <= 0) return {}
  const out: Record<string, number> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (v > 0) out[k] = Number((v / total).toFixed(4))
  }
  return out
}

const buildLocalTasteSignals = (profile: UserProfile) => {
  const langRaw: Record<string, number> = {}
  const genreRaw: Record<string, number> = {}
  const eraRaw: Record<string, number> = {}

  const addBucket = (id: string, weight: number) => {
    const b = BUCKET_MAP.get(id)
    if (!b || weight <= 0) return
    if (b.dim === 'language') langRaw[id] = (langRaw[id] ?? 0) + weight
    else if (b.dim === 'genre') genreRaw[id] = (genreRaw[id] ?? 0) + weight
    else if (b.dim === 'era') eraRaw[id] = (eraRaw[id] ?? 0) + weight
  }

  // 1. 全曲库 + 达标听歌记录的脚本/语种即时检测（排除 excludeRecommend 独占歌、未达标陌生歌，以及有足够已听曲库时的未听导入歌单）
  let heardOrLoveCount = 0
  for (const e of profile.entries) {
    if (e.excludedFromRecommend) continue
    if (e.inLove || e.plays > 0 || e.done > 0) heardOrLoveCount++
  }
  const skipUnheardCollected = heardOrLoveCount >= 15

  const txMeta = getAllHarvestedTxMeta()
  for (const e of profile.entries) {
    if (e.excludedFromRecommend) continue
    if (skipUnheardCollected && e.inCollected && !e.inLove && !e.inCustom && e.plays === 0 && e.done === 0) continue
    const inRecList = e.inLove || e.inCustom || e.inCollected
    if (!inRecList && !e.downloaded && !e.qualifiedHistory) continue
    const w = e.w > 0 ? e.w : (e.inComfort ? 0.35 : 0)
    if (w <= 0) continue
    const lang = detectSongLanguage(e.song)
    if (lang) addBucket(lang, w)
    // 2. 顺带白嫖 QQ GetSimilarSongs 已收集的语种/曲风/年代元数据
    const meta = txMeta.get(e.key)
    if (meta) {
      for (const bid of mapTxMetaToBuckets(meta)) addBucket(bid, w * 1.2)
    }
  }

  // 3. 歌单名称命中风格/语种/年代关键词（跳过标记了 excludeRecommend 的歌单）
  for (const l of load<any[]>('lists', []) ?? []) {
    if (!l?.name || l.id === 'love' || l.excludeRecommend === true) continue
    const weight = Math.log1p(Math.max(1, l.songs?.length ?? 1)) * 1.4
    for (const bid of matchBucketsFromText(l.name)) addBucket(bid, weight)
  }

  // 4. 搜索历史命中风格/语种/年代关键词
  for (const q of load<string[]>('searchHistory', []) ?? []) {
    for (const bid of matchBucketsFromText(q)) addBucket(bid, 1.5)
  }

  return { langRaw, genreRaw, eraRaw }
}

const tasteSignature = (profile: UserProfile): string =>
  `${TASTE_VER}${Math.floor(profile.recLibraryCount / 5)}_${Math.floor(profile.libraryKeys.size / 15)}_${Math.floor(profile.seeds.length / 20)}_${profile.topArtists.slice(0, 5).map(a => a[0]).join(',')}`

let tastePending: Promise<TasteFingerprint> | null = null

const getTasteFingerprint = async(profile: UserProfile, localOnly = false): Promise<TasteFingerprint> => {
  const sig = tasteSignature(profile)
  const now = Date.now()
  const cached = tasteMemCache ?? load<TasteFingerprint | null>('recTaste', null)
  if (cached && cached.sig === sig && now - cached.updatedAt < 7 * DAY) {
    tasteMemCache = cached
    return cached
  }

  const { langRaw, genreRaw, eraRaw } = buildLocalTasteSignals(profile)

  const finalize = (): TasteFingerprint => {
    const languageDist = normalizeDist(langRaw)
    const genreDist = normalizeDist(genreRaw)
    const eraDist = normalizeDist(eraRaw)
    const exposure: Record<string, number> = { ...languageDist, ...genreDist, ...eraDist }
    return { updatedAt: now, sig, languageDist, genreDist, eraDist, exposure }
  }

  if (localOnly || profile.seeds.length === 0) {
    const fp = finalize()
    if (!cached) tasteMemCache = fp
    return cached && cached.sig?.startsWith(TASTE_VER) && now - cached.updatedAt < 14 * DAY ? cached : fp
  }

  // 惰性远端补全：抽 6~8 首不同歌手的高权重种子，调网易云 simiPlaylist 聚合 tags[]
  if (!tastePending) {
    tastePending = (async() => {
      try {
        const sample = sampleStratifiedSeeds(profile, 7, undefined, getRecMemory())
        const plLists = await mapLimit(sample, 2, async s => ({
          w: s.w,
          playlists: await wySimiPlaylists(s.song).catch(() => []),
        }))
        for (const { w, playlists } of plLists) {
          for (const pl of playlists) {
            const plWeight = Math.log1p(Math.max(100, pl.playCount)) * Math.max(0.5, Math.min(4, w)) * 0.25
            for (const tag of pl.tags) {
              for (const bid of matchBucketsFromTag(tag)) {
                const b = BUCKET_MAP.get(bid)
                if (!b) continue
                // 语种分布以用户实际歌曲检测为准，避免综合大杂烩歌单的「欧美/华语」标签污染语种画像
                // 年代同理：只看歌曲真实发行年份，歌单标签说的是听众年龄
                if (b.dim === 'genre') genreRaw[bid] = (genreRaw[bid] ?? 0) + plWeight
              }
            }
          }
        }
      } catch {}
      const fp = finalize()
      tasteMemCache = fp
      save('recTaste', fp)
      return fp
    })().finally(() => { tastePending = null })
  }

  return tastePending
}

// ---------- 歌手间隔打散工具（舒适模式 / 推荐模式通用） ----------

const arrangeWithArtistSpacing = <T extends { song: any }>(items: T[], count: number, minGap: number): T[] => {
  const remaining = [...items]
  const out: T[] = []
  while (remaining.length && out.length < count) {
    let pickedIdx = -1
    for (let gap = minGap; gap >= 0; gap--) {
      const recentArtists = new Set<string>()
      const start = Math.max(0, out.length - gap)
      for (let i = start; i < out.length; i++) {
        const a = cleanSingerName(mainSinger(out[i].song))
        if (a) recentArtists.add(a)
      }
      pickedIdx = remaining.findIndex(item => {
        const a = cleanSingerName(mainSinger(item.song))
        return !a || !recentArtists.has(a)
      })
      if (pickedIdx !== -1) break
    }
    if (pickedIdx === -1) pickedIdx = 0
    out.push(remaining.splice(pickedIdx, 1)[0])
  }
  return out
}

// ---------- 模式 1：舒适模式（100% 本地、零联网、离线可用、严守曲库边界） ----------

export const comfortStream = (opts: StreamOptions = {}): StreamResult => {
  const count = Math.max(1, Math.min(50, opts.count ?? 20))
  const profile = buildProfile()
  const pool = profile.comfortPool
  if (!pool.length) {
    const anyListSongs = profile.totalListsSongCount > 0
    return {
      mode: 'comfort',
      songs: [],
      poolSize: 0,
      emptyReason: anyListSongs
        ? '当前歌单都已设为不加入舒适模式，请保留至少一个歌单或在「我喜欢」里添加歌曲'
        : '歌单里还没有歌曲，先喜欢或收藏一些歌吧',
    }
  }

  const now = Date.now()
  const excludeIds = new Set(opts.excludeIds ?? [])
  const excludeKeys = new Set<string>()
  for (const e of pool) {
    for (const id of e.ids) {
      if (excludeIds.has(id)) excludeKeys.add(e.key)
    }
  }

  const scoreEntry = (e: ScoredEntry) => {
    const base = Math.max(0.15, e.baseLib + e.playScore - e.skipPenalty)
    const ageMs = e.last > 0 ? Math.max(0, now - e.last) : Infinity
    let cooldown = 1.0
    if (ageMs < 24 * HOUR) cooldown = 0.15
    else if (ageMs < 72 * HOUR) cooldown = 0.45

    let forgottenBoost = 1.0
    let isForgotten = false
    if ((e.inLove || e.done >= 2) && e.skipStreak === 0 && (e.lastSkip === 0 || now - e.lastSkip > 7 * DAY)) {
      if (e.last > 0 && ageMs > 30 * DAY) { forgottenBoost = 1.6; isForgotten = true }
      else if (e.last > 0 && ageMs > 14 * DAY) { forgottenBoost = 1.4; isForgotten = true }
    }

    // 强跳过曲目进一步下沉
    const skipFloor = e.skipStreak >= 2 ? 0.2 : 1.0
    const jitter = 0.72 + Math.random() * 0.56
    const score = base * cooldown * forgottenBoost * skipFloor * jitter
    const reason = isForgotten
      ? '好久没听的爱歌'
      : e.inLove
        ? '我喜欢'
        : e.primaryListName
          ? `来自「${e.primaryListName}」`
          : '我的曲库'
    return { entry: e, song: e.song, score, reason }
  }

  const fresh = pool.filter(e => !excludeKeys.has(e.key) && !excludeIds.has(e.song.id))
    .map(scoreEntry)
    .sort((a, b) => b.score - a.score)

  let chosen = arrangeWithArtistSpacing(fresh, count, 6)

  // 若曲库总曲数较少且本次会话已播完大部分，平滑回补冷却最久的曲目（绝不联网凑热歌榜！）
  if (chosen.length < Math.min(count, pool.length)) {
    const pickedKeys = new Set(chosen.map(c => c.entry.key))
    const fallback = pool
      .filter(e => !pickedKeys.has(e.key))
      .map(scoreEntry)
      .sort((a, b) => (a.entry.last || 0) - (b.entry.last || 0) || b.score - a.score)
    const need = Math.min(count, pool.length) - chosen.length
    chosen = chosen.concat(arrangeWithArtistSpacing(fallback, need, 4))
  }

  const songs = chosen.map(c => ({ ...stripSongMeta(c.song), _comfort: 1, _reason: c.reason }))
  return { mode: 'comfort', songs, poolSize: pool.length }
}

// ---------- 模式 2：推荐模式（80% 四路混合新歌 + 20% 遗忘曲库爱歌穿插） ----------

const pickForgottenFavorites = (
  profile: UserProfile,
  wantCount: number,
  excludeIds: Set<string>,
  excludeKeys: Set<string>,
): any[] => {
  if (wantCount <= 0) return []
  const now = Date.now()
  const eligible = profile.entries.filter(e => {
    if (e.excludedFromRecommend) return false
    if (!(e.inLove || e.inCustom || e.inCollected)) return false
    if (excludeIds.has(e.song.id) || excludeKeys.has(e.key)) return false
    for (const id of e.ids) if (excludeIds.has(id)) return false
    if (e.skipStreak > 0 || (e.lastSkip > 0 && now - e.lastSkip < 14 * DAY)) return false
    if (e.skips > e.done + 1 && e.skips >= 2) return false
    // 要求高喜爱度：我喜欢 / 完播 ≥ 2 / 自建歌单
    if (!(e.inLove || e.done >= 2 || e.baseLib >= 2.4)) return false
    // 至少 7 天没听过（未播过的收藏爱歌也可重温）
    if (e.last > 0 && now - e.last < 7 * DAY) return false
    return true
  })
  if (!eligible.length) return []

  const scored = eligible.map(e => {
    const ageDays = e.last > 0 ? (now - e.last) / DAY : 20
    const ageBonus = ageDays >= 14 ? 1.5 : 1.0
    const loveBonus = e.inLove ? 1.8 : (e.done >= 2 ? 1.4 : 1.0)
    const score = Math.max(0.5, e.w) * ageBonus * loveBonus * (0.65 + Math.random() * 0.7)
    const reason = e.last > 0 && ageDays >= 14 ? '好久没听的爱歌' : '曲库重温'
    return { song: e.song, score, reason }
  }).sort((a, b) => b.score - a.score)

  const usedArtists = new Set<string>()
  const out: any[] = []
  for (const item of scored) {
    const artist = cleanSingerName(mainSinger(item.song))
    if (artist && usedArtists.has(artist)) continue
    if (artist) usedArtists.add(artist)
    out.push({ ...stripSongMeta(item.song), _rec: 1, _revisit: 1, _reason: item.reason })
    if (out.length >= wantCount) break
  }
  return out
}

/** 和最近点过「不喜欢」的歌相似的歌：扣分 */
const negativeScores = async(): Promise<Map<string, number>> => {
  const recent = dislikedInfos().sort((a, b) => (b.t ?? 0) - (a.t ?? 0)).slice(0, 4)
  const out = new Map<string, number>()
  if (!recent.length) return out
  const lists = await mapLimit(recent, 2, async s => {
    const [tx, wy] = await Promise.all([
      txSimilar(s).catch(() => []),
      wySimilar(s).catch(() => []),
    ])
    return [...tx, ...wy]
  })
  for (const list of lists) {
    list.forEach((song, rank) => {
      const k = nameKey(song)
      if (k && !k.startsWith('|')) out.set(k, (out.get(k) ?? 0) + 0.65 / (1 + rank / 8))
    })
  }
  return out
}

const coldStartRecommend = async(
  count: number,
  profile: UserProfile,
  excludeIds: Set<string>,
  excludeKeys: Set<string>,
): Promise<any[]> => {
  const picks = ['lang_zh', 'lang_en', 'genre_indie', 'genre_folk', 'genre_rock']
    .map(id => BUCKET_MAP.get(id)!)
    .filter(Boolean)
  const lists = await mapLimit(picks.slice(0, 3), 3, async b => ({
    bucketId: b.id,
    tracks: await fetchBucketCandidates(b, profile.preferredSources, 1).catch(() => []),
  }))
  let raw: Array<{ song: any, bucketId?: string }> = lists.flatMap(g => g.tracks.map(song => ({ song, bucketId: g.bucketId })))
  // 绝对兜底（仅当精品/分类全部超时时才碰综合热榜）
  if (raw.length < count) {
    const boards = ['wy__2884035', 'tx__26', 'wy__3778678', 'kw__16']
    const bLists = await Promise.all(boards.map(id => boardDetail(id).then(r => r.list).catch(() => [])))
    raw = raw.concat(bLists.flat().map(song => ({ song })))
  }
  const seen = new Set<string>(excludeKeys)
  const perArtist = new Map<string, number>()
  const out: any[] = []
  // 轻度洗牌，避免每次冷启动顺序完全一致
  for (let i = raw.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[raw[i], raw[j]] = [raw[j], raw[i]]
  }
  for (const item of raw) {
    const s = item.song
    if (!s?.id || excludeIds.has(s.id) || profile.libraryIds.has(s.id) || profile.dislikedIds.has(s.id)) continue
    const k = nameKey(s)
    if (!k || seen.has(k) || profile.libraryKeys.has(k) || profile.dislikedKeys.has(k) || profile.removedIds.has(s.id) || profile.removedKeys.has(k)) continue
    if (singersOf(s.singer).some(n => profile.dislikedSingers.has(cleanSingerName(n)))) continue
    const st = profile.byKey.get(k)
    if (st && (st.plays >= 2 || st.done >= 1 || st.skips >= 1)) continue
    if (alreadySeen(profile, s)) continue
    if (isNoisySong(s, { allowLive: profile.allowLive, allowInstrumental: profile.allowInstrumental, maxSingers: 5 })) continue
    const a = cleanSingerName(mainSinger(s))
    if (a && (perArtist.get(a) ?? 0) >= 1) continue
    seen.add(k)
    if (a) perArtist.set(a, (perArtist.get(a) ?? 0) + 1)
    const bSet = new Set<string>()
    if (item.bucketId) bSet.add(item.bucketId)
    const meta = getHarvestedTxMeta(k)
    if (meta) for (const b of mapTxMetaToBuckets(meta)) bSet.add(b)
    const lang = detectSongLanguage(s)
    if (lang) bSet.add(lang)
    out.push({ ...stripSongMeta(s), _rec: 1, _reason: '精选推荐', _channel: 'tag', _bucketIds: pickTopBucketIds(bSet, 4) })
    if (out.length >= count) break
  }
  return out
}

/** 将 ~20% 遗忘爱歌均匀穿插进 80% 新歌队列（每隔约 5 首插 1 首，永不放第 1 首、永不连续） */
const interleaveNewAndForgotten = (newSongs: any[], forgotten: any[], totalCount: number): any[] => {
  if (!forgotten.length) return newSongs.slice(0, totalCount)
  if (!newSongs.length) return forgotten.slice(0, totalCount)

  const out: any[] = []
  let ni = 0
  let fi = 0
  // 每 4 首新歌后穿插 1 首重温爱歌（slots 4, 9, 14, 19...）
  while (out.length < totalCount && (ni < newSongs.length || fi < forgotten.length)) {
    const isRevisitSlot = out.length >= 3 && ((out.length + 1) % 5 === 0)
    const prevWasRevisit = out.length > 0 && !!out[out.length - 1]._revisit
    if (isRevisitSlot && !prevWasRevisit && fi < forgotten.length) {
      // 尽量避开与上一首新歌撞歌手
      const prevArtist = cleanSingerName(mainSinger(out[out.length - 1]))
      let pickIdx = fi
      if (prevArtist && cleanSingerName(mainSinger(forgotten[pickIdx])) === prevArtist && fi + 1 < forgotten.length) {
        pickIdx = fi + 1
        ;[forgotten[fi], forgotten[pickIdx]] = [forgotten[pickIdx], forgotten[fi]]
      }
      out.push(forgotten[fi++])
    } else if (ni < newSongs.length) {
      out.push(newSongs[ni++])
    } else if (fi < forgotten.length) {
      out.push(forgotten[fi++])
    }
  }
  return out
}

interface CandidateAcc {
  song: any
  score: number
  bestPart: number
  reason: string
  channel: 'sim' | 'co' | 'artist' | 'near' | 'tag'
  coHits: number
  bridgeIds: Set<number>
  playlistId?: string
  seedKeys: Set<string>
  channels: Set<string>
  platforms: Set<string>
  primarySeedKey?: string
  bucketIds: Set<string>
  pop?: number
}

interface FetchedPlaylist {
  plId: string
  source: string
  reason: string
  anchorSeedKey?: string
  weight: number
  trackCount: number
  bucketIds: string[]
  tracks: any[]
}

/**
 * 备选池：每批没用上的高可信候选（同歌单 / 喜欢或相近的歌手）存下来。
 * 平台限流、超时让某一批缺料时从这里补，不再拿不准的歌硬凑。
 */
interface ReserveItem { s: any, c: 'co' | 'artist' | 'near', r: string, w: number, t: number, p?: string, k?: string }
const RESERVE_CAP = 100
const RESERVE_TTL = 4 * DAY
const getReserve = (): ReserveItem[] => {
  const now = Date.now()
  return (load<ReserveItem[]>('recReserve', []) ?? []).filter(x => x?.s?.id && now - x.t < RESERVE_TTL)
}

export const recommendStream = async(opts: StreamOptions = {}): Promise<StreamResult> => {
  const count = Math.max(1, Math.min(40, opts.count ?? 20))
  const profile = buildProfile()
  const recMem = getRecMemory()
  const now = Date.now()

  const excludeIds = new Set<string>(opts.excludeIds ?? [])
  const excludeKeys = new Set<string>()
  for (const e of profile.entries) {
    for (const id of e.ids) if (excludeIds.has(id)) excludeKeys.add(e.key)
  }
  for (const s of opts.seeds ?? []) {
    if (s?.id) excludeIds.add(s.id)
    if (s?.name) excludeKeys.add(nameKey(s))
  }

  // 1. 先抽 20% 遗忘曲库爱歌（冷启动或无曲库时自动为 0 首）
  const wantForgotten = profile.libraryKeys.size >= 5 ? Math.max(1, Math.round(count * 0.2)) : 0
  const forgotten = pickForgottenFavorites(profile, wantForgotten, excludeIds, excludeKeys)
  for (const f of forgotten) {
    excludeIds.add(f.id)
    excludeKeys.add(nameKey(f))
  }
  const newTarget = Math.max(1, count - forgotten.length)

  // 2. 分层抽取种子（含显式种子 + negSeeds 降权）
  const syncDist = getSyncDistributions(profile)
  const seeds = sampleStratifiedSeeds(profile, count >= 25 ? 10 : 8, opts.seeds, recMem, syncDist.langDist)
  if (!seeds.length) {
    const coldSongs = await coldStartRecommend(newTarget, profile, excludeIds, excludeKeys)
    const combined = interleaveNewAndForgotten(coldSongs, forgotten, count)
    recordImpressions(coldSongs)
    return { mode: 'recommend', songs: combined }
  }

  const maxSeedW = Math.max(1e-6, ...seeds.map(s => s.w))
  const seedKeys = new Set(seeds.map(s => nameKey(s.song)))
  const recentShown = recMem.shown
  const anchorKey = opts.seeds?.length === 1 ? nameKey(opts.seeds[0]) : ''
  const isSingleRadio = opts.seeds?.length === 1 && seeds[0]?.explicit === true && nameKey(seeds[0].song) === nameKey(opts.seeds[0])
  const localProtectedBuckets = getProtectedCoreBuckets(syncDist.langDist, syncDist.genreDist, syncDist.eraDist)

  const isHardExcluded = (song: any, key: string): boolean => {
    if (!song?.id || !song.name || !key || key.startsWith('|')) return true
    if (excludeIds.has(song.id) || excludeKeys.has(key) || seedKeys.has(key)) return true
    if (profile.libraryIds.has(song.id) || profile.libraryKeys.has(key)) return true
    if (profile.dislikedIds.has(song.id) || profile.dislikedKeys.has(key)) return true
    if (profile.removedIds.has(song.id) || profile.removedKeys.has(key)) return true
    if (singersOf(song.singer).some(n => profile.dislikedSingers.has(cleanSingerName(n)))) return true
    const st = profile.byKey.get(key)
    if (st && (st.plays >= 2 || st.done >= 1 || st.skips >= 1)) return true
    if (alreadySeen(profile, song)) return true
    if (isNoisySong(song, { allowLive: profile.allowLive, allowInstrumental: profile.allowInstrumental, maxSingers: 5 })) return true
    return false
  }

  const fingerprintPromise = getTasteFingerprint(profile)
  // 优先使用已持久化的 negNeighbors 免反复联网；仅当尚无持久化邻居缓存时回退实时拉取
  const hasPersistedNegNeighbors = Object.keys(recMem.negNeighbors ?? {}).length > 0
  const negPromise = hasPersistedNegNeighbors ? Promise.resolve(new Map<string, number>()) : negativeScores()

  const top30Artists = new Set<string>(
    profile.topArtists.slice(0, 30).map(([n]) => cleanSingerName(n)).filter(Boolean),
  )
  const measureOverlap = (tracks: any[]): { libHits: number, artistHits: number } => {
    let libHits = 0
    let artistHits = 0
    const seen = new Set<string>()
    for (const s of tracks) {
      const k = nameKey(s)
      if (!k || k.startsWith('|') || seen.has(k)) continue
      seen.add(k)
      if (profile.libraryKeys.has(k) || (s?.id && profile.libraryIds.has(s.id))) libHits++
      if (singersOf(s?.singer).some(n => top30Artists.has(cleanSingerName(n)))) artistHits++
    }
    return { libHits, artistHits }
  }
  const calcOverlapMult = (tracks: any[]): number => {
    // 按「歌单里有多少是你收藏的歌 / 常听的歌手」连续打分：越像你自己会建的歌单，里面没听过的歌越可信
    const { libHits, artistHits } = measureOverlap(tracks)
    const share = (libHits + artistHits * 0.4) / Math.max(20, tracks.length)
    return Math.min(1.9, 0.4 + share * 4)
  }

  // ===== 四路混合召回 =====

  // 通道 1（~40%）：双平台单曲相似（1-hop QQ + 网易云，外加 6~8 个核心主力语种桥接点做 2-hop 共识扩池）
  const ch1Promise = (async() => {
    const txSeeds = seeds.slice(0, 7)
    const wySeeds = seeds.slice(0, 3)
    const [txGroups, wyGroups] = await Promise.all([
      mapLimit(txSeeds, 4, async s => ({ seed: s, platform: 'tx' as const, hop: 1 as const, bridgeId: undefined as number | undefined, list: await txSimilar(s.song).catch(() => []) })),
      mapLimit(wySeeds, 2, async s => ({ seed: s, platform: 'wy' as const, hop: 1 as const, bridgeId: undefined as number | undefined, list: await wySimilar(s.song).catch(() => []) })),
    ])

    // 固定挑 6~8 个桥接点（1-hop 存活很充足时取 6 个，否则取满 8 个），放大多桥共识金曲
    const oneHopFreshKeys = new Set<string>()
    for (const g of [...txGroups, ...wyGroups]) {
      for (const song of g.list) {
        const k = nameKey(song)
        if (!isHardExcluded(song, k) && !recentShown[k]) oneHopFreshKeys.add(k)
      }
    }
    const maxBridges = oneHopFreshKeys.size >= 60 ? 6 : 8

    const seedTxIds = new Set<number>()
    for (const s of txSeeds) {
      if (s.song?.source === 'tx' && Number(s.song?.songId) > 0) seedTxIds.add(Number(s.song.songId))
    }

    const primaryLangs = new Set<string>(
      Object.entries(syncDist.langDist).filter(([, share]) => share >= 0.10).map(([id]) => id),
    )

    // 从高权重 lovePool/heardListPool 种子（优先主力语种）的干净 1-hop 邻居中挑 6~8 个桥接点
    const bridgeByTxId = new Map<number, {
      txId: number
      song: any
      key: string
      singerKey: string
      seed: typeof txSeeds[number]
      seedKey: string
      isCoreSeed: boolean
      isPrimaryLang: boolean
      score: number
    }>()
    for (const g of txGroups) {
      const sw = g.seed.w / maxSeedW
      const sk = nameKey(g.seed.song)
      const seedEntry = profile.byKey.get(sk)
      const isLoveOrHeard = !!seedEntry && (seedEntry.inLove || ((seedEntry.inCustom || seedEntry.inCollected) && (seedEntry.done > 0 || seedEntry.plays > 0)))
      const isCoreSeed = isLoveOrHeard || !!g.seed.explicit
      const seedLang = detectSongLanguage(g.seed.song)
      const isPrimarySeedLang = primaryLangs.size === 0 || !seedLang || primaryLangs.has(seedLang)
      const seedTierMult = seedEntry?.inLove ? 1.35 : (isCoreSeed ? 1.15 : 0.45)
      const seedLangMult = isPrimarySeedLang ? 1.0 : 0.35

      g.list.forEach((song, rank) => {
        const txId = Number(song?.songId)
        if (!Number.isFinite(txId) || txId <= 0 || seedTxIds.has(txId)) return
        const k = nameKey(song)
        if (!k || k.startsWith('|') || seedKeys.has(k)) return
        if (profile.dislikedIds.has(song.id) || profile.dislikedKeys.has(k)) return
        if (singersOf(song.singer).some(n => profile.dislikedSingers.has(cleanSingerName(n)))) return
        const st = profile.byKey.get(k)
        if (st && (st.skips >= 1 || st.skipStreak > 0)) return
        if (isNoisySong(song, { allowLive: profile.allowLive, allowInstrumental: profile.allowInstrumental, maxSingers: 5 })) return
        const bridgeLang = detectSongLanguage(song)
        const isPrimaryBridgeLang = primaryLangs.size === 0 || !bridgeLang || primaryLangs.has(bridgeLang)
        const bridgeLangMult = isPrimaryBridgeLang ? 1.0 : 0.35
        const score = (sw * seedTierMult * seedLangMult * bridgeLangMult) / (1 + rank / 6)
        const prev = bridgeByTxId.get(txId)
        if (!prev || score > prev.score) {
          bridgeByTxId.set(txId, {
            txId,
            song,
            key: k,
            singerKey: cleanSingerName(mainSinger(song)),
            seed: g.seed,
            seedKey: sk,
            isCoreSeed,
            isPrimaryLang: isPrimarySeedLang && isPrimaryBridgeLang,
            score,
          })
        }
      })
    }

    const sortedBridges = [...bridgeByTxId.values()].sort((a, b) => b.score - a.score)
    const pickedBridges: typeof sortedBridges = []
    const pickedTxIds = new Set<number>()
    const pickedBridgeKeys = new Set<string>()
    const usedBridgeSingers = new Set<string>()
    const perSeedBridgeCount = new Map<string, number>()

    const tryPickBridges = (opts: { coreOnly: boolean, primaryLangOnly: boolean, uniqueSingerOnly: boolean }) => {
      for (const b of sortedBridges) {
        if (pickedBridges.length >= maxBridges) break
        if (pickedTxIds.has(b.txId) || pickedBridgeKeys.has(b.key)) continue
        if (opts.coreOnly && !b.isCoreSeed) continue
        if (opts.primaryLangOnly && !b.isPrimaryLang) continue
        if ((perSeedBridgeCount.get(b.seedKey) ?? 0) >= (isSingleRadio && b.seedKey === anchorKey ? 6 : 2)) continue
        if (opts.uniqueSingerOnly && b.singerKey && usedBridgeSingers.has(b.singerKey)) continue
        pickedTxIds.add(b.txId)
        pickedBridgeKeys.add(b.key)
        if (b.singerKey) usedBridgeSingers.add(b.singerKey)
        perSeedBridgeCount.set(b.seedKey, (perSeedBridgeCount.get(b.seedKey) ?? 0) + 1)
        pickedBridges.push(b)
      }
    }
    tryPickBridges({ coreOnly: true, primaryLangOnly: true, uniqueSingerOnly: true })
    if (pickedBridges.length < maxBridges) tryPickBridges({ coreOnly: true, primaryLangOnly: false, uniqueSingerOnly: true })
    if (pickedBridges.length < maxBridges) tryPickBridges({ coreOnly: false, primaryLangOnly: false, uniqueSingerOnly: true })
    if (pickedBridges.length < maxBridges) tryPickBridges({ coreOnly: false, primaryLangOnly: false, uniqueSingerOnly: false })

    const twoHopGroups = pickedBridges.length
      ? await mapLimit(pickedBridges, 4, async b => ({
          seed: b.seed,
          platform: 'tx' as const,
          hop: 2 as const,
          bridgeId: b.txId as number | undefined,
          list: await txSimilarById(b.txId).catch(() => []),
        }))
      : []

    return [...txGroups, ...wyGroups, ...twoHopGroups]
  })()

  /** 用 2 组喜爱歌手对搜 3 张高播放歌单（实测是命中率最高的来源之一；单曲电台要围着那首歌转，不加） */
  const fetchArtistPairPlaylists = async(): Promise<FetchedPlaylist[]> => {
    if (isSingleRadio || !profile.topArtists.length) return []
    const topPool = profile.topArtists.slice(0, 12).map(a => a[0]).filter(Boolean)
    const queryItems: Array<{ query: string, label: string }> = []
    if (topPool.length >= 2) {
      const pairs: Array<[string, string]> = []
      for (let i = 0; i < topPool.length; i++) {
        for (let j = i + 1; j < topPool.length; j++) {
          pairs.push([topPool[i], topPool[j]])
        }
      }
      for (let i = pairs.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1))
        ;[pairs[i], pairs[j]] = [pairs[j], pairs[i]]
      }
      for (const [a1, a2] of pairs.slice(0, 2)) {
        queryItems.push({ query: `${a1} ${a2}`, label: `${a1}、${a2}` })
      }
    } else if (topPool.length === 1) {
      queryItems.push({ query: `${topPool[0]} 精选`, label: topPool[0] })
    }

    const seenPlIds = new Set<string>()
    const extraGroups = await mapLimit(queryItems, 2, async qi => ({
      label: qi.label,
      list: await searchCoOccurrencePlaylists(qi.query, profile.preferredSources, 6).catch(() => []),
    }))
    const dedupedExtra: Array<{ id: string, source: string, name: string, playCount: number, total: number, label: string }> = []
    for (const grp of extraGroups) {
      for (const pl of grp.list) {
        const plId = `${pl.source}_${pl.id}`
        if (seenPlIds.has(plId)) continue
        if (isHardPlaylistNoiseTag(pl.name) || isSingleArtistDump(pl.name)) continue
        if (pl.total > 0 && (pl.total < 15 || pl.total > 300)) continue
        seenPlIds.add(plId)
        dedupedExtra.push({ ...pl, label: grp.label })
      }
    }
    const extraPls = dedupedExtra
      .sort((a, b) => {
        const scoreOf = (x: typeof a) =>
          (x.total >= 15 && x.total <= 250 ? 1.3 : 1.0) *
          Math.log1p(Math.max(100, x.playCount)) *
          Math.pow(0.45, effectiveNegWeight(recMem.negPlaylists, `${x.source}_${x.id}`, NEG_PLAYLIST_HALF_LIFE, now))
        return scoreOf(b) - scoreOf(a)
      })
      .slice(0, 3)

    const extraFetched = await mapLimit(extraPls, 2, async pl => {
      const plId = `${pl.source}_${pl.id}`
      const effNegPl = effectiveNegWeight(recMem.negPlaylists, plId, NEG_PLAYLIST_HALF_LIFE, now)
      const negPlMult = effNegPl > 0 ? Math.pow(0.45, effNegPl) : 1.0
      const tracks = pl.source === 'wy'
        ? await fetchWyPlaylistTracks(pl.id, 100, pickPlaylistOffset(pl.total, 100)).catch(() => [])
        : await songListDetail(pl.source, pl.id, 100).then(r => r.list).catch(() => [])
      const overlapMult = tracks.length ? calcOverlapMult(tracks) : 1.0
      return {
        plId,
        source: pl.source,
        reason: pl.label ? `与你常听的 ${pl.label} 同歌单` : `常和《${seeds[0].song.name}》出现在同一歌单`,
        anchorSeedKey: undefined,
        weight: 0.9 * negPlMult * overlapMult,
        trackCount: pl.total || tracks.length || 60,
        bucketIds: matchBucketsFromText(pl.name),
        tracks,
      }
    })
    return extraFetched.filter(x => x.tracks.length > 0)
  }

  // 通道 2（~35%）：歌单共现协同过滤（硬噪音过滤 + 大歌单跨段深挖 + 常态化跨平台协同过滤 + 口味重合度校验）
  const ch2Promise = (async() => {
    const pairPromise = fetchArtistPairPlaylists()
    const cfSeeds = seeds.slice(0, 8)
    const plGroups = await mapLimit(cfSeeds, 2, async s => ({
      seed: s,
      playlists: await wySimiPlaylists(s.song).catch(() => []),
    }))

    // 按歌单聚合命中的不同种子数、权重与歌单标签桶
    const plMap = new Map<string, {
      id: string
      source: string
      name: string
      playCount: number
      trackCount: number
      seedWeight: number
      anchorSeed: any
      anchorSeedW: number
      matchedSeedKeys: Set<string>
      bucketIds: Set<string>
    }>()
    for (const { seed, playlists } of plGroups) {
      const sk = nameKey(seed.song)
      for (const pl of playlists) {
        if (!pl.id || isHardPlaylistNoiseTag(pl.name) || isSingleArtistDump(pl.name) || (pl.tags.length && pl.tags.some(isHardPlaylistNoiseTag))) continue
        if (pl.trackCount > 0 && pl.trackCount < 10) continue
        const cur = plMap.get(pl.id)
        if (cur) {
          if (!cur.matchedSeedKeys.has(sk)) {
            cur.matchedSeedKeys.add(sk)
            cur.seedWeight += seed.w
          }
          if (seed.w > cur.anchorSeedW) {
            cur.anchorSeed = seed.song
            cur.anchorSeedW = seed.w
          }
          for (const tag of pl.tags) {
            for (const bid of matchBucketsFromTag(tag)) cur.bucketIds.add(bid)
          }
        } else {
          const bSet = new Set<string>()
          for (const tag of pl.tags) {
            for (const bid of matchBucketsFromTag(tag)) bSet.add(bid)
          }
          if (!bSet.size) {
            for (const bid of matchBucketsFromText(pl.name)) bSet.add(bid)
          }
          plMap.set(pl.id, {
            id: pl.id,
            source: 'wy',
            name: pl.name,
            playCount: pl.playCount,
            trackCount: pl.trackCount || 60,
            seedWeight: seed.w,
            anchorSeed: seed.song,
            anchorSeedW: seed.w,
            matchedSeedKeys: new Set([sk]),
            bucketIds: bSet,
          })
        }
      }
    }

    const pickedPls = [...plMap.values()]
      .sort((a, b) => {
        const sc = (x: typeof a) => {
          const matchedSeeds = x.matchedSeedKeys.size
          const purityFactor = x.trackCount >= 15 && x.trackCount <= 300
            ? 1.4
            : (x.trackCount > 600 ? 0.35 : (x.trackCount > 300 ? 0.72 : 0.8))
          const multiSeedFactor = matchedSeeds >= 2 ? (2.4 + Math.min(1.2, (matchedSeeds - 2) * 0.5)) : 1.0
          const effNegPl = effectiveNegWeight(recMem.negPlaylists, `wy_${x.id}`, NEG_PLAYLIST_HALF_LIFE, now)
          const negPlMult = effNegPl > 0 ? Math.pow(0.45, effNegPl) : 1.0
          let maxEffNegBucket = 0
          for (const bid of x.bucketIds) {
            if (localProtectedBuckets.has(bid)) continue
            const eff = effectiveNegWeight(recMem.negBuckets, bid, NEG_BUCKET_HALF_LIFE, now)
            if (eff > maxEffNegBucket) maxEffNegBucket = eff
          }
          const negBucketMult = maxEffNegBucket > 0 ? Math.max(0.35, Math.pow(0.75, maxEffNegBucket)) : 1.0
          return multiSeedFactor *
            purityFactor *
            (x.seedWeight / maxSeedW) *
            Math.log1p(Math.max(100, x.playCount)) /
            Math.log2(Math.max(16, x.trackCount)) *
            negPlMult *
            negBucketMult
        }
        return sc(b) - sc(a)
      })
      .slice(0, 7)

    const fetched: FetchedPlaylist[] = []
    const wyFetched = await mapLimit(pickedPls, 2, async pl => {
      const plId = `wy_${pl.id}`
      const effNegPl = effectiveNegWeight(recMem.negPlaylists, plId, NEG_PLAYLIST_HALF_LIFE, now)
      const negPlMult = effNegPl > 0 ? Math.pow(0.45, effNegPl) : 1.0
      const genericMult = isSingleRadio && /热播|爆款|爆火|全网|神曲|热歌|热曲|热榜|洗脑|年度/.test(pl.name) ? 0.35 : 1.0
      const purityBoost = pl.trackCount >= 15 && pl.trackCount <= 300 ? 1.15 : 1.0
      const offset = pickPlaylistOffset(pl.trackCount, 100)
      const tracks = await fetchWyPlaylistTracks(pl.id, 100, offset).catch(() => [])
      const overlapMult = tracks.length ? calcOverlapMult(tracks) : 1.0
      return {
        plId,
        source: 'wy',
        reason: `常和《${pl.anchorSeed.name}》出现在同一歌单`,
        anchorSeedKey: nameKey(pl.anchorSeed),
        weight: (pl.seedWeight / maxSeedW) * (pl.matchedSeedKeys.size >= 2 ? 1.45 : 1.0) * purityBoost * negPlMult * overlapMult * genericMult,
        trackCount: pl.trackCount,
        bucketIds: [...pl.bucketIds],
        tracks,
      }
    })
    fetched.push(...wyFetched.filter(x => x.tracks.length > 0))

    const seenPl = new Set(fetched.map(f => f.plId))
    fetched.push(...(await pairPromise.catch(() => [])).filter(f => !seenPl.has(f.plId)))
    return fetched
  })()

  // 通道 3（~15%）：喜爱歌手冷门佳作（2~3 位喜爱歌手的干净代表作目录，宁缺毋滥限前 20 首）
  const ch3Promise = (async() => {
    const artistPool = profile.topArtists.slice(0, 14)
    if (!artistPool.length && !isSingleRadio) return []
    // 随机带权挑 2~3 位歌手，避免每次都只查第 1 名，并避开高负权歌手
    const pool = [...artistPool]
    const chosen: Array<[string, number]> = []
    while (pool.length && chosen.length < 3) {
      const weights = pool.map(x => {
        const effNeg = effectiveNegWeight(recMem.negSingers, cleanSingerName(x[0]), NEG_SINGER_HALF_LIFE, now)
        return Math.sqrt(Math.max(0.1, x[1])) * Math.pow(0.55, effNeg)
      })
      const total = weights.reduce((s, w) => s + w, 0)
      let r = Math.random() * total
      let idx = 0
      for (; idx < pool.length - 1; idx++) {
        r -= weights[idx]
        if (r <= 0) break
      }
      chosen.push(pool.splice(idx, 1)[0])
    }
    // 单曲电台：换成那首歌自己的歌手
    if (isSingleRadio) chosen.splice(0, chosen.length, [mainSinger(opts.seeds![0]), 1])
    const maxA = Math.max(1e-6, ...chosen.map(c => c[1]))
    return mapLimit(chosen, 3, async([name, w]) => ({
      artistName: name,
      normW: w / maxA,
      tracks: await artistTopSongs(name, profile.preferredSources, 20).catch(() => []),
    }))
  })()

  // 通道 3b（~15%）：和常听歌手相近的歌手的代表作（跳过已经常听的歌手，那是通道 3 的事）
  const chNearPromise = (async() => {
    const top: Array<[string, number]> = isSingleRadio ? [[mainSinger(opts.seeds![0]), 1]] : profile.topArtists.slice(0, 16)
    const familiar = new Set(top.map(a => cleanSingerName(a[0])))
    const from = [...top].sort(() => Math.random() - 0.5).slice(0, 4)
    const groups = await mapLimit(from, 4, async([name]) => ({ name, near: await similarSingers(name).catch(() => []) }))
    const votes = new Map<string, { artistName: string, via: string, n: number }>()
    for (const g of groups) {
      for (const near of g.near) {
        const cn = cleanSingerName(near)
        if (familiar.has(cn) || profile.dislikedSingers.has(cn)) continue
        if (effectiveNegWeight(recMem.negSingers, cn, NEG_SINGER_HALF_LIFE, now) >= 0.8) continue
        const cur = votes.get(cn)
        if (cur) cur.n++
        else votes.set(cn, { artistName: near, via: g.name, n: 1 })
      }
    }
    // 被多位常听歌手同时指向、或你本来就听过的歌手优先
    const picked = [...votes.entries()]
      .map(([cn, v]) => ({ ...v, s: v.n + (profile.knownArtists.has(cn) ? 0.6 : 0) + Math.random() * 0.9 }))
      .sort((a, b) => b.s - a.s)
      .slice(0, 4)
    return mapLimit(picked, 4, async p => ({ ...p, tracks: await artistTopSongs(p.artistName, profile.preferredSources, 20).catch(() => []) }))
  })()

  // 通道 4（<=10%，最多 2 首）：画像里明确的非流行细分曲风(>=15%)；没有就不出，名额让给同歌单
  const ch4Promise = (async() => {
    const fp = await fingerprintPromise
    const ch4Protected = getProtectedCoreBuckets(fp.languageDist, fp.genreDist, fp.eraDist)
    const isAllowed = (id: string) => {
      if (!BUCKET_MAP.has(id)) return false
      if (ch4Protected.has(id)) return true
      const recentDislike = recMem.dislikedBuckets?.[id]
      if (recentDislike && now - recentDislike < DISLIKED_BUCKET_COOLDOWN) return false
      const effNeg = effectiveNegWeight(recMem.negBuckets, id, NEG_BUCKET_HALF_LIFE, now)
      if (effNeg >= 0.8) return false
      return true
    }

    const qualifiedGenre = Object.entries(fp.genreDist)
      .filter(([id, share]) => id !== 'genre_pop' && share >= 0.15 && isAllowed(id))
      .sort((a, b) => b[1] - a[1])
    const pickedBucketId: string | undefined = isSingleRadio ? undefined : qualifiedGenre[0]?.[0]
    if (!pickedBucketId) return { bucket: null as TaxonomyBucket | null, tracks: [] as any[] }
    const bucket = BUCKET_MAP.get(pickedBucketId)!

    const pageHint = 1 + Math.floor(Math.random() * 3)
    const rawTracks = await fetchBucketCandidates(bucket, profile.preferredSources, pageHint).catch(() => [])
    const batchOverlap = measureOverlap(rawTracks)
    // 若该批曲目与用户曲库及 topArtists 交集均为 0，仅保留极高热经典（>=85），否则宁可返回空把名额让给通道 1/2
    if (batchOverlap.libHits === 0 && batchOverlap.artistHits === 0) {
      const classics = rawTracks.filter(s => typeof s._pop === 'number' && s._pop >= 85)
      return { bucket, tracks: classics }
    }
    return { bucket, tracks: rawTracks }
  })()

  const [ch1Groups, ch2Playlists, ch3Artists, chNearArtists, ch4Curated, negative, fingerprint] = await Promise.all([
    ch1Promise,
    ch2Promise,
    ch3Promise,
    chNearPromise,
    ch4Promise,
    negPromise,
    fingerprintPromise,
  ])

  // 自动自愈已中毒的 recMemory（剔除主力语种/风格/年代等保护集桶并落盘，同步层自动推干净版本给其他设备）
  const protectedBuckets = getProtectedCoreBuckets(fingerprint.languageDist, fingerprint.genreDist, fingerprint.eraDist)
  healProtectedNegBuckets(recMem, protectedBuckets)

  // ===== 候选聚合、严格去重与过滤 =====

  const cands = new Map<string, CandidateAcc>()
  const softShownFallback = new Map<string, CandidateAcc>()

  const collectSongBuckets = (song: any, key: string, target: Set<string>, extraBuckets?: string[]) => {
    if (extraBuckets) {
      for (const bid of extraBuckets) if (BUCKET_MAP.has(bid)) target.add(bid)
    }
    const meta = getHarvestedTxMeta(key)
    if (meta) {
      for (const bid of mapTxMetaToBuckets(meta)) if (BUCKET_MAP.has(bid)) target.add(bid)
    }
    const lang = detectSongLanguage(song)
    if (lang && BUCKET_MAP.has(lang)) target.add(lang)
  }

  const addCand = (
    song: any,
    part: number,
    reason: string,
    channel: CandidateAcc['channel'],
    metaOpts: {
      isCoHit?: boolean
      bridgeId?: number
      playlistId?: string
      seedKey?: string
      platform?: string
      extraBuckets?: string[]
    } = {},
  ) => {
    const key = nameKey(song)
    if (isHardExcluded(song, key)) return
    const targetMap = recentShown[key] ? softShownFallback : cands
    const cur = targetMap.get(key)
    const pop = typeof song._pop === 'number' && Number.isFinite(song._pop) && song._pop > 0 ? song._pop : undefined
    const platform = metaOpts.platform || song.source
    if (cur) {
      cur.score += part
      if (metaOpts.isCoHit) cur.coHits++
      if (metaOpts.bridgeId !== undefined) cur.bridgeIds.add(metaOpts.bridgeId)
      cur.channels.add(channel)
      if (platform) cur.platforms.add(platform)
      if (metaOpts.seedKey) cur.seedKeys.add(metaOpts.seedKey)
      collectSongBuckets(song, key, cur.bucketIds, metaOpts.extraBuckets)
      if (pop !== undefined) cur.pop = cur.pop !== undefined ? Math.max(cur.pop, pop) : pop
      if (part > cur.bestPart) {
        cur.bestPart = part
        cur.reason = reason
        cur.channel = channel
        if (metaOpts.playlistId) cur.playlistId = metaOpts.playlistId
        if (metaOpts.seedKey) cur.primarySeedKey = metaOpts.seedKey
      } else {
        if (!cur.primarySeedKey && metaOpts.seedKey) cur.primarySeedKey = metaOpts.seedKey
        if (!cur.playlistId && metaOpts.playlistId) cur.playlistId = metaOpts.playlistId
      }
      // 跨平台同曲保留本机可播放评分更高的版本
      if ((profile.sourceScores[song.source] ?? 0.5) > (profile.sourceScores[cur.song.source] ?? 0.5) + 0.05) {
        cur.song = song
      }
    } else {
      const bSet = new Set<string>()
      collectSongBuckets(song, key, bSet, metaOpts.extraBuckets)
      const sKeys = new Set<string>()
      if (metaOpts.seedKey) sKeys.add(metaOpts.seedKey)
      const plats = new Set<string>()
      if (platform) plats.add(platform)
      const bIds = new Set<number>()
      if (metaOpts.bridgeId !== undefined) bIds.add(metaOpts.bridgeId)
      targetMap.set(key, {
        song,
        score: part,
        bestPart: part,
        reason,
        channel,
        coHits: metaOpts.isCoHit ? 1 : 0,
        bridgeIds: bIds,
        playlistId: metaOpts.playlistId,
        seedKeys: sKeys,
        channels: new Set([channel]),
        platforms: plats,
        primarySeedKey: metaOpts.seedKey,
        bucketIds: bSet,
        pop,
      })
    }
  }

  // 注入通道 1：双平台单曲相似（1-hop 收紧衰减 /6 压低末尾杂曲，2-hop 记入 bridgeId 放大多桥共识）
  for (const g of ch1Groups) {
    const sw = g.seed.w / maxSeedW
    const sk = nameKey(g.seed.song)
    const reason = g.hop === 2
      ? `与《${g.seed.song.name}》听感相近`
      : (g.seed.searched ? `因为你搜过并常听《${g.seed.song.name}》` : `与《${g.seed.song.name}》听感相近`)
    const baseCoef = g.hop === 2 ? 0.30 : 0.44
    const decayDiv = g.hop === 2 ? 8 : 6
    g.list.forEach((song, rank) => {
      const part = baseCoef * sw / (1 + rank / decayDiv)
      addCand(song, part, reason, 'sim', { seedKey: sk, platform: g.platform, bridgeId: g.bridgeId })
    })
  }

  // 注入通道 2：歌单共现协同过滤（带 _pop 时以热度为主导弱化歌单内位次，校准基础系数让高热金曲胜出）
  for (const pl of ch2Playlists) {
    const idf = 1 / Math.log2(Math.max(8, pl.trackCount))
    pl.tracks.forEach((song, rank) => {
      const pop = typeof song._pop === 'number' && Number.isFinite(song._pop) && song._pop > 0 ? song._pop : undefined
      let posFactor: number
      let popFactor: number
      if (pop !== undefined) {
        posFactor = 1 / (1 + rank / 160)
        if (pop >= 60) popFactor = 0.6 + 0.6 * (pop / 100)
        else if (pop >= 45) popFactor = 0.65
        else popFactor = 0.35
      } else {
        posFactor = 1 / (1 + rank / 60)
        popFactor = 0.9
      }
      const part = 0.42 * pl.weight * idf * 4 * posFactor * popFactor
      addCand(song, part, pl.reason, 'co', {
        isCoHit: true,
        playlistId: pl.plId,
        seedKey: pl.anchorSeedKey,
        platform: pl.source,
        extraBuckets: pl.bucketIds,
      })
    })
  }

  // 注入通道 3：喜爱歌手冷门佳作（权重 ~0.15）
  for (const g of ch3Artists) {
    const reason = isSingleRadio ? `${g.artistName} 的其他作品` : `你喜欢的歌手 ${g.artistName} 的其他作品`
    g.tracks.forEach((song, rank) => {
      const part = 0.32 * Math.max(0.6, g.normW) / (1 + rank / 12)
      addCand(song, part, reason, 'artist', { platform: song.source })
    })
  }

  // 注入通道 3b：相近歌手的代表作
  for (const g of chNearArtists) {
    const reason = isSingleRadio ? `${g.artistName} 和 ${g.via} 风格相近` : `你常听 ${g.via}，也许会喜欢 ${g.artistName}`
    g.tracks.forEach((song, rank) => {
      addCand(song, (g.n >= 2 ? 0.24 : 0.17) / (1 + rank / 12), reason, 'near', { platform: song.source })
    })
  }

  // 注入通道 4：同口味细分曲风（过滤低热曲，宁缺毋滥）
  let ch4InjectedCount = 0
  if (ch4Curated.bucket && ch4Curated.tracks.length) {
    const reason = `符合你的「${ch4Curated.bucket.label}」口味`
    const hasSingerAff = (song: any) => singersOf(song.singer).some(n => (profile.artists.get(n) ?? 0) > 0.3)
    const ch4List = ch4Curated.tracks.filter(song => {
      if (hasSingerAff(song)) return true
      if (typeof song._pop === 'number' && song._pop > 0) return song._pop >= 45
      return true
    })
    const knowsLang = Object.keys(fingerprint.languageDist).length > 0
    ch4List.forEach((song, rank) => {
      if (isHardExcluded(song, nameKey(song))) return
      // 曲风对了语种也要对：不常听的语种留给探索模式
      const lang = detectSongLanguage(song)
      if (knowsLang && lang && (fingerprint.languageDist[lang] ?? 0) < 0.05 && !hasSingerAff(song)) return
      const pop = typeof song._pop === 'number' && Number.isFinite(song._pop) && song._pop > 0 ? song._pop : undefined
      const popMult = pop !== undefined ? (0.65 + 0.55 * (pop / 100)) : 0.9
      const part = 0.19 * popMult / (1 + rank / 40)
      addCand(song, part, reason, 'tag', { platform: song.source, extraBuckets: [ch4Curated.bucket!.id] })
      ch4InjectedCount++
    })
  }

  // 备选池垫底：这一批没召回到的才加进来
  if (!isSingleRadio) {
    for (const it of getReserve()) {
      const key = nameKey(it.s)
      if (cands.has(key) || softShownFallback.has(key)) continue
      const effNegPl = it.p ? effectiveNegWeight(recMem.negPlaylists, it.p, NEG_PLAYLIST_HALF_LIFE, now) : 0
      addCand(it.s, it.w * 0.8 * Math.pow(0.45, effNegPl), it.r, it.c, { playlistId: it.p, seedKey: it.k, platform: it.s.source })
    }
  }

  // 最终打分（多路交叉共识 + 隐性翻唱过滤 + 低热降权 + 品味对齐 + 四层负向画像消费）
  const maxArtistW = Math.max(1, ...profile.artists.values())
  const highAffinityArtists = new Set<string>(
    profile.topArtists.slice(0, 20).map(([n]) => cleanSingerName(n)).filter(Boolean),
  )
  const isHighAffinitySinger = (singer: any): boolean =>
    singersOf(singer).some(n => {
      const cn = cleanSingerName(n)
      if (!cn) return false
      if (highAffinityArtists.has(cn)) return true
      return (profile.artists.get(n) ?? 0) >= 2.0
    })

  const hasLangProfile = Object.keys(fingerprint.languageDist).length > 0
  const hasGenreProfile = Object.keys(fingerprint.genreDist).length > 0
  const hasEraProfile = Object.keys(fingerprint.eraDist).length > 0
  const enableLangGuard = hasLangProfile && (profile.lovePool.length + profile.heardListPool.length) >= 15

  const finalizeMap = (map: Map<string, CandidateAcc>) => {
    // 收集高置信候选的 cleanTitle -> singers，辅助识别未标注翻唱
    const highConfTitleSingers = new Map<string, Set<string>>()
    for (const c of map.values()) {
      const ct = cleanTitle(c.song.name)
      if (ct.length < 2 || !c.song.singer) continue
      const isHighConf = c.seedKeys.size >= 2 || c.channels.size >= 2 || c.platforms.size >= 2 || c.bridgeIds.size >= 2 || (c.pop ?? 0) >= 70 || isHighAffinitySinger(c.song.singer)
      if (!isHighConf) continue
      let sset = highConfTitleSingers.get(ct)
      if (!sset) highConfTitleSingers.set(ct, sset = new Set())
      sset.add(String(c.song.singer))
    }

    const out: CandidateAcc[] = []
    for (const c of map.values()) {
      const key = nameKey(c.song)
      const ct = cleanTitle(c.song.name)
      const highAff = isHighAffinitySinger(c.song.singer)

      // 1. 隐性翻唱过滤（同名异歌手检测）
      if (ct.length >= 2 && !highAff) {
        const libSingers = profile.libraryTitleSingers.get(ct)
        if (libSingers && libSingers.size > 0) {
          const overlapsLib = [...libSingers].some(ls => singersOverlap(c.song.singer, ls))
          if (!overlapsLib) {
            if (ct.length >= 3 && c.seedKeys.size <= 1 && c.channels.size <= 1 && (c.pop ?? 0) < 80) {
              continue
            }
            c.score *= 0.2
          }
        } else if (c.seedKeys.size <= 1 && c.channels.size <= 1 && c.platforms.size <= 1 && (c.pop ?? 0) < 70) {
          const hcSingers = highConfTitleSingers.get(ct)
          if (hcSingers && hcSingers.size > 0 && ![...hcSingers].some(hs => singersOverlap(c.song.singer, hs))) {
            c.score *= 0.2
          }
        }
      }

      // 2. 多路交叉共识乘数 + 共现加成 + 2-hop 多桥共识
      if (c.seedKeys.size >= 2) {
        c.score *= 1 + Math.min(1.4, (c.seedKeys.size - 1) * 0.65)
      }
      if (c.channels.size >= 2 || c.platforms.size >= 2) {
        c.score *= 1.4
      }
      if (c.coHits >= 2) {
        c.score *= 1 + Math.min(0.95, (c.coHits - 1) * 0.45)
      }
      if (c.bridgeIds.size >= 2) {
        c.score *= 1.30 + Math.min(0.30, (c.bridgeIds.size - 2) * 0.12)
      }

      // 只有一首种子、一个平台说「像」，又是没听过的歌手：平台常拿冷门歌凑数，降权（单曲电台本来就靠它，不降）
      if (!isSingleRadio && c.channel === 'sim' && c.channels.size <= 1 && c.seedKeys.size <= 1 && c.platforms.size <= 1 && c.bridgeIds.size <= 1 && !highAff) {
        c.score *= singersOf(c.song.singer).some(n => profile.knownArtists.has(cleanSingerName(n))) ? 0.8 : 0.45
      }

      // 3. 热度质量校准（单歌单单种子低热杂曲直接拦截，单通道单种子低热降权，高热度经典温和加分）
      if (typeof c.pop === 'number' && c.pop > 0) {
        if (c.channel === 'co' && c.coHits <= 1 && c.channels.size <= 1 && c.seedKeys.size <= 1 && !highAff && c.pop < 45) {
          continue
        }
        if (c.channels.size <= 1 && c.seedKeys.size <= 1 && c.pop < 30) {
          c.score *= 0.5
        } else if (c.pop >= 75) {
          c.score *= 1.12
        }
      }

      // 4. 元数据与用户口味指纹一致度（语种护栏 / 细分曲风 / 年代）
      if (hasLangProfile) {
        const lang = detectCandidateLanguage(c.song, key, c.bucketIds)
        if (lang) {
          const share = fingerprint.languageDist[lang] ?? 0
          // 推荐模式语种护栏：极冷门语种(<2%)必须至少 2 首不同种子共同佐证或高亲和歌手，否则直接跳过（跨语种发现留给探索模式）
          if (enableLangGuard && share < 0.02 && !highAff && c.seedKeys.size < 2) {
            continue
          }
          if (share >= 0.15) c.score += 0.08 * share
          else if (share < 0.02 && c.channel === 'co' && c.coHits <= 1) c.score *= 0.55
          else if (share < 0.02 && c.channels.size <= 1 && c.seedKeys.size <= 1) c.score *= 0.8
        }
      }
      if (hasGenreProfile) {
        const specificGenres = [...c.bucketIds].filter(id => id !== 'genre_pop' && BUCKET_MAP.get(id)?.dim === 'genre')
        if (specificGenres.length) {
          const bestShare = Math.max(...specificGenres.map(id => fingerprint.genreDist[id] ?? 0))
          if (bestShare >= 0.15) c.score *= 1 + Math.min(0.22, bestShare * 0.35)
          else if (bestShare < 0.03 && c.channels.size <= 1 && c.seedKeys.size <= 1) c.score *= 0.72
        }
      }
      if (hasEraProfile) {
        const eras = [...c.bucketIds].filter(id => BUCKET_MAP.get(id)?.dim === 'era')
        if (eras.length) {
          const bestEra = Math.max(...eras.map(id => fingerprint.eraDist[id] ?? 0))
          if (bestEra >= 0.15) c.score += 0.05 * bestEra
        }
      }

      // 5. 温和歌手亲和 + 可播平台倾向 + 轻微抖动
      const affs = singersOf(c.song.singer).map(n => profile.artists.get(n) ?? 0)
      const maxAff = affs.length ? Math.max(...affs) : 0
      const affNorm = Math.max(0, maxAff) / maxArtistW
      const playability = profile.sourceScores[c.song.source] ?? 0.5
      c.score += 0.12 * affNorm + 0.10 * playability + Math.random() * 0.08

      // 6. 四层负向画像消费（跳过核心口味保护集，小众桶改取最大有效负权防连乘误杀）
      let maxEffBucketW = 0
      for (const bid of c.bucketIds) {
        if (protectedBuckets.has(bid)) continue
        const eff = effectiveNegWeight(recMem.negBuckets, bid, NEG_BUCKET_HALF_LIFE, now)
        if (eff > maxEffBucketW) maxEffBucketW = eff
      }
      if (maxEffBucketW > 0) {
        c.score *= Math.max(0.35, Math.pow(0.75, maxEffBucketW))
      }

      const effNegSingerW = singersOf(c.song.singer).reduce(
        (m, n) => Math.max(m, effectiveNegWeight(recMem.negSingers, cleanSingerName(n), NEG_SINGER_HALF_LIFE, now)),
        0,
      )
      if (effNegSingerW > 0) {
        c.score *= Math.pow(0.55, effNegSingerW)
      }

      const effNegNeighborW = effectiveNegWeight(recMem.negNeighbors, key, NEG_NEIGHBOR_HALF_LIFE, now)
      c.score -= (negative.get(key) ?? 0) + effNegNeighborW * 0.65

      if (affs.length && maxAff < 0) c.score *= 0.35
      out.push(c)
    }
    return out.sort((a, b) => b.score - a.score)
  }

  const primarySorted = finalizeMap(cands)
  const fallbackSorted = finalizeMap(softShownFallback)

  // 按四通道配额 + 单歌单上限 + 单种子硬上限 + 严格歌手上限选出 newTarget 首新歌
  const pickedNew: CandidateAcc[] = []
  const pickedKeys = new Set<string>()
  const artistCounts = new Map<string, number>()
  const seedCounts = new Map<string, number>()
  const playlistCounts = new Map<string, number>()
  const channelCounts: Record<CandidateAcc['channel'], number> = { sim: 0, co: 0, artist: 0, near: 0, tag: 0 }
  const tagChanCap = ch4InjectedCount > 0 ? Math.min(2, Math.floor(newTarget * 0.10)) : 0
  // 用真实听歌数据留出测试：同歌单命中率远高于单曲相似，所以同歌单占大头（单曲电台反过来，围着那首歌转）
  const simChanCap = Math.max(2, Math.ceil(newTarget * (isSingleRadio ? 0.7 : 0.25)))
  const coChanCap = Math.max(3, Math.ceil(newTarget * (isSingleRadio ? 0.4 : 0.5)))
  const artistChanCap = Math.max(2, Math.ceil(newTarget * 0.20))
  const nearChanCap = Math.max(1, Math.round(newTarget * 0.15))

  const fillFrom = (list: CandidateAcc[], perArtistLimit: number, perSeedLimit: number, enforceChannelCap: boolean, simCap = Infinity) => {
    for (const c of list) {
      if (pickedNew.length >= newTarget) break
      const k = nameKey(c.song)
      if (pickedKeys.has(k)) continue
      const a = cleanSingerName(mainSinger(c.song))
      if (a && (artistCounts.get(a) ?? 0) >= perArtistLimit) continue
      // 同歌单那一路按「每张歌单几首」限制（下面），种子只是牵线的；其余按种子限制
      const seedLimit = c.channel === 'co' ? perSeedLimit + 1 : perSeedLimit
      const isAnchor = isSingleRadio && c.primarySeedKey === anchorKey
      if (c.primarySeedKey && !isAnchor && (seedCounts.get(c.primarySeedKey) ?? 0) >= seedLimit) continue
      if (c.channel === 'sim' && channelCounts.sim >= simCap) continue
      // 通道 4 配额为硬上限（<=10% 且最多 2 首），所有轮次严格遵守
      if (c.channel === 'tag' && channelCounts.tag >= tagChanCap) continue
      if (enforceChannelCap) {
        if (c.channel === 'sim' && channelCounts.sim >= simChanCap) continue
        if (c.channel === 'co' && channelCounts.co >= coChanCap) continue
        if (c.channel === 'artist' && channelCounts.artist >= artistChanCap) continue
        if (c.channel === 'near' && channelCounts.near >= nearChanCap) continue
        if (c.playlistId && (playlistCounts.get(c.playlistId) ?? 0) >= 3) continue
      }
      pickedKeys.add(k)
      if (a) artistCounts.set(a, (artistCounts.get(a) ?? 0) + 1)
      if (c.primarySeedKey) seedCounts.set(c.primarySeedKey, (seedCounts.get(c.primarySeedKey) ?? 0) + 1)
      if (c.playlistId) playlistCounts.set(c.playlistId, (playlistCounts.get(c.playlistId) ?? 0) + 1)
      channelCounts[c.channel]++
      pickedNew.push(c)
    }
  }

  // 第一轮：优先未曝光新歌，每歌手最多 1 首 + 每种子最多 2 首 + 渠道均衡
  fillFrom(primarySorted, 1, 2, true)
  // 第二轮：放宽渠道上限，允许同歌手最多 2 首 + 每种子最多 3 首
  if (pickedNew.length < newTarget) fillFrom(primarySorted, 2, 3, false, isSingleRadio ? Infinity : Math.ceil(newTarget * 0.4))
  if (pickedNew.length < newTarget) fillFrom(primarySorted, 2, 3, false)
  // 第三轮：仍不足时才回退到较早曝光过的候选（按曝光时间从早到晚，仍守单种子上限 3 首）
  if (pickedNew.length < newTarget && fallbackSorted.length) {
    fallbackSorted.sort((a, b) => (recentShown[nameKey(a.song)] ?? 0) - (recentShown[nameKey(b.song)] ?? 0))
    fillFrom(fallbackSorted, 2, 3, false)
  }

  if (!isSingleRadio) {
    const keep = new Map<string, ReserveItem>()
    for (const c of primarySorted) {
      if (keep.size >= 60) break
      const k = nameKey(c.song)
      if (pickedKeys.has(k) || keep.has(k) || (c.channel !== 'co' && c.channel !== 'artist' && c.channel !== 'near')) continue
      keep.set(k, { s: stripSongMeta(c.song), c: c.channel, r: c.reason, w: Number(c.bestPart.toFixed(4)), t: now, p: c.playlistId, k: c.primarySeedKey })
    }
    for (const it of getReserve()) {
      if (keep.size >= RESERVE_CAP) break
      const k = nameKey(it.s)
      // 还在池里的老条目保留最初的入池时间，过期自然淘汰
      if (keep.has(k)) keep.get(k)!.t = it.t
      else if (!pickedKeys.has(k)) keep.set(k, it)
    }
    save('recReserve', [...keep.values()])
  }

  // 最终按歌手间距整理新歌顺序，附带隐式血统元数据（剥离 _pop）
  const arrangedNew = arrangeWithArtistSpacing(pickedNew, newTarget, 4)
    .map(item => ({
      ...stripSongMeta(item.song),
      _rec: 1,
      _reason: item.reason,
      _channel: item.channel,
      ...(item.primarySeedKey ? { _seedKey: item.primarySeedKey } : {}),
      ...(item.playlistId ? { _playlistId: item.playlistId } : {}),
      _bucketIds: pickTopBucketIds(item.bucketIds, 4),
    }))

  // 若四路召回极度不足（极少数断网/极端屏蔽导致几乎无候选时），才用冷启动兜底，避免小缺口引入泛化杂曲
  if (arrangedNew.length < Math.min(newTarget, 6)) {
    const extraExKeys = new Set([...excludeKeys, ...arrangedNew.map(nameKey)])
    const extraExIds = new Set([...excludeIds, ...arrangedNew.map(s => s.id)])
    const fill = await coldStartRecommend(newTarget - arrangedNew.length, profile, extraExIds, extraExKeys)
    arrangedNew.push(...fill)
  }

  // 3. 把 ~20% 遗忘曲库爱歌干净地穿插进 80% 新歌里
  const combined = interleaveNewAndForgotten(arrangedNew, forgotten, count)
  recordImpressions(arrangedNew)
  return { mode: 'recommend', songs: combined }
}

// ---------- 模式 3：探索模式（全维度正交反舒适圈发现） ----------

const selectExploreBuckets = (
  fingerprint: TasteFingerprint,
  recMem: RecMemory,
  targetCount = 3,
): TaxonomyBucket[] => {
  const now = Date.now()
  const candidates = EXPLORABLE_BUCKETS.map(bucket => {
    const exp = fingerprint.exposure[bucket.id] ?? 0
    // 跳过用户已高度熟悉的主力舒适区桶（例如 80% 听华语就绝不在探索里放华语）
    const dominantPenalty = exp >= 0.35 ? 0.01 : 1.0
    const inverseExp = 1 / (1 + exp * 8)
    const recentExplore = recMem.explored[bucket.id]
    const exploreCooldown = recentExplore && (now - recentExplore < EXPLORED_COOLDOWN) ? 0.08 : 1.0
    const recentDislike = recMem.dislikedBuckets?.[bucket.id]
    const dislikeCooldown = recentDislike && (now - recentDislike < DISLIKED_BUCKET_COOLDOWN) ? 0.03 : 1.0
    const effNegBucket = effectiveNegWeight(recMem.negBuckets, bucket.id, NEG_BUCKET_HALF_LIFE, now)
    const negBucketFactor = effNegBucket > 0 ? Math.max(0.05, Math.pow(0.45, effNegBucket)) : 1.0
    const indieBoost = bucket.id === 'genre_indie' ? 1.25 : 1.0
    const w = Math.max(0.0005, inverseExp * dominantPenalty * exploreCooldown * dislikeCooldown * negBucketFactor * indieBoost)
    return { bucket, w, exp }
  })

  const pickWeighted = (list: typeof candidates): TaxonomyBucket | null => {
    if (!list.length) return null
    const total = list.reduce((s, x) => s + x.w, 0)
    let r = Math.random() * total
    for (let i = 0; i < list.length; i++) {
      r -= list[i].w
      if (r <= 0) return list[i].bucket
    }
    return list[list.length - 1].bucket
  }

  const chosen: TaxonomyBucket[] = []
  const usedIds = new Set<string>()

  // 正交抽样：先从「曲风」抽 1 个，再从「语种」抽 1 个，最后从「年代或另一曲风（含独立原创）」抽 1 个
  const dimPlans: Array<(b: TaxonomyBucket) => boolean> = [
    b => b.dim === 'genre',
    b => b.dim === 'language',
    b => b.dim === 'era' || b.id === 'genre_indie' || b.dim === 'genre',
  ]

  for (const pred of dimPlans) {
    if (chosen.length >= targetCount) break
    const sub = candidates.filter(c => !usedIds.has(c.bucket.id) && pred(c.bucket) && c.exp < 0.35)
    const fallbackSub = sub.length ? sub : candidates.filter(c => !usedIds.has(c.bucket.id) && pred(c.bucket))
    const pick = pickWeighted(fallbackSub)
    if (pick) {
      chosen.push(pick)
      usedIds.add(pick.id)
    }
  }

  while (chosen.length < targetCount) {
    const rest = candidates.filter(c => !usedIds.has(c.bucket.id))
    const pick = pickWeighted(rest)
    if (!pick) break
    chosen.push(pick)
    usedIds.add(pick.id)
  }

  return chosen
}

export const exploreStream = async(opts: StreamOptions = {}): Promise<StreamResult> => {
  const count = Math.max(1, Math.min(40, opts.count ?? 20))
  const profile = buildProfile()
  const fingerprint = await getTasteFingerprint(profile)
  const recMem = getRecMemory()
  const protectedBuckets = getProtectedCoreBuckets(fingerprint.languageDist, fingerprint.genreDist, fingerprint.eraDist)
  healProtectedNegBuckets(recMem, protectedBuckets)

  const chosenBuckets = selectExploreBuckets(fingerprint, recMem, 3)
  const pageHint = 1 + Math.floor(Math.random() * 3)

  const bucketTracks = await mapLimit(chosenBuckets, 3, async bucket => ({
    bucket,
    tracks: await fetchBucketCandidates(bucket, profile.preferredSources, pageHint).catch(() => []),
  }))

  const excludeIds = new Set<string>(opts.excludeIds ?? [])
  const excludeKeys = new Set<string>()
  for (const s of opts.seeds ?? []) {
    if (s?.id) excludeIds.add(s.id)
    if (s?.name) excludeKeys.add(nameKey(s))
  }

  // 硬性探索纪律：彻底排除曲库所有歌 + 彻底排除所有已知歌手 + 屏蔽噪音/不喜欢/近期曝光
  const filterForBucket = (tracks: any[], bucket: TaxonomyBucket, allowRecentShown: boolean) => {
    const allowInst = bucket.id === 'genre_instrumental' || bucket.id === 'genre_classical' || bucket.id === 'genre_postrock' || bucket.id === 'genre_ost'
    const out: any[] = []
    for (const s of tracks) {
      if (!s?.id || !s.name) continue
      const k = nameKey(s)
      if (!k || k.startsWith('|')) continue
      if (excludeIds.has(s.id) || excludeKeys.has(k)) continue
      if (profile.libraryIds.has(s.id) || profile.libraryKeys.has(k)) continue
      if (profile.knownSongKeys.has(k)) continue
      if (profile.dislikedIds.has(s.id) || profile.dislikedKeys.has(k)) continue
      if (profile.removedIds.has(s.id) || profile.removedKeys.has(k)) continue
      // 严苛限制：歌曲的任意一位演唱者出现在已知歌手或拉黑歌手里，一律排除！
      const songSingers = singersOf(s.singer).map(cleanSingerName).filter(Boolean)
      if (songSingers.some(a => profile.knownArtists.has(a) || profile.dislikedSingers.has(a))) continue
      if (!allowRecentShown && recMem.shown[k]) continue
      if (isNoisySong(s, { allowLive: false, allowInstrumental: allowInst, maxSingers: 5 })) continue
      out.push(s)
    }
    // 结合可播平台排序 + 负向歌手/邻居降权 + 充分洗牌（零熟悉歌手加分！）
    const nowTs = Date.now()
    const scored = out.map(s => {
      const k = nameKey(s)
      const effNegSinger = singersOf(s.singer).reduce(
        (m, n) => Math.max(m, effectiveNegWeight(recMem.negSingers, cleanSingerName(n), NEG_SINGER_HALF_LIFE, nowTs)),
        0,
      )
      const effNegNeighbor = effectiveNegWeight(recMem.negNeighbors, k, NEG_NEIGHBOR_HALF_LIFE, nowTs)
      const base = (profile.sourceScores[s.source] ?? 0.5) * 0.25 + Math.random()
      const r = base * Math.pow(0.55, effNegSinger) - effNegNeighbor * 0.65
      return { s, r }
    })
    scored.sort((a, b) => b.r - a.r)
    return scored.map(x => x.s)
  }

  const queues = bucketTracks.map(({ bucket, tracks }) => ({
    bucket,
    list: filterForBucket(tracks, bucket, false),
  }))

  // 轮询交错拼装（2~3 个正交桶交替出现，每歌手严格最多 1 首！）
  const songs: any[] = []
  const usedKeys = new Set<string>()
  const usedArtists = new Set<string>()

  const roundRobinPull = (srcQueues: typeof queues) => {
    const ptrs = srcQueues.map(() => 0)
    let progressed = true
    while (songs.length < count && progressed) {
      progressed = false
      for (let qi = 0; qi < srcQueues.length && songs.length < count; qi++) {
        const { bucket, list } = srcQueues[qi]
        while (ptrs[qi] < list.length) {
          const s = list[ptrs[qi]++]
          const k = nameKey(s)
          if (usedKeys.has(k)) continue
          const songSingers = singersOf(s.singer).map(cleanSingerName).filter(Boolean)
          if (songSingers.some(a => usedArtists.has(a))) continue
          usedKeys.add(k)
          for (const a of songSingers) usedArtists.add(a)
          const bSet = new Set<string>([bucket.id])
          const meta = getHarvestedTxMeta(k)
          if (meta) for (const b of mapTxMetaToBuckets(meta)) bSet.add(b)
          const lang = detectSongLanguage(s)
          if (lang) bSet.add(lang)
          songs.push({
            ...stripSongMeta(s),
            _rec: 1,
            _bucketId: bucket.id,
            _channel: 'tag',
            _bucketIds: pickTopBucketIds(bSet, 4),
            _reason: bucket.exploreLabel,
          })
          progressed = true
          break
        }
      }
    }
  }

  roundRobinPull(queues)

  // 若过滤后不足，先放宽近期曝光限制（仍严守排除曲库与已知歌手！）
  if (songs.length < Math.min(count, 10)) {
    const relaxedQueues = bucketTracks.map(({ bucket, tracks }) => ({
      bucket,
      list: filterForBucket(tracks, bucket, true),
    }))
    roundRobinPull(relaxedQueues)
  }

  // 若某几个冷门桶网络超时导致曲目偏少，补抽 1 个备选冷门桶
  if (songs.length < Math.min(count, 10)) {
    const triedIds = new Set(chosenBuckets.map(b => b.id))
    const extraBucket = EXPLORABLE_BUCKETS.find(b => !triedIds.has(b.id) && (fingerprint.exposure[b.id] ?? 0) < 0.25 && b.boards.length > 0)
    if (extraBucket) {
      const extraTracks = await fetchBucketCandidates(extraBucket, profile.preferredSources, 1).catch(() => [])
      roundRobinPull([{ bucket: extraBucket, list: filterForBucket(extraTracks, extraBucket, true) }])
    }
  }

  recordExploredBuckets(chosenBuckets.map(b => b.id))
  recordImpressions(songs)
  return {
    mode: 'explore',
    songs,
    buckets: chosenBuckets.map(b => b.label),
  }
}

// ---------- 统一流入口 / 每日推荐 / 向后兼容 radio ----------

export const stream = async(mode: RecMode = 'recommend', opts: StreamOptions = {}): Promise<StreamResult> => {
  if (mode === 'comfort') return comfortStream(opts)
  if (mode === 'explore') return exploreStream(opts)
  return recommendStream(opts)
}

const todayKey = () => {
  const d = new Date(Date.now() - 4 * 3600_000) // 凌晨 4 点换新
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`
}

let dailyPending: Promise<any> | null = null
export const daily = async(force = false) => {
  const cache = load<any>('daily', null)
  if (!force && cache?.date === todayKey() && cache.songs?.length) return cache
  dailyPending ??= (async() => {
    const profile = buildProfile()
    // 点击「换一批」时把当前页面正在看的这 30 首也排除，确保每次换一批都真换新
    const excludeIds = force && Array.isArray(cache?.songs) ? cache.songs.map((s: any) => s?.id).filter(Boolean) : []
    const res = await recommendStream({ count: 30, excludeIds })
    const cold = profile.seeds.length < 3
    const result = {
      date: todayKey(),
      songs: res.songs,
      cold,
      seedCount: Math.min(12, profile.seeds.length),
    }
    if (res.songs.length) save('daily', result)
    return result
  })().finally(() => { dailyPending = null })
  return dailyPending
}

/** 向后兼容包装：委托给统一的 stream() */
export const radio = async(seedSongs: any[] = [], excludeIds: string[] = [], mode: RecMode = 'recommend') => {
  const res = await stream(mode, { seeds: seedSongs, excludeIds, count: 15 })
  return res.songs
}

/** 单曲相似歌曲（双平台相似 + 干净歌手代表作兜底） */
export const similarSongs = async(song: any): Promise<any[]> => {
  if (!song?.name) return []
  const profile = buildProfile()
  const [tx, wy] = await Promise.all([
    txSimilar(song).catch(() => []),
    wySimilar(song).catch(() => []),
  ])
  const merged = new Map<string, any>()
  const seedKey = nameKey(song)
  for (const s of [...tx, ...wy]) {
    const k = nameKey(s)
    if (!k || k === seedKey) continue
    const prev = merged.get(k)
    if (!prev || (profile.sourceScores[s.source] ?? 0.5) > (profile.sourceScores[prev.source] ?? 0.5)) {
      merged.set(k, s)
    }
  }
  if (merged.size >= 5) return [...merged.values()].map(stripSongMeta)
  const singer = mainSinger(song)
  if (!singer) return [...merged.values()].map(stripSongMeta)
  const artistList = await artistTopSongs(singer, profile.preferredSources).catch(() => [])
  for (const s of artistList) {
    const k = nameKey(s)
    if (!k || k === seedKey || merged.has(k)) continue
    merged.set(k, s)
  }
  return [...merged.values()].map(stripSongMeta)
}

// ---------- 口味摘要（供前端 UI 展示，秒返） ----------

export const profileSummary = async() => {
  const profile = buildProfile()
  const fp = await getTasteFingerprint(profile, true)
  const topTags = Object.entries(fp.genreDist)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([id]) => BUCKET_MAP.get(id)?.label)
    .filter((v): v is string => !!v)
  const topLanguages = Object.entries(fp.languageDist)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([id]) => BUCKET_MAP.get(id)?.label)
    .filter((v): v is string => !!v)
  return {
    topTags,
    topLanguages,
    comfortCount: profile.comfortPool.length,
    seedCount: profile.seeds.length,
  }
}

// ---------- 发现页 ----------

export const discover = async() => {
  const profile = buildProfile()
  const fp = await getTasteFingerprint(profile, true)
  const artistNames = profile.topArtists.slice(0, 8).map(a => a[0])
  const picks = [...artistNames].sort(() => Math.random() - 0.5).slice(0, 2)

  // 叠加 1 组匹配主口味高占比标签的网易云精品歌单（高质量带封面，减少粉丝水军歌单）
  const topGenreId = Object.entries(fp.genreDist)
    .filter(([id, share]) => id !== 'genre_pop' && share >= 0.15)
    .sort((a, b) => b[1] - a[1])[0]?.[0]
  const topBucket = topGenreId ? BUCKET_MAP.get(topGenreId) : undefined

  const [artistForYou, tagForYou, hotListsRaw] = await Promise.all([
    Promise.all(picks.map(async name => {
      const src = (profile.sourceScores.wy ?? 0.5) >= (profile.sourceScores.tx ?? 0.5)
        ? (Math.random() < 0.6 ? 'wy' : 'tx')
        : (Math.random() < 0.6 ? 'tx' : 'wy')
      try {
        const r = await searchSongLists(src, name, 1, 10)
        return (r.list ?? [])
          .filter((l: any) => l?.id && l.name && !isNoiseTag(l.name))
          .sort((a: any, b: any) => (Number(b.play_num) || 0) - (Number(a.play_num) || 0))
          .slice(0, 4)
          .map((l: any) => ({ ...l, _reason: `因为你常听 ${name}` }))
      } catch { return [] }
    })),
    topBucket?.wyTags.length
      ? wyHighQuality(topBucket.wyTags[0], 6)
        .then(list => list.slice(0, 4).map(pl => ({
          id: pl.id,
          source: 'wy',
          name: pl.name,
          img: pl.img ?? '',
          total: pl.trackCount,
          play_num: pl.playCount,
          play_count: pl.playCount > 10000 ? `${Math.trunc(pl.playCount / 1000) / 10}万` : String(pl.playCount),
          _reason: `符合你的「${topBucket.label}」口味`,
        })))
        .catch(() => [])
      : Promise.resolve([]),
    Promise.all([
      songLists('wy', null, null, 1).then(r => r.list.filter((l: any) => !isNoiseTag(l.name)).slice(0, 6)).catch(() => []),
      songLists('tx', null, null, 1).then(r => r.list.filter((l: any) => !isNoiseTag(l.name)).slice(0, 6)).catch(() => []),
      songLists('kg', null, null, 1).then(r => r.list.filter((l: any) => !isNoiseTag(l.name)).slice(0, 6)).catch(() => []),
    ]),
  ])

  const seenPl = new Set<string>()
  const forYouLists = [...tagForYou, ...artistForYou.flat()].filter(l => {
    const k = `${l.source}_${l.id}`
    if (seenPl.has(k)) return false
    seenPl.add(k)
    return true
  }).slice(0, 12)

  const hot: any[] = []
  for (let i = 0; i < 6; i++) for (const l of hotListsRaw) if (l[i]) hot.push(l[i])
  return {
    hasProfile: profile.seeds.length >= 3,
    topArtists: profile.topArtists.slice(0, 8).map(a => a[0]),
    forYouLists,
    hotLists: hot.slice(0, 12),
  }
}

// ---------- 四层「不喜欢」同类降权 + 撤销回滚 ----------

interface DislikeUndoSnapshot {
  token: string
  t: number
  lastWriteT: number
  cancelled: boolean
  wholeSinger: boolean
  songId: string
  songKey: string
  addedSinger?: string
  singerExistedBefore: boolean
  prevDislikedSong: any
  prevStat?: { skips: number, lastSkip?: number, skipStreak?: number }
  dislikedBucketKey?: string
  prevDislikedBucketT?: number
  syncNegBuckets: NegDeltaRecord[]
  syncNegSingers: NegDeltaRecord[]
  syncNegSeeds: NegDeltaRecord[]
  syncNegPlaylists: NegDeltaRecord[]
  asyncNegBuckets: NegDeltaRecord[]
  asyncNegNeighbors: NegDeltaRecord[]
  removedDaily?: Array<{ index: number, song: any }>
  dailyDate?: string
}

const MAX_UNDO_SNAPSHOTS = 10
let dislikeTokenSeq = 0
const dislikeUndoHistory = new Map<string, DislikeUndoSnapshot>()

const recordUndoSnapshot = (snap: DislikeUndoSnapshot) => {
  dislikeUndoHistory.set(snap.token, snap)
  while (dislikeUndoHistory.size > MAX_UNDO_SNAPSHOTS) {
    const oldest = dislikeUndoHistory.keys().next().value
    if (!oldest) break
    dislikeUndoHistory.delete(oldest)
  }
}

const getSyncDistributions = (profile?: UserProfile): {
  langDist: Record<string, number>
  genreDist: Record<string, number>
  eraDist: Record<string, number>
} => {
  const cached = tasteMemCache ?? load<TasteFingerprint | null>('recTaste', null)
  if (cached && cached.sig?.startsWith(TASTE_VER) && Object.keys(cached.languageDist ?? {}).length > 0) {
    return {
      langDist: cached.languageDist ?? {},
      genreDist: cached.genreDist ?? {},
      eraDist: cached.eraDist ?? {},
    }
  }
  const local = buildLocalTasteSignals(profile ?? buildProfile())
  const localGenre = normalizeDist(local.genreRaw)
  const localEra = normalizeDist(local.eraRaw)
  return {
    langDist: normalizeDist(local.langRaw),
    genreDist: Object.keys(localGenre).length ? localGenre : (cached?.genreDist ?? {}),
    eraDist: localEra,
  }
}

const extractSongBucketsForDislike = (song: any): string[] => {
  const out = new Set<string>()
  if (Array.isArray(song?._bucketIds)) {
    for (const id of song._bucketIds) if (typeof id === 'string' && BUCKET_MAP.has(id)) out.add(id)
  }
  if (typeof song?._bucketId === 'string' && BUCKET_MAP.has(song._bucketId)) {
    out.add(song._bucketId)
  }
  const k = nameKey(song)
  if (k && !k.startsWith('|')) {
    const meta = getHarvestedTxMeta(k)
    if (meta) {
      for (const bid of mapTxMetaToBuckets(meta)) if (BUCKET_MAP.has(bid)) out.add(bid)
    }
  }
  const lang = detectSongLanguage(song)
  if (lang && BUCKET_MAP.has(lang)) out.add(lang)
  return [...out]
}

const rollbackWeightedEntries = (
  map: Record<string, NegWeightEntry> | undefined,
  records: NegDeltaRecord[],
) => {
  if (!map || !records.length) return
  for (let i = records.length - 1; i >= 0; i--) {
    const { key, prev, delta, writtenT, writtenW } = records[i]
    const cur = map[key]
    if (!cur) continue
    if (cur.t === writtenT && Math.abs(cur.w - writtenW) < 0.001) {
      if (prev) map[key] = { ...prev }
      else delete map[key]
    } else {
      const nextW = cur.w - delta
      if (nextW <= 0.02) delete map[key]
      else map[key] = { w: Number(nextW.toFixed(4)), t: cur.t }
    }
  }
}

export const dislike = (song: any, wholeSinger = false, mode?: RecMode): DislikeResult => {
  if (!song) return { ok: true, token: '', affectedBuckets: [] }
  const d = getDislikes()
  d.songs ??= {}
  d.singers ??= []
  const now = Date.now()
  const token = `dl_${now}_${++dislikeTokenSeq}`
  const singerName = mainSinger(song) || undefined
  const songKey = nameKey(song)
  const songId = song.id ? String(song.id) : ''

  const snap: DislikeUndoSnapshot = {
    token,
    t: now,
    lastWriteT: now,
    cancelled: false,
    wholeSinger,
    songId,
    songKey,
    addedSinger: undefined,
    singerExistedBefore: false,
    prevDislikedSong: songId && songId in d.songs ? { ...d.songs[songId] } : undefined,
    syncNegBuckets: [],
    syncNegSingers: [],
    syncNegSeeds: [],
    syncNegPlaylists: [],
    asyncNegBuckets: [],
    asyncNegNeighbors: [],
  }

  // 0. 保留原有拉黑歌曲/歌手 + 扣 stats 跳过
  if (wholeSinger) {
    if (singerName) {
      snap.addedSinger = singerName
      snap.singerExistedBefore = d.singers.includes(singerName)
      if (!snap.singerExistedBefore) d.singers.push(singerName)
    }
  } else if (songId) {
    d.songs[songId] = {
      id: songId,
      name: song.name,
      singer: song.singer,
      source: song.source,
      songmid: song.songmid,
      songId: song.songId,
      t: now,
    }
    // 记入跳过惩罚（不刷新 st.last！）
    const stats = getStats()
    const st = stats.songs[songId]
    if (st) {
      snap.prevStat = { skips: st.skips, lastSkip: st.lastSkip, skipStreak: st.skipStreak }
      st.skips += 2
      st.lastSkip = now
      st.skipStreak = (st.skipStreak ?? 0) + 2
      save('stats', stats)
    }
  }
  save('dislikes', d)

  // 四层同类降权（不分 explore / recommend，一律执行）
  const mem = getRecMemory()
  mem.dislikedBuckets ??= {}
  mem.negBuckets ??= {}
  mem.negSingers ??= {}
  mem.negSeeds ??= {}
  mem.negPlaylists ??= {}
  mem.negNeighbors ??= {}

  const { langDist, genreDist, eraDist } = getSyncDistributions()
  const protectedBuckets = getProtectedCoreBuckets(langDist, genreDist, eraDist)

  // (1) 特征桶降权：保护集内的主力语种/风格/年代桶直接跳过；仅对非主力小众桶写入 delta=0.8、maxW=3.0
  const rawAffectedBuckets = extractSongBucketsForDislike(song)
  const affectedBuckets: string[] = []
  for (const bid of rawAffectedBuckets) {
    if (protectedBuckets.has(bid)) continue
    const b = BUCKET_MAP.get(bid)
    if (!b) continue
    const rec = addNegWeight(mem.negBuckets, bid, 0.8, NEG_BUCKET_HALF_LIFE, now, 3.0)
    if (rec) {
      snap.syncNegBuckets.push(rec)
      affectedBuckets.push(bid)
    }
  }

  // 探索模式里点「不喜欢」：继续保持该探索桶 7 天冷却
  if (mode === 'explore' || song._bucketId) {
    const bucketId = song._bucketId || detectSongLanguage(song)
    if (bucketId && BUCKET_MAP.has(bucketId)) {
      snap.dislikedBucketKey = bucketId
      snap.prevDislikedBucketT = mem.dislikedBuckets[bucketId]
      mem.dislikedBuckets[bucketId] = now
    }
  }

  // (2) 歌手软降权：将所有参与歌手写入 negSingers（w += 1.2）
  const allSingers = [...new Set(singersOf(song.singer).map(cleanSingerName).filter(Boolean))]
  for (const cs of allSingers) {
    const rec = addNegWeight(mem.negSingers, cs, 1.2, NEG_SINGER_HALF_LIFE, now)
    if (rec) snap.syncNegSingers.push(rec)
  }

  // (3) 召回溯源降权：_seedKey -> negSeeds (+1.0)，_playlistId -> negPlaylists (+1.5)
  const seedKey = typeof song._seedKey === 'string' && song._seedKey.trim() ? song._seedKey.trim() : undefined
  const playlistId = typeof song._playlistId === 'string' && song._playlistId.trim() ? song._playlistId.trim() : undefined
  if (seedKey) {
    const rec = addNegWeight(mem.negSeeds, seedKey, 1.0, NEG_SEED_HALF_LIFE, now)
    if (rec) snap.syncNegSeeds.push(rec)
  }
  if (playlistId) {
    const rec = addNegWeight(mem.negPlaylists, playlistId, 1.5, NEG_PLAYLIST_HALF_LIFE, now)
    if (rec) snap.syncNegPlaylists.push(rec)
  }

  saveRecMemory(mem)

  // 立刻从今日缓存的每日推荐里剔除（并记录被删曲目以便撤销恢复）
  const cache = load<any>('daily', null)
  if (cache?.songs) {
    const targetSinger = cleanSingerName(mainSinger(song))
    const removed: Array<{ index: number, song: any }> = []
    const kept: any[] = []
    cache.songs.forEach((s: any, idx: number) => {
      const hit = wholeSinger
        ? singersOf(s.singer).some(n => cleanSingerName(n) === targetSinger)
        : (s.id === song.id || nameKey(s) === songKey)
      if (hit) removed.push({ index: idx, song: s })
      else kept.push(s)
    })
    if (removed.length) {
      snap.removedDaily = removed
      snap.dailyDate = cache.date
      cache.songs = kept
      save('daily', cache)
    }
  }

  recordUndoSnapshot(snap)

  // (4) 异步负向邻域扩散（fire-and-forget，绝不阻塞返回！）
  const affectedSet = new Set(affectedBuckets)
  void (async() => {
    try {
      const [txList, wyList, simiPls] = await Promise.all([
        txSimilar(song).catch(() => []),
        wySimilar(song).catch(() => []),
        wySimiPlaylists(song).catch(() => []),
      ])
      if (snap.cancelled) return

      // 交替合并双平台前 15 首相似邻居写入 negNeighbors
      const neighborKeys: string[] = []
      const seenN = new Set<string>(songKey ? [songKey] : [])
      const maxLen = Math.max(txList.length, wyList.length)
      for (let i = 0; i < maxLen && neighborKeys.length < 15; i++) {
        for (const srcList of [txList, wyList]) {
          const item = srcList[i]
          if (!item) continue
          const nk = nameKey(item)
          if (!nk || nk.startsWith('|') || seenN.has(nk)) continue
          seenN.add(nk)
          neighborKeys.push(nk)
          if (neighborKeys.length >= 15) break
        }
      }

      // 聚合 simiPlaylist 高频细分曲风/年代标签（跳过所有核心保护集桶）
      const tagCounts = new Map<string, number>()
      for (const pl of simiPls) {
        if (!pl?.tags?.length) continue
        const plBuckets = new Set<string>()
        for (const tag of pl.tags) {
          for (const bid of matchBucketsFromTag(tag)) {
            if (protectedBuckets.has(bid) || affectedSet.has(bid)) continue
            const b = BUCKET_MAP.get(bid)
            if (!b || (b.dim !== 'genre' && b.dim !== 'era')) continue
            plBuckets.add(bid)
          }
        }
        for (const bid of plBuckets) tagCounts.set(bid, (tagCounts.get(bid) ?? 0) + 1)
      }
      const minHits = simiPls.length >= 2 ? 2 : 1
      const highFreqBuckets = [...tagCounts.entries()]
        .filter(([, c]) => c >= minHits)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([bid]) => bid)

      if (!neighborKeys.length && !highFreqBuckets.length) return
      if (snap.cancelled) return

      const asyncNow = Date.now()
      const freshMem = getRecMemory()
      freshMem.negNeighbors ??= {}
      freshMem.negBuckets ??= {}
      neighborKeys.forEach((nk, idx) => {
        const w = Number((1.0 / (1 + idx / 8)).toFixed(4))
        const rec = addNegWeight(freshMem.negNeighbors!, nk, w, NEG_NEIGHBOR_HALF_LIFE, asyncNow)
        if (rec) snap.asyncNegNeighbors.push(rec)
      })
      for (const bid of highFreqBuckets) {
        const rec = addNegWeight(freshMem.negBuckets!, bid, 0.45, NEG_BUCKET_HALF_LIFE, asyncNow, 3.0)
        if (rec) snap.asyncNegBuckets.push(rec)
      }
      snap.lastWriteT = Math.max(snap.lastWriteT, asyncNow)
      saveRecMemory(freshMem)
    } catch {}
  })()

  return {
    ok: true,
    token,
    affectedBuckets,
    ...(seedKey ? { seedKey } : {}),
    ...(playlistId ? { playlistId } : {}),
    ...(singerName ? { singer: singerName } : {}),
  }
}

export const undoDislike = (song: any, token?: string, wholeSinger = false): { ok: boolean } => {
  const snap = token ? dislikeUndoHistory.get(token) : undefined
  if (snap) {
    snap.cancelled = true
    dislikeUndoHistory.delete(token!)

    // 1. 回滚 dislikes
    const d = getDislikes()
    d.songs ??= {}
    d.singers ??= []
    if (snap.wholeSinger || wholeSinger) {
      const target = cleanSingerName(snap.addedSinger || mainSinger(song))
      if (!snap.singerExistedBefore && target) {
        d.singers = d.singers.filter(s => cleanSingerName(s) !== target)
      }
    }
    if (!snap.wholeSinger && snap.songId) {
      if (snap.prevDislikedSong !== undefined) d.songs[snap.songId] = snap.prevDislikedSong
      else delete d.songs[snap.songId]
    }
    save('dislikes', d)

    // 2. 精确回滚 stats
    if (snap.prevStat && snap.songId) {
      const stats = getStats()
      const st = stats.songs[snap.songId]
      if (st) {
        st.skips = Math.max(0, st.skips - 2)
        if (snap.prevStat.lastSkip !== undefined) st.lastSkip = snap.prevStat.lastSkip
        else delete st.lastSkip
        if (snap.prevStat.skipStreak !== undefined) st.skipStreak = snap.prevStat.skipStreak
        else delete st.skipStreak
        save('stats', stats)
      }
    }

    // 3. 精确回滚 recMemory（先滚异步扩散再滚同步写入）
    const mem = getRecMemory()
    rollbackWeightedEntries(mem.negNeighbors, snap.asyncNegNeighbors)
    rollbackWeightedEntries(mem.negBuckets, snap.asyncNegBuckets)
    rollbackWeightedEntries(mem.negBuckets, snap.syncNegBuckets)
    rollbackWeightedEntries(mem.negSingers, snap.syncNegSingers)
    rollbackWeightedEntries(mem.negSeeds, snap.syncNegSeeds)
    rollbackWeightedEntries(mem.negPlaylists, snap.syncNegPlaylists)
    if (snap.dislikedBucketKey && mem.dislikedBuckets) {
      if (snap.prevDislikedBucketT !== undefined) mem.dislikedBuckets[snap.dislikedBucketKey] = snap.prevDislikedBucketT
      else delete mem.dislikedBuckets[snap.dislikedBucketKey]
    }
    saveRecMemory(mem)

    // 4. 恢复被从今日推荐剔除的歌曲
    if (snap.removedDaily?.length && snap.dailyDate) {
      const cache = load<any>('daily', null)
      if (cache?.date === snap.dailyDate && Array.isArray(cache.songs)) {
        const existingIds = new Set(cache.songs.map((s: any) => s?.id))
        for (const item of snap.removedDaily) {
          if (item.song?.id && !existingIds.has(item.song.id)) {
            cache.songs.splice(Math.min(item.index, cache.songs.length), 0, item.song)
            existingIds.add(item.song.id)
          }
        }
        save('daily', cache)
      }
    }

    return { ok: true }
  }

  // Fallback：token 不在内存时安全移除 dislikes 并对 stats / recMemory 做安全减量
  if (!song) return { ok: false }
  const d = getDislikes()
  d.songs ??= {}
  d.singers ??= []
  const targetKey = nameKey(song)
  if (wholeSinger) {
    const targetSinger = cleanSingerName(mainSinger(song))
    if (targetSinger) d.singers = d.singers.filter(s => cleanSingerName(s) !== targetSinger)
  } else {
    if (song.id) delete d.songs[song.id]
    for (const [id, info] of Object.entries(d.songs)) {
      if (info && nameKey(info) === targetKey) delete d.songs[id]
    }
  }
  save('dislikes', d)

  if (!wholeSinger && song.id) {
    const stats = getStats()
    const st = stats.songs[song.id]
    if (st) {
      st.skips = Math.max(0, st.skips - 2)
      st.skipStreak = Math.max(0, (st.skipStreak ?? 0) - 2)
      save('stats', stats)
    }
  }

  const mem = getRecMemory()
  const safeDec = (map: Record<string, NegWeightEntry> | undefined, key: string, delta: number) => {
    if (!map || !key || !map[key]) return
    const nw = map[key].w - delta
    if (nw <= 0.02) delete map[key]
    else map[key] = { w: Number(nw.toFixed(4)), t: map[key].t }
  }
  const { langDist, genreDist, eraDist } = getSyncDistributions()
  const protectedBuckets = getProtectedCoreBuckets(langDist, genreDist, eraDist)
  for (const bid of extractSongBucketsForDislike(song)) {
    if (protectedBuckets.has(bid)) continue
    const b = BUCKET_MAP.get(bid)
    if (!b) continue
    safeDec(mem.negBuckets, bid, 0.8)
  }
  for (const cs of new Set(singersOf(song.singer).map(cleanSingerName).filter(Boolean))) {
    safeDec(mem.negSingers, cs, 1.2)
  }
  if (typeof song._seedKey === 'string' && song._seedKey.trim()) safeDec(mem.negSeeds, song._seedKey.trim(), 1.0)
  if (typeof song._playlistId === 'string' && song._playlistId.trim()) safeDec(mem.negPlaylists, song._playlistId.trim(), 1.5)
  if (typeof song._bucketId === 'string' && mem.dislikedBuckets) delete mem.dislikedBuckets[song._bucketId]
  saveRecMemory(mem)

  return { ok: true }
}
