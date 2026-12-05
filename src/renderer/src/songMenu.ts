// 歌曲右键菜单 + 通用歌曲操作
import { ref } from 'vue'
import { api, on, type Song } from './api'
import { isLoved, removeSongs, toggleLove } from './lists'
import { addNext, dislikeCurrent, enqueue, notifyDislike, onDislike, player, playSong, purgeQueueForDislike, showDislikeToast, startRadio, type DislikeResult } from './player'
import { settings } from './settings'
import { go, openMenu, pickListFor, toast, type MenuItem } from './ui'
import { pushSong } from './remote'
import { sync } from './sync'

export const download = async(songs: Song[]) => {
  if (!songs.length) return
  await api('dl.add', songs, settings.downloadQuality)
  toast(`已加入下载：${songs.length} 首`, 'success')
}

/** 每次标记「不喜欢」后加一，推荐类页面据此刷新列表 */
export const dislikeVersion = ref(0)
// 从别的设备同步来了新的每日推荐 / 不喜欢，或在播放栏/播放页点了不喜欢：推荐页重新读取
on('data:changed', (key: string) => { if (key == 'daily' || key == 'dislikes') dislikeVersion.value++ })
onDislike(() => { dislikeVersion.value++ })

export const dislike = async(song: Song, singer = false) => {
  // 正在放的就是这首：走统一的切歌 + 队列即时净化 + 可操作 Toast
  if (player.song?.id == song.id) {
    await dislikeCurrent(singer)
    return
  }
  const mode = player.radio ? (player.radioMode || undefined) : undefined
  const res = await api<DislikeResult>('rec.dislike', song, singer, mode).catch(() => null)
  if (!res || res.ok === false) {
    toast('操作失败，请稍后再试', 'error')
    return
  }
  purgeQueueForDislike(song, singer, res)
  notifyDislike()
  showDislikeToast(song, singer, res, mode, true)
}

export interface SongMenuOptions {
  /** 所在的「我的歌单」id，传入后出现「从歌单删除」 */
  listId?: string
  /** 自定义播放动作（在列表里双击播放整个列表） */
  play?: () => void
  /** 推荐类列表 / 最近播放：显示「不喜欢」 */
  recommend?: boolean
  /** 自定义不喜欢动作（例如播放队列里移除指定行） */
  onDislike?: (wholeSinger: boolean) => void | Promise<void>
  onRemoved?: () => void
}

export const openSongMenu = (e: MouseEvent, song: Song, opts: SongMenuOptions = {}) => {
  const mainSinger = song.singer.split(/、|&|\/|,/)[0]?.trim()
  const items: MenuItem[] = [
    { label: '播放', icon: 'play', action: opts.play ?? (() => playSong(song)) },
    { label: '下一首播放', icon: 'playnext', action: () => addNext([song]) },
    { label: '添加到播放队列', icon: 'queue', action: () => enqueue([song]) },
    { divider: true },
    { label: isLoved(song) ? '取消喜欢' : '喜欢', icon: isLoved(song) ? 'heart-fill' : 'heart', action: () => toggleLove(song) },
    { label: '添加到歌单…', icon: 'plus', action: () => pickListFor([song]) },
    { label: '下载', icon: 'download', action: () => void download([song]) },
    { divider: true },
    { label: '相似歌曲电台', icon: 'radio', action: () => void startRadio(song) },
    ...(mainSinger ? [{ label: `搜索「${mainSinger}」`, icon: 'search', action: () => go('search', { text: mainSinger }) }] : []),
    { label: '复制歌名', icon: 'copy', action: () => { void api('app.copy', `${song.name} - ${song.singer}`).then(() => toast('已复制')) } },
  ]
  // 推到其他在线设备上播放（需要连接同步服务器）
  const devices = sync.devices.filter(d => d.online && d.id != sync.deviceId)
  if (devices.length) {
    items.push({ divider: true })
    for (const d of devices) items.push({ label: `在「${d.name}」上播放`, icon: d.platform == 'android' ? 'phone' : 'desktop', action: () => void pushSong(d.id, song, 'now') })
  }
  if (opts.recommend) {
    items.push({ divider: true })
    const runDislike = (wholeSinger: boolean) => {
      const p = opts.onDislike ? opts.onDislike(wholeSinger) : dislike(song, wholeSinger)
      void Promise.resolve(p).then(() => opts.onRemoved?.())
    }
    items.push({ label: '不喜欢这首歌', icon: 'thumb-down', action: () => runDislike(false) })
    if (mainSinger) items.push({ label: `不再推荐「${mainSinger}」`, icon: 'ban', action: () => runDislike(true) })
  }
  if (opts.listId) {
    items.push({ divider: true })
    items.push({ label: '从歌单删除', icon: 'trash', danger: true, action: () => { removeSongs(opts.listId!, [song.id]); opts.onRemoved?.() } })
  }
  openMenu(e, items)
}
