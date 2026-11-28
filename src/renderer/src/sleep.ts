// 定时关闭：到时间暂停；可以选「把当前这首放完再停」
// 手机版交给原生播放器计时（页面在后台时定时器会被系统限速，不准）
import { reactive, ref, watch } from 'vue'
import { api, on } from './api'
import { isAndroid } from './platform'
import { onStop, pause, player, setStopAfterCurrent } from './player'
import { toast } from './ui'

export const sleepState = reactive({ until: 0, afterSong: false, waitingSong: false })
let timer: any = null
let setting = false

// 仅在定时关闭开启期间每秒推进一次，驱动底栏 / 设置页倒计时实时刷新
const clock = ref(Date.now())
let clockTimer: any = null
watch(() => sleepState.until > 0, active => {
  clearInterval(clockTimer)
  clockTimer = null
  if (active) {
    clock.value = Date.now()
    clockTimer = setInterval(() => { clock.value = Date.now() }, 1000)
  }
}, { immediate: true })

// 开启定时后再切「放完当前这首再停」：通知手机原生层更新 afterSong 且不重算截止时间
watch(() => sleepState.afterSong, afterSong => {
  if (setting || !isAndroid || !sleepState.until) return
  const minutes = Math.max(0.01, (sleepState.until - Date.now()) / 60_000)
  void api<{ until: number }>('player.sleep', { minutes, endAt: sleepState.until, afterSong }).catch(() => {})
})

const done = () => {
  sleepState.until = 0
  sleepState.waitingSong = false
  toast('定时关闭：已暂停播放')
}

export const setSleep = async(minutes: number, afterSong = sleepState.afterSong) => {
  setting = true
  try {
    sleepState.afterSong = afterSong
    sleepState.waitingSong = false
    clearTimeout(timer)
    setStopAfterCurrent(false)
    if (isAndroid) {
      const r = await api<{ until: number }>('player.sleep', { minutes, afterSong })
      sleepState.until = r.until
    } else {
      sleepState.until = minutes > 0 ? Date.now() + minutes * 60_000 : 0
      if (minutes > 0) {
        timer = setTimeout(() => {
          sleepState.until = 0
          // 切歌加载间隙 player.playing 暂时为 false，只要正在播放或正在加载就按规则停
          if (!player.playing && !player.loading) return
          if (sleepState.afterSong) {
            sleepState.waitingSong = true
            setStopAfterCurrent(true, done)
          } else {
            pause()
            done()
          }
        }, minutes * 60_000)
      }
    }
    if (minutes > 0) toast(`${minutes} 分钟后${afterSong ? '放完当前这首' : ''}停止播放`, 'success')
    else toast('已关闭定时')
  } finally {
    setting = false
  }
}

/** 还剩多少（mm:ss），没开启时返回空字符串 */
export const sleepLeft = (now?: number) => {
  if (!sleepState.until) return sleepState.waitingSong ? '放完这首' : ''
  const cur = now ?? clock.value
  const s = Math.max(0, Math.round((sleepState.until - cur) / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

onStop(() => { sleepState.waitingSong = false })
on('sleep:done', done)
on('sleep:waiting', () => {
  sleepState.until = 0
  sleepState.waitingSong = true
})
