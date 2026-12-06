import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, screen, session, shell, Tray } from 'electron'
import fs from 'fs'
import path from 'path'
import { bumpVersion, flushAll, load, save, version as dataVersion } from './store'
import * as sync from './sync/engine'
import * as userApi from './userApi'
import * as music from './music'
import * as rec from './recommend'
import * as dl from './download'
import { lxDbPath, readLxDatabase, readLxFile } from './lxImport'
import { cancelImport, importPlaylist } from './listImport'
import * as updater from './updater'
import { applyProxy, setProxyHandlers } from './net'
import * as qishui from './qishui'

const isDev = !!process.env.ELECTRON_RENDERER_URL
let mainWin: BrowserWindow | null = null
let lyricWin: BrowserWindow | null = null
let tray: Tray | null = null
let quitting = false
let playState = { playing: false, title: '' }
let lyricDragBounds: Electron.Rectangle | null = null

const resPath = (...p: string[]) => path.join(__dirname, '../../resources', ...p)
const preloadPath = path.join(__dirname, '../preload/index.js')
const loadPage = (win: BrowserWindow, page: string) => {
  if (isDev) void win.loadURL(`${process.env.ELECTRON_RENDERER_URL}/${page}`)
  else void win.loadFile(path.join(__dirname, '../renderer', page))
}
const sendMain = (channel: string, ...args: any[]) => {
  if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send(channel, ...args)
}
const sendLyric = (channel: string, ...args: any[]) => {
  if (lyricWin && !lyricWin.isDestroyed()) lyricWin.webContents.send(channel, ...args)
}
const settings = () => load<any>('settings', {})

// ---------------- 主窗口 ----------------
const overlayColors = (dark: boolean) => ({ color: '#00000000', symbolColor: dark ? '#e8ecf5' : '#3a4256', height: 44 })

const createMainWindow = () => {
  const bounds = load<any>('window', {})
  const width = typeof bounds.width == 'number' && bounds.width >= 940 ? bounds.width : 1180
  const height = typeof bounds.height == 'number' && bounds.height >= 600 ? bounds.height : 760
  const hasPos = typeof bounds.x == 'number' && typeof bounds.y == 'number' && Number.isFinite(bounds.x) && Number.isFinite(bounds.y)
  const visible = hasPos && screen.getAllDisplays().some(({ workArea: a }) =>
    bounds.x + width > a.x + 100 && bounds.x < a.x + a.width - 100 &&
    bounds.y >= a.y - 10 && bounds.y < a.y + a.height - 60,
  )
  mainWin = new BrowserWindow({
    width,
    height,
    x: visible ? bounds.x : undefined,
    y: visible ? bounds.y : undefined,
    minWidth: 940,
    minHeight: 600,
    show: false,
    backgroundColor: settings().dark ? '#12141c' : '#f4f6fb',
    titleBarStyle: 'hidden',
    titleBarOverlay: overlayColors(!!settings().dark),
    icon: resPath('icon.png'),
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      autoplayPolicy: 'no-user-gesture-required',
      backgroundThrottling: false,
    },
  })
  mainWin.once('ready-to-show', () => {
    if (!mainWin || mainWin.isDestroyed()) return
    if (bounds.maximized) mainWin.maximize()
    mainWin.show()
  })
  mainWin.on('close', event => {
    if (mainWin && !mainWin.isMaximized() && !mainWin.isMinimized()) save('window', { ...mainWin.getBounds(), maximized: false })
    else if (mainWin?.isMaximized()) save('window', { ...load<any>('window', {}), maximized: true })
    if (!quitting && settings().closeToTray !== false) {
      event.preventDefault()
      mainWin?.hide()
    }
  })
  // 窗口看不见的时候（最小化 / 收到托盘）通知页面停掉律动和动画，省 CPU 和显卡
  const tellVisible = () => sendMain('win:visible', !!mainWin && !mainWin.isDestroyed() && mainWin.isVisible() && !mainWin.isMinimized())
  for (const name of ['show', 'hide', 'minimize', 'restore', 'focus'] as const) mainWin.on(name as any, tellVisible)
  mainWin.on('closed', () => {
    mainWin = null
    if (!quitting) app.quit()
  })
  mainWin.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  mainWin.webContents.on('will-navigate', event => { if (!isDev) event.preventDefault() })
  loadPage(mainWin, 'index.html')
}

const showMain = () => {
  if (!mainWin) return createMainWindow()
  if (mainWin.isMinimized()) mainWin.restore()
  mainWin.show()
  mainWin.focus()
}

// ---------------- 桌面歌词 ----------------
const lyricConf = () => ({ fontSize: 30, locked: false, color: 'aurora', mode: 'single', align: 'center', effect: 'fill', ...(settings().desktopLyric ?? {}) })
const saveLyricConf = (patch: any) => {
  const s = settings()
  s.desktopLyric = { ...lyricConf(), ...patch }
  bumpVersion('settings')
  save('settings', s)
  sendMain('settings:changed', s)
  sendLyric('lyric:conf', s.desktopLyric)
}

/** 桌面歌词窗口的高度：刚好放下歌词（单行 + 翻译，或双行）和顶部的控制条 */
const lyricHeight = (conf: any) => {
  const fs = conf.fontSize ?? 30
  const lines = conf.mode == 'double' ? fs * 1.5 * 2 : fs * 1.5 + fs * 0.56 * 1.5 + 2
  return Math.round(lines + 36 + 8)
}
const fitLyricWindow = () => {
  if (!lyricWin || lyricWin.isDestroyed()) return
  const conf = lyricConf() as any
  const h = lyricHeight(conf)
  const b = lyricWin.getBounds()
  if (Math.abs(b.height - h) < 3) return
  lyricWin.setMinimumSize(320, h)
  lyricWin.setMaximumSize(10000, h)
  lyricWin.setBounds({ x: b.x, y: b.y, width: conf.width ?? 640, height: h })
}

const applyLyricLock = () => {
  if (!lyricWin || lyricWin.isDestroyed()) return
  lyricWin.setIgnoreMouseEvents(!!lyricConf().locked, { forward: true })
}

const openLyricWindow = () => {
  if (lyricWin && !lyricWin.isDestroyed()) return
  const conf = lyricConf() as any
  const area = screen.getPrimaryDisplay().workArea
  // 0.1.8 起窗口改小：宽度默认 640（可以自己拉宽），高度跟着字号和单/双行自动算，不再留一大片空白挡住别的软件
  if (conf.sizeV != 2) {
    if (conf.x != null && conf.width) conf.x = Math.round(conf.x + (conf.width - 640) / 2)
    conf.width = 640
    saveLyricConf({ width: 640, x: conf.x, sizeV: 2 })
  }
  const width = conf.width ?? 640
  const height = lyricHeight(conf)
  let x = conf.x ?? Math.round(area.x + (area.width - width) / 2)
  let y = conf.y ?? area.y + area.height - height - 40
  const visible = screen.getAllDisplays().some(d => x + 100 > d.workArea.x && x < d.workArea.x + d.workArea.width - 100 && y >= d.workArea.y - 10 && y < d.workArea.y + d.workArea.height - 40)
  if (!visible) {
    x = Math.round(area.x + (area.width - width) / 2)
    y = area.y + area.height - height - 40
  }
  lyricWin = new BrowserWindow({
    width, height, x, y,
    minWidth: 320,
    minHeight: height,
    maxHeight: height,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: true,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    hasShadow: false,
    show: false,
    webPreferences: { preload: preloadPath, contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false },
  })
  lyricWin.setAlwaysOnTop(true, 'screen-saver')
  lyricWin.once('ready-to-show', () => {
    lyricWin?.showInactive()
    applyLyricLock()
  })
  lyricWin.on('resized', () => {
    if (lyricWin && !lyricWin.isDestroyed()) { const b = lyricWin.getBounds(); saveLyricConf({ x: b.x, y: b.y, width: b.width }) }
  })
  lyricWin.on('closed', () => {
    lyricWin = null
    sendMain('lyric:visible', false)
    updateTray()
  })
  loadPage(lyricWin, 'lyric.html')
  sendMain('lyric:visible', true)
  updateTray()
}

const closeLyricWindow = () => {
  if (lyricWin && !lyricWin.isDestroyed()) lyricWin.close()
}

// ---------------- 托盘 ----------------
const updateTray = () => {
  if (!tray) return
  const lyricOpen = !!lyricWin && !lyricWin.isDestroyed()
  tray.setToolTip(playState.title ? `${playState.title} - Veya Music` : 'Veya Music')
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: playState.title || 'Veya Music', enabled: false },
    { type: 'separator' },
    { label: playState.playing ? '暂停' : '播放', click: () => sendMain('player:command', 'toggle') },
    { label: '上一首', click: () => sendMain('player:command', 'prev') },
    { label: '下一首', click: () => sendMain('player:command', 'next') },
    { type: 'separator' },
    { label: '桌面歌词', type: 'checkbox', checked: lyricOpen, click: () => lyricOpen ? closeLyricWindow() : openLyricWindow() },
    { label: '锁定桌面歌词', type: 'checkbox', checked: !!lyricConf().locked, enabled: lyricOpen, click: item => { saveLyricConf({ locked: item.checked }); applyLyricLock(); updateTray() } },
    { type: 'separator' },
    { label: '显示主窗口', click: showMain },
    { label: '退出', click: () => { quitting = true; app.quit() } },
  ]))
}

const createTray = () => {
  try {
    const img = nativeImage.createFromPath(resPath('tray.png'))
    tray = new Tray(img.isEmpty() ? nativeImage.createEmpty() : img)
    tray.on('click', showMain)
    updateTray()
  } catch (err) {
    console.error('[tray]', err)
  }
}

// ---------------- IPC ----------------
const DATA_KEYS = new Set(['settings', 'lists', 'queue', 'dislikes', 'searchHistory'])

const importSourceFiles = (paths: string[]) => {
  const ok: string[] = []
  const failed: string[] = []
  for (const p of paths) {
    try {
      const item = userApi.importScript(fs.readFileSync(p, 'utf8'), path.basename(p))
      ok.push(item.name)
    } catch (err: any) {
      failed.push(`${path.basename(p)}：${err?.message ?? err}`)
    }
  }
  return { ok, failed }
}

const api: Record<string, (...args: any[]) => any> = {
  'data.load': (key: string, def: any) => DATA_KEYS.has(key) ? load(key, def) : def,
  /** 带版本号读取：保存时带回版本号，期间被同步改写过就拒绝保存（界面会收到 data:changed 重新读取） */
  'data.loadV': (key: string, def: any) => ({ value: DATA_KEYS.has(key) ? load(key, def) : def, v: dataVersion(key) }),
  'data.save': (key: string, value: any, v?: number) => {
    if (!DATA_KEYS.has(key)) return
    if (typeof v == 'number' && v < dataVersion(key)) {
      sendMain(key == 'settings' ? 'settings:changed' : 'data:changed', key == 'settings' ? load('settings', {}) : key)
      return { stale: true }
    }
    save(key, value)
    if (key == 'settings') void applyProxy()
  },

  'search.music': music.searchMusic,
  'search.tips': music.tipSearch,
  'search.hot': music.hotSearch,
  'songlist.meta': music.songListMeta,
  'songlist.lists': music.songLists,
  'songlist.search': music.searchSongLists,
  'songlist.detail': music.songListDetail,
  'board.list': music.boards,
  'board.detail': music.boardDetail,
  'music.url': music.getMusicUrl,
  'music.lyric': music.getLyric,
  'music.pic': music.getPic,
  'music.others': music.findOtherSources,
  'music.mismatch': music.reportMismatch,
  'music.playFail': music.reportPlayFail,

  'source.list': music.sourceList,
  'source.speedTest': music.speedTest,
  'source.speedState': music.getSpeedState,
  'source.disableDead': music.disableDeadSources,
  'source.checkUpdates': userApi.checkUpdates,
  'source.update': userApi.updateFromUrl,
  'source.pick': async() => {
    const r = await dialog.showOpenDialog(mainWin!, { title: '选择音源脚本', filters: [{ name: '音源脚本', extensions: ['js'] }], properties: ['openFile', 'multiSelections'] })
    return r.canceled ? { ok: [], failed: [] } : importSourceFiles(r.filePaths)
  },
  'source.pickFolder': async() => {
    const r = await dialog.showOpenDialog(mainWin!, { title: '选择存放音源脚本的文件夹', properties: ['openDirectory'] })
    if (r.canceled) return { ok: [], failed: [] }
    const dir = r.filePaths[0]
    return importSourceFiles(fs.readdirSync(dir).filter(f => /\.js$/i.test(f)).map(f => path.join(dir, f)))
  },
  'source.remove': userApi.removeScript,
  'source.enable': userApi.setEnabled,
  'source.reorder': userApi.reorder,
  'source.reload': userApi.reload,

  'stats.record': rec.record,
  'stats.recent': rec.recentSongs,
  'stats.counts': rec.songCounts,
  'stats.trend': rec.playTrend,
  'stats.clear': rec.clearStats,
  'rec.stream': rec.stream,
  'rec.daily': rec.daily,
  'rec.radio': rec.radio,
  'rec.similar': rec.similarSongs,
  'rec.discover': rec.discover,
  'rec.dislike': rec.dislike,
  'rec.undoDislike': rec.undoDislike,
  'rec.profile': rec.profileSummary,

  'import.playlist': (text: string, hint = '') => importPlaylist(text, hint, p => sendMain('import:progress', p)),
  'import.cancel': cancelImport,

  'lx.exists': () => fs.existsSync(lxDbPath()),
  'lx.readDb': readLxDatabase,
  'lx.readFile': async() => {
    const r = await dialog.showOpenDialog(mainWin!, { title: '选择 LX Music 导出的列表文件', filters: [{ name: 'LX 列表文件', extensions: ['lxmc', 'json'] }], properties: ['openFile'] })
    return r.canceled ? null : readLxFile(r.filePaths[0])
  },

  'dl.list': dl.getTasks,
  'dl.add': dl.addTasks,
  'dl.cancel': dl.cancelTask,
  'dl.remove': dl.removeTask,
  'dl.retry': dl.retryTask,
  'dl.clear': dl.clearFinished,
  'dl.dir': () => settings().downloadDir || dl.defaultDir(),
  'dl.chooseDir': async() => {
    const r = await dialog.showOpenDialog(mainWin!, { title: '选择下载文件夹', properties: ['openDirectory', 'createDirectory'] })
    return r.canceled ? null : r.filePaths[0]
  },
  'dl.show': (filePath: string) => {
    if (filePath && fs.existsSync(filePath)) shell.showItemInFolder(filePath)
    else {
      const dir = settings().downloadDir || dl.defaultDir()
      fs.mkdirSync(dir, { recursive: true })
      void shell.openPath(dir)
    }
  },

  'win.theme': (dark: boolean) => {
    try { mainWin?.setTitleBarOverlay(overlayColors(dark)) } catch {}
    mainWin?.setBackgroundColor(dark ? '#12141c' : '#f4f6fb')
  },
  'app.info': () => ({ version: app.getVersion(), electron: process.versions.electron, dataDir: path.join(app.getPath('userData'), 'VeyaData') }),
  'app.open': (url: string) => { if (/^https?:\/\//.test(url)) void shell.openExternal(url) },

  'update.state': updater.getState,
  'update.check': () => updater.check(true),
  'update.install': updater.install,
  'update.savedNotes': updater.savedNotes,

  'sync.state': sync.getState,
  'sync.pair': sync.pair,
  'sync.unpair': sync.unpair,
  'sync.enable': sync.setEnabled,
  'sync.groups': sync.setGroups,
  'sync.rename': sync.setDeviceName,
  'sync.now': sync.syncNow,
  'sync.code': sync.pairCode,
  'app.copy': (text: string) => { clipboard.writeText(String(text ?? '')) },
  'sync.np': sync.sendNowPlaying,
  'sync.cmd': sync.sendCommand,
  'sync.forget': sync.forgetDevice,
  'sync.clock': () => ({ now: sync.serverNow(), ...sync.clockInfo() }),

  'player.state': (state: { playing: boolean, title: string }) => {
    playState = state
    updateTray()
  },
  'lyric.toggle': (open?: boolean) => {
    const isOpen = !!lyricWin && !lyricWin.isDestroyed()
    if (open ?? !isOpen) openLyricWindow()
    else closeLyricWindow()
  },
  'lyric.visible': () => !!lyricWin && !lyricWin.isDestroyed(),
  'lyric.conf': () => lyricConf(),
  'lyric.setConf': (patch: any) => {
    saveLyricConf(patch)
    if (patch && ('fontSize' in patch || 'mode' in patch)) fitLyricWindow()
    applyLyricLock()
    updateTray()
  },
  'lyric.push': (data: any) => { sendLyric('lyric:data', data) },
  /** 把桌面歌词摆到所在屏幕的顶部 / 底部 / 正中（水平居中） */
  'lyric.place': (where: 'top' | 'bottom' | 'middle') => {
    if (!lyricWin || lyricWin.isDestroyed()) openLyricWindow()
    const win = lyricWin!
    const b = win.getBounds()
    const area = screen.getDisplayMatching(b).workArea
    const y = where == 'top' ? area.y + 24 : where == 'middle' ? area.y + Math.round((area.height - b.height) / 2) : area.y + area.height - b.height - 40
    // 用设置里记的宽高，而不是 getBounds 读回来的（缩放不是 100% 时每读写一次会大 1 像素）
    const conf = lyricConf() as any
    const x = Math.round(area.x + (area.width - b.width) / 2)
    win.setBounds({ x, y, width: conf.width ?? 640, height: lyricHeight(conf) })
    saveLyricConf({ x, y })
  },
  'lyric.ready': () => { sendMain('lyric:request') },
  'lyric.close': closeLyricWindow,
  'lyric.command': (cmd: string) => { sendMain('player:command', cmd) },
  'lyric.dragStart': () => {
    if (!lyricWin || lyricWin.isDestroyed()) return
    const b = lyricWin.getBounds()
    const conf = lyricConf() as any
    lyricDragBounds = { x: b.x, y: b.y, width: conf.width ?? 640, height: lyricHeight(conf) }
  },
  'lyric.dragMove': (dx: number, dy: number) => {
    if (!lyricWin || lyricWin.isDestroyed() || !lyricDragBounds) return
    // 带上配置宽高一起设置，避免高 DPI 下拖动时窗口尺寸漂移
    lyricWin.setBounds({ ...lyricDragBounds, x: Math.round(lyricDragBounds.x + dx), y: Math.round(lyricDragBounds.y + dy) })
  },
  'lyric.dragEnd': () => {
    lyricDragBounds = null
    if (!lyricWin || lyricWin.isDestroyed()) return
    const b = lyricWin.getBounds()
    saveLyricConf({ x: b.x, y: b.y })
  },
  // 锁定状态下鼠标移到解锁按钮上时，临时接收鼠标事件
  'lyric.hover': (inside: boolean) => {
    if (!lyricWin || lyricWin.isDestroyed() || !lyricConf().locked) return
    lyricWin.setIgnoreMouseEvents(!inside, { forward: true })
  },
}

const initIpc = () => {
  ipcMain.handle('veya', async(_event, method: string, ...args: any[]) => {
    try {
      const fn = api[method]
      if (!fn) throw new Error('未知的方法: ' + method)
      return { ok: true, data: await fn(...args) }
    } catch (err: any) {
      return { ok: false, message: String(err?.message ?? err), details: err?.details }
    }
  })
}

// ---------------- 启动 ----------------
// 仅开发环境：用独立数据目录运行、加载自动化测试脚本（打包后的正式版不生效）
if (!app.isPackaged && process.env.VEYA_USER_DATA) app.setPath('userData', process.env.VEYA_USER_DATA)
const runDevScript = () => {
  if (app.isPackaged || !process.env.VEYA_DEV_SCRIPT) return
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require(process.env.VEYA_DEV_SCRIPT)({ app, api, userApi, music, qishui, store: { load, save }, importSourceFiles, getMainWin: () => mainWin, getLyricWin: () => lyricWin })
  } catch (err) {
    console.error('[dev script]', err)
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  // Windows 未最小化被遮挡时，原生窗口遮挡检测与 backgroundThrottling: false 容易状态失步导致合成器停在旧帧
  if (process.platform === 'win32') {
    const prev = app.commandLine.getSwitchValue('disable-features')
    const feats = new Set(prev.split(',').map(s => s.trim()).filter(Boolean))
    feats.add('CalculateNativeWinOcclusion')
    feats.add('ApplyNativeOcclusionToCompositor')
    app.commandLine.appendSwitch('disable-features', [...feats].join(','))
    app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
  }
  app.on('second-instance', showMain)
  app.on('child-process-gone', (_e, details) => {
    console.error('[child-process-gone]', details.type, details.reason, details.exitCode, details.serviceName || details.name || '')
  })
  app.setAppUserModelId('com.aileboeth.veyamusic')

  void app.whenReady().then(async() => {
    Menu.setApplicationMenu(null)
    userApi.initUserApi()
    await applyProxy()
    setProxyHandlers(() => userApi.closeAll(), (text, type) => sendMain('app:toast', text, type))
    userApi.setOnChange(() => sendMain('sources:changed', music.sourceList()))
    music.setOnSpeedChange(() => {
      sendMain('sources:changed', music.sourceList())
      sendMain('sources:speed', music.getSpeedState())
    })
    dl.initDownload(tasks => sendMain('downloads:changed', tasks))
    music.setLocalLookup(dl.localFileOf)
    initIpc()
    sync.initSync({
      version: app.getVersion(),
      state: st => sendMain('sync:state', st),
      data: keys => {
        for (const key of keys) {
          if (key == 'settings') {
            sendMain('settings:changed', load('settings', {}))
            sendLyric('lyric:conf', lyricConf())
            fitLyricWindow()
            applyLyricLock()
            updateTray()
          } else sendMain('data:changed', key)
        }
      },
      np: (device, st) => sendMain('sync:np', device, st),
      cmd: msg => sendMain('sync:cmd', msg),
    })
    // 播放页的律动效果要读音频数据：给音频响应补上允许跨域的响应头，否则跨域音频读出来全是 0
    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
      if (details.resourceType != 'media') return callback({})
      const headers: Record<string, string[]> = { ...details.responseHeaders }
      for (const k of Object.keys(headers)) if (/^access-control-allow-(origin|credentials)$/i.test(k)) delete headers[k]
      headers['Access-Control-Allow-Origin'] = ['*']
      callback({ responseHeaders: headers })
    })
    createMainWindow()
    createTray()
    updater.initUpdater(state => sendMain('update:state', state), () => { quitting = true })
    setTimeout(() => userApi.warmup(), 1500)
    // 启动后把音源都跑一遍，收集脚本自己上报的「有新版本」提示
    userApi.setOnUpdateAlert(name => sendMain('app:toast', '音源「' + name + '」提示有新版本，可以到 设置 → 音源管理 里更新', 'success'))
    setTimeout(() => void userApi.checkUpdates(), 20_000)
    if (isDev && !process.env.VEYA_DEV_SCRIPT) mainWin?.webContents.openDevTools({ mode: 'detach' })
    runDevScript()
  })

  app.on('before-quit', () => {
    quitting = true
    userApi.closeAll()
    flushAll()
  })
  app.on('will-quit', () => {
    flushAll()
  })
  app.on('window-all-closed', () => {
    if (quitting) app.quit()
  })
}
