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
  detectSongLanguage,
  isNoiseTag,
  isNoisyTitle,
  mainSinger,
  mapTxMetaToBuckets,
  matchBucketsFromTag,
  matchBucketsFromText,
  nameKey,
  singersOf,
  type TaxonomyBucket,
} from './recTaxonomy'
import {
  artistTopSongs,
  fetchBucketCandidates,
  fetchWyPlaylistTracks,
  getAllHarvestedTxMeta,
  searchCoOccurrencePlaylists,
  sortSourcesByPreference,
  txSimilar,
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
}

const DAY = 86400_000
const HOUR = 3600_000

/** sp = 从搜索结果点开播放的次数；days = 在多少个不同日子里听过；lastSkip / skipStreak / partialSkips = 跳过负反馈 */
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
}

interface Stats {
  songs: Record<string, SongStat>
  recent: Array<{ id: string, t: number }>
}

export interface RecMemory {
  shown: Record<string, number>
  explored: Record<string, number>
  dislikedBuckets?: Record<string, number>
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

// ---------- 曝光记忆 & 探索冷却（落盘 recMemory，通过 Veya Sync 键 R 同步） ----------

const MAX_SHOWN = 250
const MAX_EXPLORED = 30
const SHOWN_TTL = 7 * DAY
const EXPLORED_COOLDOWN = 3 * DAY
const DISLIKED_BUCKET_COOLDOWN = 7 * DAY

const pruneRecMemory = (mem: RecMemory, now = Date.now()): RecMemory => {
  const cleanRecord = (rec: Record<string, number> | undefined, ttl: number, cap: number) => {
    const entries = Object.entries(rec ?? {})
      .filter(([k, t]) => k && typeof t === 'number' && Number.isFinite(t) && now - t < ttl)
      .sort((a, b) => b[1] - a[1])
      .slice(0, cap)
    return Object.fromEntries(entries)
  }
  return {
    shown: cleanRecord(mem?.shown, SHOWN_TTL, MAX_SHOWN),
    explored: cleanRecord(mem?.explored, 7 * DAY, MAX_EXPLORED),
    dislikedBuckets: cleanRecord(mem?.dislikedBuckets, 14 * DAY, MAX_EXPLORED),
  }
}

const getRecMemory = (): RecMemory => {
  const raw = load<RecMemory>('recMemory', { shown: {}, explored: {}, dislikedBuckets: {} })
  return pruneRecMemory(raw)
}

const saveRecMemory = (mem: RecMemory) => {
  save('recMemory', pruneRecMemory(mem))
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

// ---------- 记录听歌行为（兼容旧签名 record(song, type, from) 与新签名 record(song, { type, from, partial })） ----------

export const record = (song: any, evOrType: 'play' | 'done' | 'skip' | RecordEvent, legacyFrom?: string) => {
  if (!song?.id) return
  const type = typeof evOrType === 'string' ? evOrType : evOrType?.type
  const from = typeof evOrType === 'string' ? legacyFrom : evOrType?.from
  const partial = typeof evOrType === 'object' && evOrType ? !!evOrType.partial : false
  if (type !== 'play' && type !== 'done' && type !== 'skip') return

  const stats = getStats()
  const now = Date.now()
  const st = stats.songs[song.id] ??= { s: song, plays: 0, done: 0, skips: 0, last: 0, first: now }
  st.s = song

  if (type === 'play') {
    st.last = now
    st.plays++
    if (from === 'search') st.sp = (st.sp ?? 0) + 1
    const day = new Date(now).toDateString()
    if (st.day !== day) {
      st.day = day
      st.days = (st.days ?? 0) + 1
    }
    stats.recent = stats.recent.filter(r => r.id !== song.id)
    stats.recent.unshift({ id: song.id, t: now })
    if (stats.recent.length > 300) stats.recent.length = 300
  } else if (type === 'done') {
    st.last = now
    st.done++
    st.skipStreak = 0
  } else if (type === 'skip') {
    // 关键修复：跳过绝不覆盖 st.last，防止把跳过歌顶到「最近播放」顶部并刷新衰减
    st.skips++
    st.lastSkip = now
    st.skipStreak = (st.skipStreak ?? 0) + 1
    if (partial) st.partialSkips = (st.partialSkips ?? 0) + 1
  }

  const ids = Object.keys(stats.songs)
  if (ids.length > 6000) {
    ids.sort((a, b) => Math.max(stats.songs[a].last, stats.songs[a].lastSkip ?? 0) - Math.max(stats.songs[b].last, stats.songs[b].lastSkip ?? 0))
    const keep = new Set(stats.recent.map(r => r.id))
    for (const id of ids.slice(0, 1000)) if (!keep.has(id)) delete stats.songs[id]
  }
  save('stats', stats)
}

export const recentSongs = () => {
  const stats = mergedStats()
  return stats.recent.map(r => stats.songs[r.id] && { ...stats.songs[r.id].s, _playedAt: r.t }).filter(Boolean)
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
  save('statsRemote', {}, true)
  save('daily', null, true)
  save('recMemory', { shown: {}, explored: {}, dislikedBuckets: {} }, true)
  save('recTaste', null, true)
  tasteMemCache = null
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
  inComfort: boolean
  primaryListName: string
  listCount: number
  downloaded: boolean
  plays: number
  done: number
  skips: number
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
  listPool: ScoredEntry[]
  historyPool: ScoredEntry[]
  comfortPool: ScoredEntry[]
  artists: Map<string, number>
  topArtists: Array<[string, number]>
  libraryIds: Set<string>
  libraryKeys: Set<string>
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
        inComfort: false,
        primaryListName: '',
        listCount: 0,
        downloaded: dl,
        plays: 0,
        done: 0,
        skips: 0,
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
  const statSpByKey = new Map<string, number>()
  const statDaysByKey = new Map<string, number>()
  for (const [id, st] of Object.entries(stats.songs)) {
    if (!st?.s) continue
    const entry = ensureEntry(st.s)
    if (!entry) continue
    entry.ids.add(id)
    entry.plays += st.plays ?? 0
    entry.done += st.done ?? 0
    entry.skips += st.skips ?? 0
    if ((st.last ?? 0) > entry.last) entry.last = st.last
    if ((st.lastSkip ?? 0) > entry.lastSkip) entry.lastSkip = st.lastSkip
    if ((st.skipStreak ?? 0) > entry.skipStreak) entry.skipStreak = st.skipStreak ?? 0
    if (st.sp) statSpByKey.set(entry.key, (statSpByKey.get(entry.key) ?? 0) + st.sp)
    if (st.days) statDaysByKey.set(entry.key, (statDaysByKey.get(entry.key) ?? 0) + st.days)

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
      for (const a of singersOf(song.singer)) {
        const ca = cleanSingerName(a)
        if (ca) knownArtists.add(ca)
      }
      if (seenInList.has(entry.key)) continue
      seenInList.add(entry.key)
      entry.listCount++
      if (isLove) entry.inLove = true
      else if (isCustom) entry.inCustom = true
      else if (isCollected) entry.inCollected = true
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

  // 3. 计算最终分（先算对数播放分 + 曲库加分，再统一扣跳过惩罚！）
  let liveCount = 0
  let instCount = 0
  let libTotal = 0

  const artists = new Map<string, number>()
  const entries: ScoredEntry[] = []

  for (const e of byKey.values()) {
    const inAnyList = e.inLove || e.inCustom || e.inCollected
    // dislikes 全局生效；list.removed 仅在歌曲不属于任何当前歌单时生效（避免从导入歌单删歌误伤「我喜欢」）
    const banned = isDislikedSong(e.song, e.key) || (!inAnyList && isRemovedSong(e.song, e.key))
    const sp = statSpByKey.get(e.key) ?? 0
    const days = statDaysByKey.get(e.key) ?? 1

    if (inAnyList) {
      libTotal++
      if (isNoisyTitle(e.song.name, { allowLive: false, allowInstrumental: true }) && !isNoisyTitle(e.song.name, { allowLive: true, allowInstrumental: true })) liveCount++
      if (isNoisyTitle(e.song.name, { allowLive: true, allowInstrumental: false }) && !isNoisyTitle(e.song.name, { allowLive: true, allowInstrumental: true })) instCount++
    }

    // 对数缩放播放分（半衰期 30 天）
    const ageDays = e.last > 0 ? Math.max(0, (now - e.last) / DAY) : 365
    const decay = 0.25 + 0.75 * Math.pow(0.5, ageDays / 30)
    let playScore = Math.log1p(e.done * 1.2 + e.plays * 0.25) * decay

    // 主动搜索听歌信号：只搜一次没听完且未收藏当好奇点击；听完/收藏给明确加分
    if (sp > 0) {
      if (!e.done && !inAnyList) {
        playScore = 0
      } else if (inAnyList || e.done > e.skips) {
        e.searched = inAnyList || e.done >= 2 || days >= 2
        playScore += e.searched ? 1.1 : 0.35
      }
    }

    // 曲库基础分
    let baseLib = 0
    if (e.inLove) baseLib += 3.0
    else if (e.inCustom) baseLib += 1.8
    else if (e.inCollected) baseLib += 1.3
    if (e.listCount > 1) baseLib += Math.min(1.2, (e.listCount - 1) * 0.4)
    if (e.downloaded) baseLib += 0.5

    // 跳过惩罚扣在曲库加分之后！确保歌单里总被跳过的歌大幅降权
    let skipPenalty = e.skips * 0.9 + e.skipStreak * 0.6
    if (e.lastSkip > 0 && now - e.lastSkip < 48 * HOUR) skipPenalty += 1.5

    e.playScore = playScore
    e.baseLib = baseLib
    e.skipPenalty = skipPenalty
    e.w = playScore + baseLib - skipPenalty

    if (banned) continue

    // 更新歌手亲和度（含跳过负分贡献，但不让极少量跳过把整位歌手打成负无穷）
    for (const singer of singersOf(e.song.singer)) {
      const delta = e.w >= 0 ? e.w : Math.max(-2.0, e.w * 0.5)
      artists.set(singer, (artists.get(singer) ?? 0) + delta)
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

  const seeds = entries.filter(e => e.w > 0.35 && e.skipStreak === 0 && (e.lastSkip === 0 || now - e.lastSkip > 24 * HOUR))
    .sort((a, b) => b.w - a.w)

  const lovePool = seeds.filter(e => e.inLove)
  const listPool = seeds.filter(e => !e.inLove && (e.inCustom || e.inCollected))
  const historyPool = seeds.filter(e => !e.inLove && !e.inCustom && !e.inCollected && e.done >= 1)
  const comfortPool = entries.filter(e => e.inComfort)

  const topArtists = [...artists.entries()].filter(([, w]) => w > 0.3).sort((a, b) => b[1] - a[1])

  return {
    entries,
    byKey,
    seeds,
    lovePool,
    listPool,
    historyPool,
    comfortPool,
    artists,
    topArtists,
    libraryIds,
    libraryKeys,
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

const weightedPickUniqueArtist = (
  pool: ScoredEntry[],
  count: number,
  usedKeys: Set<string>,
  usedArtists: Set<string>,
): ScoredEntry[] => {
  const avail = pool.filter(e => !usedKeys.has(e.key) && !usedArtists.has(cleanSingerName(mainSinger(e.song))))
  const picked: ScoredEntry[] = []
  while (avail.length && picked.length < count) {
    // 亚线性权重：避免顶部几首把后面的歌单曲目挤到 0 概率
    const weights = avail.map(e => Math.pow(Math.max(0.1, e.w), 0.7))
    const total = weights.reduce((a, b) => a + b, 0)
    let r = Math.random() * total
    let idx = 0
    for (; idx < avail.length - 1; idx++) {
      r -= weights[idx]
      if (r <= 0) break
    }
    const chosen = avail.splice(idx, 1)[0]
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

/** 分层抽样：40% 我喜欢 + 35% 自建/收藏歌单 + 25% 近期高完播历史，每歌手最多 1 首，全曲库覆盖 */
const sampleStratifiedSeeds = (
  profile: UserProfile,
  totalCount: number,
  explicitSeeds?: any[],
): Array<{ song: any, w: number, searched?: boolean, explicit?: boolean }> => {
  const out: Array<{ song: any, w: number, searched?: boolean, explicit?: boolean }> = []
  const usedKeys = new Set<string>()
  const usedArtists = new Set<string>()
  const now = Date.now()

  // 1. 优先纳入有效显式种子（如单曲电台 / 本次电台完整听完的歌；自动剔除拉黑或刚跳过的歌防漂移）
  const cleanExplicit = (explicitSeeds ?? []).filter(s => {
    if (!s?.id || !s.name) return false
    const k = nameKey(s)
    if (profile.dislikedIds.has(s.id) || profile.dislikedKeys.has(k)) return false
    const inLib = profile.libraryIds.has(s.id) || profile.libraryKeys.has(k)
    if (!inLib && (profile.removedIds.has(s.id) || profile.removedKeys.has(k))) return false
    if (singersOf(s.singer).some(n => profile.dislikedSingers.has(cleanSingerName(n)))) return false
    const entry = profile.byKey.get(k)
    if (entry && (entry.skipStreak > 0 || (entry.lastSkip > 0 && now - entry.lastSkip < 24 * HOUR))) return false
    return true
  })

  const maxExplicit = cleanExplicit.length === 1 ? 1 : Math.min(4, cleanExplicit.length)
  for (const s of cleanExplicit.slice(-maxExplicit)) {
    const k = nameKey(s)
    if (usedKeys.has(k)) continue
    usedKeys.add(k)
    const artist = cleanSingerName(mainSinger(s))
    if (artist) usedArtists.add(artist)
    const entry = profile.byKey.get(k)
    out.push({ song: s, w: Math.max(3.5, (entry?.w ?? 2.5) * 1.35), searched: entry?.searched, explicit: true })
  }

  // 单曲电台（只给 1 首显式种子）：少量补 2 首画像种子保多样性，主体仍强锚定该曲
  const targetTotal = cleanExplicit.length === 1 ? Math.min(totalCount, 4) : totalCount
  const remain = Math.max(0, targetTotal - out.length)
  if (!remain) return out

  const loveTarget = Math.round(remain * 0.4)
  const listTarget = Math.round(remain * 0.35)
  const histTarget = Math.max(0, remain - loveTarget - listTarget)

  const pLove = weightedPickUniqueArtist(profile.lovePool, loveTarget, usedKeys, usedArtists)
  const pList = weightedPickUniqueArtist(profile.listPool, listTarget, usedKeys, usedArtists)
  const pHist = weightedPickUniqueArtist(profile.historyPool, histTarget, usedKeys, usedArtists)
  const picked = [...pLove, ...pList, ...pHist]

  // 若某一层不足，从全量 seeds 中按剩余配额补齐（无前 50 截断！）
  if (picked.length < remain) {
    picked.push(...weightedPickUniqueArtist(profile.seeds, remain - picked.length, usedKeys, usedArtists))
  }

  for (const e of picked) {
    out.push({ song: e.song, w: e.w, searched: e.searched })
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

  // 1. 全曲库 + 听歌记录的脚本/语种即时检测
  const txMeta = getAllHarvestedTxMeta()
  for (const e of profile.entries) {
    const w = Math.max(0.2, e.w > 0 ? e.w : (e.inComfort ? 0.5 : 0))
    if (w <= 0) continue
    const lang = detectSongLanguage(e.song)
    if (lang) addBucket(lang, w)
    // 2. 顺带白嫖 QQ GetSimilarSongs 已收集的语种/曲风/年代元数据
    const meta = txMeta.get(e.key)
    if (meta) {
      for (const bid of mapTxMetaToBuckets(meta)) addBucket(bid, w * 1.2)
    }
  }

  // 3. 歌单名称命中风格/语种/年代关键词
  for (const l of load<any[]>('lists', []) ?? []) {
    if (!l?.name || l.id === 'love') continue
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
  `${Math.floor(profile.libraryKeys.size / 15)}_${Math.floor(profile.seeds.length / 20)}_${profile.topArtists.slice(0, 5).map(a => a[0]).join(',')}`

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
    return cached && now - cached.updatedAt < 14 * DAY ? cached : fp
  }

  // 惰性远端补全：抽 6~8 首不同歌手的高权重种子，调网易云 simiPlaylist 聚合 tags[]
  if (!tastePending) {
    tastePending = (async() => {
      try {
        const sample = sampleStratifiedSeeds(profile, 7)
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
                if (b.dim === 'genre') genreRaw[bid] = (genreRaw[bid] ?? 0) + plWeight
                else if (b.dim === 'era') eraRaw[bid] = (eraRaw[bid] ?? 0) + plWeight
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

  const songs = chosen.map(c => ({ ...c.song, _comfort: 1, _reason: c.reason }))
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
    if (!(e.inLove || e.inCustom || e.inCollected)) return false
    if (excludeIds.has(e.song.id) || excludeKeys.has(e.key)) return false
    for (const id of e.ids) if (excludeIds.has(id)) return false
    if (e.skipStreak > 0 || (e.lastSkip > 0 && now - e.lastSkip < 14 * DAY)) return false
    if (e.skips > e.done + 1 && e.skips >= 2) return false
    // 要求高喜爱度：我喜欢 / 完播 ≥ 2 / 自建歌单
    if (!(e.inLove || e.done >= 2 || e.baseLib >= 1.8)) return false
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
    out.push({ ...item.song, _rec: 1, _revisit: 1, _reason: item.reason })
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
  const lists = await mapLimit(picks.slice(0, 3), 3, b => fetchBucketCandidates(b, profile.preferredSources, 1).catch(() => []))
  let raw = lists.flat()
  // 绝对兜底（仅当精品/分类全部超时时才碰综合热榜）
  if (raw.length < count) {
    const boards = ['wy__2884035', 'tx__26', 'wy__3778678', 'kw__16']
    const bLists = await Promise.all(boards.map(id => boardDetail(id).then(r => r.list).catch(() => [])))
    raw = raw.concat(bLists.flat())
  }
  const seen = new Set<string>(excludeKeys)
  const perArtist = new Map<string, number>()
  const out: any[] = []
  // 轻度洗牌，避免每次冷启动顺序完全一致
  for (let i = raw.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[raw[i], raw[j]] = [raw[j], raw[i]]
  }
  for (const s of raw) {
    if (!s?.id || excludeIds.has(s.id) || profile.dislikedIds.has(s.id)) continue
    const k = nameKey(s)
    if (!k || seen.has(k) || profile.dislikedKeys.has(k) || profile.removedIds.has(s.id)) continue
    if (singersOf(s.singer).some(n => profile.dislikedSingers.has(cleanSingerName(n)))) continue
    if (isNoisyTitle(s.name)) continue
    const a = cleanSingerName(mainSinger(s))
    if (a && (perArtist.get(a) ?? 0) >= 1) continue
    seen.add(k)
    if (a) perArtist.set(a, (perArtist.get(a) ?? 0) + 1)
    out.push({ ...s, _rec: 1, _reason: '精选推荐' })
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
  channel: 'sim' | 'co' | 'artist' | 'tag'
  coHits: number
  playlistId?: string
}

export const recommendStream = async(opts: StreamOptions = {}): Promise<StreamResult> => {
  const count = Math.max(1, Math.min(40, opts.count ?? 20))
  const profile = buildProfile()
  const recMem = getRecMemory()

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

  // 2. 分层抽取种子（含显式种子）
  const seeds = sampleStratifiedSeeds(profile, count >= 25 ? 10 : 8, opts.seeds)
  if (!seeds.length) {
    const coldSongs = await coldStartRecommend(newTarget, profile, excludeIds, excludeKeys)
    const combined = interleaveNewAndForgotten(coldSongs, forgotten, count)
    recordImpressions(coldSongs)
    return { mode: 'recommend', songs: combined }
  }

  const maxSeedW = Math.max(1e-6, ...seeds.map(s => s.w))
  const seedKeys = new Set(seeds.map(s => nameKey(s.song)))
  const fingerprintPromise = getTasteFingerprint(profile)
  const negPromise = negativeScores()

  // ===== 四路混合召回 =====

  // 通道 1（~40%）：双平台单曲相似（QQ GetSimilarSongs + 网易云 simiSong）
  const ch1Promise = (async() => {
    const txSeeds = seeds.slice(0, 7)
    const wySeeds = seeds.slice(0, 5)
    const [txGroups, wyGroups] = await Promise.all([
      mapLimit(txSeeds, 4, async s => ({ seed: s, list: await txSimilar(s.song).catch(() => []) })),
      mapLimit(wySeeds, 2, async s => ({ seed: s, list: await wySimilar(s.song).catch(() => []) })),
    ])
    return [...txGroups, ...wyGroups]
  })()

  // 通道 2（~35%）：歌单共现协同过滤（网易云 simiPlaylist + 必要时跨平台歌单搜索）
  const ch2Promise = (async() => {
    const cfSeeds = seeds.slice(0, 5)
    const plGroups = await mapLimit(cfSeeds, 2, async s => ({
      seed: s,
      playlists: await wySimiPlaylists(s.song).catch(() => []),
    }))

    // 按歌单聚合命中的不同种子数与权重
    const plMap = new Map<string, {
      id: string
      source: string
      name: string
      playCount: number
      trackCount: number
      seedWeight: number
      anchorSeed: any
      matchedSeeds: number
    }>()
    for (const { seed, playlists } of plGroups) {
      for (const pl of playlists) {
        if (!pl.id || isNoiseTag(pl.name) || (pl.tags.length && pl.tags.some(isNoiseTag))) continue
        if (pl.trackCount > 0 && pl.trackCount < 10) continue
        const cur = plMap.get(pl.id)
        if (cur) {
          cur.seedWeight += seed.w
          cur.matchedSeeds++
        } else {
          plMap.set(pl.id, {
            id: pl.id,
            source: 'wy',
            name: pl.name,
            playCount: pl.playCount,
            trackCount: pl.trackCount || 60,
            seedWeight: seed.w,
            anchorSeed: seed.song,
            matchedSeeds: 1,
          })
        }
      }
    }

    const pickedPls = [...plMap.values()]
      .sort((a, b) => {
        const sc = (x: typeof a) =>
          (x.matchedSeeds >= 2 ? 2.2 : 1.0) *
          (x.seedWeight / maxSeedW) *
          Math.log1p(Math.max(100, x.playCount)) /
          Math.log2(Math.max(16, x.trackCount)) *
          (x.trackCount > 600 ? 0.5 : 1.0)
        return sc(b) - sc(a)
      })
      .slice(0, 6)

    const fetched: Array<{ plId: string, anchorSeed: any, weight: number, trackCount: number, tracks: any[] }> = []
    const wyFetched = await mapLimit(pickedPls, 2, async pl => ({
      plId: `wy_${pl.id}`,
      anchorSeed: pl.anchorSeed,
      weight: (pl.seedWeight / maxSeedW) * (pl.matchedSeeds >= 2 ? 1.4 : 1.0),
      trackCount: pl.trackCount,
      tracks: await fetchWyPlaylistTracks(pl.id, 80).catch(() => []),
    }))
    fetched.push(...wyFetched.filter(x => x.tracks.length > 0))

    // 若网易云共现歌单偏少（例如周杰伦等非网易版权曲库），用酷我/QQ 歌单搜索做跨平台协同过滤补足
    if (fetched.length < 2 && profile.topArtists.length >= 1) {
      const a1 = profile.topArtists[0][0]
      const a2 = profile.topArtists[1]?.[0] ?? ''
      const query = a2 ? `${a1} ${a2}` : `${a1} 精选`
      const extraPls = await searchCoOccurrencePlaylists(query, profile.preferredSources, 2)
      const extraFetched = await mapLimit(extraPls, 2, async pl => ({
        plId: `${pl.source}_${pl.id}`,
        anchorSeed: seeds[0].song,
        weight: 0.9,
        trackCount: pl.total || 60,
        tracks: pl.source === 'wy'
          ? await fetchWyPlaylistTracks(pl.id, 80).catch(() => [])
          : await songListDetail(pl.source, pl.id, 80).then(r => r.list).catch(() => []),
      }))
      fetched.push(...extraFetched.filter(x => x.tracks.length > 0))
    }
    return fetched
  })()

  // 通道 3（~15%）：喜爱歌手冷门佳作（2~3 位喜爱歌手的干净代表作目录）
  const ch3Promise = (async() => {
    const artistPool = profile.topArtists.slice(0, 14)
    if (!artistPool.length) return []
    // 随机带权挑 2~3 位歌手，避免每次都只查第 1 名
    const pool = [...artistPool]
    const chosen: Array<[string, number]> = []
    while (pool.length && chosen.length < 3) {
      const total = pool.reduce((s, x) => s + Math.sqrt(Math.max(0.1, x[1])), 0)
      let r = Math.random() * total
      let idx = 0
      for (; idx < pool.length - 1; idx++) {
        r -= Math.sqrt(Math.max(0.1, pool[idx][1]))
        if (r <= 0) break
      }
      chosen.push(pool.splice(idx, 1)[0])
    }
    const maxA = Math.max(1e-6, ...chosen.map(c => c[1]))
    return mapLimit(chosen, 3, async([name, w]) => ({
      artistName: name,
      normW: w / maxA,
      tracks: await artistTopSongs(name, profile.preferredSources).catch(() => []),
    }))
  })()

  // 通道 4（~10%）：同口味精品歌单保鲜（也作为候选偏少时的干净补充，替代热歌榜兜底）
  const ch4Promise = (async() => {
    const fp = await fingerprintPromise
    const topGenre = Object.entries(fp.genreDist)
      .filter(([id]) => id !== 'genre_pop')
      .sort((a, b) => b[1] - a[1])[0]?.[0]
    const topLang = Object.entries(fp.languageDist).sort((a, b) => b[1] - a[1])[0]?.[0]
    const bucket = (topGenre && BUCKET_MAP.get(topGenre))
      || (topLang && BUCKET_MAP.get(topLang))
      || BUCKET_MAP.get('genre_indie')!
    const pageHint = 1 + Math.floor(Math.random() * 3)
    const tracks = await fetchBucketCandidates(bucket, profile.preferredSources, pageHint).catch(() => [])
    return { bucket, tracks }
  })()

  const [ch1Groups, ch2Playlists, ch3Artists, ch4Curated, negative, fingerprint] = await Promise.all([
    ch1Promise,
    ch2Promise,
    ch3Promise,
    ch4Promise,
    negPromise,
    fingerprintPromise,
  ])

  // ===== 候选聚合、严格去重与过滤 =====

  const cands = new Map<string, CandidateAcc>()
  const recentShown = recMem.shown
  const softShownFallback = new Map<string, CandidateAcc>()

  const isHardExcluded = (song: any, key: string): boolean => {
    if (!song?.id || !song.name || !key || key.startsWith('|')) return true
    if (excludeIds.has(song.id) || excludeKeys.has(key) || seedKeys.has(key)) return true
    if (profile.libraryIds.has(song.id) || profile.libraryKeys.has(key)) return true
    if (profile.dislikedIds.has(song.id) || profile.dislikedKeys.has(key)) return true
    if (profile.removedIds.has(song.id) || profile.removedKeys.has(key)) return true
    if (singersOf(song.singer).some(n => profile.dislikedSingers.has(cleanSingerName(n)))) return true
    const st = profile.byKey.get(key)
    if (st && (st.plays >= 2 || st.done >= 1 || st.skips >= 1)) return true
    if (isNoisyTitle(song.name, { allowLive: profile.allowLive, allowInstrumental: profile.allowInstrumental })) return true
    return false
  }

  const addCand = (
    song: any,
    part: number,
    reason: string,
    channel: CandidateAcc['channel'],
    isCoHit = false,
    playlistId?: string,
  ) => {
    const key = nameKey(song)
    if (isHardExcluded(song, key)) return
    const targetMap = recentShown[key] ? softShownFallback : cands
    const cur = targetMap.get(key)
    if (cur) {
      cur.score += part
      if (isCoHit) cur.coHits++
      if (part > cur.bestPart) {
        cur.bestPart = part
        cur.reason = reason
        cur.channel = channel
        cur.playlistId = playlistId
      }
      // 跨平台同曲保留本机可播放评分更高的版本
      if ((profile.sourceScores[song.source] ?? 0.5) > (profile.sourceScores[cur.song.source] ?? 0.5) + 0.05) {
        cur.song = song
      }
    } else {
      targetMap.set(key, { song, score: part, bestPart: part, reason, channel, coHits: isCoHit ? 1 : 0, playlistId })
    }
  }

  // 注入通道 1：双平台单曲相似（权重 ~0.40）
  for (const g of ch1Groups) {
    const sw = g.seed.w / maxSeedW
    const reason = g.seed.searched ? `因为你搜过并常听《${g.seed.song.name}》` : `与《${g.seed.song.name}》听感相近`
    g.list.forEach((song, rank) => {
      const part = 0.44 * sw / (1 + rank / 8)
      addCand(song, part, reason, 'sim')
    })
  }

  // 注入通道 2：歌单共现协同过滤（权重 ~0.35，跨多歌单共现才爆发高分，抑制单张大杂烩歌单刷屏）
  for (const pl of ch2Playlists) {
    const idf = 1 / Math.log2(Math.max(8, pl.trackCount))
    const reason = `常和《${pl.anchorSeed.name}》出现在同一歌单`
    pl.tracks.forEach((song, rank) => {
      const posFactor = 1 / (1 + rank / 40)
      const part = 0.34 * pl.weight * idf * 2.2 * posFactor
      addCand(song, part, reason, 'co', true, pl.plId)
    })
  }

  // 注入通道 3：喜爱歌手冷门佳作（权重 ~0.15）
  for (const g of ch3Artists) {
    const reason = `你喜欢的歌手 ${g.artistName} 的其他作品`
    g.tracks.forEach((song, rank) => {
      const part = 0.22 * g.normW / (1 + rank / 10)
      addCand(song, part, reason, 'artist')
    })
  }

  // 注入通道 4：同口味精品歌单保鲜（权重 ~0.10）
  if (ch4Curated.tracks.length) {
    const reason = `符合你的「${ch4Curated.bucket.label}」口味`
    ch4Curated.tracks.forEach((song, rank) => {
      const part = 0.16 / (1 + rank / 15)
      addCand(song, part, reason, 'tag')
    })
  }

  // 最终打分（共现多歌单加成 + 语种一致度 + 可播平台倾向 + 温和歌手亲和 + 负反馈惩罚 + 适度抖动）
  const maxArtistW = Math.max(1, ...profile.artists.values())
  const hasLangProfile = Object.keys(fingerprint.languageDist).length > 0
  const finalizeMap = (map: Map<string, CandidateAcc>) => {
    for (const c of map.values()) {
      if (c.coHits >= 2) c.score *= 1 + Math.min(0.95, (c.coHits - 1) * 0.45)
      // 单歌单共现若与用户主力语种完全不沾边（例如中文民谣歌单里夹带欧美热歌），温和降权
      if (hasLangProfile) {
        const lang = detectSongLanguage(c.song)
        if (lang) {
          const share = fingerprint.languageDist[lang] ?? 0
          if (share >= 0.15) c.score += 0.08 * share
          else if (share < 0.02 && c.channel === 'co' && c.coHits <= 1) c.score *= 0.55
        }
      }
      const affs = singersOf(c.song.singer).map(n => profile.artists.get(n) ?? 0)
      const maxAff = affs.length ? Math.max(...affs) : 0
      const affNorm = Math.max(0, maxAff) / maxArtistW
      const playability = profile.sourceScores[c.song.source] ?? 0.5
      c.score += 0.12 * affNorm + 0.10 * playability + Math.random() * 0.10
      c.score -= negative.get(nameKey(c.song)) ?? 0
      if (affs.length && maxAff < 0) c.score *= 0.35
    }
    return [...map.values()].sort((a, b) => b.score - a.score)
  }

  const primarySorted = finalizeMap(cands)
  const fallbackSorted = finalizeMap(softShownFallback)

  // 按四通道配额 + 单歌单上限 + 严格歌手上限选出 newTarget 首新歌
  const pickedNew: Array<{ song: any, reason: string }> = []
  const pickedKeys = new Set<string>()
  const artistCounts = new Map<string, number>()
  const playlistCounts = new Map<string, number>()
  const channelCounts: Record<CandidateAcc['channel'], number> = { sim: 0, co: 0, artist: 0, tag: 0 }
  const simChanCap = Math.max(4, Math.ceil(newTarget * 0.48))
  const coChanCap = Math.max(3, Math.ceil(newTarget * 0.38))
  const artistChanCap = Math.max(2, Math.ceil(newTarget * 0.22))
  const tagChanCap = Math.max(2, Math.ceil(newTarget * 0.18))

  const fillFrom = (list: CandidateAcc[], perArtistLimit: number, enforceChannelCap: boolean) => {
    for (const c of list) {
      if (pickedNew.length >= newTarget) break
      const k = nameKey(c.song)
      if (pickedKeys.has(k)) continue
      const a = cleanSingerName(mainSinger(c.song))
      if (a && (artistCounts.get(a) ?? 0) >= perArtistLimit) continue
      if (enforceChannelCap) {
        if (c.channel === 'sim' && channelCounts.sim >= simChanCap) continue
        if (c.channel === 'co' && channelCounts.co >= coChanCap) continue
        if (c.channel === 'artist' && channelCounts.artist >= artistChanCap) continue
        if (c.channel === 'tag' && channelCounts.tag >= tagChanCap) continue
        if (c.playlistId && (playlistCounts.get(c.playlistId) ?? 0) >= 3) continue
      }
      pickedKeys.add(k)
      if (a) artistCounts.set(a, (artistCounts.get(a) ?? 0) + 1)
      if (c.playlistId) playlistCounts.set(c.playlistId, (playlistCounts.get(c.playlistId) ?? 0) + 1)
      channelCounts[c.channel]++
      pickedNew.push({ song: c.song, reason: c.reason })
    }
  }

  // 第一轮：优先未曝光新歌，每歌手最多 1 首 + 渠道均衡
  fillFrom(primarySorted, 1, true)
  // 第二轮：放宽渠道上限，允许同歌手最多 2 首
  if (pickedNew.length < newTarget) fillFrom(primarySorted, 2, false)
  // 第三轮：仍不足时才回退到较早曝光过的候选（按曝光时间从早到晚）
  if (pickedNew.length < newTarget && fallbackSorted.length) {
    fallbackSorted.sort((a, b) => (recentShown[nameKey(a.song)] ?? 0) - (recentShown[nameKey(b.song)] ?? 0))
    fillFrom(fallbackSorted, 2, false)
  }

  // 最终按歌手间距整理新歌顺序，避免同歌手相邻
  const arrangedNew = arrangeWithArtistSpacing(pickedNew, newTarget, 4)
    .map(item => ({ ...item.song, _rec: 1, _reason: item.reason }))

  // 若四路召回仍不足（极少数断网/极端屏蔽场景），用同口味冷启动兜底补齐
  if (arrangedNew.length < newTarget) {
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
    const indieBoost = bucket.id === 'genre_indie' ? 1.25 : 1.0
    const w = Math.max(0.0005, inverseExp * dominantPenalty * exploreCooldown * dislikeCooldown * indieBoost)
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
      if (isNoisyTitle(s.name, { allowLive: false, allowInstrumental: allowInst })) continue
      out.push(s)
    }
    // 结合可播平台排序 + 充分洗牌（零熟悉歌手加分！）
    const scored = out.map(s => ({ s, r: (profile.sourceScores[s.source] ?? 0.5) * 0.25 + Math.random() }))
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
          songs.push({ ...s, _rec: 1, _bucketId: bucket.id, _reason: bucket.exploreLabel })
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
  if (merged.size >= 5) return [...merged.values()]
  const singer = mainSinger(song)
  if (!singer) return [...merged.values()]
  const artistList = await artistTopSongs(singer, profile.preferredSources).catch(() => [])
  for (const s of artistList) {
    const k = nameKey(s)
    if (!k || k === seedKey || merged.has(k)) continue
    merged.set(k, s)
  }
  return [...merged.values()]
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

  // 叠加 1 组匹配主口味标签的网易云精品歌单（高质量带封面，减少粉丝水军歌单）
  const topGenreId = Object.entries(fp.genreDist).filter(([id]) => id !== 'genre_pop').sort((a, b) => b[1] - a[1])[0]?.[0]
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

// ---------- 不喜欢 ----------

export const dislike = (song: any, wholeSinger = false, mode?: RecMode) => {
  if (!song) return { ok: true }
  const d = getDislikes()
  d.songs ??= {}
  d.singers ??= []
  const now = Date.now()

  if (wholeSinger) {
    const name = mainSinger(song)
    if (name && !d.singers.includes(name)) d.singers.push(name)
  } else if (song.id) {
    d.songs[song.id] = {
      id: song.id,
      name: song.name,
      singer: song.singer,
      source: song.source,
      songmid: song.songmid,
      songId: song.songId,
      t: now,
    }
    // 记入跳过惩罚（不刷新 st.last！）
    const stats = getStats()
    const st = stats.songs[song.id]
    if (st) {
      st.skips += 2
      st.lastSkip = now
      st.skipStreak = (st.skipStreak ?? 0) + 2
      save('stats', stats)
    }
  }
  save('dislikes', d)

  // 探索模式里点「不喜欢」：把该探索桶放进 7 天冷却
  if (mode === 'explore' || song._bucketId) {
    const bucketId = song._bucketId || detectSongLanguage(song)
    if (bucketId && BUCKET_MAP.has(bucketId)) {
      const mem = getRecMemory()
      mem.dislikedBuckets ??= {}
      mem.dislikedBuckets[bucketId] = now
      saveRecMemory(mem)
    }
  }

  // 立刻从今日缓存的每日推荐里剔除
  const cache = load<any>('daily', null)
  if (cache?.songs) {
    const targetSinger = cleanSingerName(mainSinger(song))
    const targetKey = nameKey(song)
    cache.songs = cache.songs.filter((s: any) =>
      wholeSinger
        ? !singersOf(s.singer).some(n => cleanSingerName(n) === targetSinger)
        : (s.id !== song.id && nameKey(s) !== targetKey),
    )
    save('daily', cache)
  }

  return { ok: true }
}
