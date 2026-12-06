// 设备联动（通过自部署的同步服务器转发）：
// - 接力播放：从另一台设备接过它的播放队列和进度（对方暂停），或者把自己正在放的交给另一台
// - 推歌：把一首歌发到另一台设备上「立即播放」或「下一首播放」
// - 一起听：领头的设备广播「第 0 秒是在服务器时间 X 开始的」，其他设备按服务器时钟对齐进度
import { reactive, watch } from 'vue'
import { api, on, type Song } from './api'
import { addNext, getTime, pause, player, playList, playSong, resume, seek } from './player'
import { settings, type RecMode } from './settings'
import { npOf, sync } from './sync'
import { confirmDialog, toast } from './ui'

const isRecMode = (v: any): v is RecMode => v == 'comfort' || v == 'recommend' || v == 'explore'

export const remote = reactive({
  /** 正在跟着哪台设备一起听（设备 id） */
  following: '',
  /** 我在领头一起听：跟着我的设备 */
  followers: [] as string[],
  /** 等待对方把播放状态交过来 */
  pulling: '',
})

// ---------------- 服务器时钟 ----------------
let offset = 0
const refreshClock = async() => {
  try {
    const t0 = Date.now()
    const c = await api<{ now: number }>('sync.clock')
    offset = c.now - (t0 + Date.now()) / 2
  } catch {}
}
export const serverNow = () => Date.now() + offset

const nameOf = (id: string) => sync.devices.find(d => d.id == id)?.name || '另一台设备'
const isDeviceOnline = (id: string) => sync.devices.some(d => d.id == id && d.online)
/** 发给对方的歌曲信息（去掉临时字段） */
const slim = (s: Song): Song => {
  const { _reason, _playedAt, _rec, _revisit, _bucketId, _bucketIds, _comfort, _channel, _seedKey, _playlistId, _pop, ...rest } = s as any
  return rest
}

interface PendingCmd {
  to: string
  cmd: string
  timer: any
  resolve?: () => void
  reject?: (err: Error) => void
  confirmTimer?: any
}
const pendingCmds = new Map<string, PendingCmd>()

const clearPending = (id: string) => {
  const p = pendingCmds.get(id)
  if (!p) return null
  clearTimeout(p.timer)
  if (p.confirmTimer) clearTimeout(p.confirmTimer)
  pendingCmds.delete(id)
  return p
}

const send = async(to: string, cmd: string, data: any) => {
  const id = await api<string>('sync.cmd', to, cmd, data)
  if (id) {
    const timer = setTimeout(() => pendingCmds.delete(id), 15_000)
    pendingCmds.set(id, { to, cmd, timer })
  }
  return id
}

/** 发送指令并等待服务端确认送达（新版服务端立即回 cmdOk/cmdError；旧版无 cmdOk 时 500ms 内未报错视为已送达） */
const sendConfirmed = async(to: string, cmd: string, data: any) => {
  if (to != '*' && sync.online && !isDeviceOnline(to)) throw new Error('对方设备不在线')
  const id = await api<string>('sync.cmd', to, cmd, data)
  if (!id) return
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => pendingCmds.delete(id), 15_000)
    const confirmTimer = setTimeout(() => {
      const p = clearPending(id)
      p?.resolve?.()
    }, 500)
    pendingCmds.set(id, { to, cmd, timer, resolve, reject, confirmTimer })
  })
}

// ---------------- 正在播放：上报给其他设备 ----------------
let npTimer: any = null
let lastNp = ''
const reportNow = () => {
  if (!sync.online) return
  const song = player.song
  const t = getTime()
  const st = song ? {
    song: slim(song),
    playing: player.playing,
    time: t,
    at: serverNow(),
    duration: player.duration,
    source: player.source?.name ?? '',
    together: remote.followers.length > 0,
  } : null
  if (!st && !lastNp) return
  const key = st ? JSON.stringify([st.song.id, st.playing, Math.round((st.time ?? 0) / 5), st.together]) : ''
  if (key == lastNp && st?.playing) return
  lastNp = key
  void api('sync.np', st).catch(() => {})
}
const scheduleNp = (ms = 400) => {
  clearTimeout(npTimer)
  npTimer = setTimeout(reportNow, ms)
}

// ---------------- 接力播放 ----------------
const myState = () => ({
  queue: player.queue.slice(Math.max(0, player.index - 200), player.index + 300).map(slim),
  index: Math.min(player.index, 200),
  time: getTime(),
  at: serverNow(),
  playing: player.playing,
  source: player.source,
  radio: player.radio,
  radioMode: player.radioMode,
})

const applyState = (data: any, from: string) => {
  if (!data?.queue?.length) return toast(`${nameOf(from)} 没有在放歌`)
  const elapsed = data.playing ? Math.max(0, (serverNow() - (data.at ?? serverNow())) / 1000) : 0
  const start = Math.max(0, (data.time ?? 0) + elapsed)
  const radioMode: RecMode | null = isRecMode(data.radioMode) ? data.radioMode : null
  playList(data.queue, data.index ?? 0, data.source ?? { type: 'handoff', name: `来自${nameOf(from)}` }, start, data.playing !== false, radioMode)
  if (typeof data.radio == 'boolean') player.radio = data.radio
  player.radioMode = player.radio
    ? (radioMode ?? (isRecMode(settings.recMode) ? settings.recMode : 'recommend'))
    : null
  toast(`已接过 ${nameOf(from)} 的播放`, 'success')
}

let pullTimer: any = null
const clearPullTimer = () => {
  clearTimeout(pullTimer)
  pullTimer = null
}

/** 从另一台设备接着放（对方会暂停） */
export const pullFrom = async(device: string) => {
  clearPullTimer()
  remote.pulling = device
  try {
    await send(device, 'handoff.request', {})
  } catch (err: any) {
    remote.pulling = ''
    return toast(`接力失败：${err.message}`, 'error')
  }
  // 对方 5 秒没回应：按它最后上报的「正在播放」接着放这一首
  pullTimer = setTimeout(() => {
    pullTimer = null
    if (remote.pulling != device) return
    remote.pulling = ''
    const np = npOf(device)
    if (np?.song) applyState({ queue: [np.song], index: 0, time: np.time, at: np.at, playing: true }, device)
    else toast(`${nameOf(device)} 没有回应`, 'error')
  }, 5000)
}

/** 把自己正在放的交给另一台设备，自己暂停 */
export const pushPlayback = async(device: string) => {
  if (!player.song) return toast('现在没有在放歌')
  try {
    await sendConfirmed(device, 'handoff.state', myState())
    if (player.playing) pause()
    toast(`已接力到 ${nameOf(device)}`, 'success')
  } catch (err: any) {
    toast(`接力失败：${err.message}`, 'error')
  }
}

/** 推歌：在另一台设备上立即播放 / 下一首播放 */
export const pushSong = async(device: string, song: Song, mode: 'now' | 'next' = 'now') => {
  try {
    await sendConfirmed(device, 'play.song', { song: slim(song), mode })
    toast(mode == 'now' ? `已在 ${nameOf(device)} 上播放《${song.name}》` : `已加到 ${nameOf(device)} 的下一首`, 'success')
  } catch (err: any) {
    toast(`推送失败：${err.message}`, 'error')
  }
}

// ---------------- 一起听 ----------------
const togetherState = () => {
  const t = getTime()
  return {
    song: player.song ? slim(player.song) : null,
    epoch: serverNow() - t * 1000,
    time: t,
    playing: player.playing,
  }
}
const broadcastTogether = () => {
  if (!remote.followers.length) return
  const st = togetherState()
  for (const id of [...remote.followers]) void send(id, 'together.sync', st).catch(() => {})
}

export const inviteTogether = async(device: string) => {
  if (!player.song) return toast('先放一首歌再邀请一起听')
  try {
    await sendConfirmed(device, 'together.invite', togetherState())
    toast(`已邀请 ${nameOf(device)} 一起听`)
  } catch (err: any) {
    toast(`邀请失败：${err.message}`, 'error')
  }
}

let target: { songId: string, epoch: number, time?: number, playing: boolean } | null = null
let driftTimer: any = null
let syncing = false
let syncingTimer: any = null
let broadcastTimer: any = null

const clearSyncing = () => {
  clearTimeout(syncingTimer)
  syncingTimer = null
  syncing = false
}
const markSyncing = (ms: number) => {
  clearTimeout(syncingTimer)
  syncing = true
  syncingTimer = setTimeout(() => {
    syncingTimer = null
    syncing = false
  }, ms)
}

const stopFollowing = () => {
  remote.following = ''
  target = null
  player.suppressAutoContinue = false
  clearInterval(driftTimer)
  driftTimer = null
  clearSyncing()
}

export const leaveTogether = () => {
  const prevFollowing = remote.following
  const prevFollowers = [...remote.followers]
  stopFollowing()
  remote.followers = []
  clearTimeout(broadcastTimer)
  broadcastTimer = null
  if (prevFollowing) void send(prevFollowing, 'together.leave', {}).catch(() => {})
  for (const id of prevFollowers) void send(id, 'together.end', {}).catch(() => {})
  scheduleNp(0)
}

const followState = (st: any) => {
  if (!st?.song) return
  target = { songId: st.song.id, epoch: st.epoch, time: typeof st.time == 'number' ? st.time : undefined, playing: !!st.playing }
  const want = st.playing
    ? Math.max(0, (serverNow() - st.epoch) / 1000)
    : Math.max(0, typeof st.time == 'number' ? st.time : (serverNow() - st.epoch) / 1000)
  if (player.song?.id != st.song.id) {
    markSyncing(3000)
    playList([st.song], 0, { type: 'together', name: `和${nameOf(remote.following)}一起听` }, st.playing ? want + 1.2 : want, !!st.playing)
  } else if (!st.playing && player.playing) {
    markSyncing(800)
    pause()
  } else if (st.playing && !player.playing) {
    markSyncing(1500)
    seek(want)
    resume()
  } else if (!st.playing && !player.playing && Math.abs(getTime() - want) > 0.5) {
    markSyncing(800)
    seek(want)
  }
  clearInterval(driftTimer)
  driftTimer = setInterval(checkDrift, 2000)
}
/** 进度差超过 0.2 秒就跳一下对齐（同一个房间里差太多会听出回声） */
const checkDrift = () => {
  if (!remote.following || !target || !target.playing || !player.playing || player.loading || player.song?.id != target.songId) return
  const want = (serverNow() - target.epoch) / 1000
  if (Math.abs(getTime() - want) > 0.2 && want > 0 && want < player.duration - 2) {
    markSyncing(1000)
    seek(want)
  }
}

// ---------------- 收到别的设备的指令 ----------------
const onCmd = async(msg: any) => {
  if (msg.type == 'cmdOk') {
    const p = msg.id ? clearPending(msg.id) : null
    p?.resolve?.()
    return
  }
  if (msg.type == 'cmdError') {
    const p = msg.id ? clearPending(msg.id) : null
    const to = p?.to ?? msg.to ?? ''
    const cmd = p?.cmd ?? msg.cmd ?? ''
    const errMsg = msg.error || '对方设备不在线'
    if (p?.reject) {
      p.reject(new Error(errMsg))
      return
    }
    if (cmd == 'together.sync' || cmd == 'together.end') {
      if (to && remote.followers.includes(to)) {
        remote.followers = remote.followers.filter(id => id != to)
        if (!remote.followers.length) scheduleNp(0)
        toast(`${nameOf(to)} 已离线，退出了一起听`)
      }
      return
    }
    if (cmd == 'together.leave') return
    if (cmd == 'handoff.request' && (!to || remote.pulling == to)) {
      clearPullTimer()
      remote.pulling = ''
      return toast(errMsg, 'error')
    }
    if (!p && remote.pulling) {
      clearPullTimer()
      remote.pulling = ''
    }
    return toast(errMsg, 'error')
  }
  const from = msg.from as string
  const data = msg.data ?? {}
  switch (msg.cmd) {
    case 'handoff.request':
      if (!player.song) return void send(from, 'handoff.state', { queue: [] }).catch(() => {})
      try {
        await sendConfirmed(from, 'handoff.state', myState())
        if (player.playing) pause()
        toast(`已把播放接力给 ${nameOf(from)}`)
      } catch {}
      break
    case 'handoff.state':
      if (remote.pulling && remote.pulling != from) return
      clearPullTimer()
      remote.pulling = ''
      applyState(data, from)
      break
    case 'play.song':
      if (!data.song) return
      if (data.mode == 'next' && player.song) addNext([data.song])
      else playSong(data.song, { type: 'remote', name: `来自${nameOf(from)}` })
      toast(`${nameOf(from)} 推来了《${data.song.name}》`, 'success')
      break
    case 'together.invite': {
      if (!await confirmDialog(`${nameOf(from)} 邀请你一起听`, data.song ? `正在放《${data.song.name}》- ${data.song.singer}\n两台设备会按同一个进度播放，自己切歌或暂停就会退出一起听。` : '', { okText: '一起听' })) return
      if (!isDeviceOnline(from)) return toast(`${nameOf(from)} 已离线`, 'error')
      // 接受新邀请前先干净退出旧的一起听会话
      if (remote.following && remote.following != from) void send(remote.following, 'together.leave', {}).catch(() => {})
      if (remote.followers.length) {
        const oldFollowers = [...remote.followers]
        remote.followers = []
        for (const id of oldFollowers) if (id != from) void send(id, 'together.end', {}).catch(() => {})
        scheduleNp(0)
      }
      stopFollowing()
      remote.following = from
      player.suppressAutoContinue = true
      try {
        await sendConfirmed(from, 'together.join', {})
      } catch (err: any) {
        stopFollowing()
        return toast(`加入一起听失败：${err.message}`, 'error')
      }
      followState(data)
      break
    }
    case 'together.join':
      if (!remote.followers.includes(from)) remote.followers.push(from)
      toast(`${nameOf(from)} 加入了一起听`, 'success')
      broadcastTogether()
      scheduleNp(0)
      break
    case 'together.sync':
      if (remote.following == from) followState(data)
      break
    case 'together.leave':
      if (remote.followers.includes(from)) {
        remote.followers = remote.followers.filter(id => id != from)
        if (!remote.followers.length) {
          scheduleNp(0)
          toast(`${nameOf(from)} 退出了一起听`)
        }
      }
      break
    case 'together.end':
      if (remote.following == from) {
        stopFollowing()
        toast(`${nameOf(from)} 结束了一起听`)
      }
      break
  }
}

let inited = false
export const initRemote = () => {
  if (inited) return
  inited = true
  on('sync:cmd', (msg: any) => void onCmd(msg))
  watch(() => sync.online, online => {
    if (online) {
      lastNp = ''
      void refreshClock()
      if (player.song) scheduleNp(800)
    }
  }, { immediate: true })
  watch(() => sync.clockSeq, () => {
    if (sync.online) void refreshClock()
  })
  // 监听设备上下线：及时清理离线的一起听跟随者或房主
  watch(() => [sync.paired, sync.enabled, sync.online, sync.devices.map(d => `${d.id}:${d.online ? 1 : 0}`).join(',')], () => {
    if (!sync.paired || !sync.enabled) {
      if (remote.following) stopFollowing()
      if (remote.followers.length) remote.followers = []
      return
    }
    if (!sync.online) return
    const onlineIds = new Set(sync.devices.filter(d => d.online).map(d => d.id))
    if (remote.followers.length) {
      const gone = remote.followers.filter(id => !onlineIds.has(id))
      if (gone.length) {
        remote.followers = remote.followers.filter(id => onlineIds.has(id))
        if (!remote.followers.length) {
          scheduleNp(0)
          toast(`${nameOf(gone[0])} 已离线，一起听已结束`)
        }
      }
    }
    if (remote.following && !onlineIds.has(remote.following)) {
      const who = nameOf(remote.following)
      stopFollowing()
      toast(`${who} 已离线，已退出一起听`)
    }
  })
  setInterval(() => { if (sync.online) void refreshClock() }, 5 * 60_000)
  // 正在播放的变化：上报给其他设备；一起听时同步给跟着的设备
  let lastSong = player.song?.id ?? ''
  let lastPlaying = player.playing
  watch(() => [player.song?.id, player.playing], () => {
    scheduleNp()
    const changed = player.song?.id != lastSong || player.playing != lastPlaying
    const wasPlaying = lastPlaying
    lastSong = player.song?.id ?? ''
    lastPlaying = player.playing
    if (!changed) return
    if (remote.followers.length) {
      clearTimeout(broadcastTimer)
      broadcastTimer = setTimeout(() => { broadcastTimer = null; broadcastTogether() }, 600)
    }
    // 跟着别人一起听时自己切了歌或手动暂停：退出一起听（自然播完到末尾停住不算手动暂停）
    if (remote.following && !syncing && target) {
      const switchedSong = player.song?.id != target.songId
      const atEnd = player.duration > 0 && getTime() >= player.duration - 1.5
      const manualPaused = wasPlaying && !player.playing && target.playing && !player.loading && !atEnd && player.song?.id == target.songId
      if (switchedSong || manualPaused) {
        const who = remote.following
        stopFollowing()
        void send(who, 'together.leave', {}).catch(() => {})
        toast('已退出一起听')
      }
    }
  })
  // 拖动进度：一起听的设备跟着跳
  let lastTime = 0
  watch(() => player.time, t => {
    if (Math.abs(t - lastTime) > 3 && remote.followers.length) broadcastTogether()
    if (Math.abs(t - lastTime) > 3) scheduleNp()
    lastTime = t
  })
  setInterval(() => {
    if (player.playing) reportNow()
    if (remote.followers.length && player.playing) broadcastTogether()
  }, 15_000)
}
