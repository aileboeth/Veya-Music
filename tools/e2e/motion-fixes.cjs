// 动效修复回归：复现审查里报的竞态 / 边界场景，逐条检查 DOM 状态（PASS / FAIL）
// 手机端（安卓底部抽屉菜单、迷你条 ⇄ 播放页转场）要在真机上看，这里只测电脑版能复现的部分
module.exports = async({ js, shot, waitFor, click, clickText, sleep, log, win }) => {
  win().setSize(1280, 820)
  const wc = win().webContents
  const mouse = (type, x, y, extra = {}) => wc.sendInputEvent({ type, x: Math.round(x), y: Math.round(y), ...extra })
  const rect = sel => js(`const r = document.querySelector(${JSON.stringify(sel)})?.getBoundingClientRect(); return r && { x: r.left, y: r.top, w: r.width, h: r.height }`)
  const results = []
  const check = (name, ok, detail) => {
    results.push([name, ok])
    log(`${ok ? 'PASS' : 'FAIL'} ${name}`, detail === undefined ? '' : JSON.stringify(detail))
  }
  /** 屏幕上残留的飞行替身（flyShared 的 clone 用 z-index 300 挂在 body 下） */
  const clones = () => js(`return [...document.body.children].filter(e => e.style.zIndex == '300').length`)

  await waitFor(`document.querySelectorAll('.list-card').length > 3`, 30000)
  await sleep(1500)

  // ---- 1. 倾斜卡片点进详情页再回来：不能卡在倾斜 + 流光状态（KeepAlive 摘页面收不到 pointerleave） ----
  await js(`document.querySelector('.card-grid .list-card .pic').scrollIntoView({ block: 'center' })`)
  await sleep(300)
  const c = await rect('.card-grid .list-card .pic')
  mouse('mouseMove', c.x + c.w * 0.5, c.y + c.h * 0.5)
  await sleep(60)
  mouse('mouseMove', c.x + c.w * 0.9, c.y + c.h * 0.15)
  await sleep(400)
  const tilted = await js(`return document.querySelector('.card-grid .list-card .pic').style.transform`)
  mouse('mouseDown', c.x + c.w * 0.9, c.y + c.h * 0.15, { button: 'left', clickCount: 1 })
  mouse('mouseUp', c.x + c.w * 0.9, c.y + c.h * 0.15, { button: 'left', clickCount: 1 })
  await waitFor(`document.querySelector('[data-shared="list-cover"]')`, 15000)
  await sleep(500)

  // ---- 2. 歌单详情：刚打开就往下滚，新滚进来的行不能还挂着入场动画（隐身等延迟） ----
  await waitFor(`document.querySelectorAll('.song-list .rows > *').length > 10 || document.querySelectorAll('.rows > *').length > 10`, 20000)
  await clickText('.sidebar .nav-item', '发现')
  await sleep(1600)
  const card = await js(`const el = document.querySelector('.card-grid .list-card .pic'); return [el.style.transform, el.classList.contains('tilting'), el.style.getPropertyValue('--sheen')]`)
  check('倾斜卡片点进去再回来已回正', !card[0] && !card[1] && (!card[2] || +card[2] < 0.01), { before: tilted, after: card })
  await js(`document.querySelectorAll('.card-grid .list-card')[1].click()`)
  // 等歌单数据到了、行刚开始弹入时就滚
  await waitFor(`[...document.querySelectorAll('.rows')].some(r => r.getClientRects().length && r.classList.contains('stagger-in') && r.children.length > 10)`, 20000)
  const before = await js(`const r = [...document.querySelectorAll('.rows')].find(r => r.getClientRects().length); return r.className`)
  await js(`const p = [...document.querySelectorAll('.page')].find(p => p.getClientRects().length); p.scrollTop += 900`)
  await sleep(120)
  const ent = await js(`const r = [...document.querySelectorAll('.rows')].find(r => r.getClientRects().length); return r && [r.className, [...r.children].filter(ch => getComputedStyle(ch).opacity < 0.5).length]`)
  check('歌单打开就滚动：入场立即结束、没有隐身的行', before.includes('stagger-in') && !!ent && !ent[0].includes('stagger-in') && ent[1] == 0, { before, after: ent })
  await shot('f02-list-scrolled')

  // ---- 3. KeepAlive 页面切回来：入场动画不整组重播 ----
  await clickText('.sidebar .nav-item', '设置')
  await sleep(1500)
  await clickText('.sidebar .nav-item', '发现')
  await sleep(1500)
  await clickText('.sidebar .nav-item', '设置')
  await sleep(30)
  const replay = await js(`const p = [...document.querySelectorAll('.page')].find(p => p.getClientRects().length); return p.getAnimations({ subtree: true }).filter(a => a.animationName == 'veya-rise' && a.playState == 'running').length`)
  check('切回看过的页面不重播入场', replay == 0, replay)
  await clickText('.sidebar .nav-item', '发现')
  await sleep(800)

  // 准备一首歌（底栏有封面、音质 / 模式胶囊）
  await js(`document.querySelector('.page').scrollTop = 0`)
  await click('.hero.daily .hero-play')
  await waitFor(`window.__veya.player.song`, 25000)
  await sleep(1500)

  // ---- 4. 胶囊菜单：关闭形变途中立刻打开另一个胶囊，新菜单不能被旧弹簧拽走 / 压扁 / 内容透明 ----
  const q = await rect('.player-bar .quality')
  const m = await rect('.player-bar .mode')
  if (q && m) {
    await click('.player-bar .quality')
    await sleep(700)
    await js(`document.querySelector('.menu-mask').dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`)
    await sleep(60)
    await click('.player-bar .mode')
    await sleep(1100)
    const st = await js(`const m = document.querySelector('.menu'); if (!m) return null; const r = m.getBoundingClientRect(); return { w: r.width, h: r.height, x: r.left, y: r.top, op: getComputedStyle(m.querySelector('.menu-inner')).opacity, closing: m.classList.contains('closing'), qop: document.querySelector('.player-bar .quality').style.opacity }`)
    const nearMode = st && Math.abs(st.x + st.w / 2 - (m.x + m.w / 2)) < 200 && st.y + st.h <= m.y + 4
    check('关闭形变途中开另一个胶囊：新菜单完整、在新按钮上方', !!st && st.w > 150 && st.h > 60 && st.op == '1' && !st.closing && st.qop == '' && nearMode, { menu: st, mode: m })
    await shot('f04-capsule-switch')
    await js(`document.querySelector('.menu-mask').dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`)
    await sleep(900)
  } else {
    check('胶囊按钮存在', false, { q, m })
  }

  // ---- 5. 唱片模式封面转着收起播放页：替身不能按 √2 倍外接框膨胀 ----
  await js(`window.__veya.settings.nowPlaying.visual = 'ring'`)
  await click('.player-bar .cover-btn')
  await sleep(1300)
  const spun = await js(`
    const big = document.querySelector('.now .big-cover')
    if (!big) return null
    // 模拟转到 45°：停住动画、直接转
    big.style.animation = 'none'
    big.style.transform = 'rotate(45deg)'
    const w = big.offsetWidth
    window.__veya.player.showNowPlaying = false
    await new Promise(r => setTimeout(r, 0))
    const clone = [...document.body.children].find(e => e.style.zIndex == '300')
    if (!clone) return { w, clone: null }
    const cs = getComputedStyle(clone)
    return { w, cloneW: parseFloat(clone.style.width), transform: clone.style.transform }
  `)
  check('旋转封面收起：替身尺寸 = 封面本身，带着转角', !!spun?.cloneW && Math.abs(spun.cloneW - spun.w) < 2 && /rotate\(45/.test(spun.transform || ''), spun)
  await sleep(1500)
  check('收起后没有残留替身', (await clones()) == 0)

  // ---- 6. 打开播放页飞行途中立刻收起：回程替身要看得见，结束后两边封面都恢复 ----
  await click('.player-bar .cover-btn')
  await sleep(150)
  await js(`window.__veya.player.showNowPlaying = false`)
  await sleep(40)
  const back = await js(`const c = [...document.body.children].filter(e => e.style.zIndex == '300'); return c.map(e => getComputedStyle(e).visibility)`)
  check('快速开关：只有一个替身且可见', back.length == 1 && back[0] == 'visible', back)
  await sleep(1600)
  const after = await js(`const c = document.querySelector('.player-bar .cover-btn .cover'); return [c && c.style.visibility, [...document.body.children].filter(e => e.style.zIndex == '300').length]`)
  check('快速开关结束：底栏封面可见、无残留替身', after[0] == '' && after[1] == 0, after)
  await js(`window.__veya.settings.nowPlaying.visual = 'cover'`)

  // ---- 7. 听歌趋势图 ----
  await clickText('.sidebar .nav-item', '最近播放')
  await waitFor(`document.querySelector('.trend .chart')`, 8000)
  await sleep(600)
  const cur = await js(`const c = getComputedStyle(document.querySelector('.trend .cursor')); return [c.borderLeftStyle, c.borderLeftWidth, c.borderLeftColor]`)
  check('游标虚线有边框（不依赖 color-mix）', cur[0] == 'dashed' && parseFloat(cur[1]) > 1, cur)
  const units = await js(`return [...document.querySelectorAll('.trend linearGradient')].map(g => g.getAttribute('gradientUnits'))`)
  check('渐变用 userSpaceOnUse（水平线不会隐身）', units.length == 2 && units.every(u => u == 'userSpaceOnUse'), units)
  // 长按方向键（约 31ms 一次）连退 10 天
  const dateOf = () => js(`return document.querySelector('.trend .date')?.textContent`)
  const today = await dateOf()
  await js(`
    const ch = document.querySelector('.trend .chart')
    ch.focus()
    for (let i = 0; i < 10; i++) {
      ch.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))
      await new Promise(r => setTimeout(r, 31))
    }
  `)
  await sleep(1500)
  const want = await js(`const d = new Date(); d.setDate(d.getDate() - 10); return (d.getMonth() + 1) + ' 月 ' + d.getDate() + ' 日'`)
  const got = await dateOf()
  check('长按方向键连退 10 天', !!got && got.startsWith(want), { today, got, want })
  // 带修饰键的方向键不归图表
  await js(`document.querySelector('.trend .chart').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', ctrlKey: true, bubbles: true }))`)
  await sleep(700)
  check('Ctrl+← 不移动图表', (await dateOf()) == got, await dateOf())
  // 竖着划（浏览器接管 → pointercancel，部分 WebView 带 clientX = 0）：不能当成点了一下跳日期
  await js(`
    const ch = document.querySelector('.trend .chart')
    const r = ch.getBoundingClientRect()
    ch.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 7, pointerType: 'touch', isPrimary: true, button: 0, clientX: r.left + 40, clientY: r.top + 60, bubbles: true }))
    ch.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 7, pointerType: 'touch', isPrimary: true, clientX: 0, clientY: 0, bubbles: true }))
  `)
  await sleep(900)
  check('竖滑 pointercancel 不跳日期', (await dateOf()) == got, await dateOf())
  await shot('f07-trend')

  const failed = results.filter(r => !r[1]).map(r => r[0])
  log(`RESULT ${results.length - failed.length}/${results.length} passed`, failed.length ? 'FAILED: ' + failed.join(' | ') : '')
}
