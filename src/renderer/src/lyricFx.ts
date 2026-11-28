// 歌词动效的公共部分：逐字时间、颜色插值（主窗口的播放页和桌面歌词窗口共用）

/** 一个「字」：t = 相对这一句开头的秒数，d = 唱多久，s = 文字 */
export interface LyricWord { t: number, d: number, s: string }
export interface LyricLine { time: number, text: string, trans?: string, words?: LyricWord[], dur: number }

const timeRxp = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g
const parseLrc = (text: string) => {
  const out: Array<{ time: number, text: string, raw: string }> = []
  for (const line of String(text ?? '').split(/\r?\n/)) {
    timeRxp.lastIndex = 0
    const times: number[] = []
    let m: RegExpExecArray | null
    let last = 0
    while ((m = timeRxp.exec(line))) {
      const ms = m[3] ? parseInt(m[3].padEnd(3, '0')) / 1000 : 0
      times.push(parseInt(m[1]) * 60 + parseInt(m[2]) + ms)
      last = timeRxp.lastIndex
    }
    if (!times.length) continue
    const raw = line.slice(last)
    const content = raw.replace(/<-?\d+,-?\d+(?:,-?\d+)?>/g, '').trim()
    for (const t of times) out.push({ time: Math.max(0, t), text: content, raw })
  }
  return out.sort((a, b) => a.time - b.time)
}

/** 逐字歌词的一行：<开始毫秒,持续毫秒>字<…>字 */
const parseWords = (raw: string) => {
  const words: LyricWord[] = []
  const rxp = /<(-?\d+),(-?\d+)(?:,-?\d+)?>([^<]*)/g
  let m: RegExpExecArray | null
  while ((m = rxp.exec(raw))) {
    if (m[3]) words.push({ t: Math.max(0, parseInt(m[1]) / 1000), d: Math.max(0.05, parseInt(m[2]) / 1000), s: m[3] })
  }
  return words
}

const norm = (s: string) => s.replace(/\s+/g, '')

const findNearest = <T extends { time: number }>(list: T[], time: number, maxDiff = 0.15, match?: (item: T) => boolean): T | undefined => {
  if (!list.length) return undefined
  let lo = 0
  let hi = list.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (list[mid].time < time) lo = mid + 1
    else hi = mid - 1
  }
  let best: T | undefined
  let bestDiff = maxDiff + 1e-6
  for (let i = Math.max(0, lo - 2); i <= Math.min(list.length - 1, lo + 2); i++) {
    const item = list[i]
    const diff = Math.abs(item.time - time)
    if (diff > maxDiff || diff >= bestDiff) continue
    if (match && !match(item)) continue
    best = item
    bestDiff = diff
  }
  return best
}

export const buildLyric = (data: { lyric: string, tlyric?: string, lxlyric?: string }): LyricLine[] => {
  const rawLines = parseLrc(data.lyric).filter(l => l.text)
  const lines: Array<{ time: number, text: string, raw: string, inlineTrans?: string }> = []
  for (const l of rawLines) {
    const prev = lines[lines.length - 1]
    if (prev && Math.abs(l.time - prev.time) < 0.005) {
      // 同时间戳双语歌词：保留首行主词，把第二行当作备用翻译，避免二分跳过首行或把时长压成 0.3s
      if (!prev.inlineTrans && l.text != prev.text) prev.inlineTrans = l.text
      continue
    }
    lines.push({ ...l })
  }
  const transLines = parseLrc(data.tlyric ?? '').filter(l => l.text)
  const wordLines = parseLrc(data.lxlyric ?? '')
    .map(l => ({ time: l.time, words: parseWords(l.raw) }))
    .filter(l => l.words.length > 0)
  return lines.map((l, i) => {
    const gap = (lines[i + 1]?.time ?? l.time + 10) - l.time
    const t = findNearest(transLines, l.time)?.text ?? l.inlineTrans
    const key = norm(l.text)
    const w = findNearest(wordLines, l.time, 0.15, item => norm(item.words.map(x => x.s).join('')) == key)?.words
    const sung = w ? w[w.length - 1].t + w[w.length - 1].d : Math.min(Math.max(2.5, Array.from(l.text).length * 0.4), 10)
    const line: LyricLine = { time: l.time, text: l.text, dur: Math.max(0.3, Math.min(sung, gap)) }
    if (t && t != l.text) line.trans = t
    if (w) line.words = w
    return line
  })
}

/** 把一句歌词拆成动效用的小段：有逐字时间就直接用，没有就按字数把时间均匀分下去 */
export const makeUnits = (text: string, words: LyricWord[] | undefined, dur: number): LyricWord[] => {
  if (words?.length) return words
  // 英文按单词、中日韩按字；空格跟在前一段后面
  const parts = text.match(/[A-Za-z0-9À-ɏЀ-ӿ'’\-]+\s*|[^\s]\s*|\s+/gu) ?? [text]
  const weight = (s: string) => {
    const core = s.trim()
    if (!core) return 0.2
    return /^[\x20-\x7e]+$/.test(core) ? Math.max(1, core.length * 0.45) : 1
  }
  const total = parts.reduce((n, p) => n + weight(p), 0) || 1
  const span = dur * 0.94
  let t = 0
  return parts.map(s => {
    const d = span * weight(s) / total
    const u = { t, d, s }
    t += d
    return u
  })
}

const hex = (c: string) => {
  const s = c.replace('#', '')
  const full = s.length == 3 ? s.replace(/./g, x => x + x) : s
  return [0, 2, 4].map(i => parseInt(full.slice(i, i + 2), 16))
}
/** 在一组颜色之间取 0~1 位置上的颜色 */
export const mixStops = (stops: string[], x: number) => {
  if (stops.length == 1) return stops[0]
  const pos = Math.min(0.9999, Math.max(0, x)) * (stops.length - 1)
  const i = Math.floor(pos)
  const a = hex(stops[i])
  const b = hex(stops[i + 1])
  const f = pos - i
  return `rgb(${a.map((v, k) => Math.round(v + (b[k] - v) * f)).join(',')})`
}
