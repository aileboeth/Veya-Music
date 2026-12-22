// 免登录多平台推荐数据源：QQ / 网易云 / 酷我 / 酷狗 / 咪咕
// 全部 HTTP 调用走 needle（use_proxy_from_env_var: false + 6~8s 超时）或 music.ts / 现有 SDK 加密工具，
// 桌面端 Electron 与 Android WebView（src/android/shims/{needle,crypto}.ts）行为完全一致。
import needle from 'needle'
import { agentFor } from './net'
import { load, save } from './store'
import { boardDetail, normSongs, rawSdk, searchMusic, searchSongLists, songListDetail, songLists } from './music'
import { eapi, weapi } from './lx/utils/musicSdk/wy/utils/crypto'
import wyMusicDetail from './lx/utils/musicSdk/wy/musicDetail'
import { signRequest as txSignRequest } from './lx/utils/musicSdk/tx/utils/index'
import { decodeName, formatPlayTime, sizeFormate } from './lx/utils/index'
import {
  cleanSingerName,
  cleanTitle,
  isHardPlaylistNoiseTag,
  isNoisySinger,
  isNoisySong,
  isNoisyTitle,
  isSingleArtistDump,
  mainSinger,
  nameKey,
  singersOverlap,
  titleSimilarity,
  type TaxonomyBucket,
} from './recTaxonomy'

const HOUR = 3600_000
const UA_DESKTOP = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'

export interface TxTrackMeta {
  language?: number
  genre?: number
  time_public?: string
  bpm?: number
  singerMids?: string[]
}

export interface WyPlaylistSummary {
  id: string
  name: string
  playCount: number
  trackCount: number
  tags: string[]
  img?: string
}

// ---------- 有界 TTL 内存缓存 & 并发限流 ----------

class BoundedCache<V> {
  private map = new Map<string, { t: number, v: V }>()
  private maxSize: number
  private ttlMs: number
  constructor(maxSize: number, ttlMs: number) {
    this.maxSize = maxSize
    this.ttlMs = ttlMs
  }
  get(key: string): V | undefined {
    const hit = this.map.get(key)
    if (!hit) return undefined
    if (Date.now() - hit.t >= this.ttlMs) {
      this.map.delete(key)
      return undefined
    }
    // 刷新 LRU 位置
    this.map.delete(key)
    this.map.set(key, hit)
    return hit.v
  }
  has(key: string): boolean { return this.get(key) !== undefined }
  set(key: string, v: V) {
    if (this.map.has(key)) this.map.delete(key)
    this.map.set(key, { t: Date.now(), v })
    while (this.map.size > this.maxSize) {
      const oldest = this.map.keys().next().value
      if (oldest === undefined) break
      this.map.delete(oldest)
    }
  }
  entries() { return this.map.entries() }
}

const createLimiter = (maxConcurrent: number) => {
  let active = 0
  const waiters: Array<() => void> = []
  return async<T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= maxConcurrent) {
      await new Promise<void>(resolve => waiters.push(resolve))
    }
    active++
    try {
      return await fn()
    } finally {
      active--
      const next = waiters.shift()
      if (next) next()
    }
  }
}

// 网易云接口限流 ≤3 并发，防止突发请求被 405/风控（被限流时有备用接口和备选池兜底）
const wyLimit = createLimiter(3)

const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('rec request timeout')), ms)
    p.then(v => { clearTimeout(timer); resolve(v) }, e => { clearTimeout(timer); reject(e) })
  })

// ---------- Android shim 兼容的底层 HTTP 封装 ----------

const rawTextOf = (resp: any): string => {
  if (!resp) return ''
  if (resp.raw) return Buffer.isBuffer(resp.raw) ? resp.raw.toString('utf8') : String(resp.raw)
  if (typeof resp.body === 'string') return resp.body
  if (resp.body != null) {
    try { return JSON.stringify(resp.body) } catch { return '' }
  }
  return ''
}

const httpPostJson = (url: string, body: any, headers: Record<string, string> = {}, timeoutMs = 7000): Promise<any> =>
  new Promise((resolve, reject) => {
    needle.request('post', url, body, {
      json: true,
      response_timeout: timeoutMs,
      open_timeout: timeoutMs,
      agent: agentFor(url),
      use_proxy_from_env_var: false,
      headers: { 'User-Agent': UA_DESKTOP, ...headers },
    }, (err, resp) => {
      if (err) return reject(err)
      try { resolve(JSON.parse(rawTextOf(resp))) } catch (e) { reject(e) }
    })
  })

/** 表单提交（兼容 Node needle 与 Android shim needle：data 传对象 + json: false） */
const httpPostForm = (url: string, form: Record<string, any>, headers: Record<string, string> = {}, timeoutMs = 7000): Promise<any> =>
  new Promise((resolve, reject) => {
    needle.request('post', url, form, {
      json: false,
      response_timeout: timeoutMs,
      open_timeout: timeoutMs,
      agent: agentFor(url),
      use_proxy_from_env_var: false,
      headers: { 'User-Agent': UA_DESKTOP, ...headers },
    }, (err, resp) => {
      if (err) return reject(err)
      try { resolve(JSON.parse(rawTextOf(resp))) } catch (e) { reject(e) }
    })
  })

const httpGetText = (url: string, headers: Record<string, string> = {}, timeoutMs = 6500): Promise<string> =>
  new Promise((resolve, reject) => {
    needle.request('get', url, null, {
      json: false,
      response_timeout: timeoutMs,
      open_timeout: timeoutMs,
      agent: agentFor(url),
      use_proxy_from_env_var: false,
      headers: { 'User-Agent': UA_DESKTOP, ...headers },
    }, (err, resp) => {
      if (err) return reject(err)
      resolve(rawTextOf(resp))
    })
  })

/** 解析酷我接口偶尔返回的单引号类 JSON（安全处理歌名里的双引号和转义） */
const parseKwLooseJson = (raw: string): any => {
  const s = String(raw ?? '').trim()
  if (!s) return null
  try { return JSON.parse(s) } catch {}
  let out = ''
  let inSingle = false
  let inDouble = false
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (inSingle) {
      if (ch === '\\' && i + 1 < s.length) {
        const next = s[i + 1]
        if (next === "'") { out += "'"; i++; continue }
        if (next === '"') { out += '\\"'; i++; continue }
        out += ch + next
        i++
        continue
      }
      if (ch === "'") {
        // 仅当后面跟着结构分隔符时视为闭合单引号（避免把英文缩写 What's 截断）
        let j = i + 1
        while (j < s.length && (s[j] === ' ' || s[j] === '\t' || s[j] === '\r' || s[j] === '\n')) j++
        const follow = s[j]
        if (follow === undefined || follow === ',' || follow === ':' || follow === '}' || follow === ']') {
          inSingle = false
          out += '"'
        } else {
          out += "'"
        }
      } else if (ch === '"') {
        out += '\\"'
      } else if (ch === '\r' || ch === '\n') {
        out += ' '
      } else {
        out += ch
      }
    } else if (inDouble) {
      if (ch === '\\' && i + 1 < s.length) {
        out += ch + s[i + 1]
        i++
        continue
      }
      if (ch === '"') inDouble = false
      out += ch
    } else {
      if (ch === "'") { inSingle = true; out += '"' }
      else if (ch === '"') { inDouble = true; out += '"' }
      else out += ch
    }
  }
  try { return JSON.parse(out) } catch { return null }
}

// ---------- 跨平台严格歌曲匹配（绝不退化为同歌手任意曲目） ----------

const isStrictSongMatch = (seed: any, cand: any): boolean => {
  if (!seed?.name || !cand?.name) return false
  const seedNoisy = isNoisyTitle(seed.name, { allowLive: true, allowInstrumental: true })
  const candNoisy = isNoisyTitle(cand.name, { allowLive: true, allowInstrumental: true })
  // 原版歌曲拒绝匹配到翻唱 / DJ / 伴奏
  if (!seedNoisy && candNoisy) return false

  if (nameKey(seed) === nameKey(cand) && cleanTitle(seed.name).length >= 1) return true

  const sim = titleSimilarity(seed.name, cand.name)
  if (sim < 0.72) return false
  // 有歌手信息时必须歌手有交集；避免在网易云匹配到翻唱者
  if (mainSinger(seed)) {
    return singersOverlap(seed.singer, cand.singer)
  }
  return sim >= 0.9
}

const pickBestMatch = (seed: any, list: any[]): any | null => {
  if (!Array.isArray(list) || !list.length) return null
  const seedKey = nameKey(seed)
  const seedNoisy = isNoisyTitle(seed.name, { allowLive: true, allowInstrumental: true })
  let best: any = null
  let bestScore = -1
  for (const cand of list) {
    if (!isStrictSongMatch(seed, cand)) continue
    let score = titleSimilarity(seed.name, cand.name)
    if (nameKey(cand) === seedKey) score += 0.5
    if (!seedNoisy && isNoisyTitle(cand.name)) score -= 0.4 // 轻度偏好录音室原版而非 Live
    if (score > bestScore) {
      bestScore = score
      best = cand
    }
  }
  return best
}

// ---------- 元数据顺带收集（白嫖 QQ GetSimilarSongs 的语种/曲风/年代/singerMid） ----------

const txMetaMap = new Map<string, TxTrackMeta>()
const txSingerMidCache = new BoundedCache<string>(1500, 24 * HOUR)

const recordTxMeta = (key: string, meta: TxTrackMeta, singerList?: any[]) => {
  if (key) {
    if (txMetaMap.has(key)) txMetaMap.delete(key)
    txMetaMap.set(key, meta)
    if (txMetaMap.size > 3000) {
      const oldest = txMetaMap.keys().next().value
      if (oldest) txMetaMap.delete(oldest)
    }
  }
  if (Array.isArray(singerList)) {
    for (const s of singerList) {
      const cname = cleanSingerName(s?.name)
      if (cname && s?.mid) txSingerMidCache.set(cname, String(s.mid))
    }
  }
}

export const getHarvestedTxMeta = (key: string): TxTrackMeta | undefined => txMetaMap.get(key)
export const getAllHarvestedTxMeta = (): Map<string, TxTrackMeta> => txMetaMap

// ---------- 缓存实例 ----------

const txIdCache = new BoundedCache<number | null>(2000, 24 * HOUR)
const wyIdCache = new BoundedCache<number | null>(2000, 24 * HOUR)
const simTxCache = new BoundedCache<any[]>(800, 12 * HOUR)
const simWyCache = new BoundedCache<any[]>(800, 12 * HOUR)
const simiPlCache = new BoundedCache<WyPlaylistSummary[]>(800, 24 * HOUR)
const wyPlTrackCache = new BoundedCache<any[]>(250, 24 * HOUR)
const wyPlIdsCache = new BoundedCache<number[]>(250, 24 * HOUR)
const wyHqCache = new BoundedCache<WyPlaylistSummary[]>(150, 24 * HOUR)
const artistTopCache = new BoundedCache<any[]>(400, 24 * HOUR)
const bucketCache = new BoundedCache<any[]>(120, 6 * HOUR)

// ---------- 跨平台匹配结果落盘（重启后不用把几百首爱歌重新搜一遍；只存匹配成功的） ----------

interface RecIds { tx: Record<string, number>, wy: Record<string, number> }
const MAX_REC_IDS = 3000
const savedId = (platform: keyof RecIds, key: string): number | undefined =>
  load<RecIds>('recIds', { tx: {}, wy: {} })?.[platform]?.[key]
const rememberId = (platform: keyof RecIds, key: string, id: number) => {
  const all = load<RecIds>('recIds', { tx: {}, wy: {} }) ?? { tx: {}, wy: {} }
  const map = all[platform] ??= {}
  map[key] = id
  const keys = Object.keys(map)
  if (keys.length > MAX_REC_IDS) for (const k of keys.slice(0, keys.length - MAX_REC_IDS)) delete map[k]
  save('recIds', all)
}

// ---------- 1. QQ 音乐相似歌曲（含 null-safe album 保护 + 精准 ID 匹配 + 元数据收集） ----------

export const toTxSongId = async(song: any): Promise<number | null> => {
  if (!song) return null
  if (song.source === 'tx' && Number(song.songId) > 0) return Number(song.songId)
  const key = nameKey(song)
  if (!key || key.startsWith('|')) return null
  const saved = savedId('tx', key)
  if (saved) return saved
  if (txIdCache.has(key)) return txIdCache.get(key) ?? null
  try {
    const query = `${cleanTitle(song.name) || song.name} ${mainSinger(song)}`.trim()
    const r = await withTimeout(searchMusic('tx', query, 1, 10), 14_000)
    const hit = pickBestMatch(song, r.list ?? [])
    const id = hit?.songId && Number(hit.songId) > 0 ? Number(hit.songId) : null
    txIdCache.set(key, id)
    if (id) rememberId('tx', key, id)
    return id
  } catch {
    return null
  }
}

const sanitizeTxTracks = (tracks: any[]) =>
  tracks
    .filter((t: any) => t && t.mid && t.file)
    .map((t: any) => ({
      ...t,
      album: t.album && typeof t.album === 'object'
        ? { id: '', mid: '', name: '', ...t.album }
        : { id: '', mid: '', name: '' },
      singer: Array.isArray(t.singer) ? t.singer : [],
      file: {
        size_128mp3: 0,
        size_320mp3: 0,
        size_flac: 0,
        size_hires: 0,
        media_mid: t.mid,
        ...t.file,
      },
    }))

export const txSimilarById = async(
  txSongId: number,
  onMeta?: (key: string, meta: TxTrackMeta) => void,
): Promise<any[]> => {
  try {
    const id = Number(txSongId)
    if (!Number.isFinite(id) || id <= 0) return []
    const cacheKey = String(id)
    const hit = simTxCache.get(cacheKey)
    if (hit) {
      if (onMeta) {
        for (const s of hit) {
          const mk = nameKey(s)
          const meta = mk ? txMetaMap.get(mk) : undefined
          if (mk && meta) onMeta(mk, meta)
        }
      }
      return hit
    }

    const body = await httpPostJson('https://u.y.qq.com/cgi-bin/musicu.fcg', {
      comm: { ct: 24, cv: 0, format: 'json' },
      req: { module: 'music.recommend.TrackRelationServer', method: 'GetSimilarSongs', param: { songid: id } },
    }, { Referer: 'https://y.qq.com/' }, 12_000)

    const rawTracks = (body?.req?.data?.vecSong ?? [])
      .map((v: any) => v?.track)
      .filter((t: any) => t?.mid && t.file)

    const safeTracks = sanitizeTxTracks(rawTracks)
    const list = normSongs(rawSdk.tx.songList.filterListDetail(safeTracks))

    // 顺带收集 language / genre / time_public / bpm / singerMid 元数据（零额外请求）
    for (let i = 0; i < safeTracks.length; i++) {
      const raw = safeTracks[i]
      const normed = list.find(s => s.songmid === raw.mid)
      if (normed && raw.id && !normed.songId) normed.songId = raw.id
      const mk = normed ? nameKey(normed) : ''
      const meta: TxTrackMeta = {
        language: typeof raw.language === 'number' ? raw.language : undefined,
        genre: typeof raw.genre === 'number' ? raw.genre : undefined,
        time_public: typeof raw.time_public === 'string' && raw.time_public ? raw.time_public : undefined,
        bpm: typeof raw.bpm === 'number' ? raw.bpm : undefined,
        singerMids: raw.singer.map((s: any) => s?.mid).filter(Boolean),
      }
      if (mk) {
        recordTxMeta(mk, meta, raw.singer)
        onMeta?.(mk, meta)
      }
    }

    simTxCache.set(cacheKey, list)
    return list
  } catch {
    return []
  }
}

export const txSimilar = async(
  song: any,
  onMeta?: (key: string, meta: TxTrackMeta) => void,
): Promise<any[]> => {
  try {
    const txSongId = await toTxSongId(song)
    if (!txSongId) return []
    return await txSimilarById(txSongId, onMeta)
  } catch {
    return []
  }
}

// ---------- 2. 网易云曲目格式化 & 精准 ID 匹配 & 相似歌曲 ----------

const formatWyRawSongs = (rawSongs: any[]): any[] => {
  const out: any[] = []
  for (const item of rawSongs ?? []) {
    if (!item?.id || !item.name) continue
    const artists = item.ar ?? item.artists ?? []
    const album = item.al ?? item.album ?? {}
    const dt = Number(item.dt ?? item.duration) || 0
    const priv = item.privilege
    const types: Array<{ type: string, size: string | null }> = []
    const _types: Record<string, { size: string | null }> = {}

    const addQ = (q: string, bytes?: number | null) => {
      if (_types[q]) return
      const size = bytes ? sizeFormate(bytes) : null
      types.push({ type: q, size })
      _types[q] = { size }
    }

    if (priv) {
      if (priv.maxBrLevel === 'hires') addQ('flac24bit', item.hr?.size)
      if (priv.maxbr >= 999000) addQ('flac', item.sq?.size)
      if (priv.maxbr >= 320000) addQ('320k', item.h?.size ?? item.hMusic?.size)
      if (priv.maxbr >= 128000) addQ('128k', item.l?.size ?? item.lMusic?.size ?? item.mMusic?.size)
    }
    if (!types.length) {
      if (item.hr) addQ('flac24bit', item.hr.size)
      if (item.sq) addQ('flac', item.sq.size)
      if (item.h || item.hMusic) addQ('320k', (item.h ?? item.hMusic)?.size)
      addQ('128k', (item.l ?? item.lMusic ?? item.mMusic ?? item.bMusic)?.size)
    }
    types.reverse()

    const pop = Number(item.pop ?? item.popularity ?? 0)
    out.push({
      source: 'wy',
      songmid: item.id,
      name: String(item.name).trim(),
      singer: artists.map((a: any) => a?.name).filter(Boolean).join('、'),
      albumName: album.name ?? '',
      albumId: album.id ?? '',
      interval: formatPlayTime(dt / 1000),
      img: album.picUrl ?? '',
      types,
      _types,
      ...(Number.isFinite(pop) && pop > 0 ? { _pop: pop } : {}),
    })
  }
  return normSongs(out)
}

export const toWySongId = async(song: any): Promise<number | null> => {
  if (!song) return null
  if (song.source === 'wy' && /^\d+$/.test(String(song.songmid ?? ''))) return Number(song.songmid)
  const key = nameKey(song)
  if (!key || key.startsWith('|')) return null
  const saved = savedId('wy', key)
  if (saved) return saved
  if (wyIdCache.has(key)) return wyIdCache.get(key) ?? null
  try {
    const query = `${cleanTitle(song.name) || song.name} ${mainSinger(song)}`.trim()
    const r = await wyLimit(() => withTimeout(searchMusic('wy', query, 1, 10), 7000))
    const hit = pickBestMatch(song, r.list ?? [])
    const id = hit?.songmid && /^\d+$/.test(String(hit.songmid)) ? Number(hit.songmid) : null
    wyIdCache.set(key, id)
    if (id) rememberId('wy', key, id)
    return id
  } catch {
    return null
  }
}

const WY_HEADERS = {
  Origin: 'https://music.163.com',
  Referer: 'https://music.163.com/',
}

export const wySimilar = async(song: any): Promise<any[]> => {
  try {
    const wyId = await toWySongId(song)
    if (!wyId) return []
    const cacheKey = String(wyId)
    const hit = simWyCache.get(cacheKey)
    if (hit) return hit

    const body = await wyLimit(() =>
      httpPostForm('https://music.163.com/weapi/v1/discovery/simiSong', weapi({ songid: wyId, limit: 50, offset: 0 }), WY_HEADERS, 7000),
    )
    if (!body || body.code !== 200) return []
    const list = formatWyRawSongs(body.songs ?? [])
    simWyCache.set(cacheKey, list)
    return list
  } catch {
    return []
  }
}

// ---------- 3. 网易云相似歌单（协同过滤 + 自动口味标签） & 歌单曲目 ----------

export const wySimiPlaylists = async(song: any): Promise<WyPlaylistSummary[]> => {
  try {
    const wyId = await toWySongId(song)
    if (!wyId) return []
    const cacheKey = String(wyId)
    const hit = simiPlCache.get(cacheKey)
    if (hit) return hit

    const body = await wyLimit(() =>
      httpPostForm('https://music.163.com/weapi/discovery/simiPlaylist', weapi({ songid: wyId, limit: 20, offset: 0 }), WY_HEADERS, 7000),
    )
    if (!body || body.code !== 200) return []
    const lists: WyPlaylistSummary[] = (body.playlists ?? [])
      .filter((p: any) => p?.id)
      .map((p: any) => ({
        id: String(p.id),
        name: String(p.name ?? ''),
        playCount: Number(p.playCount) || 0,
        trackCount: Number(p.trackCount) || 0,
        tags: Array.isArray(p.tags) ? p.tags.map(String) : [],
      }))
    simiPlCache.set(cacheKey, lists)
    return lists
  } catch {
    return []
  }
}

/** 歌单详情：weapi 被限流（405 操作频繁）后的一段时间里直接走 eapi v6，两边互为备份 */
let wyDetailBlockedUntil = 0
const wyPlaylistDetail = async(sid: string, n: number): Promise<any> => {
  if (Date.now() >= wyDetailBlockedUntil) {
    const body = await httpPostForm('https://music.163.com/weapi/v3/playlist/detail', weapi({ id: Number(sid) || sid, n, s: 8 }), WY_HEADERS, 8000).catch(() => null)
    if (body?.code === 200 && body.playlist) return body
    if (body?.code === 405 || body?.code === 406) wyDetailBlockedUntil = Date.now() + 20 * 60_000
  }
  return httpPostForm('http://interface.music.163.com/eapi/batch', eapi('/api/v6/playlist/detail', { id: sid, n, s: 8 }), WY_HEADERS, 8000)
}

export const fetchWyPlaylistTracks = async(id: string | number, cap = 80, offset = 0): Promise<any[]> => {
  const sid = String(id ?? '').trim()
  if (!sid) return []
  const safeCap = Math.max(1, Math.min(1000, Math.floor(Number(cap) || 80)))
  const safeOffset = Math.max(0, Math.floor(Number(offset) || 0))
  const cacheKey = `${sid}_${safeCap}_${safeOffset}`
  const hit = wyPlTrackCache.get(cacheKey)
  if (hit) return hit

  try {
    const cachedIds = safeOffset > 0 ? wyPlIdsCache.get(sid) : undefined
    if (cachedIds && cachedIds.length > safeCap) {
      const start = Math.min(safeOffset, Math.max(0, cachedIds.length - safeCap))
      const ids = cachedIds.slice(start, start + safeCap)
      if (!ids.length) return []
      const detail: any = await wyLimit(() => withTimeout(wyMusicDetail.getList(ids), 8000))
      const list = normSongs(detail?.list ?? [])
      if (list.length) wyPlTrackCache.set(cacheKey, list)
      return list
    }

    const body = await wyLimit(() => wyPlaylistDetail(sid, Math.min(safeCap, 1000)))
    if (!body || body.code !== 200 || !body.playlist) return []
    const trackIds = (body.playlist.trackIds ?? []).map((t: any) => t?.id).filter(Boolean)
    if (trackIds.length) wyPlIdsCache.set(sid, trackIds)
    const tracks = body.playlist.tracks ?? []
    const privileges = body.privileges ?? []
    const popByMid = new Map<string, number>()
    for (const t of tracks) {
      const pop = Number(t?.pop ?? t?.popularity ?? 0)
      if (t?.id && Number.isFinite(pop) && pop > 0) popByMid.set(String(t.id), pop)
    }

    let list: any[]
    if (safeOffset > 0 && trackIds.length > safeCap) {
      const start = Math.min(safeOffset, Math.max(0, trackIds.length - safeCap))
      const ids = trackIds.slice(start, start + safeCap)
      if (!ids.length) list = []
      else {
        const detail: any = await wyLimit(() => withTimeout(wyMusicDetail.getList(ids), 8000))
        list = normSongs(detail?.list ?? [])
      }
    } else if (tracks.length > 0 && tracks.length >= Math.min(safeCap, trackIds.length) && privileges.length >= tracks.length) {
      list = normSongs(rawSdk.wy.songList.filterListDetail({ playlist: { tracks: tracks.slice(0, safeCap) }, privileges }))
    } else {
      const ids = trackIds.slice(0, safeCap)
      if (!ids.length) list = []
      else {
        const detail: any = await wyLimit(() => withTimeout(wyMusicDetail.getList(ids), 8000))
        list = normSongs(detail?.list ?? [])
      }
    }
    if (popByMid.size) {
      for (const s of list) {
        if (!(Number(s._pop) > 0)) {
          const pop = popByMid.get(String(s.songmid))
          if (pop) s._pop = pop
        }
      }
    }
    if (list.length) wyPlTrackCache.set(cacheKey, list)
    return list
  } catch {
    return []
  }
}

// ---------- 4. 网易云编辑精选精品歌单（高质量风格/探索主来源） ----------

export const wyHighQuality = async(cat: string, limit = 15): Promise<WyPlaylistSummary[]> => {
  const tag = String(cat || '全部').trim()
  const cacheKey = `${tag}_${limit}`
  const hit = wyHqCache.get(cacheKey)
  if (hit) return hit

  try {
    const body = await wyLimit(() =>
      httpPostForm('https://music.163.com/weapi/playlist/highquality/list', weapi({ cat: tag, limit, lasttime: 0, total: true }), WY_HEADERS, 7000),
    )
    if (!body || body.code !== 200) return []
    const lists: WyPlaylistSummary[] = (body.playlists ?? [])
      .filter((p: any) => p?.id && !isHardPlaylistNoiseTag(p.name) && !(Array.isArray(p.tags) && p.tags.some(isHardPlaylistNoiseTag)))
      .map((p: any) => ({
        id: String(p.id),
        name: String(p.name ?? ''),
        playCount: Number(p.playCount) || 0,
        trackCount: Number(p.trackCount) || 0,
        tags: Array.isArray(p.tags) ? p.tags.map(String) : [],
        img: String(p.coverImgUrl ?? ''),
      }))
    wyHqCache.set(cacheKey, lists)
    return lists
  } catch {
    return []
  }
}

// ---------- 5. 喜爱歌手代表作 / 冷门佳作（KW / WY / TX 干净目录，而非噪音搜索） ----------

const KW_MINFO_RE = /level:(\w+),bitrate:(\d+),format:(\w+),size:([\w.]+)/

const formatKwArtistSongs = (rawList: any[]): any[] => {
  const out: any[] = []
  for (const item of rawList ?? []) {
    const rid = String(item?.musicrid ?? item?.MUSICRID ?? '').replace(/^MUSIC_/, '').trim()
    const name = decodeName(item?.name ?? item?.SONGNAME ?? '').trim()
    if (!rid || !name) continue
    const types: Array<{ type: string, size: string }> = []
    const _types: Record<string, { size: string }> = {}
    const minfo = String(item.N_MINFO ?? item.MINFO ?? '')
    for (const seg of minfo.split(';')) {
      const m = seg.match(KW_MINFO_RE)
      if (!m) continue
      const size = m[4].toUpperCase()
      const add = (q: string) => { if (!_types[q]) { types.push({ type: q, size }); _types[q] = { size } } }
      if (m[2] === '4000') add('flac24bit')
      else if (m[2] === '2000') add('flac')
      else if (m[2] === '320') add('320k')
      else if (m[2] === '128') add('128k')
    }
    types.reverse()
    const dur = parseInt(String(item.duration ?? item.DURATION ?? '0'), 10)
    const pic = item.img || (item.web_albumpic_short ? `https://img2.kuwo.cn/star/albumcover/${item.web_albumpic_short}` : '')
    out.push({
      source: 'kw',
      songmid: rid,
      name,
      singer: decodeName(item.artist ?? item.ARTIST ?? '').replace(/&/g, '、'),
      albumName: decodeName(item.album ?? item.ALBUM ?? ''),
      albumId: decodeName(String(item.albumid ?? item.ALBUMID ?? '')),
      interval: Number.isFinite(dur) && dur > 0 ? formatPlayTime(dur) : '--/--',
      img: pic || null,
      types,
      _types,
    })
  }
  return normSongs(out)
}

const kwArtistTopSongs = async(artistName: string, limit = 20): Promise<any[]> => {
  const q = encodeURIComponent(artistName)
  const raw1 = await httpGetText(`http://search.kuwo.cn/r.s?all=${q}&ft=artist&itemset=web_2013&client=kt&pn=0&rn=5&rformat=json&encoding=utf8`, {}, 6000)
  const parsed1 = parseKwLooseJson(raw1)
  const artists: any[] = parsed1?.abslist ?? []
  const target = cleanSingerName(artistName)
  const match = artists.find(a => cleanSingerName(decodeName(a?.ARTIST ?? '')) === target)
    ?? artists.find(a => singersOverlap(decodeName(a?.ARTIST ?? ''), artistName))
  const artistId = match?.ARTISTID
  if (!artistId) return []

  const rn = limit <= 20 ? 28 : Math.min(50, limit + 12)
  const raw2 = await httpGetText(`http://search.kuwo.cn/r.s?stype=artist2music&artistid=${encodeURIComponent(String(artistId))}&pn=0&rn=${rn}&rformat=json&encoding=utf8&show_copyright_off=1`, {}, 6500)
  const parsed2 = parseKwLooseJson(raw2)
  return formatKwArtistSongs(parsed2?.musiclist ?? [])
}

const wyArtistTopSongs = async(artistName: string): Promise<any[]> => {
  const target = cleanSingerName(artistName)
  const searchBody = await wyLimit(() =>
    httpPostForm('http://interface.music.163.com/eapi/batch', eapi('/api/cloudsearch/pc', {
      s: artistName,
      type: 100,
      limit: 5,
      offset: 0,
      total: true,
    }), WY_HEADERS, 7000),
  )
  const artists: any[] = searchBody?.result?.artists ?? []
  const match = artists.find(a => cleanSingerName(a?.name) === target || (Array.isArray(a?.alias) && a.alias.some((al: string) => cleanSingerName(al) === target)))
    ?? artists.find(a => singersOverlap(a?.name, artistName))
  if (!match?.id) return []

  const topBody = await wyLimit(() =>
    httpPostForm('https://music.163.com/weapi/artist/top/song', weapi({ id: match.id }), WY_HEADERS, 7000),
  )
  if (!topBody || topBody.code !== 200) return []
  const songs = formatWyRawSongs(topBody.songs ?? [])
  if (songs.some(s => Number(s._pop) > 0)) {
    songs.sort((a, b) => (Number(b._pop) || 0) - (Number(a._pop) || 0))
  }
  return songs
}

const txSingerMidOf = async(artistName: string): Promise<string | undefined> => {
  const cname = cleanSingerName(artistName)
  let singerMid = txSingerMidCache.get(cname)
  if (!singerMid) {
    const searchRes: any = await withTimeout(txSignRequest({
      comm: { ct: 11, cv: '1003006', v: '1003006', format: 'json', inCharset: 'utf-8', outCharset: 'utf-8' },
      req: {
        module: 'music.search.SearchCgiService',
        method: 'DoSearchForQQMusicDesktop',
        param: { query: artistName, search_type: 9, num_per_page: 5, page_num: 1 },
      },
    }), 7000)
    const singers: any[] = searchRes?.body?.req?.data?.body?.singer?.list ?? []
    const hit = singers.find(s => cleanSingerName(s?.singerName) === cname)
      ?? singers.find(s => singersOverlap(s?.singerName, artistName))
    if (hit?.singerMID) {
      singerMid = String(hit.singerMID)
      txSingerMidCache.set(cname, singerMid)
    }
  }
  return singerMid
}

const simSingerCache = new BoundedCache<string[]>(400, 24 * HOUR)
/** QQ 音乐「相似歌手」（免登录，每位约 5 个） */
export const similarSingers = async(artistName: string): Promise<string[]> => {
  const cname = cleanSingerName(artistName)
  if (!cname || isNoisySinger(artistName)) return []
  const hit = simSingerCache.get(cname)
  if (hit) return hit
  try {
    const singerMid = await txSingerMidOf(artistName)
    if (!singerMid) return []
    const body = await httpPostJson('https://u.y.qq.com/cgi-bin/musicu.fcg', {
      comm: { ct: 24, cv: 0, format: 'json' },
      req: { module: 'music.SimilarSingerSvr', method: 'GetSimilarSingerList', param: { singerMid, number: 12 } },
    }, { Referer: 'https://y.qq.com/' }, 7000)
    const names: string[] = []
    for (const s of body?.req?.data?.singerlist ?? []) {
      const name = String(s?.singerName ?? s?.name ?? '').trim()
      if (!name || isNoisySinger(name)) continue
      names.push(name)
      const mid = s?.singerMid ?? s?.mid
      if (mid) txSingerMidCache.set(cleanSingerName(name), String(mid))
    }
    if (names.length) simSingerCache.set(cname, names)
    return names
  } catch {
    return []
  }
}

const txArtistTopSongs = async(artistName: string, limit = 20): Promise<any[]> => {
  const singerMid = await txSingerMidOf(artistName)
  if (!singerMid) return []

  const num = limit <= 20 ? 30 : Math.min(50, limit + 12)
  const resp: any = await withTimeout(txSignRequest({
    comm: { cv: 4747474, ct: 24, format: 'json', inCharset: 'utf-8', outCharset: 'utf-8', uin: 0 },
    req: {
      module: 'musichall.song_list_server',
      method: 'GetSingerSongList',
      param: { singerMid, order: 1, begin: 0, num },
    },
  }), 7000)
  const songList: any[] = resp?.body?.req?.data?.songList ?? []
  const rawTracks = songList.map(x => x?.songInfo).filter(Boolean)
  const safeTracks = sanitizeTxTracks(rawTracks)
  const list = normSongs(rawSdk.tx.songList.filterListDetail(safeTracks))
  for (const raw of safeTracks) {
    const normed = list.find(s => s.songmid === raw.mid)
    const mk = normed ? nameKey(normed) : ''
    if (!mk) continue
    recordTxMeta(mk, {
      language: typeof raw.language === 'number' ? raw.language : undefined,
      genre: typeof raw.genre === 'number' ? raw.genre : undefined,
      time_public: typeof raw.time_public === 'string' && raw.time_public ? raw.time_public : undefined,
      bpm: typeof raw.bpm === 'number' ? raw.bpm : undefined,
      singerMids: raw.singer.map((s: any) => s?.mid).filter(Boolean),
    }, raw.singer)
  }
  return list
}

export const sortSourcesByPreference = (scores: Record<string, number>, allowed = ['wy', 'tx', 'kw', 'kg', 'mg']): string[] =>
  [...allowed].sort((a, b) => (scores[b] ?? 0.5) - (scores[a] ?? 0.5))

export const artistTopSongs = async(
  artistName: string,
  preferredSources: string[] = ['kw', 'wy', 'tx'],
  limit = 20,
): Promise<any[]> => {
  const clean = String(artistName ?? '').trim()
  if (!clean || isNoisySinger(clean)) return []
  const safeLimit = Math.max(1, Math.min(50, Math.floor(Number(limit) || 20)))
  const order = ['kw', 'wy', 'tx'].sort((a, b) => {
    const ia = preferredSources.indexOf(a)
    const ib = preferredSources.indexOf(b)
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib)
  })
  const cacheKey = `${cleanSingerName(clean)}|${order[0]}|${safeLimit}`
  const hit = artistTopCache.get(cacheKey)
  if (hit) return hit

  for (const src of order) {
    try {
      let list: any[] = []
      if (src === 'kw') list = await kwArtistTopSongs(clean, safeLimit)
      else if (src === 'wy') list = await wyArtistTopSongs(clean)
      else if (src === 'tx') list = await txArtistTopSongs(clean, safeLimit)
      // 宁缺毋滥：过滤伴奏 / DJ / 翻唱 / Live / 噪音歌手 / 4+人群星合唱，并确认歌手匹配
      const cleanList = list.filter(s =>
        singersOverlap(s.singer, clean) && !isNoisySong(s, { allowLive: false, allowInstrumental: false, maxSingers: 4 }),
      )
      const rawFinal = cleanList.length >= 6
        ? cleanList
        : list.filter(s =>
            singersOverlap(s.singer, clean) && !isNoisySong(s, { allowLive: true, allowInstrumental: false, maxSingers: 4 }),
          )
      const finalList = rawFinal.slice(0, safeLimit)
      if (finalList.length) {
        artistTopCache.set(cacheKey, finalList)
        return finalList
      }
    } catch {}
  }
  return []
}

// ---------- 6. 跨平台协同过滤歌单搜索辅助 ----------

export const searchCoOccurrencePlaylists = async(
  query: string,
  preferredSources: string[] = ['kw', 'tx', 'wy'],
  limit = 6,
): Promise<Array<{ id: string, source: string, name: string, playCount: number, total: number }>> => {
  const q = String(query ?? '').trim()
  if (!q) return []
  const order = ['kw', 'tx', 'wy'].sort((a, b) => {
    const ia = preferredSources.indexOf(a)
    const ib = preferredSources.indexOf(b)
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib)
  })
  for (const src of order.slice(0, 2)) {
    try {
      const r = await withTimeout(searchSongLists(src, q, 1, 12), 7000)
      const filtered = (r.list ?? [])
        .filter((l: any) => {
          if (!l?.id || !l.name) return false
          if (isHardPlaylistNoiseTag(l.name) || isSingleArtistDump(l.name)) return false
          const total = Number(l.total) || 0
          if (total > 0 && (total < 12 || total > 350)) return false
          return true
        })
        .sort((a: any, b: any) => (Number(b.play_num) || 0) - (Number(a.play_num) || 0))
        .slice(0, limit)
        .map((l: any) => ({
          id: String(l.id),
          source: src,
          name: String(l.name),
          playCount: Number(l.play_num) || 0,
          total: Number(l.total) || 60,
        }))
      if (filtered.length) return filtered
    } catch {}
  }
  return []
}

// ---------- 7. 按标准桶抓取高质量候选曲（探索模式 & 推荐保鲜通道共用） ----------

const pickRandom = <T>(arr: T[]): T | undefined => arr.length ? arr[Math.floor(Math.random() * arr.length)] : undefined

const tagListFor = (bucket: TaxonomyBucket, src: string): string[] => {
  switch (src) {
    case 'wy': return bucket.wyTags
    case 'tx': return bucket.txTags
    case 'kg': return bucket.kgTags
    case 'kw': return bucket.kwTags
    case 'mg': return bucket.mgTags
    default: return []
  }
}

export const fetchBucketCandidates = async(
  bucket: TaxonomyBucket,
  preferredSources: string[] = ['wy', 'tx', 'kw', 'kg', 'mg'],
  pageHint = 1,
): Promise<any[]> => {
  const page = Math.max(1, Math.min(3, Math.floor(pageHint) || 1))
  const cacheKey = `${bucket.id}_${preferredSources[0] ?? 'wy'}_p${page}`
  const hit = bucketCache.get(cacheKey)
  if (hit) return hit

  const scoreRank = (src: string) => {
    const idx = preferredSources.indexOf(src)
    return idx < 0 ? 0.3 : Math.max(0.2, 1 - idx * 0.16)
  }

  const jobs: Array<Promise<any[]>> = []

  // 渠道 A：网易云编辑精品歌单（高质量、少水军）
  if (bucket.wyTags.length) {
    const wyTag = bucket.wyTags[(page - 1) % bucket.wyTags.length] ?? bucket.wyTags[0]
    jobs.push((async() => {
      const hqLists = await wyHighQuality(wyTag, 15)
      const usable = hqLists.filter(p => p.trackCount >= 12 && p.trackCount <= 350)
      const pool = usable.length ? usable : hqLists
      if (!pool.length) return []
      // 按 pageHint 偏移，避免每次都只撞第 1 张歌单
      const start = ((page - 1) * 3 + Math.floor(Math.random() * 3)) % pool.length
      const chosen = pool[start]
      return chosen ? fetchWyPlaylistTracks(chosen.id, 65) : []
    })().catch(() => []))
  }

  // 渠道 B：细分风格 / 地区 / 独立原创专属榜单
  if (bucket.boards.length) {
    const sortedBoards = [...bucket.boards].sort((a, b) => {
      const sa = a.split('__')[0]
      const sb = b.split('__')[0]
      return scoreRank(sb) - scoreRank(sa) + (Math.random() - 0.5) * 0.25
    })
    const chosenBoard = sortedBoards[0]
    if (chosenBoard) {
      jobs.push(withTimeout(boardDetail(chosenBoard), 8000).then(r => r.list ?? []).catch(() => []))
    }
  }

  // 渠道 C：跨平台分类标签歌单（优先 tx / kw / mg，速度远快于 kg 详情接口；翻页 1~3）
  const tagPlatforms = ['tx', 'kw', 'mg', 'kg']
    .filter(s => tagListFor(bucket, s).length > 0)
    .sort((a, b) => {
      // kg 歌单详情实测 1.5s，仅在其他平台不可用或排位极靠前时才用
      const penA = a === 'kg' ? -0.25 : 0
      const penB = b === 'kg' ? -0.25 : 0
      return (scoreRank(b) + penB) - (scoreRank(a) + penA)
    })
  const chosenSrc = tagPlatforms[0]
  if (chosenSrc) {
    const tagId = pickRandom(tagListFor(bucket, chosenSrc))!
    jobs.push((async() => {
      const sl = await withTimeout(songLists(chosenSrc, null, tagId, page), 8000)
      const cleanLists = (sl.list ?? []).filter((l: any) => {
        if (!l?.id || !l.name) return false
        if (isHardPlaylistNoiseTag(l.name)) return false
        const total = Number(l.total) || 0
        if (total > 0 && (total < 10 || total > 400)) return false
        return true
      })
      if (!cleanLists.length) return []
      const pick = cleanLists[Math.floor(Math.random() * Math.min(8, cleanLists.length))]
      const detail = await withTimeout(songListDetail(chosenSrc, String(pick.id), 70), 8500)
      return detail.list ?? []
    })().catch(() => []))
  }

  const results = (await Promise.all(jobs)).flat()

  // 渠道 D：对极小众桶（如后摇/金属/蓝调/闽南语）若结果偏少，补 1 次歌单搜索
  if (results.length < 15 && bucket.searchTerms?.length) {
    try {
      const term = pickRandom(bucket.searchTerms)!
      const pls = await searchCoOccurrencePlaylists(term, preferredSources, 3)
      if (pls.length) {
        const chosen = pls[Math.floor(Math.random() * pls.length)]
        const tracks = chosen.source === 'wy'
          ? await fetchWyPlaylistTracks(chosen.id, 60)
          : (await withTimeout(songListDetail(chosen.source, chosen.id, 60), 8000)).list
        results.push(...(tracks ?? []))
      }
    } catch {}
  }

  // 跨平台同曲去重（优先保留本机可播放评分高的平台版本）& 过滤明显噪音曲目
  const allowInstrumental = bucket.id === 'genre_instrumental' || bucket.id === 'genre_classical' || bucket.id === 'genre_postrock' || bucket.id === 'genre_ost'
  const byKey = new Map<string, any>()
  for (const song of results) {
    if (!song?.id || !song.name) continue
    if (isNoisySong(song, { allowLive: false, allowInstrumental })) continue
    const key = nameKey(song)
    const prev = byKey.get(key)
    if (!prev || scoreRank(song.source) > scoreRank(prev.source)) {
      byKey.set(key, song)
    }
  }

  const finalList = [...byKey.values()]
  if (finalList.length) bucketCache.set(cacheKey, finalList)
  return finalList
}
