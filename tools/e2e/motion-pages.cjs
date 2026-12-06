// 动效铺到其余页面的巡检：页面交错入场（设置 / 关于 / 榜单 / 搜索）、歌单大封面倾斜、我的歌单胶囊形变菜单、
// 播放队列打开时行交错弹入 + 首数滚动计数。手机版（迷你条 ⇄ 播放页转场、「我的」页）要在真机上看
module.exports = async({ js, shot, waitFor, click, clickText, sleep, log, win }) => {
  win().setSize(1280, 820)
  const wc = win().webContents
  const mouse = (type, x, y, extra = {}) => wc.sendInputEvent({ type, x: Math.round(x), y: Math.round(y), ...extra })
  const rect = sel => js(`const r = document.querySelector(${JSON.stringify(sel)})?.getBoundingClientRect(); return r && { x: r.left, y: r.top, w: r.width, h: r.height }`)
  /** 某个容器的直接子元素里，有几个正在跑入场动画 */
  const rising = sel => js(`const box = document.querySelector(${JSON.stringify(sel)}); if (!box) return null; return [...box.children].filter(c => c.getAnimations().some(a => a.animationName == 'veya-rise' && a.playState == 'running')).length + '/' + box.children.length`)

  await waitFor(`document.querySelectorAll('.list-card').length > 3`, 30000)
  await sleep(1500)

  // 1. 设置页：各分区交错弹入，播完后不留 transform
  await clickText('.sidebar .nav-item', '设置')
  await sleep(90)
  log('settings rising', await rising('.page.rise-in'))
  await shot('p01-settings-early')
  await sleep(1600)
  log('settings after', await rising('.page.rise-in'), await js(`return getComputedStyle(document.querySelector('.page.rise-in > section')).transform`))

  // 2. 关于页
  await clickText('.page.rise-in .about-row', '关于')
  await sleep(90)
  log('about rising', await rising('.page.rise-in'))
  await shot('p02-about-early')
  await sleep(1200)

  // 3. 排行榜：左侧榜单列表交错弹入
  await clickText('.sidebar .nav-item', '排行榜')
  await waitFor(`document.querySelectorAll('.b-list .b-item').length > 3`, 20000)
  await sleep(60)
  log('boards rising', await rising('.b-list'))
  await shot('p03-boards')
  await sleep(1200)

  // 4. 歌单详情大封面：3D 倾斜 + 流光
  await clickText('.sidebar .nav-item', '发现')
  await sleep(600)
  await js(`document.querySelector('.card-grid .list-card .pic').scrollIntoView({ block: 'center' })`)
  await sleep(300)
  await click('.card-grid .list-card')
  await sleep(1500)
  const hc = await rect('.list-hero .hero-cover')
  if (hc) {
    mouse('mouseMove', hc.x + hc.w * 0.5, hc.y + hc.h * 0.5)
    await sleep(60)
    mouse('mouseMove', hc.x + hc.w * 0.85, hc.y + hc.h * 0.2)
    await sleep(500)
    log('hero tilt', await js(`const el = document.querySelector('.list-hero .hero-cover'); return [el.style.transform, el.style.getPropertyValue('--sheen'), getComputedStyle(el).position]`))
    await shot('p04-hero-tilt')
    mouse('mouseMove', 5, 400)
    await sleep(1400)
    log('hero settled', await js(`return document.querySelector('.list-hero .hero-cover').style.transform || '(cleared)'`))
  }

  // 5. 我的歌单：排序胶囊 → 面板形变，从按钮正下方长出来
  const opened = await js(`const l = window.__veya.lists.lists[0]; if (!l) return false; [...document.querySelectorAll('.sidebar .nav-item')].find(e => e.textContent.includes(l.name))?.click(); return l.name`)
  log('mylist', opened)
  await sleep(900)
  const sb = await rect('.btn.small[title^="只影响显示"]')
  if (sb) {
    await click('.btn.small[title^="只影响显示"]')
    await sleep(110)
    log('sort morph mid', await js(`const m = document.querySelector('.menu'); return m && [m.style.width, m.style.height, m.style.borderRadius]`))
    await shot('p05a-sort-morph-mid')
    await sleep(700)
    log('sort menu at', await rect('.menu'), 'button', sb)
    await shot('p05b-sort-open')
    await js(`document.querySelector('.menu-mask').dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`)
    await sleep(900)
    log('sort closed', await js(`return [!!document.querySelector('.menu'), document.querySelector('.btn.small[title^="只影响显示"]').style.opacity]`))
  }
  await click('.list-hero .hero-btns .btn[title="更多"]')
  await sleep(110)
  log('more morph mid', await js(`const m = document.querySelector('.menu'); return m && [m.style.width, m.style.height]`))
  await sleep(700)
  await shot('p06-more-open')
  await js(`document.querySelector('.menu-mask').dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`)
  await sleep(900)

  // 6. 播放队列：先塞点歌，再打开看交错弹入和滚动计数
  await js(`const p = window.__veya.playerApi; const songs = [...Array(30)].map((_, i) => ({ id: 'e2e_' + i, name: '测试歌曲 ' + (i + 1), singer: '测试', source: 'kw', interval: '03:00' })); p.enqueue?.(songs); return window.__veya.player.queue.length`)
  await sleep(200)
  await click('.player-bar .icon-btn[title="播放队列"]')
  await sleep(150)
  log('queue', await js(`const r = document.querySelector('.queue .rows'); return [r?.className, r && [...r.children].filter(c => c.getAnimations().length).length, document.querySelector('.queue .title .odo')?.getAttribute('aria-label')]`))
  await shot('p07a-queue-entering')
  await sleep(1800)
  log('queue after', await js(`return document.querySelector('.queue .rows')?.className`))
  await shot('p07b-queue')
  await click('.player-bar .icon-btn[title="播放队列"]')
  await sleep(600)

  // 7. 下载页：任务列表交错弹入（新装没有任务时只看空状态）
  await clickText('.sidebar .nav-item', '下载')
  await sleep(80)
  log('downloads rising', await rising('.tasks.rise-in'))
  await sleep(1000)
  await shot('p08-downloads')
}
