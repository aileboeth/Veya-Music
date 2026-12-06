// 歌曲下载：按所选音质取链接 → 保存文件（读写见 downloadIO），可同时保存 .lrc 歌词
import fs from 'fs'
import path from 'path'
import { getLyric, getMusicUrl } from './music'
import { load, save } from './store'
import * as io from './downloadIO'

export interface DownloadTask {
  id: string
  song: any
  quality: string
  status: 'waiting' | 'running' | 'done' | 'error' | 'canceled'
  progress: number
  total: number
  downloaded: number
  filePath: string
  message: string
  time: number
}

let tasks: DownloadTask[] = []
const aborts = new Map<string, { token: number, fn: () => void }>()
const inFlight = new Map<string, number>()
let nextRunToken = 0
let notify: (tasks: DownloadTask[]) => void = () => {}
let running = 0
const MAX_RUNNING = 3
let notifyTimer: ReturnType<typeof setTimeout> | null = null

const SONG_META_KEYS = ['_reason', '_playedAt', '_rec', '_revisit', '_bucketId', '_bucketIds', '_comfort', '_channel', '_seedKey', '_playlistId', '_pop'] as const
const stripSongMeta = (song: any) => {
  if (!song || typeof song != 'object' || !SONG_META_KEYS.some(k => k in song)) return song
  const rest = { ...song }
  for (const k of SONG_META_KEYS) delete rest[k]
  return rest
}

export const initDownload = (onUpdate: (tasks: DownloadTask[]) => void) => {
  notify = onUpdate
  tasks = load<DownloadTask[]>('downloads', []).map(t => {
    const cleanSong = stripSongMeta(t.song)
    const base = cleanSong !== t.song ? { ...t, song: cleanSong } : t
    return (base.status == 'running' || base.status == 'waiting') ? { ...base, status: 'error', message: '上次未完成' } : base
  })
}

const emit = (immediate = false) => {
  const run = () => {
    notifyTimer = null
    notify(tasks)
    save('downloads', tasks)
  }
  if (immediate) {
    if (notifyTimer) clearTimeout(notifyTimer)
    run()
  } else notifyTimer ??= setTimeout(run, 300)
}

export const getTasks = () => tasks
export const defaultDir = io.defaultDir

/** 已经下载好的这首歌（文件还在）：播放时优先用本地文件，没网也能听 */
export const localFileOf = (song: any) => {
  if (!song?.id) return null
  const t = tasks.find(t => t.status == 'done' && t.song?.id == song.id && t.filePath)
  if (!t || !io.fileExists(t.filePath)) return null
  return { url: io.playableUrl(t.filePath), quality: t.quality, filePath: t.filePath }
}

const safeName = (name: string) => name.replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 120)
const extOf = (url: string, quality: string) => {
  const m = /\.(mp3|flac|m4a|ogg|wav|ape|aac)(?:\?|$)/i.exec(url)
  if (m) return m[1].toLowerCase()
  return quality.startsWith('flac') ? 'flac' : 'mp3'
}

const runTask = async(task: DownloadTask, token: number) => {
  const settings = load<any>('settings', {})
  const dir = settings.downloadDir || defaultDir()
  const isCanceled = () => task.status != 'running' || !tasks.includes(task)
  let savedFile = ''
  let savedLyric = ''
  const cleanupFiles = async() => {
    if (savedFile && !savedFile.startsWith('content://')) await fs.promises.unlink(savedFile).catch(() => {})
    if (savedLyric && !savedLyric.startsWith('content://')) await fs.promises.unlink(savedLyric).catch(() => {})
    savedFile = ''
    savedLyric = ''
  }
  try {
    task.message = '获取链接…'
    emit(true)
    const info = await getMusicUrl(task.song, task.quality, { refresh: true, noLocal: true })
    if (isCanceled()) return
    task.quality = info.quality
    const base = safeName(`${task.song.name} - ${task.song.singer}`)
    task.message = ''
    task.downloaded = 0
    const progress: io.Progress = {
      total: 0,
      downloaded: 0,
      taskId: task.id,
      isCanceled,
      onProgress: () => {
        if (isCanceled()) return
        task.total = progress.total
        task.downloaded = progress.downloaded
        task.progress = task.total ? task.downloaded / task.total : 0
        emit()
      },
      onAbort: fn => {
        if (isCanceled()) { fn(); return }
        aborts.set(task.id, { token, fn })
      },
    }
    const file = await io.saveAudio(info.url, dir, base, extOf(info.url, info.quality), progress)
    savedFile = file
    if (isCanceled()) {
      await cleanupFiles()
      return
    }
    task.filePath = file
    if (settings.downloadLyric !== false) {
      try {
        const ly = await getLyric(task.song)
        if (isCanceled()) {
          task.filePath = ''
          await cleanupFiles()
          return
        }
        if (ly.lyric) {
          await io.saveLyric(dir, base, ly.lyric)
          if (!file.startsWith('content://')) savedLyric = path.join(dir, `${base}.lrc`)
        }
      } catch {}
    }
    if (isCanceled()) {
      task.filePath = ''
      await cleanupFiles()
      return
    }
    task.status = 'done'
    task.progress = 1
  } catch (err: any) {
    if (isCanceled()) {
      if (savedFile) {
        task.filePath = ''
        await cleanupFiles()
      }
    } else {
      task.status = 'error'
      task.message = String(err?.message ?? err)
    }
  } finally {
    if (aborts.get(task.id)?.token == token) aborts.delete(task.id)
    emit(true)
  }
}

const pump = () => {
  while (running < MAX_RUNNING) {
    const task = tasks.find(t => t.status == 'waiting' && !inFlight.has(t.id))
    if (!task) return
    running++
    const token = ++nextRunToken
    inFlight.set(task.id, token)
    task.status = 'running'
    void runTask(task, token).finally(() => {
      if (inFlight.get(task.id) == token) inFlight.delete(task.id)
      running--
      pump()
    })
  }
}

export const addTasks = (songs: any[], quality: string) => {
  for (const rawSong of songs) {
    const song = stripSongMeta(rawSong)
    if (!song?.id) continue
    if (tasks.some(t => t.song.id == song.id && (t.status == 'waiting' || t.status == 'running'))) continue
    tasks = tasks.filter(t => !(t.song.id == song.id && t.status != 'done'))
    tasks.unshift({ id: `${song.id}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`, song, quality, status: 'waiting', progress: 0, total: 0, downloaded: 0, filePath: '', message: '', time: Date.now() })
  }
  emit(true)
  pump()
}

export const cancelTask = (id: string) => {
  const task = tasks.find(t => t.id == id)
  if (!task) return
  if (task.status == 'running' || task.status == 'waiting') {
    task.status = 'canceled'
    task.message = '已取消'
    aborts.get(id)?.fn()
  }
  emit(true)
}

export const removeTask = (id: string) => {
  cancelTask(id)
  tasks = tasks.filter(t => t.id != id)
  emit(true)
}

export const retryTask = (id: string) => {
  const task = tasks.find(t => t.id == id)
  if (!task || task.status == 'running' || task.status == 'waiting') return
  Object.assign(task, { status: 'waiting', progress: 0, downloaded: 0, total: 0, filePath: '', message: '' })
  emit(true)
  pump()
}

export const clearFinished = () => {
  tasks = tasks.filter(t => t.status == 'waiting' || t.status == 'running')
  emit(true)
}
