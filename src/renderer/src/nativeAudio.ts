// 手机版的「audio 元素」：接口和 HTMLAudioElement 一样（播放器代码不用改），实际由原生的 ExoPlayer 播放，
// 这样切到后台、锁屏后也能继续播放，通知栏 / 耳机按键 / vivo 原子随身听也能控制
// 原生层通过 window.__veyaNativePlayer 提供：cmd(操作, 参数) 和 on(事件回调)

interface Bridge { cmd(op: string, data?: any): void, on(fn: (e: any) => void): void }

export interface NativeNextItem {
  url: string
  id: string
  loadId: number
  meta: any
}

export class NativeAudio extends EventTarget {
  preload = 'auto'
  crossOrigin: string | null = null
  error: { code: number, message: string } | null = null
  /** 最近一次 sync 回报（供 initPlayer 异步读完队列后补对齐，避免渲染进程重建竞态） */
  lastSync: { loadId: number, playing: boolean, buffering: boolean, url: string, songId?: string, ahead?: number, pos?: number, dur?: number } | null = null
  private bridge: Bridge
  private _src = ''
  private _paused = true
  private _volume = 1
  private _dur = NaN
  private pos = 0
  private posAt = 0
  private rate = 1
  private buffering = false
  private loadId = 0
  private seq = 0
  private switching = false
  private playWaiters: Array<{ resolve: () => void, reject: (e: any) => void, timer: any }> = []

  constructor(bridge: Bridge) {
    super()
    this.bridge = bridge
    bridge.on(e => this.onNative(e))
    // 渲染进程重建后向原生层同步正在播放的状态，避免 loadId 失步
    bridge.cmd('sync')
  }

  private fire(type: string) { this.dispatchEvent(new Event(type)) }
  private resolvePlayWaiters() {
    for (const w of this.playWaiters.splice(0)) {
      clearTimeout(w.timer)
      w.resolve()
    }
  }
  private rejectPlayWaiters(name = 'AbortError', message = '播放已中断') {
    for (const w of this.playWaiters.splice(0)) {
      clearTimeout(w.timer)
      w.reject(Object.assign(new Error(message), { name }))
    }
  }

  private onNative(e: any) {
    if (!e) return
    if (e.type == 'sync') {
      if (this.seq == 0 && e.loadId > 0) {
        this.switching = false
        this.loadId = e.loadId
        this.seq = e.loadId
        if (e.url) this._src = e.url
        if (typeof e.pos == 'number') {
          this.pos = e.pos
          this.posAt = performance.now()
        }
        if (typeof e.dur == 'number' && e.dur > 0 && e.dur != this._dur) {
          const first = !Number.isFinite(this._dur)
          this._dur = e.dur
          if (first) this.fire('loadedmetadata')
          this.fire('durationchange')
        }
        this.buffering = !!e.buffering
        this.lastSync = {
          loadId: e.loadId,
          playing: !!e.playing,
          buffering: !!e.buffering,
          url: e.url ?? '',
          songId: e.songId || undefined,
          ahead: typeof e.ahead == 'number' ? e.ahead : undefined,
          pos: typeof e.pos == 'number' ? e.pos : undefined,
          dur: typeof e.dur == 'number' ? e.dur : undefined,
        }
        if (e.playing) {
          this._paused = false
          this.fire('playing')
          if (this.buffering) this.fire('waiting')
        } else {
          this._paused = true
        }
        this.dispatchEvent(new CustomEvent('sync', { detail: this.lastSync }))
      }
      return
    }
    if (e.type == 'needNext') {
      this.dispatchEvent(new CustomEvent('needNext', { detail: e }))
      return
    }
    if (e.type == 'advanced') {
      // JS 已发起切歌/停播过渡态，或该 advanced 的 loadId 不晚于当前 loadId：说明是切歌前在途的过期事件，直接丢弃
      const advId = typeof e.loadId == 'number' ? e.loadId : 0
      if (this.switching || (advId > 0 && advId <= this.loadId)) return
      // 原生层已经接着放预加载的下一首
      if (advId > 0) {
        this.loadId = advId
        this.seq = Math.max(this.seq, advId)
      }
      this._src = e.url ?? this._src
      this._dur = NaN
      this.pos = 0
      this.posAt = performance.now()
      this._paused = false
      this.buffering = false
      this.error = null
      this.dispatchEvent(new CustomEvent('advanced', { detail: e }))
      return
    }
    if (e.loadId != null && e.loadId != this.loadId) return
    if (typeof e.pos == 'number') {
      this.pos = e.pos
      this.posAt = performance.now()
    }
    if (typeof e.dur == 'number' && e.dur > 0 && e.dur != this._dur) {
      const first = !Number.isFinite(this._dur)
      this._dur = e.dur
      if (first) this.fire('loadedmetadata')
      this.fire('durationchange')
    }
    switch (e.type) {
      case 'pos':
        this.fire('timeupdate')
        break
      case 'ready':
        this.buffering = false
        this.fire('canplay')
        break
      case 'buffering':
        this.buffering = !!e.value
        if (e.playWhenReady && this._paused) {
          this._paused = false
          this.fire('play')
        }
        if (this.buffering) this.fire('waiting')
        else this.fire('canplay')
        break
      case 'playing':
        if (e.value) {
          this._paused = false
          this.buffering = false
          this.fire('playing')
          this.resolvePlayWaiters()
        } else {
          this.buffering = false
          const wasPaused = this._paused
          this._paused = true
          this.rejectPlayWaiters()
          if (!wasPaused) this.fire('pause')
        }
        break
      case 'ended':
        this.buffering = false
        this._paused = true
        this.rejectPlayWaiters()
        this.fire('pause')
        this.fire('ended')
        break
      case 'error':
        this.error = { code: 4, message: String(e.message ?? '播放出错') }
        this.buffering = false
        this._paused = true
        this.rejectPlayWaiters('NotSupportedError', this.error.message)
        this.fire('error')
        break
    }
  }

  get src() { return this._src }
  set src(url: string) {
    this._src = url ?? ''
    this.error = null
    this._dur = NaN
    this.pos = 0
    this.posAt = performance.now()
    this._paused = true
    this.buffering = !!this._src
    this.switching = !this._src
    this.rejectPlayWaiters()
    this.loadId = ++this.seq
    if (!this._src) {
      this.bridge.cmd('stop')
      return
    }
    this.bridge.cmd('load', { url: this._src, loadId: this.loadId })
  }
  removeAttribute(name: string) {
    if (name == 'src') {
      this._src = ''
      this.switching = true
      this.loadId = ++this.seq
      this._dur = NaN
      this.pos = 0
      this._paused = true
      this.buffering = false
      this.rejectPlayWaiters()
      this.bridge.cmd('stop')
    }
  }
  load() {
    this.rejectPlayWaiters()
    if (!this._src) {
      this._paused = true
      this.buffering = false
      return
    }
    this.switching = false
    this.error = null
    this._dur = NaN
    this.pos = 0
    this.posAt = performance.now()
    this._paused = true
    this.buffering = true
    this.loadId = ++this.seq
    this.bridge.cmd('load', { url: this._src, loadId: this.loadId })
  }

  get paused() { return this._paused }
  get duration() { return this._dur }
  get currentTime() {
    if (this._paused || this.buffering) return this.pos
    return this.pos + (performance.now() - this.posAt) / 1000 * this.rate
  }
  set currentTime(t: number) {
    this.pos = Math.max(0, t)
    this.posAt = performance.now()
    if (this._src) this.bridge.cmd('seek', { pos: this.pos })
  }

  get volume() { return this._volume }
  set volume(v: number) {
    this._volume = Math.max(0, Math.min(1, v))
    this.bridge.cmd('volume', { value: this._volume })
  }

  play() {
    if (!this._src) return Promise.reject(Object.assign(new Error('没有音频'), { name: 'NotSupportedError' }))
    const wasPaused = this._paused
    this._paused = false
    this.fire('play')
    this.bridge.cmd('play')
    if (!wasPaused && !this.buffering && !this.playWaiters.length) return Promise.resolve()
    return new Promise<void>((resolve, reject) => {
      // 很少见：原生层一直没回报（比如链接一直在缓冲）——不要让调用方永远等着
      const timer = setTimeout(() => {
        const i = this.playWaiters.findIndex(w => w.resolve == resolve)
        if (i > -1) {
          this.playWaiters.splice(i, 1)
          resolve()
        }
      }, 20_000)
      this.playWaiters.push({ resolve, reject, timer })
    })
  }
  pause() {
    this.bridge.cmd('pause')
    this.buffering = false
    this.rejectPlayWaiters()
    if (!this._paused) {
      this._paused = true
      this.fire('pause')
    }
  }

  /** 切歌 / 换源 / 重试期间调用：暂停旧音频但保留原生队列、前台服务与唤醒锁，避免 Android 15/16 AudioHardening 拦截焦点 */
  prepareSwitch() {
    this._src = ''
    this.switching = true
    this.error = null
    this._dur = NaN
    this.pos = 0
    this.posAt = performance.now()
    this._paused = true
    this.buffering = true
    this.rejectPlayWaiters()
    this.loadId = ++this.seq
    this.bridge.cmd('prepareSwitch')
  }

  /** 取消切歌过渡（用户主动暂停或全部音源失败放弃播放时释放唤醒锁与过渡态） */
  cancelSwitch() {
    this.buffering = false
    this._paused = true
    this.rejectPlayWaiters()
    this.bridge.cmd('pause')
  }

  get currentLoadId(): number { return this.loadId }
  allocLoadId(): number { return ++this.seq }

  /** 预加载下一首（兼容单首接口） */
  setNext(next: { url: string, id: string, meta: any } | null) {
    this.bridge.cmd('next', next ? { ...next, loadId: ++this.seq } : null)
  }
  /** 预加载后续多首（最多 3 首，稳定 loadId 复用原生缓冲队列） */
  setNextQueue(items: NativeNextItem[]) {
    this.bridge.cmd('nextQueue', { items })
  }
  /** 通知栏 / 锁屏 / vivo 原子随身听上显示的歌曲信息 */
  setMeta(meta: { songId?: string, title: string, artist: string, album?: string, artwork?: string, liked?: boolean, lyricOn?: boolean, playMode?: string, canDislike?: boolean }) {
    this.bridge.cmd('meta', meta)
  }
  /** 同步播放模式给原生 MediaSession */
  setMode(mode: string) {
    this.bridge.cmd('mode', { mode })
  }
  /** 同步浏览列表快照给原生（当前队列 / 我喜欢 / 本地下载） */
  setLists(lists: { queue?: any[], favorites?: any[], local?: any[] }) {
    this.bridge.cmd('lists', lists)
  }
}
