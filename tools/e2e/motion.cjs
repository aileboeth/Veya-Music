// 动效巡检：倾斜流光、胶囊形变菜单、正在播放大卡的描边背光、共享元素转场、听歌趋势图拖动、按压回弹
// 动画只能靠截图 + DOM 状态检查，手感要人自己看
const path = require('path')
const fs = require('fs')

module.exports = async({ api, importSourceFiles, js, shot, waitFor, click, clickText, sleep, log, win }) => {
  win().setSize(1280, 820)
  const wc = win().webContents
  const mouse = (type, x, y, extra = {}) => wc.sendInputEvent({ type, x: Math.round(x), y: Math.round(y), ...extra })
  const rect = sel => js(`const r = document.querySelector(${JSON.stringify(sel)})?.getBoundingClientRect(); return r && { x: r.left, y: r.top, w: r.width, h: r.height }`)

  const dir = process.env.VEYA_E2E_SOURCES
  if (dir && !api['source.list']().length) {
    importSourceFiles(fs.readdirSync(dir).filter(f => f.endsWith('.js')).map(f => path.join(dir, f)))
  }
  await waitFor(`document.querySelectorAll('.list-card').length > 3`, 30000)
  await sleep(300)
  await shot('01-discover-stagger-early')
  await sleep(1500)

  // 1. 歌单卡片 3D 倾斜 + 流光
  const card = await rect('.card-grid .list-card .pic')
  log('card rect', card)
  if (card) {
    await js(`document.querySelector('.card-grid .list-card .pic').scrollIntoView({ block: 'center' })`)
    await sleep(300)
    const c = await rect('.card-grid .list-card .pic')
    mouse('mouseMove', c.x + c.w * 0.5, c.y + c.h * 0.5)
    await sleep(60)
    mouse('mouseMove', c.x + c.w * 0.9, c.y + c.h * 0.15)
    await sleep(500)
    log('tilt transform', await js(`const el = document.querySelector('.card-grid .list-card .pic'); return [el.style.transform, el.style.getPropertyValue('--sheen'), el.className]`))
    await shot('02-card-tilt')
    mouse('mouseMove', 5, 400)
    await sleep(120)
    log('tilt settling', await js(`return document.querySelector('.card-grid .list-card .pic').style.transform`))
    await sleep(1200)
    log('tilt settled', await js(`return document.querySelector('.card-grid .list-card .pic').style.transform || '(cleared)'`))
  }

  // 2. 开始播放每日推荐：大卡出现旋转描边 + 呼吸背光
  await js(`document.querySelector('.page').scrollTop = 0`)
  await click('.hero.daily .hero-play')
  await waitFor(`window.__veya.player.playing`, 25000)
  await sleep(1200)
  log('live', await js(`return [...document.querySelectorAll('.hero-wrap')].map(w => w.className)`))
  await shot('03-daily-live')

  // 3. 胶囊 → 面板流体形变（音质）
  const q = await rect('.player-bar .quality')
  mouse('mouseDown', q.x + q.w / 2, q.y + q.h / 2, { button: 'left', clickCount: 1 })
  await sleep(40)
  await shot('04a-quality-pressed')
  mouse('mouseUp', q.x + q.w / 2, q.y + q.h / 2, { button: 'left', clickCount: 1 })
  await sleep(110)
  await shot('04b-morph-mid')
  log('morph mid', await js(`const m = document.querySelector('.menu'); return m && [m.style.width, m.style.height, m.style.borderRadius, getComputedStyle(m.querySelector('.menu-inner')).opacity]`))
  await sleep(700)
  await shot('04c-morph-open')
  log('morph open', await js(`const m = document.querySelector('.menu'); const r = m.getBoundingClientRect(); return [r.width, r.height, m.style.width || '(auto)']`))
  await js(`document.querySelector('.menu-mask').dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`)
  await sleep(120)
  await shot('04d-morph-closing')
  await sleep(700)
  log('morph closed', await js(`return [!!document.querySelector('.menu'), document.querySelector('.player-bar .quality').style.opacity]`))

  // 4. 播放模式胶囊
  await click('.player-bar .mode')
  await sleep(800)
  await shot('05-mode-menu')
  await js(`document.querySelector('.menu-mask').dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`)
  await sleep(800)

  // 5. 播放页：底栏小封面飞到大封面
  await click('.player-bar .cover-btn')
  await sleep(140)
  await shot('06a-np-fly-mid')
  await sleep(1200)
  await shot('06b-np-open')
  log('np clones left', await js(`return [...document.body.children].filter(e => e.style?.position == 'fixed' && e.style.zIndex == '300').length`))
  await click('.now header .icon-btn')
  await sleep(140)
  await shot('06c-np-fly-back')
  await sleep(1200)

  // 6. 共享元素转场：歌单卡片 → 歌单详情
  await js(`document.querySelector('.card-grid .list-card .pic').scrollIntoView({ block: 'center' })`)
  await sleep(300)
  await click('.card-grid .list-card')
  await sleep(120)
  await shot('07a-shared-mid')
  await sleep(1300)
  await shot('07b-shared-detail')
  log('detail', await js(`const c = document.querySelector('[data-shared="list-cover"]'); return c && [c.style.visibility || 'visible', document.querySelectorAll('body > .cover').length]`))

  // 7. 听歌趋势：拖动 + 磁吸 + 滚动计数器
  await clickText('.sidebar .nav-item', '最近播放')
  await waitFor(`document.querySelector('.trend .chart')`, 8000)
  await sleep(1200)
  await shot('08a-trend')
  const ch = await rect('.trend .chart')
  if (ch) {
    const y = ch.y + ch.h / 2
    mouse('mouseDown', ch.x + ch.w * 0.6, y, { button: 'left', clickCount: 1 })
    for (let i = 1; i <= 10; i++) { mouse('mouseMove', ch.x + ch.w * 0.6 + i * 22, y, { button: 'left' }); await sleep(16) }
    await shot('08b-trend-dragging')
    mouse('mouseUp', ch.x + ch.w * 0.6 + 220, y, { button: 'left', clickCount: 1 })
    await sleep(900)
    await shot('08c-trend-snapped')
    log('trend', await js(`return [document.querySelector('.trend .date')?.textContent, document.querySelector('.trend .big .odo')?.getAttribute('aria-label'), document.querySelector('.trend .plot').style.transform]`))
  }
  await sleep(300)
}
