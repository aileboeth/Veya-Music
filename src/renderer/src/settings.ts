import { nextTick, reactive, watch } from 'vue'
import { api, on } from './api'

export type RecMode = 'comfort' | 'recommend' | 'explore'

export const REC_MODES: { id: RecMode; label: string; short: string; desc: string }[] = [
  { id: 'comfort', label: '舒适模式', short: '舒适', desc: '只听喜欢和收藏歌单里的歌' },
  { id: 'recommend', label: '推荐模式', short: '推荐', desc: '按喜欢和歌单推荐，80% 新歌 + 20% 熟歌' },
  { id: 'explore', label: '探索模式', short: '探索', desc: '跳出舒适圈，全维度发现新曲风与语种' },
]

const isRecMode = (v: any): v is RecMode => v == 'comfort' || v == 'recommend' || v == 'explore'
const isAutoContinueMode = (v: any): v is 'off' | RecMode => v == 'off' || isRecMode(v)

const DEFAULT_PROXY = { mode: 'system' as const, host: '127.0.0.1', port: 7890, scope: 'update' as const }
const DEFAULT_DESKTOP_LYRIC = { fontSize: 30, locked: false, color: 'aurora' }
const DEFAULT_NOW_PLAYING = { layout: 'side' as const, visual: 'ring' as const }

export const settings = reactive({
  theme: 'system' as 'light' | 'dark' | 'system',
  dark: false,
  quality: '320k',
  playMode: 'order' as 'order' | 'loop' | 'shuffle' | 'single',
  /** 默认的随心听 / 推荐模式 */
  recMode: 'recommend' as RecMode,
  /** 列表播完自动续播模式（与旧版布尔值 autoContinue 保持同步） */
  autoContinueMode: 'recommend' as 'off' | RecMode,
  autoContinue: true,
  autoSwitchSource: true,
  /** auto = 按测速和历史表现优先用快的音源；manual = 按音源列表的顺序 */
  sourceOrder: 'auto' as 'auto' | 'manual',
  proxy: { ...DEFAULT_PROXY } as { mode: 'system' | 'direct' | 'custom', host: string, port: number, scope: 'update' | 'all' },
  /** 上次运行的版本号，用来在升级后显示更新内容 */
  lastVersion: '',
  /** 本机是否点过免责声明的「我已阅读并同意」（不参与多设备同步，每台设备各自确认一次） */
  disclaimerAccepted: false,
  volume: 0.8,
  closeToTray: true,
  autoUpdate: true,
  downloadDir: '',
  downloadQuality: '320k',
  downloadLyric: true,
  showTranslation: true,
  /** 手机版：锁屏 / 通知栏 / 车载蓝牙显示当前这句歌词 */
  lockLyric: false,
  desktopLyric: { ...DEFAULT_DESKTOP_LYRIC } as Record<string, any>,
  /** 我的歌单里歌曲的排序（所有歌单共用，只影响显示和播放顺序，不改歌单本身） */
  myListSort: 'default' as 'default' | 'plays' | 'recent' | 'name' | 'singer' | 'duration',
  /** 播放页：layout = 封面在左侧 / 居中在上；visual = 律动效果 */
  nowPlaying: { ...DEFAULT_NOW_PLAYING } as { layout: 'side' | 'center', visual: 'ring' | 'wave' | 'bars' | 'off' },
})

const definedEntries = (obj: any) => {
  const out: Record<string, any> = {}
  if (obj && typeof obj == 'object') {
    for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v
  }
  return out
}

const applySettings = (saved: any) => {
  if (!saved || typeof saved != 'object') return
  const { proxy, desktopLyric, nowPlaying, ...rest } = saved
  Object.assign(settings, definedEntries(rest))
  if (!isRecMode(settings.recMode)) settings.recMode = 'recommend'
  // 兼容旧版只存了布尔值 autoContinue（没有 autoContinueMode）的设置
  if (saved.autoContinueMode !== undefined && isAutoContinueMode(saved.autoContinueMode)) {
    settings.autoContinueMode = saved.autoContinueMode
    settings.autoContinue = saved.autoContinueMode !== 'off'
  } else if (saved.autoContinue === false) {
    settings.autoContinueMode = 'off'
    settings.autoContinue = false
  } else if (saved.autoContinue === true) {
    if (!isRecMode(settings.autoContinueMode)) settings.autoContinueMode = 'recommend'
    settings.autoContinue = true
  } else if (!isAutoContinueMode(settings.autoContinueMode)) {
    settings.autoContinueMode = settings.autoContinue ? 'recommend' : 'off'
  }
  if (proxy && typeof proxy == 'object') {
    Object.assign(settings.proxy, DEFAULT_PROXY, definedEntries(proxy))
  }
  if (desktopLyric && typeof desktopLyric == 'object') {
    settings.desktopLyric = { ...DEFAULT_DESKTOP_LYRIC, ...definedEntries(desktopLyric) }
  }
  if (nowPlaying && typeof nowPlaying == 'object') {
    Object.assign(settings.nowPlaying, DEFAULT_NOW_PLAYING, { ...settings.nowPlaying }, definedEntries(nowPlaying))
  }
}

const media = window.matchMedia('(prefers-color-scheme: dark)')
const applyTheme = () => {
  const dark = settings.theme == 'dark' || (settings.theme == 'system' && media.matches)
  settings.dark = dark
  document.documentElement.dataset.theme = dark ? 'dark' : 'light'
  void api('win.theme', dark).catch(() => {})
}

let loaded = false
let ver = 0
let reloadDepth = 0
let reloadSeq = 0
export const initSettings = async() => {
  const r = await api<{ value: any, v: number }>('data.loadV', 'settings', {})
  const saved = r.value
  ver = r.v
  applySettings(saved)
  // 0.1.1 及更早的版本没有记录版本号：有旧设置但没有 lastVersion，说明是从旧版升级上来的
  if (!settings.lastVersion && saved && Object.keys(saved).length) settings.lastVersion = '0.1.1'
  applyTheme()
  media.addEventListener('change', applyTheme)
  loaded = true
  watch(() => settings.theme, applyTheme)
  watch(() => settings.autoContinueMode, m => {
    if (reloadDepth > 0) return
    const enabled = m !== 'off'
    if (settings.autoContinue !== enabled) settings.autoContinue = enabled
  }, { flush: 'sync' })
  watch(() => settings.autoContinue, enabled => {
    if (reloadDepth > 0) return
    if (!enabled && settings.autoContinueMode !== 'off') settings.autoContinueMode = 'off'
    else if (enabled && settings.autoContinueMode === 'off') settings.autoContinueMode = 'recommend'
  }, { flush: 'sync' })
  watch(settings, () => {
    if (loaded && reloadDepth == 0) void api('data.save', 'settings', settings, ver).catch(() => {})
  }, { deep: true })
  // 主进程修改了设置（桌面歌词窗口被拖动、从别的设备同步过来）时更新
  on('settings:changed', async(s: any) => {
    const seq = ++reloadSeq
    const fresh = await api<{ value: any, v: number }>('data.loadV', 'settings', {}).catch(() => null)
    if (seq != reloadSeq) return
    if (fresh && fresh.v < ver) return
    reloadDepth++
    try {
      if (fresh) {
        ver = fresh.v
        applySettings(fresh.value)
      } else if (s?.desktopLyric) {
        settings.desktopLyric = { ...DEFAULT_DESKTOP_LYRIC, ...definedEntries(s.desktopLyric) }
      }
      await nextTick()
    } finally {
      reloadDepth--
    }
  })
}
