// 同步的数据范围：每一类数据怎样变成同步记录（project），以及收到别的设备的记录后怎样写回本地（apply）
//
// 记录键：
//   L/<歌单id>                 歌单信息 { n 名称, c 创建时间, src/sid 来源, rm 删掉的歌, ec 不加入舒适, er 不参与推荐, p 排序位置 }
//   S/<歌单id>/<歌曲id>        歌单里的一首歌 { s 歌曲, p 排序位置 }
//   T/<设备id>/<歌曲id>        某台设备上一首歌的听歌统计（每台设备只写自己的，推荐时加在一起）
//   D/<歌曲id>  DS/<歌手>      不喜欢的歌 / 歌手
//   H                          搜索历史        Y   每日推荐（同一天各设备看到同一份）
//   R                          推荐曝光/探索冷却/四层负向记忆（去重合并，向后兼容旧版）
//   G/<设置项>                 设置（只同步和设备无关的几项）
//   U/<音源id>  X/<音源id>     音源脚本的信息 / 脚本内容
import crypto from 'crypto'
import { load, save } from '../store'
import * as userApi from '../userApi'
import { assignPositions, dec, enc, hashOf, sortByPositions } from './util'

export type Group = 'lists' | 'history' | 'sources' | 'settings'
export interface Change { k: string, v: any }
export interface Ctx {
  device: string
  /** 记录在镜像里的位置值（没有 / 已删除 = undefined） */
  pos(k: string): number | undefined
}
export interface ProjEntry { v: any, h?: string }
export interface Domain {
  id: string
  group: Group
  prefixes: string[]
  storeKeys: string[]
  project(ctx: Ctx): Map<string, ProjEntry>
  /**
   * 这条记录是不是本机「管」的（project 只会生成这些）。不填 = 这一类的记录都归本机管。
   * 听歌统计每台设备只写自己的：别的设备的记录不在 project 里，但不能当成本机删掉了
   */
  owns?(ctx: Ctx, k: string): boolean
  /** 返回改动过的本地数据键（用来通知界面重新读取） */
  apply(ctx: Ctx, changes: Change[]): string[]
}

const isObj = (v: any) => v && typeof v == 'object' && !Array.isArray(v)
const SONG_META_KEYS = ['_reason', '_playedAt', '_rec', '_revisit', '_bucketId', '_bucketIds', '_comfort', '_channel', '_seedKey', '_playlistId', '_pop'] as const
const stripSongMeta = (song: any) => {
  if (!isObj(song) || !SONG_META_KEYS.some(k => k in song)) return song
  const rest = { ...song }
  for (const k of SONG_META_KEYS) delete rest[k]
  return rest
}
const shortHash = (s: string) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 24)
/** 超长键段折为 #<sha256>（encodeURIComponent 永不输出裸 #，不会与正常键冲突），确保记录键不超过服务端 512 字节上限 */
const safePart = (raw: string, maxLen: number) => {
  const e = enc(raw)
  return e.length <= maxLen ? e : `#${shortHash(raw)}`
}

// ---------------- 歌单 ----------------
const listKey = (id: string) => `L/${safePart(id, 240)}`
const songKey = (listId: string, songId: string) => `S/${safePart(listId, 240)}/${safePart(songId, 240)}`

const lists: Domain = {
  id: 'lists',
  group: 'lists',
  prefixes: ['L/', 'S/'],
  storeKeys: ['lists'],
  project(ctx) {
    const out = new Map<string, ProjEntry>()
    const all = load<any[]>('lists', []) ?? []
    const valid = all.filter(l => l && typeof l.id == 'string')
    const lp = assignPositions(valid.map(l => l.id), new Map(valid.map(l => [l.id, ctx.pos(listKey(l.id))]).filter(([, p]) => p !== undefined) as Array<[string, number]>))
    for (const l of valid) {
      const lk = listKey(l.id)
      const listVal: any = { n: String(l.name ?? ''), c: l.createdAt ?? 0, src: l.source || undefined, sid: l.sourceListId || undefined, rm: l.removed?.length ? l.removed : undefined, ec: l.excludeComfort && l.id != 'love' ? 1 : undefined, er: l.excludeRecommend && l.id != 'love' ? 1 : undefined, p: lp.get(l.id) }
      if (lk.startsWith('L/#')) listVal.id = l.id
      out.set(lk, { v: listVal })
      const seen = new Set<string>()
      const songs = (l.songs ?? []).filter((s: any) => s?.id && !seen.has(s.id) && seen.add(s.id))
      const ids = songs.map((s: any) => s.id as string)
      const old = new Map<string, number>()
      for (const id of ids) {
        const p = ctx.pos(songKey(l.id, id))
        if (p !== undefined) old.set(id, p)
      }
      const sp = assignPositions(ids, old)
      for (const s of songs) {
        out.set(songKey(l.id, s.id), { v: { s: stripSongMeta(s), p: sp.get(s.id) } })
      }
    }
    return out
  },
  apply(ctx, changes) {
    const all = load<any[]>('lists', []) ?? []
    const byId = new Map<string, any>(all.filter(l => l?.id).map(l => [l.id, l]))
    const order: string[] = all.filter(l => l?.id).map(l => l.id)
    const touched = new Set<string>()
    let reorder = false
    // 先处理歌单信息，再处理歌曲（新歌单的歌和歌单信息常常在同一批里）
    const sorted = [...changes].sort((a, b) => (a.k[0] == 'L' ? 0 : 1) - (b.k[0] == 'L' ? 0 : 1))
    for (const { k, v } of sorted) {
      if (k.startsWith('L/')) {
        const part = k.slice(2)
        if (v == null) {
          const id = part.startsWith('#') ? [...byId.keys()].find(lid => listKey(lid) == k) : dec(part)
          if (id && id != 'love' && byId.delete(id)) reorder = true
          continue
        }
        const id = part.startsWith('#') ? (typeof v.id == 'string' ? v.id : '') : dec(part)
        if (!id) continue
        let l = byId.get(id)
        if (!l) {
          l = { id, name: '', songs: [] }
          byId.set(id, l)
          order.push(id)
        }
        l.name = String(v.n ?? l.name)
        if (v.c) l.createdAt = v.c
        if (v.src) l.source = v.src
        else delete l.source
        if (v.sid) l.sourceListId = v.sid
        else delete l.sourceListId
        if (Array.isArray(v.rm) && v.rm.length) l.removed = v.rm
        else delete l.removed
        if (v.ec && id != 'love') l.excludeComfort = true
        else delete l.excludeComfort
        if (v.er && id != 'love') l.excludeRecommend = true
        else delete l.excludeRecommend
        reorder = true
      } else if (k.startsWith('S/')) {
        const [lidPart, sidPart] = k.slice(2).split('/')
        if (!lidPart || !sidPart) continue
        const l = lidPart.startsWith('#')
          ? [...byId.values()].find(x => safePart(x.id, 240) == lidPart)
          : byId.get(dec(lidPart))
        if (!l) continue
        l.songs ??= []
        if (v == null) {
          const idx = sidPart.startsWith('#')
            ? l.songs.findIndex((s: any) => safePart(s.id, 240) == sidPart)
            : l.songs.findIndex((s: any) => s.id == dec(sidPart))
          if (idx > -1) l.songs.splice(idx, 1)
        } else if (isObj(v.s)) {
          const sid = sidPart.startsWith('#') ? (typeof v.s.id == 'string' ? v.s.id : '') : dec(sidPart)
          if (!sid) continue
          const idx = l.songs.findIndex((s: any) => s.id == sid)
          const song = { ...v.s, id: sid }
          if (idx > -1) l.songs[idx] = song
          else l.songs.push(song)
        }
        touched.add(l.id)
      }
    }
    for (const id of touched) {
      const l = byId.get(id)
      if (l) l.songs = sortByPositions(l.songs, (s: any) => ctx.pos(songKey(id, s.id)))
    }
    if (!touched.size && !reorder) return []
    let result = order.filter((id, i) => byId.has(id) && order.indexOf(id) == i).map(id => byId.get(id))
    result = sortByPositions(result, l => ctx.pos(listKey(l.id)))
    if (!result.some(l => l.id == 'love')) result.unshift({ id: 'love', name: '我喜欢', songs: [], createdAt: Date.now() })
    save('lists', result)
    return ['lists']
  },
}

// ---------------- 听歌统计 ----------------
const statsKey = (device: string, id: string) => `T/${enc(device)}/${safePart(id, 440)}`
const stats: Domain = {
  id: 'stats',
  group: 'history',
  prefixes: ['T/'],
  storeKeys: ['stats'],
  project(ctx) {
    const out = new Map<string, ProjEntry>()
    const st = load<any>('stats', { songs: {}, recent: [] })
    for (const [id, s] of Object.entries<any>(st?.songs ?? {})) {
      const k = statsKey(ctx.device, id)
      let v = s
      if (isObj(s)) {
        const cleanS = isObj(s.s) ? stripSongMeta(s.s) : s.s
        const needId = k.includes('/#') && !s.id
        if (cleanS !== s.s || needId) v = { ...s, ...(needId ? { id } : {}), s: cleanS }
      }
      out.set(k, { v })
    }
    return out
  },
  owns: (ctx, k) => k.startsWith(`T/${enc(ctx.device)}/`),
  apply(ctx, changes) {
    const remote = load<Record<string, Record<string, any>>>('statsRemote', {}) ?? {}
    let own: any = null
    for (const { k, v } of changes) {
      const [devEnc, idPart] = k.slice(2).split('/')
      if (!devEnc || !idPart) continue
      const dev = dec(devEnc)
      const id = idPart.startsWith('#') ? (typeof v?.id == 'string' ? v.id : '') : dec(idPart)
      if (dev == ctx.device) {
        // 自己以前写的记录（例如重装后用同一个设备 id）：本地没有的才补回来
        own ??= load<any>('stats', { songs: {}, recent: [] })
        if (v && id && !own.songs[id]) own.songs[id] = v
        continue
      }
      if (v == null) {
        if (remote[dev]) {
          if (idPart.startsWith('#')) {
            for (const rid of Object.keys(remote[dev])) if (safePart(rid, 440) == idPart) delete remote[dev][rid]
          } else delete remote[dev][id]
        }
      } else if (id) (remote[dev] ??= {})[id] = v
    }
    save('statsRemote', remote)
    if (own) save('stats', own)
    return ['stats']
  },
}

// ---------------- 不喜欢 / 搜索历史 / 每日推荐 ----------------
const dislikeSongKey = (id: string) => `D/${safePart(id, 500)}`
const dislikeSingerKey = (name: string) => `DS/${safePart(name, 500)}`
const dislikes: Domain = {
  id: 'dislikes',
  group: 'history',
  prefixes: ['D/', 'DS/'],
  storeKeys: ['dislikes'],
  project() {
    const out = new Map<string, ProjEntry>()
    const d = load<any>('dislikes', { songs: {}, singers: [] }) ?? {}
    for (const [id, info] of Object.entries<any>(d.songs ?? {})) {
      const k = dislikeSongKey(id)
      const v = isObj(info) ? (k.startsWith('D/#') && !info.id ? { ...info, id } : info) : { id }
      out.set(k, { v })
    }
    for (const name of d.singers ?? []) {
      if (!name) continue
      const k = dislikeSingerKey(name)
      out.set(k, { v: k.startsWith('DS/#') ? { n: name } : 1 })
    }
    return out
  },
  apply(_ctx, changes) {
    const d = load<any>('dislikes', { songs: {}, singers: [] }) ?? {}
    d.songs ??= {}
    d.singers ??= []
    for (const { k, v } of changes) {
      if (k.startsWith('DS/')) {
        const part = k.slice(3)
        if (v == null) {
          if (part.startsWith('#')) d.singers = d.singers.filter((s: string) => dislikeSingerKey(s) != k)
          else {
            const name = dec(part)
            d.singers = d.singers.filter((s: string) => s != name)
          }
        } else {
          const name = isObj(v) && typeof v.n == 'string' ? v.n : (part.startsWith('#') ? '' : dec(part))
          if (!name) continue
          d.singers = d.singers.filter((s: string) => s != name && dislikeSingerKey(s) != k)
          d.singers.push(name)
        }
      } else {
        const part = k.slice(2)
        if (v == null) {
          if (part.startsWith('#')) {
            for (const sid of Object.keys(d.songs)) if (dislikeSongKey(sid) == k) delete d.songs[sid]
          } else delete d.songs[dec(part)]
        } else {
          const id = part.startsWith('#') ? (typeof v?.id == 'string' ? v.id : '') : dec(part)
          if (!id) continue
          d.songs[id] = v
        }
      }
    }
    save('dislikes', d)
    return ['dislikes']
  },
}

const single = (id: string, key: string, storeKey: string, group: Group): Domain => ({
  id,
  group,
  prefixes: [key],
  storeKeys: [storeKey],
  project() {
    const v = load<any>(storeKey, null)
    const out = new Map<string, ProjEntry>()
    if (v != null && !(Array.isArray(v) && !v.length)) out.set(key, { v })
    return out
  },
  apply(_ctx, changes) {
    const last = changes.filter(c => c.k == key).pop()
    if (!last) return []
    save(storeKey, last.v ?? (storeKey == 'searchHistory' ? [] : null))
    return [storeKey]
  },
})

// ---------------- 推荐曝光 / 探索记忆 / 四层负向画像 ----------------
const REC_DAY = 86400_000
const mergeTsMap = (a: any, b: any, cap: number): Record<string, number> => {
  const merged = new Map<string, number>()
  for (const src of [a, b]) {
    if (!isObj(src)) continue
    for (const [k, t] of Object.entries<any>(src)) {
      if (!k || typeof t != 'number' || !Number.isFinite(t) || t <= 0) continue
      const prev = merged.get(k) ?? 0
      if (t > prev) merged.set(k, t)
    }
  }
  const entries = [...merged.entries()].sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1)).slice(0, cap)
  return Object.fromEntries(entries)
}
const PROTECTED_SYNC_NEG_BUCKETS = new Set(['genre_pop'])
const mergeWeightedMap = (
  a: any,
  b: any,
  cap: number,
  halfLifeMs: number,
  skipKeys?: ReadonlySet<string>,
): Record<string, { w: number, t: number }> => {
  const merged = new Map<string, { w: number, t: number }>()
  for (const src of [a, b]) {
    if (!isObj(src)) continue
    for (const [k, raw] of Object.entries<any>(src)) {
      if (!k || (skipKeys && skipKeys.has(k)) || !isObj(raw)) continue
      const w = raw.w
      const t = raw.t
      if (typeof w != 'number' || !Number.isFinite(w) || w <= 0) continue
      if (typeof t != 'number' || !Number.isFinite(t) || t <= 0) continue
      const prev = merged.get(k)
      if (!prev) {
        merged.set(k, { w: Number(w.toFixed(4)), t })
      } else {
        const refT = Math.max(prev.t, t)
        const effPrev = prev.w * Math.pow(0.5, (refT - prev.t) / halfLifeMs)
        const effNext = w * Math.pow(0.5, (refT - t) / halfLifeMs)
        merged.set(k, { w: Number(Math.max(effPrev, effNext).toFixed(4)), t: refT })
      }
    }
  }
  if (!merged.size) return {}
  let maxT = 0
  for (const v of merged.values()) if (v.t > maxT) maxT = v.t
  const effOf = (v: { w: number, t: number }) => v.w * Math.pow(0.5, Math.max(0, maxT - v.t) / halfLifeMs)
  const entries = [...merged.entries()]
    .sort((x, y) => effOf(y[1]) - effOf(x[1]) || y[1].t - x[1].t || (x[0] < y[0] ? -1 : 1))
    .slice(0, cap)
  return Object.fromEntries(entries)
}
const emptyRecMem = () => ({
  shown: {},
  explored: {},
  dislikedBuckets: {},
  negBuckets: {},
  negSingers: {},
  negSeeds: {},
  negPlaylists: {},
  negNeighbors: {},
})
const normalizeRecMem = (raw: any) => ({
  shown: mergeTsMap(raw?.shown, null, 250),
  explored: mergeTsMap(raw?.explored, null, 30),
  dislikedBuckets: mergeTsMap(raw?.dislikedBuckets, null, 30),
  negBuckets: mergeWeightedMap(raw?.negBuckets, null, 40, 21 * REC_DAY, PROTECTED_SYNC_NEG_BUCKETS),
  negSingers: mergeWeightedMap(raw?.negSingers, null, 100, 30 * REC_DAY),
  negSeeds: mergeWeightedMap(raw?.negSeeds, null, 80, 14 * REC_DAY),
  negPlaylists: mergeWeightedMap(raw?.negPlaylists, null, 80, 30 * REC_DAY),
  negNeighbors: mergeWeightedMap(raw?.negNeighbors, null, 400, 21 * REC_DAY),
})
const recMemoryDomain: Domain = {
  id: 'recMemory',
  group: 'history',
  prefixes: ['R'],
  storeKeys: ['recMemory'],
  project() {
    const raw = load<any>('recMemory', null)
    const out = new Map<string, ProjEntry>()
    if (!isObj(raw)) return out
    const v = normalizeRecMem(raw)
    if (
      Object.keys(v.shown).length ||
      Object.keys(v.explored).length ||
      Object.keys(v.dislikedBuckets).length ||
      Object.keys(v.negBuckets).length ||
      Object.keys(v.negSingers).length ||
      Object.keys(v.negSeeds).length ||
      Object.keys(v.negPlaylists).length ||
      Object.keys(v.negNeighbors).length
    ) {
      out.set('R', { v })
    }
    return out
  },
  apply(_ctx, changes) {
    const last = changes.filter(c => c.k == 'R').pop()
    if (!last) return []
    if (last.v == null) {
      save('recMemory', emptyRecMem())
      return ['recMemory']
    }
    const local = load<any>('recMemory', emptyRecMem()) ?? {}
    const merged = {
      shown: mergeTsMap(local.shown, last.v?.shown, 250),
      explored: mergeTsMap(local.explored, last.v?.explored, 30),
      dislikedBuckets: mergeTsMap(local.dislikedBuckets, last.v?.dislikedBuckets, 30),
      negBuckets: mergeWeightedMap(local.negBuckets, last.v?.negBuckets, 40, 21 * REC_DAY, PROTECTED_SYNC_NEG_BUCKETS),
      negSingers: mergeWeightedMap(local.negSingers, last.v?.negSingers, 100, 30 * REC_DAY),
      negSeeds: mergeWeightedMap(local.negSeeds, last.v?.negSeeds, 80, 14 * REC_DAY),
      negPlaylists: mergeWeightedMap(local.negPlaylists, last.v?.negPlaylists, 80, 30 * REC_DAY),
      negNeighbors: mergeWeightedMap(local.negNeighbors, last.v?.negNeighbors, 400, 21 * REC_DAY),
    }
    save('recMemory', merged)
    return ['recMemory']
  },
}

// ---------------- 设置 ----------------
/** 只同步和设备无关的设置；窗口、代理、下载目录、音量、播放页布局这类每台设备各自保留 */
export const SYNCED_SETTINGS = ['theme', 'quality', 'playMode', 'autoContinue', 'autoContinueMode', 'recMode', 'autoSwitchSource', 'sourceOrder', 'showTranslation', 'downloadQuality', 'downloadLyric', 'nowPlaying.visual', 'desktopLyric.color', 'desktopLyric.effect']
const getPath = (o: any, path: string) => path.split('.').reduce((x, k) => x?.[k], o)
const setPath = (o: any, path: string, v: any) => {
  const ks = path.split('.')
  let x = o
  for (const k of ks.slice(0, -1)) x = isObj(x[k]) ? x[k] : (x[k] = {})
  if (v === null || v === undefined) delete x[ks[ks.length - 1]]
  else x[ks[ks.length - 1]] = v
}
const settingsDomain: Domain = {
  id: 'settings',
  group: 'settings',
  prefixes: ['G/'],
  storeKeys: ['settings'],
  project() {
    const s = load<any>('settings', {}) ?? {}
    const out = new Map<string, ProjEntry>()
    for (const p of SYNCED_SETTINGS) {
      const v = getPath(s, p)
      if (v !== undefined && v !== null) out.set(`G/${p}`, { v })
    }
    return out
  },
  apply(_ctx, changes) {
    const s = load<any>('settings', {}) ?? {}
    for (const { k, v } of changes) {
      const p = k.slice(2)
      if (SYNCED_SETTINGS.includes(p)) setPath(s, p, v)
    }
    save('settings', s)
    return ['settings']
  },
}

// ---------------- 音源脚本 ----------------
const scriptCache = new Map<string, { sig: string, text: string, h: string }>()
const sourcesDomain: Domain = {
  id: 'sources',
  group: 'sources',
  prefixes: ['U/', 'X/'],
  storeKeys: ['sources'],
  project(ctx) {
    const out = new Map<string, ProjEntry>()
    const list = userApi.getList()
    const alive = new Set(list.map(m => m.id))
    for (const id of scriptCache.keys()) if (!alive.has(id)) scriptCache.delete(id)
    const pos = assignPositions(list.map(m => m.id), new Map(list.map(m => [m.id, ctx.pos(`U/${enc(m.id)}`)]).filter(([, p]) => p !== undefined) as Array<[string, number]>))
    for (const m of list) {
      const file = userApi.scriptFileInfo(m.id)
      if (!file) continue
      out.set(`U/${enc(m.id)}`, { v: { name: m.name, description: m.description, version: m.version, author: m.author, homepage: m.homepage, enabled: m.enabled, addedAt: m.addedAt, p: pos.get(m.id) } })
      // 脚本可能有好几 MB：按文件大小 + 修改时间缓存内容和哈希
      const sig = `${file.size}_${file.mtimeMs}`
      let c = scriptCache.get(m.id)
      if (!c || c.sig != sig) {
        const text = userApi.readScript(m.id)
        if (text == null) continue
        c = { sig, text, h: hashOf(text) }
        scriptCache.set(m.id, c)
      }
      out.set(`X/${enc(m.id)}`, { v: c.text, h: c.h })
    }
    return out
  },
  apply(ctx, changes) {
    const list = userApi.getList()
    // 先写脚本内容，再处理信息（新音源两条记录一起到）
    const sorted = [...changes].sort((a, b) => (a.k[0] == 'X' ? 0 : 1) - (b.k[0] == 'X' ? 0 : 1))
    for (const { k, v } of sorted) {
      const id = dec(k.slice(2))
      if (!/^[\w-]{1,64}$/.test(id)) continue
      if (k.startsWith('X/')) {
        if (typeof v == 'string' && v.length < 9_000_000) {
          userApi.writeRemoteScript(id, v)
          scriptCache.delete(id)
        }
        continue
      }
      const idx = list.findIndex(m => m.id == id)
      if (v == null) {
        if (idx > -1) {
          list.splice(idx, 1)
          userApi.deleteScriptFile(id)
        }
        scriptCache.delete(id)
        continue
      }
      if (!userApi.scriptFileInfo(id)) continue // 脚本内容还没到（或者太大被拒绝）
      const meta = { name: String(v.name ?? ''), description: String(v.description ?? ''), version: String(v.version ?? ''), author: String(v.author ?? ''), homepage: String(v.homepage ?? ''), enabled: v.enabled !== false, addedAt: v.addedAt ?? Date.now() }
      if (idx > -1) {
        const wasEnabled = list[idx].enabled
        Object.assign(list[idx], meta)
        if (wasEnabled && !meta.enabled) userApi.unloadScript(id)
      } else list.push({ id, ...meta })
    }
    const next = sortByPositions(list, m => ctx.pos(`U/${enc(m.id)}`))
    list.splice(0, list.length, ...next)
    userApi.saveSourceList(list)
    return ['sources']
  },
}

export const DOMAINS: Domain[] = [
  lists,
  stats,
  dislikes,
  single('search', 'H', 'searchHistory', 'history'),
  single('daily', 'Y', 'daily', 'history'),
  recMemoryDomain,
  settingsDomain,
  sourcesDomain,
]

export const domainOfKey = (k: string) => DOMAINS.find(d => d.prefixes.some(p => p.endsWith('/') ? k.startsWith(p) : k == p))
