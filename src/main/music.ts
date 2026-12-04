// 在线音乐数据：搜索/歌单/榜单/歌词/封面（LX musicSdk）+ 播放链接（音源脚本）
import fs from 'fs'
import path from 'path'
// @ts-expect-error js module
import sdk from './lx/utils/musicSdk/index'
import * as userApi from './userApi'
import { session } from 'electron'
import { dataDir, load, save } from './store'
import * as qishui from './qishui'

export const SOURCES = [
  { id: 'kw', name: '酷我' },
  { id: 'kg', name: '酷狗' },
  { id: 'tx', name: 'QQ' },
  { id: 'wy', name: '网易' },
  { id: 'mg', name: '咪咕' },
]
export const QUALITYS = ['128k', '320k', 'flac', 'flac24bit']

export const rawSdk = sdk

export const songId = (s: any) => s.source == 'kg' ? `${s.songmid}_${s.hash}` : `${s.source}_${s.songmid}`

export const normSong = (s: any) => {
  if (!s || !s.source || s.songmid == null) return null
  s.id = songId(s)
  s.name = String(s.name ?? '').trim()
  s.singer = String(s.singer ?? '').trim()
  s.albumName = String(s.albumName ?? '')
  s.types ??= []
  s._types ??= {}
  delete s.typeUrl
  delete s.otherSource
  delete s.lrc
  return s
}
export const normSongs = (list: any[]) => {
  const ids = new Set<string>()
  const out: any[] = []
  for (const raw of list ?? []) {
    const s = normSong(raw)
    if (!s || !s.name || ids.has(s.id)) continue
    ids.add(s.id)
    out.push(s)
  }
  return out
}

const unwrap = async(r: any) => (r && typeof r.then != 'function' && r.promise) ? r.promise : r
const withTimeout = <T>(p: Promise<T>, ms: number, msg = '请求超时') => new Promise<T>((resolve, reject) => {
  const t = setTimeout(() => reject(new Error(msg)), ms)
  p.then(v => { clearTimeout(t); resolve(v) }, e => { clearTimeout(t); reject(e) })
})
const retry = async<T>(fn: () => Promise<T>, times = 2): Promise<T> => {
  let lastErr: any
  for (let i = 0; i < times; i++) {
    try { return await fn() } catch (err) { lastErr = err }
  }
  throw lastErr
}

// ---------- 带过期时间的内存缓存 + 平台单例请求串行队列 ----------
const memCache = new Map<string, { t: number, v: any }>()
const inFlightCache = new Map<string, Promise<any>>()
const cached = async<T>(key: string, ttl: number, fn: () => Promise<T>): Promise<T> => {
  const hit = memCache.get(key)
  if (hit && Date.now() - hit.t < ttl) return hit.v
  const inflight = inFlightCache.get(key)
  if (inflight) return inflight as Promise<T>
  const p = fn().then(v => {
    memCache.set(key, { t: Date.now(), v })
    if (memCache.size > 400) {
      const now = Date.now()
      for (const [k, c] of memCache) if (now - c.t > 30 * 60_000) memCache.delete(k)
    }
    return v
  }).finally(() => {
    if (inFlightCache.get(key) === p) inFlightCache.delete(key)
  })
  inFlightCache.set(key, p)
  return p
}
const MIN = 60_000

// 5 个平台的 songList.getList / getTags 内部把 _requestObj 挂在单例上，并发调用会互相 cancelHttp()；
// 这里按平台串行化，防止推荐/探索和界面浏览同时拉歌单时互相取消
const platformQueues = new Map<string, Promise<any>>()
const enqueuePlatform = <T>(queueKey: string, fn: () => Promise<T>): Promise<T> => {
  const prev = platformQueues.get(queueKey) ?? Promise.resolve()
  const next = prev.then(fn, fn)
  const tail = next.then(
    () => { if (platformQueues.get(queueKey) === tail) platformQueues.delete(queueKey) },
    () => { if (platformQueues.get(queueKey) === tail) platformQueues.delete(queueKey) },
  )
  platformQueues.set(queueKey, tail)
  return next
}

// ---------- 搜索 ----------
export const searchMusic = (source: string, text: string, page = 1, limit = 30) =>
  cached(`search_${source}_${text}_${page}_${limit}`, 10 * MIN, () => retry(async() => {
    const r: any = await withTimeout(sdk[source].musicSearch.search(text, page, limit), 15_000)
    return { list: normSongs(r.list), total: r.total ?? 0, allPage: r.allPage ?? 1, limit: r.limit ?? limit, source }
  }))

export const tipSearch = async(text: string) => {
  for (const source of ['kw', 'wy', 'tx']) {
    try {
      const r = await withTimeout<any>(sdk[source].tipSearch.search(text), 4000)
      if (Array.isArray(r) && r.length) return r.slice(0, 10).map(String)
    } catch {}
  }
  return []
}

export const hotSearch = () => cached('hotSearch', 30 * MIN, async() => {
  const result = await Promise.all(['kw', 'wy', 'tx'].map(async source => {
    try {
      const r: any = await withTimeout(sdk[source].hotSearch.getList(), 6000)
      return r.list.slice(0, 20).map(String)
    } catch { return [] }
  }))
  const out: string[] = []
  for (let i = 0; i < 20 && out.length < 24; i++) {
    for (const l of result) if (l[i] && !out.includes(l[i])) out.push(l[i])
  }
  return out
})

// ---------- 歌单 ----------
export const songListMeta = (source: string) => cached(`sl_meta_${source}`, 60 * MIN, () =>
  enqueuePlatform(`sl_tags_${source}`, async() => {
    const tags: any = await withTimeout(sdk[source].songList.getTags(), 15_000).catch(() => ({ tags: [], hotTag: [] }))
    return { sortList: sdk[source].songList.sortList, tags: tags.tags ?? [], hotTag: tags.hotTag ?? [] }
  }),
)

export const songLists = (source: string, sortId: any, tagId: any, page = 1) =>
  cached(`sl_list_${source}_${sortId}_${tagId}_${page}`, 20 * MIN, () =>
    enqueuePlatform(`sl_list_${source}`, () => retry(async() => {
      const sort = sortId ?? sdk[source].songList.sortList[0].id
      const r: any = await withTimeout(sdk[source].songList.getList(sort, tagId ?? '', page), 15_000)
      return { list: r.list ?? [], total: r.total ?? 0, limit: r.limit ?? 30, page, source }
    })),
  )

export const searchSongLists = (source: string, text: string, page = 1, limit = 20) =>
  cached(`sl_search_${source}_${text}_${page}_${limit}`, 20 * MIN, async() => {
    const r: any = await withTimeout(sdk[source].songList.search(text, page, limit), 15_000)
    return { list: (r.list ?? []).map((l: any) => ({ ...l, source })), total: r.total ?? 0, limit: r.limit ?? limit, page, source }
  })

/** 获取歌单全部歌曲（自动翻页）。id 也可以是歌单链接 */
export const songListDetail = async(source: string, id: string, maxSongs = 3000) => {
  const fullKey = `sl_detail_${source}_${id}_3000`
  const fullHit = memCache.get(fullKey)
  if (fullHit && Date.now() - fullHit.t < 15 * MIN) {
    const v = fullHit.v
    if (v.list?.length >= maxSongs || (v.total > 0 && v.list?.length >= v.total)) {
      return maxSongs < v.list.length ? { ...v, list: v.list.slice(0, maxSongs) } : v
    }
  }
  const res = await cached(`sl_detail_${source}_${id}_${maxSongs}`, 15 * MIN, async() => {
    const first: any = await retry(() => withTimeout(sdk[source].songList.getListDetail(id, 1), 25_000))
    let list = [...(first.list ?? [])]
    const total = Math.min(first.total ?? list.length, maxSongs)
    const limit = first.limit || list.length || 30
    for (let page = 2; list.length < total && page <= Math.ceil(total / limit) && page < 80; page++) {
      try {
        const r: any = await withTimeout(sdk[source].songList.getListDetail(id, page), 25_000)
        if (!r.list?.length) break
        list = list.concat(r.list)
      } catch { break }
    }
    return { list: normSongs(list), info: first.info ?? {}, total: first.total ?? list.length, source, id }
  })
  // 若该次请求已经拿全整张歌单（未被 maxSongs 截断），同步写进默认缓存避免用户点开同一歌单时重复请求
  if (maxSongs < 3000 && res.total > 0 && res.list.length >= res.total) {
    memCache.set(fullKey, { t: Date.now(), v: res })
  }
  return res
}

// ---------- 排行榜 ----------
export const boards = (source: string) => cached(`boards_${source}`, 120 * MIN, async() => {
  const r: any = await withTimeout(Promise.resolve(sdk[source].leaderboard.getBoards()), 15_000)
  return (r.list ?? []).map((b: any) => ({ id: b.id, name: b.name, source }))
})

export const boardDetail = (boardId: string) => cached(`board_${boardId}`, 30 * MIN, () => retry(async() => {
  const [source, bangId] = boardId.split('__')
  const r: any = await withTimeout(sdk[source].leaderboard.getList(bangId, 1), 20_000)
  return { list: normSongs(r.list), total: r.total ?? 0, source, id: boardId }
}))

// ---------- 歌词 / 封面 ----------
const lyricDir = () => {
  const dir = path.join(dataDir(), 'lyrics')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}
const lyricFile = (id: string) => path.join(lyricDir(), id.replace(/[^\w.-]/g, '_') + '.json')

export const getLyric = async(song: any, refresh = false) => {
  const file = lyricFile(song.id)
  if (!refresh) {
    try {
      const data = JSON.parse(await fs.promises.readFile(file, 'utf8'))
      if (data?.lyric) return data
    } catch {}
  }
  // 汽水音乐不在 LX 的接口里：歌词从它的单曲分享页读
  const info: any = song.source == 'qs'
    ? await qishui.trackInfo(String(song.songmid))
    : await retry(() => withTimeout(unwrap(sdk[song.source].getLyric({ ...song })), 15_000))
  const data = { lyric: info.lyric ?? '', tlyric: info.tlyric ?? '', rlyric: info.rlyric ?? '', lxlyric: info.lxlyric ?? '' }
  if (data.lyric) fs.promises.writeFile(file, JSON.stringify(data)).catch(() => {})
  return data
}

export const getPic = async(song: any) => {
  if (song.img) return song.img as string
  if (song.source == 'qs') return (await qishui.trackInfo(String(song.songmid))).cover
  return cached(`pic_${song.id}`, 24 * 60 * MIN, async() => {
    const url = await withTimeout(unwrap(sdk[song.source].getPic({ ...song })), 10_000).catch(() => '')
    return typeof url == 'string' ? url : ''
  })
}

// ---------- 播放链接 ----------
const urlCache = new Map<string, { t: number, v: any }>()
const failStat = new Map<string, { n: number, t: number }>() // `${scriptId}_${source}` -> 连续失败次数

// 每个「音源脚本 × 平台」的长期表现：成功/失败次数、取链接耗时（滑动平均）、返回错歌的次数
interface PairStat { ok: number, fail: number, bad: number, ms: number, t: number }
const pairStats = () => load<Record<string, PairStat>>('sourceStats', {})
const notePair = (key: string, patch: { ok?: boolean, ms?: number, bad?: boolean }) => {
  const all = pairStats()
  const st = all[key] ??= { ok: 0, fail: 0, bad: 0, ms: 0, t: 0 }
  if (patch.bad) st.bad++
  else if (patch.ok) {
    st.ok++
    if (patch.ms) st.ms = st.ms ? Math.round(st.ms * 0.7 + patch.ms * 0.3) : patch.ms
  } else st.fail++
  // 让旧数据逐渐淡出，音源恢复/变差后排序能跟着变
  if (st.ok + st.fail > 40) {
    st.ok = Math.round(st.ok / 2)
    st.fail = Math.round(st.fail / 2)
    st.bad = Math.round(st.bad / 2)
  }
  st.t = Date.now()
  save('sourceStats', all)
}
/** 分数越小越优先：耗时 ÷ 成功率，返回过错歌的再加罚 */
const pairScore = (key: string) => {
  const st = pairStats()[key]
  if (!st || !(st.ok + st.fail)) return 4000
  const rate = (st.ok + 1) / (st.ok + st.fail + 2)
  const badRate = st.bad / Math.max(1, st.ok)
  // 测速时下载很慢的（<150 KB/s，无损会卡）再往后排
  const [scriptId, source] = key.split('_')
  const cell = load<any>('sourceSpeed', { results: {} }).results?.[scriptId]?.[source]
  const slow = cell?.ok && cell.kbps < 150 ? 3000 : 0
  return (st.ms || 4000) / rate * (1 + 4 * Math.min(1, badRate)) + slow
}
const autoOrder = () => load<any>('settings', {}).sourceOrder != 'manual'

/**
 * 各平台在本机上的可播放可靠度评分（0~1，越高越稳越快）。
 * 供推荐引擎优先挑本机播放稳定的平台版本，减少切源等待和失败。
 */
export const getSourceScores = (): Record<string, number> => {
  const scripts = userApi.getList().filter(m => m.enabled)
  const stats = pairStats()
  const speed = load<{ t: number, results: SpeedResults }>('sourceSpeed', { t: 0, results: {} }).results ?? {}
  const now = Date.now()
  const out: Record<string, number> = {}
  for (const { id: src } of SOURCES) {
    if (!scripts.length) {
      out[src] = 0.6
      continue
    }
    const supporting = scripts.filter(m => !m.sources || m.sources[src]?.actions?.includes('musicUrl'))
    if (!supporting.length) {
      out[src] = 0.1
      continue
    }
    let best = 0.15
    let goodCount = 0
    for (const m of supporting) {
      const key = `${m.id}_${src}`
      const st = stats[key]
      const cell = speed[m.id]?.[src]
      let score = 0.6
      if (st && (st.ok + st.fail) > 0) {
        const rate = (st.ok + 1) / (st.ok + st.fail + 2)
        const badRate = st.bad / Math.max(1, st.ok)
        const badFactor = Math.max(0.25, 1 - 0.65 * Math.min(1, badRate))
        const speedFactor = st.ms > 0 ? Math.min(1, 3200 / Math.max(800, st.ms)) : 0.85
        score = rate * badFactor * (0.65 + 0.35 * speedFactor)
        if (cell) {
          if (!cell.ok) score *= 0.45
          else if (cell.kbps > 0 && cell.kbps < 150) score *= 0.72
          else if (cell.kbps >= 300) score = Math.min(1, score * 1.08)
        }
      } else if (cell) {
        score = cell.ok ? (cell.kbps >= 150 ? 0.88 : 0.62) : 0.18
      }
      const f = failStat.get(key)
      if (f && f.n >= 2 && now - f.t < 10 * MIN) score *= 0.38
      if (score >= 0.6) goodCount++
      if (score > best) best = score
    }
    out[src] = Number(Math.min(1, best + (goodCount >= 2 ? 0.05 : 0)).toFixed(3))
  }
  return out
}

// 音源返回的音频与歌曲信息对不上（时长差很多）的记录：`${scriptId}|${songId}` -> 时间
const badUrls = () => load<Record<string, number>>('badUrls', {})
const isBadUrl = (scriptId: string, songId: string) => !!badUrls()[`${scriptId}|${songId}`]

/** 播放器发现音频时长与歌曲信息不符时上报：这个脚本以后不再用于这首歌，并降低它在该平台的优先级 */
export const reportMismatch = (song: any, scriptId: string) => {
  if (!song?.id || !scriptId) return
  const all = badUrls()
  all[`${scriptId}|${song.id}`] = Date.now()
  const keys = Object.keys(all)
  if (keys.length > 1000) for (const k of keys.sort((a, b) => all[a] - all[b]).slice(0, 200)) delete all[k]
  save('badUrls', all)
  notePair(`${scriptId}_${song.source}`, { bad: true })
  for (const k of [...urlCache.keys()]) if (urlCache.get(k)?.v?.song?.id == song.id || k.startsWith(song.id + '_')) urlCache.delete(k)
}

const pickQualitys = (song: any, preferred: string, supported: string[] | undefined) => {
  const maxIdx = Math.max(0, QUALITYS.indexOf(preferred))
  const has = (q: string) => !Object.keys(song._types ?? {}).length || song._types[q]
  const ok = (q: string) => !supported || supported.includes(q)
  const list: string[] = []
  for (let i = maxIdx; i >= 0; i--) {
    const q = QUALITYS[i]
    if (has(q) && ok(q)) { list.push(q); break }
  }
  if (!list.includes('128k') && ok('128k')) list.push('128k')
  return list
}

const ENCRYPTED_EXT = /\.(?:mgg\d*|mflac\d*|qmc\w*|ncm|kgm\w*|kwm|vpr|tkm|bkc\w*)(?:$|[?#])/i

/** 看文件开头是不是播放器认识的音频格式（有的音源会给 .mgg / .mflac 这类加密文件，或者把报错 JSON 当成音频返回） */
const looksLikeAudio = (head: Uint8Array, url = '', finalUrl = '') => {
  if (ENCRYPTED_EXT.test(url) || (finalUrl && ENCRYPTED_EXT.test(finalUrl))) return false
  const b = Buffer.from(head)
  if (b.length < 12) return false
  const tag = b.toString('latin1', 0, 4)
  if (tag.startsWith('ID3') || ['fLaC', 'OggS', 'RIFF', 'FORM', 'ADIF'].includes(tag)) return true
  if (b.toString('latin1', 4, 8) == 'ftyp') return true
  if (b[0] == 0x1a && b[1] == 0x45 && b[2] == 0xdf && b[3] == 0xa3) return true // webm / mkv
  // mp3 / aac 帧头（允许极少数文件开头带 0x00 填充字节）
  let i = 0
  while (i < b.length - 4 && b[i] == 0) i++
  if (b.toString('latin1', i, i + 3) == 'ID3') return true
  if (b[i] == 0xff && (b[i + 1] & 0xe0) == 0xe0 && (b[i + 1] & 0x18) != 0x08) return true
  return false
}

/** 取到链接后先读开头一点，确认播放器真的能放（和播放器走同一个网络通道），不行就抛错让上层换下一个音源 */
const checkPlayable = async(url: string, expectSec = 0) => {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 6000)
  try {
    const res = await session.defaultSession.fetch(url, { headers: { Range: 'bytes=0-4095' }, signal: ctrl.signal })
    if (!res.ok) throw new Error(`链接打不开（${res.status}）`)
    // 文件大小和歌曲时长差太多（每秒不到 4.5 KB，远低于最低音质完整曲目）= 只有试听片段
    const total = res.status == 206 ? Number(/\/(\d+)\s*$/.exec(res.headers.get('content-range') ?? '')?.[1]) : Number(res.headers.get('content-length'))
    if (expectSec >= 60 && total > 0 && total < expectSec * 4500) throw new Error('只有试听片段，不是完整的歌')
    const reader = res.body!.getReader()
    let head = Buffer.alloc(0)
    while (head.length < 12 || (head.length < 512 && head.every(x => x == 0))) {
      const { done, value } = await reader.read()
      if (done) break
      head = Buffer.concat([head, Buffer.from(value)])
    }
    if (!looksLikeAudio(head, url, res.url ?? '')) throw new Error('链接不是能直接播放的音频（可能是加密格式）')
  } catch (err: any) {
    throw new Error(err?.name == 'AbortError' ? '链接连接超时' : (err?.message ?? String(err)))
  } finally {
    clearTimeout(timer)
    ctrl.abort()
  }
}

/** 播放器加载音频失败时上报：降低这个脚本在该平台的优先级 */
export const reportPlayFail = (song: any, scriptId: string) => {
  if (!song?.id || !scriptId) return
  const key = `${scriptId}_${song.source}`
  const f = failStat.get(key) ?? { n: 0, t: 0 }
  failStat.set(key, { n: f.n + 1, t: Date.now() })
  notePair(key, { ok: false })
  for (const k of [...urlCache.keys()]) if (urlCache.get(k)?.v?.song?.id == song.id || k.startsWith(song.id + '_')) urlCache.delete(k)
}

let qsRefreshed = false
interface UrlOptions { exclude?: Set<string>, onlyBad?: boolean }
const requestUrlBySong = async(song: any, preferred: string, errors: string[], opts: UrlOptions = {}) => {
  // onlyBad：最后的兜底，只试之前被标记为「时长不符」的脚本（可能其实是歌曲信息本身不准）
  // 汽水是后来才认识的平台：升级前初始化过的音源还没上报过支不支持它，先全部初始化一遍
  if (song.source == 'qs' && !qsRefreshed && !userApi.getList().some(m => m.enabled && m.sources?.qs)) {
    qsRefreshed = true // 每次运行只做一次：确实没有支持汽水的音源时不要反复折腾
    await userApi.ensureAll()
  }
  const scripts = userApi.getList().filter(m => m.enabled && !opts.exclude?.has(`${m.id}|${song.id}`) &&
    (!m.sources || m.sources[song.source]?.actions.includes('musicUrl')) && isBadUrl(m.id, song.id) == !!opts.onlyBad)
  // 最近连续失败的脚本排到后面；其余按测速/历史表现从快到慢（设置为「按列表顺序」时保持手动顺序）
  const penalty = (id: string) => {
    const f = failStat.get(`${id}_${song.source}`)
    return f && f.n >= 2 && Date.now() - f.t < 10 * MIN ? 1 : 0
  }
  const auto = autoOrder()
  const rank = new Map(scripts.map(m => [m.id, [penalty(m.id), auto ? pairScore(`${m.id}_${song.source}`) : 0]]))
  scripts.sort((a, b) => rank.get(a.id)![0] - rank.get(b.id)![0] || rank.get(a.id)![1] - rank.get(b.id)![1])
  // 汽水：音源脚本各自从不同的字段里取歌曲 ID，都给上
  const info = song.source == 'qs' ? { ...song, id: song.songmid, songId: song.songmid, typeUrl: {} } : { ...song, typeUrl: {} }
  // 各平台部分音源会只给 30/60 秒试听片段：按文件大小先挡掉，避免预加载后播到一半才触发换源
  const expectSec = opts.onlyBad ? 0 : String(song.interval ?? '').split(':').reduce((n: number, p: string) => n * 60 + (parseInt(p) || 0), 0)
  for (const meta of scripts) {
    const key = `${meta.id}_${song.source}`
    for (const quality of pickQualitys(song, preferred, meta.sources?.[song.source]?.qualitys)) {
      const t0 = Date.now()
      try {
        const r = await userApi.request(meta.id, { source: song.source, action: 'musicUrl', info: { type: quality, musicInfo: info } }, 15_000)
        const url = r?.data?.url
        if (!url) throw new Error('未返回链接')
        await checkPlayable(url, expectSec)
        failStat.delete(key)
        notePair(key, { ok: true, ms: Date.now() - t0 })
        return { url: url as string, quality, scriptId: meta.id, scriptName: meta.name, unverified: !!opts.onlyBad }
      } catch (err: any) {
        errors.push(`${meta.name}[${song.source} ${quality}]: ${err?.message ?? err}`)
        const f = failStat.get(key) ?? { n: 0, t: 0 }
        failStat.set(key, { n: f.n + 1, t: Date.now() })
        notePair(key, { ok: false })
      }
    }
  }
  return null
}

export const findOtherSources = (song: any) => cached(`other_${song.id}`, 6 * 60 * MIN, async() => {
  const list: any[] = await withTimeout(sdk.findMusic({ name: song.name, singer: song.singer, albumName: song.albumName, interval: song.interval, source: song.source }), 20_000).catch(() => [])
  return normSongs(list)
})

/**
 * 获取播放链接：依次尝试各音源脚本 → 都失败则自动换到其他平台的同一首歌
 */
/** 已下载的歌曲：返回本地文件（由 index / 手机版宿主注册，避免和下载模块互相引用） */
let localLookup: (song: any) => { url: string, quality: string } | null = () => null
export const setLocalLookup = (fn: typeof localLookup) => { localLookup = fn }

export const getMusicUrl = async(song: any, preferred = '320k', opts: { refresh?: boolean, allowSwitch?: boolean, exclude?: string[], noLocal?: boolean } = {}) => {
  // 下载过的歌直接放本地文件（没网也能听）；播放出错重试时（exclude 里有 local）才去取在线链接
  if (!opts.noLocal && !opts.exclude?.some(e => e.startsWith('local|'))) {
    const local = localLookup(song)
    if (local) return { url: local.url, quality: local.quality, scriptId: 'local', scriptName: '本地下载', switched: false, song }
  }
  const cacheKey = `${song.id}_${preferred}`
  const hit = urlCache.get(cacheKey)
  if (!opts.refresh && hit && Date.now() - hit.t < 20 * MIN) return hit.v
  if (!userApi.getList().some(m => m.enabled)) throw new Error('还没有可用的音源，请先到「设置 → 音源管理」导入音源脚本')

  const errors: string[] = []
  // exclude：播放器在本次播放里已经确认「给的不是这首歌」的组合，格式 `脚本id|歌曲id`
  const exclude = new Set(opts.exclude ?? [])
  let result: any = await requestUrlBySong(song, preferred, errors, { exclude })
  let playSong = song
  if (!result && opts.allowSwitch !== false) {
    const others = await findOtherSources(song)
    for (const other of others.slice(0, 4)) {
      result = await requestUrlBySong(other, preferred, errors, { exclude })
      if (result) { playSong = other; break }
    }
  }
  if (!result) result = await requestUrlBySong(song, preferred, errors, { exclude, onlyBad: true })
  if (!result) {
    const err: any = new Error('所有音源都无法获取这首歌的播放链接')
    err.details = errors.slice(0, 12)
    throw err
  }
  const value = { ...result, switched: playSong !== song, song: playSong }
  urlCache.set(cacheKey, { t: Date.now(), v: value })
  if (urlCache.size > 500) urlCache.delete(urlCache.keys().next().value!)
  return value
}

// ---------- 音源测速 ----------
// 对每个启用的音源脚本、每个平台：取一首榜单歌曲的播放链接（记录耗时），再试着下载开头一小段（记录下载速度）
export interface SpeedCell { ok: boolean, ms: number, kbps: number, err: string }
type SpeedResults = Record<string, Record<string, SpeedCell>>
const PROBE_BOARDS: Record<string, string> = { kw: 'kw__16', kg: 'kg__8888', tx: 'tx__26', wy: 'wy__3778678', mg: 'mg__27186466' }
const PROBE_BYTES = 384 * 1024

const speedState = { running: false, done: 0, total: 0 }
let liveResults: SpeedResults | null = null
let onSpeedChange: () => void = () => {}
export const setOnSpeedChange = (fn: () => void) => { onSpeedChange = fn }
const speedData = () => load<{ t: number, results: SpeedResults }>('sourceSpeed', { t: 0, results: {} })
export const getSpeedState = () => ({ ...speedState, t: speedData().t })

/** 音源列表 + 每个音源最近一次的测速结果 */
export const sourceList = () => {
  const results = liveResults ?? speedData().results
  return userApi.getStatusList().map(m => ({ ...m, speed: results[m.id] ?? null }))
}

/** 试下载链接开头的一小段：确认是能播放的音频，并估算下载速度（走和播放器相同的网络通道） */
const probeUrl = async(url: string) => {
  const t0 = Date.now()
  const res = await session.defaultSession.fetch(url, { headers: { Range: `bytes=0-${PROBE_BYTES - 1}` }, signal: AbortSignal.timeout(10_000) })
  if (!res.ok) throw new Error(`链接返回 ${res.status}`)
  if (/text\/|json|xml/i.test(res.headers.get('content-type') ?? '')) throw new Error('链接不是音频文件')
  let bytes = 0
  let head = Buffer.alloc(0)
  const reader = res.body!.getReader()
  while (bytes < PROBE_BYTES) {
    const { done, value } = await reader.read()
    if (done) break
    if (head.length < 512) head = Buffer.concat([head, Buffer.from(value)])
    bytes += value.length
  }
  void reader.cancel().catch(() => {})
  if (!looksLikeAudio(head, url, res.url ?? '')) throw new Error('链接不是能直接播放的音频（可能是加密格式）')
  if (bytes < 30_000) throw new Error('链接内容无效')
  return Math.round(bytes / 1024 / Math.max(0.05, (Date.now() - t0) / 1000))
}

export const speedTest = async() => {
  if (speedState.running) return sourceList()
  const scripts = userApi.getList().filter(m => m.enabled)
  if (!scripts.length) throw new Error('没有启用的音源')
  const preferred = load<any>('settings', {}).quality ?? '320k'
  Object.assign(speedState, { running: true, done: 0, total: scripts.length * SOURCES.length })
  const results: SpeedResults = liveResults = {}
  onSpeedChange()
  try {
    const probes: Record<string, any[]> = {}
    await Promise.all(SOURCES.map(async({ id }) => {
      probes[id] = await boardDetail(PROBE_BOARDS[id]).then(r => r.list.slice(0, 2)).catch(() => [])
    }))
    await Promise.all(scripts.map(async meta => {
      const row: Record<string, SpeedCell> = results[meta.id] = {}
      // 先完成初始化，避免把脚本启动的时间算进第一个平台的耗时里
      const initError = await userApi.ensure(meta.id, true)
      for (const { id: source } of SOURCES) {
        const supported = userApi.getList().find(m => m.id == meta.id)?.sources
        if (!initError && supported && !supported[source]?.actions.includes('musicUrl')) {
          speedState.done++
          continue
        }
        const cell: SpeedCell = { ok: false, ms: 0, kbps: 0, err: initError || (probes[source].length ? '' : '没拿到测试歌曲') }
        if (!initError) {
          for (const song of probes[source]) {
            const quality = pickQualitys(song, preferred, supported?.[source]?.qualitys)[0] ?? '128k'
            const t0 = Date.now()
            try {
              const r = await userApi.request(meta.id, { source, action: 'musicUrl', info: { type: quality, musicInfo: { ...song, typeUrl: {} } } }, 12_000, true)
              if (!r?.data?.url) throw new Error('未返回链接')
              const ms = Date.now() - t0
              const kbps = await probeUrl(r.data.url)
              Object.assign(cell, { ok: true, ms, kbps, err: '' })
              break
            } catch (err: any) {
              cell.err = String(err?.message ?? err).slice(0, 120)
            }
          }
        }
        row[source] = cell
        // 测速结果直接作为排序依据（相当于 3 次观测），之后的实际播放会继续修正
        const key = `${meta.id}_${source}`
        const all = pairStats()
        all[key] = { ok: cell.ok ? 3 : 0, fail: cell.ok ? 0 : 3, bad: Math.floor((all[key]?.bad ?? 0) / 2), ms: cell.ms, t: Date.now() }
        save('sourceStats', all)
        failStat.delete(key)
        speedState.done++
        onSpeedChange()
      }
    }))
    save('sourceSpeed', { t: Date.now(), results })
  } finally {
    speedState.running = false
    liveResults = null
    onSpeedChange()
  }
  return sourceList()
}

/** 停用上次测速里所有平台都失败的音源，返回被停用的名字 */
export const disableDeadSources = async() => {
  const results = speedData().results
  const names: string[] = []
  for (const m of userApi.getList()) {
    const cells = Object.values(results[m.id] ?? {})
    if (!m.enabled || !cells.length || cells.some(c => c.ok)) continue
    await userApi.setEnabled(m.id, false)
    names.push(m.name)
  }
  return names
}
