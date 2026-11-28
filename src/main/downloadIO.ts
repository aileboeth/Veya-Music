// 下载的文件读写（电脑版）：流式写入临时文件 → 按文件头修正扩展名 → 改成正式文件名
// 手机版保存到系统「音乐/Veya Music」（MediaStore），见 src/android/main/downloadIO.ts
import { app } from 'electron'
import fs from 'fs'
import path from 'path'
import http from 'http'
import https from 'https'
import { agentFor } from './net'

export interface Progress {
  total: number
  downloaded: number
  onProgress(): void
  onAbort(fn: () => void): void
  taskId?: string
  isCanceled?: () => boolean
}

export const defaultDir = () => path.join(app.getPath('music'), 'Veya Music')

const sniffExt = (file: string) => {
  try {
    const fd = fs.openSync(file, 'r')
    const b = Buffer.alloc(12)
    fs.readSync(fd, b, 0, 12, 0)
    fs.closeSync(fd)
    const tag = b.toString('latin1', 0, 4)
    if (b.toString('latin1', 4, 8) == 'ftyp') return 'm4a'
    if (tag == 'fLaC') return 'flac'
    if (tag == 'OggS') return 'ogg'
    if (tag == 'RIFF') return 'wav'
    if (tag.startsWith('ID3') || (b[0] == 0xff && (b[1] & 0xe0) == 0xe0)) return 'mp3'
  } catch {}
  return ''
}

const fetchToFile = (url: string, file: string, p: Progress, redirects = 0): Promise<void> => new Promise((resolve, reject) => {
  if (p.isCanceled?.()) return reject(new Error('已取消'))
  let parsed: URL
  try {
    parsed = new URL(url)
    if (parsed.protocol != 'http:' && parsed.protocol != 'https:') throw new Error('协议不支持')
  } catch {
    return reject(new Error('下载地址无效'))
  }
  let out: fs.WriteStream | null = null
  let curRes: http.IncomingMessage | null = null
  let settled = false
  let aborted = false
  let outFinished = false
  let pendingErr: Error | null = null

  const finishReject = (err: Error) => {
    if (settled) return
    settled = true
    reject(err)
  }
  const fail = (err: any) => {
    const e = err instanceof Error ? err : new Error(String(err))
    if (pendingErr || settled) return
    pendingErr = e
    if (curRes) {
      try { if (out) curRes.unpipe(out) } catch {}
      if (!curRes.destroyed) curRes.destroy()
    }
    if (!req.destroyed) req.destroy()
    if (out && !out.closed) {
      if (!out.destroyed) out.destroy()
    } else {
      finishReject(e)
    }
  }

  const req = (parsed.protocol == 'https:' ? https : http).get(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36' },
    timeout: 30_000,
    agent: agentFor(url),
  }, res => {
    curRes = res
    if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects < 5) {
      res.resume()
      if (aborted || p.isCanceled?.()) return finishReject(new Error('已取消'))
      let nextUrl = ''
      try {
        const next = new URL(res.headers.location, url)
        if (next.protocol != 'http:' && next.protocol != 'https:') throw new Error('协议不支持')
        nextUrl = next.href
      } catch {
        return fail(new Error('重定向地址无效'))
      }
      settled = true
      fetchToFile(nextUrl, file, p, redirects + 1).then(resolve, reject)
      return
    }
    if (res.statusCode != 200) {
      res.resume()
      fail(new Error(`服务器返回 ${res.statusCode}`))
      return
    }
    if (aborted || p.isCanceled?.()) {
      res.resume()
      fail(new Error('已取消'))
      return
    }
    const cl = Number(res.headers['content-length'])
    p.total = Number.isFinite(cl) && cl > 0 ? cl : 0
    out = fs.createWriteStream(file)
    res.on('data', chunk => {
      p.downloaded += chunk.length
      p.onProgress()
    })
    res.on('error', fail)
    res.on('aborted', () => fail(new Error('连接中断')))
    res.on('close', () => {
      if (!res.complete) fail(new Error('下载不完整'))
    })
    out.on('error', fail)
    out.on('finish', () => { outFinished = true })
    out.once('close', () => {
      if (settled) return
      if (pendingErr) return finishReject(pendingErr)
      if (!outFinished || !res.complete || (p.total > 0 && p.downloaded < p.total)) {
        return finishReject(new Error('下载不完整'))
      }
      settled = true
      resolve()
    })
    res.pipe(out)
  })
  req.on('timeout', () => fail(new Error('下载超时')))
  req.on('error', fail)
  p.onAbort(() => {
    aborted = true
    fail(new Error('已取消'))
  })
})

/** 下载到 dir/base.ext，返回最终的文件路径 */
export const saveAudio = async(url: string, dir: string, base: string, ext: string, p: Progress) => {
  fs.mkdirSync(dir, { recursive: true })
  let file = path.join(dir, `${base}.${ext}`)
  const tag = `${(p.taskId ?? '').replace(/[^\w-]/g, '_').slice(-12)}_${Math.random().toString(36).slice(2, 7)}`.replace(/^_/, '')
  const tmp = `${file}.${tag}.veyadl`
  try {
    await fetchToFile(url, tmp, p)
    if (p.isCanceled?.()) throw new Error('已取消')
    if (p.downloaded < 20_000) throw new Error('下载到的文件无效')
    // 链接里看不出格式的（比如汽水的是 m4a）：按文件开头的标记改成正确的扩展名
    const real = /\.(mp3|flac|m4a|ogg|wav|ape|aac)(?:\?|$)/i.test(url) ? '' : sniffExt(tmp)
    if (real && real != ext) file = path.join(dir, `${base}.${real}`)
    fs.renameSync(tmp, file)
    return file
  } catch (err) {
    await fs.promises.unlink(tmp).catch(() => {})
    throw err
  }
}

export const saveLyric = async(dir: string, base: string, text: string) => {
  fs.writeFileSync(path.join(dir, `${base}.lrc`), text)
}

export const fileExists = (file: string) => !!file && fs.existsSync(file)
/** 播放器能直接打开的地址 */
export const playableUrl = (file: string) => 'file:///' + file.replace(/\\/g, '/').replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/').replace(/^([A-Za-z])%3A/, '$1:')
