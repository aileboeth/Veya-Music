// 界面动效：弹簧、按压回弹、3D 倾斜流光、共享元素飞行、可拖动的底部面板
// 只动位移 / 缩放 / 旋转 / 透明度（合成层就能完成，不触发重排），系统开了「减少动画」时全部跳过
import { nextTick, type Directive } from 'vue'

const reduceQuery = typeof matchMedia == 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null
export const reducedMotion = () => !!reduceQuery?.matches

export interface SpringOpts {
  /** 刚度：越大越快 */
  stiffness?: number
  /** 阻尼：临界阻尼约为 2√刚度，比它小会超调回弹 */
  damping?: number
  /** 初速度（每秒变化量，和位置同单位） */
  velocity?: number
}

/** 预先算好一段弹簧运动，按 60 帧取样，给 Web Animations 当关键帧用 */
export const springSamples = (from: number, to: number, o: SpringOpts = {}) => {
  const k = o.stiffness ?? 380
  const c = o.damping ?? 22
  const span = Math.max(Math.abs(to - from), 1e-3)
  let x = from
  let v = o.velocity ?? 0
  const out = [x]
  const dt = 1 / 120
  for (let i = 1; i < 120 * 3; i++) {
    v += (-k * (x - to) - c * v) * dt
    x += v * dt
    if (i % 2 == 0) out.push(x)
    if (Math.abs(x - to) < span * 1e-3 && Math.abs(v) < span * 1e-2) break
  }
  out.push(to)
  return out
}

/** 跟手的实时弹簧：随时改目标、带着当前速度继续走（拖动松手、跟随指针都用它） */
export class Spring {
  x: number
  v = 0
  target: number
  private raf = 0
  private last = 0
  private onRest: (() => void) | null = null
  constructor(x: number, private apply: (x: number) => void, public opts: SpringOpts = {}) {
    this.x = x
    this.target = x
  }

  to(target: number, opts?: SpringOpts, onRest?: () => void) {
    this.target = target
    if (opts) this.opts = { ...this.opts, ...opts }
    if (opts?.velocity !== undefined) this.v = opts.velocity
    this.onRest = onRest ?? null
    if (!this.raf) {
      this.last = performance.now()
      this.raf = requestAnimationFrame(this.step)
    }
  }

  set(x: number) {
    this.stop()
    this.x = x
    this.target = x
    this.v = 0
    this.apply(x)
  }

  stop() {
    if (this.raf) cancelAnimationFrame(this.raf)
    this.raf = 0
  }

  get moving() { return !!this.raf }

  private step = (now: number) => {
    // 后台标签页回来时一帧可能隔了很久：分小步积分，避免一下子飞出去
    let left = Math.min(0.064, (now - this.last) / 1000)
    this.last = now
    const k = this.opts.stiffness ?? 380
    const c = this.opts.damping ?? 22
    while (left > 0) {
      const dt = Math.min(left, 1 / 240)
      this.v += (-k * (this.x - this.target) - c * this.v) * dt
      this.x += this.v * dt
      left -= dt
    }
    const span = Math.max(1, Math.abs(this.target))
    if (Math.abs(this.x - this.target) < span * 5e-4 && Math.abs(this.v) < span * 5e-3) {
      this.x = this.target
      this.v = 0
      this.raf = 0
      this.apply(this.x)
      const cb = this.onRest
      this.onRest = null
      cb?.()
      return
    }
    this.apply(this.x)
    this.raf = requestAnimationFrame(this.step)
  }
}

const lerp = (a: number, b: number, t: number) => a + (b - a) * t
const clamp01 = (t: number) => Math.max(0, Math.min(1, t))

// ---------------- 按压：scale(0.96) 压下 + 内阴影，松手带超调回弹 ----------------
// 用独立的 scale 属性做，不碰各组件自己的 transform（悬停上浮、旋转等照常生效）
const PRESS_SEL = '.btn, .icon-btn, .chip, .tabs > button, .play, .hero-play, .mode, .mode-pill, .quality, .radio-pill, .pill, .g-play, .toast-btn, .play-btn, .tab, .mini-play, .press, .press-soft, .nav-item, .b-item, .rs-pill, .l-row, .sync-card'
/** 整行 / 整张卡片：面积大，压到 0.96 太猛，只压一点点 */
const SOFT_SEL = '.l-row, .sync-card, .press-soft'
const pressAnims = new WeakMap<HTMLElement, Animation>()
let pressed: HTMLElement | null = null

const releasePress = () => {
  const el = pressed
  pressed = null
  if (!el) return
  el.classList.remove('pressing')
  const cur = parseFloat(getComputedStyle(el).scale) || 0.96
  pressAnims.get(el)?.cancel()
  const frames = springSamples(cur, 1, { stiffness: 520, damping: 13 })
  pressAnims.set(el, el.animate(frames.map(s => ({ scale: String(s) })), { duration: frames.length * 1000 / 60, easing: 'linear' }))
}

export const installPress = () => {
  if (typeof Element.prototype.animate != 'function') return
  document.addEventListener('pointerdown', e => {
    if (e.button != 0 || reducedMotion()) return
    const el = (e.target as HTMLElement | null)?.closest?.(PRESS_SEL) as HTMLElement | null
    if (!el || (el as HTMLButtonElement).disabled) return
    releasePress()
    pressed = el
    el.classList.add('pressing')
    const cur = parseFloat(getComputedStyle(el).scale) || 1
    pressAnims.get(el)?.cancel()
    const depth = el.matches(SOFT_SEL) ? '0.985' : '0.96'
    pressAnims.set(el, el.animate([{ scale: String(cur) }, { scale: depth }], { duration: 90, easing: 'cubic-bezier(.2, .8, .3, 1)', fill: 'forwards' }))
  }, { capture: true, passive: true })
  for (const type of ['pointerup', 'pointercancel', 'dragstart'] as const) document.addEventListener(type, releasePress, { capture: true, passive: true })
  window.addEventListener('blur', releasePress)
}

// ---------------- 3D 透视倾斜 + 跟随指针的径向流光，松手弹簧回正 ----------------
interface TiltState { rx: Spring, ry: Spring, lift: Spring, sheen: Spring, touchDown: boolean, off: () => void }
const tilts = new WeakMap<HTMLElement, TiltState>()

export const vTilt: Directive<HTMLElement, { max?: number, lift?: number } | undefined> = {
  mounted(el, binding) {
    if (reducedMotion() || typeof PointerEvent == 'undefined') return
    const max = binding.value?.max ?? 9
    const liftPx = binding.value?.lift ?? 4
    let vals = { rx: 0, ry: 0, lift: 0 }
    let queued = false
    const render = () => {
      queued = false
      const { rx, ry, lift } = vals
      if (Math.abs(rx) < 0.01 && Math.abs(ry) < 0.01 && lift < 0.002 && !st.lift.moving && !st.rx.moving) {
        el.style.transform = ''
        el.classList.remove('tilting')
        return
      }
      el.classList.add('tilting')
      el.style.transform = `perspective(900px) translateY(${(-liftPx * lift).toFixed(2)}px) rotateX(${rx.toFixed(3)}deg) rotateY(${ry.toFixed(3)}deg)`
    }
    const queue = () => { if (!queued) { queued = true; requestAnimationFrame(render) } }
    const st: TiltState = {
      rx: new Spring(0, x => { vals.rx = x; queue() }),
      ry: new Spring(0, x => { vals.ry = x; queue() }),
      lift: new Spring(0, x => { vals.lift = x; queue() }),
      sheen: new Spring(0, x => el.style.setProperty('--sheen', x.toFixed(3))),
      touchDown: false,
      off: () => {},
    }
    // 跟随：硬一点、阻尼大，紧跟指针；回正：软一点、阻尼小，带一两下回弹
    const FOLLOW = { stiffness: 520, damping: 42 }
    const SETTLE = { stiffness: 170, damping: 11 }
    const follow = (e: PointerEvent) => {
      const r = el.getBoundingClientRect()
      if (!r.width || !r.height) return
      const nx = clamp01((e.clientX - r.left) / r.width)
      const ny = clamp01((e.clientY - r.top) / r.height)
      el.style.setProperty('--mx', `${(nx * 100).toFixed(1)}%`)
      el.style.setProperty('--my', `${(ny * 100).toFixed(1)}%`)
      st.rx.to((0.5 - ny) * 2 * max, FOLLOW)
      st.ry.to((nx - 0.5) * 2 * max, FOLLOW)
      st.lift.to(1, FOLLOW)
      st.sheen.to(1, { stiffness: 300, damping: 34 })
    }
    const settle = () => {
      st.touchDown = false
      st.rx.to(0, SETTLE)
      st.ry.to(0, SETTLE)
      st.lift.to(0, { stiffness: 220, damping: 20 })
      st.sheen.to(0, { stiffness: 200, damping: 30 })
    }
    const onMove = (e: PointerEvent) => {
      if (e.pointerType != 'mouse' && !st.touchDown) return
      follow(e)
    }
    const onDown = (e: PointerEvent) => {
      if (e.pointerType == 'mouse') return
      st.touchDown = true
      follow(e)
    }
    const onUp = (e: PointerEvent) => { if (e.pointerType != 'mouse') settle() }
    el.addEventListener('pointermove', onMove, { passive: true })
    el.addEventListener('pointerdown', onDown, { passive: true })
    el.addEventListener('pointerup', onUp, { passive: true })
    el.addEventListener('pointercancel', settle, { passive: true })
    el.addEventListener('pointerleave', settle, { passive: true })
    st.off = () => {
      el.removeEventListener('pointermove', onMove)
      el.removeEventListener('pointerdown', onDown)
      el.removeEventListener('pointerup', onUp)
      el.removeEventListener('pointercancel', settle)
      el.removeEventListener('pointerleave', settle)
      for (const s of [st.rx, st.ry, st.lift, st.sheen]) s.stop()
    }
    el.classList.add('tilt')
    tilts.set(el, st)
  },
  unmounted(el) {
    tilts.get(el)?.off()
    tilts.delete(el)
  },
}

// ---------------- 共享元素转场：卡片封面飞到详情页的封面位置，背景页面同时连续缩放 ----------------
export interface FlyOpts {
  /** 起点 / 终点的圆角（px） */
  fromRadius?: number
  toRadius?: number
  /** 目标页面容器：跟着从卡片位置放大到全尺寸 */
  page?: (target: HTMLElement) => HTMLElement | null
  /** 终点测量时要扣掉的位移（例如目标所在面板还带着入场动画的位移）；传函数时在测量那一刻按目标算 */
  targetOffsetY?: number | ((target: HTMLElement) => number)
  /** 飞行时把起点元素藏起来 */
  hideSource?: boolean
}

const visibleTarget = (sel: string) => [...document.querySelectorAll<HTMLElement>(sel)].find(el => el.isConnected && el.getClientRects().length > 0) ?? null

/**
 * 从 from 的位置飞一个封面替身到 target 上。navigate() 负责切页面 / 打开面板（同步或返回 Promise）。
 * 目标用选择器找（KeepAlive 缓存的页面不在文档里，找到的就是当前这一页的）。
 */
export const flyShared = async(from: HTMLElement | null, targetSel: string, navigate: () => unknown, opts: FlyOpts = {}) => {
  if (!from || reducedMotion() || !from.isConnected) {
    await navigate()
    return
  }
  const r0 = from.getBoundingClientRect()
  if (!r0.width || !r0.height) {
    await navigate()
    return
  }
  const clone = from.cloneNode(true) as HTMLElement
  const r0radius = opts.fromRadius ?? (parseFloat(getComputedStyle(from).borderTopLeftRadius) || 10)
  Object.assign(clone.style, {
    position: 'fixed', left: `${r0.left}px`, top: `${r0.top}px`, width: `${r0.width}px`, height: `${r0.height}px`,
    margin: '0', zIndex: '300', pointerEvents: 'none', borderRadius: `${r0radius}px`, overflow: 'hidden',
    transform: 'none', animation: 'none', transition: 'none', boxShadow: '0 18px 40px rgba(20, 30, 70, 0.28)',
  } as Partial<CSSStyleDeclaration>)
  clone.classList.remove('tilt', 'tilting')
  document.body.appendChild(clone)
  if (opts.hideSource) from.style.visibility = 'hidden'
  let target: HTMLElement | null = null
  const cleanup = () => {
    clone.remove()
    if (opts.hideSource) from.style.visibility = ''
    if (target) target.style.visibility = ''
  }
  try {
    await navigate()
    await nextTick()
    await new Promise(r => requestAnimationFrame(r))
    target = visibleTarget(targetSel)
  } catch (err) {
    cleanup()
    throw err
  }
  if (!target) {
    clone.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 160 }).onfinish = cleanup
    return
  }
  const r1 = target.getBoundingClientRect()
  const offY = typeof opts.targetOffsetY == 'function' ? opts.targetOffsetY(target) : (opts.targetOffsetY ?? 0)
  const top1 = r1.top - offY
  const r1radius = opts.toRadius ?? (parseFloat(getComputedStyle(target).borderTopLeftRadius) || r0radius)
  target.style.visibility = 'hidden'

  // 背景页面：以卡片中心为原点，从小一圈、半透明连续放大到全尺寸
  const page = opts.page?.(target) ?? null
  if (page) {
    const pr = page.getBoundingClientRect()
    page.style.transformOrigin = `${r0.left + r0.width / 2 - pr.left}px ${r0.top + r0.height / 2 - pr.top}px`
    const frames = springSamples(0, 1, { stiffness: 190, damping: 24 })
    page.animate(frames.map(p => ({ transform: `scale(${lerp(0.93, 1, p).toFixed(4)})`, opacity: lerp(0.35, 1, Math.min(1, p * 1.4)).toFixed(3) })), { duration: frames.length * 1000 / 60, easing: 'linear' })
  }

  const done = new Promise<void>(resolve => {
    const sp = new Spring(0, p => {
      clone.style.left = `${lerp(r0.left, r1.left, p)}px`
      clone.style.top = `${lerp(r0.top, top1, p)}px`
      clone.style.width = `${Math.max(1, lerp(r0.width, r1.width, p))}px`
      clone.style.height = `${Math.max(1, lerp(r0.height, r1.height, p))}px`
      clone.style.borderRadius = `${Math.max(0, lerp(r0radius, r1radius, p))}px`
    }, { stiffness: 210, damping: 23 })
    sp.to(1, undefined, resolve)
    setTimeout(resolve, 1600)
  })
  await done
  // 终点就位后淡出替身，盖住两张图分辨率不同的那一下
  if (target) target.style.visibility = ''
  const fade = clone.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 120 })
  fade.onfinish = cleanup
}

// ---------------- 底部抽屉：跟手拖动、往上拉有橡皮筋阻尼、松手按速度决定收起还是弹回 ----------------
/** 橡皮筋：拉得越远越难拉（iOS 同款公式） */
export const rubberBand = (over: number, dim: number, c = 0.55) => (1 - 1 / (over * c / dim + 1)) * dim

export const attachSheetDrag = (el: HTMLElement, onClose: () => void, opts: { handle?: string } = {}) => {
  if (reducedMotion()) return () => {}
  let startY = 0
  let dy = 0
  let dragging = false
  let decided = false
  let fromHandle = false
  let samples: Array<{ y: number, t: number }> = []
  let height = 1
  const apply = (y: number) => {
    if (y >= 0) {
      el.style.transform = y ? `translateY(${y}px)` : ''
    } else {
      // 往上拉过头：贴着底边轻微拉长，而不是露出下面的空隙
      const over = rubberBand(-y, height)
      el.style.transformOrigin = '50% 100%'
      el.style.transform = `scaleY(${(1 + over / height * 0.35).toFixed(4)})`
    }
  }
  const sp = new Spring(0, apply)
  const onStart = (e: TouchEvent) => {
    if (e.touches.length != 1) return
    const t = e.touches[0]
    startY = t.clientY
    dy = 0
    dragging = false
    decided = false
    height = el.offsetHeight || 1
    fromHandle = !!opts.handle && !!(e.target as HTMLElement)?.closest?.(opts.handle)
    samples = [{ y: t.clientY, t: performance.now() }]
    sp.stop()
  }
  const onMove = (e: TouchEvent) => {
    const t = e.touches[0]
    if (!t) return
    const d = t.clientY - startY
    if (!decided) {
      if (Math.abs(d) < 6) return
      decided = true
      // 内容已经滚到顶、或者按住的是把手：接管成拖动面板；否则交给内容自己滚动
      dragging = fromHandle || (el.scrollTop <= 0 && d > 0)
      if (dragging) startY = t.clientY - (d > 0 ? 6 : -6)
    }
    if (!dragging) return
    e.preventDefault()
    dy = t.clientY - startY
    samples.push({ y: t.clientY, t: performance.now() })
    if (samples.length > 6) samples.shift()
    sp.set(dy)
  }
  const onEnd = () => {
    if (!dragging) return
    dragging = false
    const a = samples[0]
    const b = samples[samples.length - 1]
    const v = a && b && b.t > a.t ? (b.y - a.y) / (b.t - a.t) * 1000 : 0
    // 按松手时的速度预测会停在哪，再吸附到最近的锚点（展开 0 / 收起 height）
    const projected = dy + v * 0.2
    if (dy > 0 && (projected > height * 0.45 || v > 1100)) {
      let closed = false
      const closeOnce = () => { if (!closed) { closed = true; onClose() } }
      sp.to(height + 40, { stiffness: 320, damping: 34, velocity: Math.max(v, 600) }, closeOnce)
      setTimeout(closeOnce, 450)
    } else {
      sp.to(0, { stiffness: 420, damping: 26, velocity: v }, () => {
        el.style.transform = ''
        el.style.transformOrigin = ''
      })
    }
  }
  el.addEventListener('touchstart', onStart, { passive: true })
  el.addEventListener('touchmove', onMove, { passive: false })
  el.addEventListener('touchend', onEnd, { passive: true })
  el.addEventListener('touchcancel', onEnd, { passive: true })
  return () => {
    sp.stop()
    el.removeEventListener('touchstart', onStart)
    el.removeEventListener('touchmove', onMove)
    el.removeEventListener('touchend', onEnd)
    el.removeEventListener('touchcancel', onEnd)
  }
}

// ---------------- 胶囊 → 面板的流体形变 ----------------
export interface MorphRect { x: number, y: number, w: number, h: number, r: number }
export const rectOf = (el: HTMLElement): MorphRect => {
  const r = el.getBoundingClientRect()
  return { x: r.left, y: r.top, w: r.width, h: r.height, r: parseFloat(getComputedStyle(el).borderTopLeftRadius) || r.height / 2 }
}

/**
 * 把面板 el 从 from 形变到 to（位置、尺寸、圆角一起走同一条高阻尼弹簧），
 * content 在形变过半时淡入；返回的 Promise 在停稳时完成
 */
export const morph = (el: HTMLElement, content: HTMLElement | null, from: MorphRect, to: MorphRect, opening: boolean) => new Promise<void>(resolve => {
  el.style.minWidth = '0'
  el.style.overflow = 'hidden'
  const apply = (p: number) => {
    el.style.left = `${lerp(from.x, to.x, p)}px`
    el.style.top = `${lerp(from.y, to.y, p)}px`
    el.style.width = `${Math.max(1, lerp(from.w, to.w, p))}px`
    el.style.height = `${Math.max(1, lerp(from.h, to.h, p))}px`
    el.style.borderRadius = `${Math.max(0, lerp(from.r, to.r, p))}px`
    if (content) content.style.opacity = String(opening ? clamp01((p - 0.35) / 0.45) : clamp01(1 - p / 0.35))
  }
  apply(0)
  // 高阻尼（接近临界阻尼）：顺滑地长出来，几乎不回弹
  const sp = new Spring(0, apply, { stiffness: opening ? 200 : 300, damping: opening ? 26 : 33 })
  sp.to(1, undefined, resolve)
  setTimeout(resolve, 900)
})
