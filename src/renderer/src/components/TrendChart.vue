<script setup lang="ts">
// 听歌趋势：每天听了多少首的折线图。横向拖动 / 滚轮浏览，松手按速度惯性滑动并磁吸到最近的一天，
// 顶部的数字用滚动计数器跟着当前选中的那天实时变化
import { computed, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue'
import { reducedMotion, rubberBand, Spring } from '../motion'
import Odometer from './Odometer.vue'

const props = defineProps<{ days: Array<{ date: string, plays: number }>, estimatedBefore?: string }>()

const STEP = 30
const H = 150
const PAD_T = 22
const PAD_B = 26
const gid = `trend-${Math.random().toString(36).slice(2, 8)}`

const box = ref<HTMLElement | null>(null)
const width = ref(640)
const n = computed(() => props.days.length)
const sel = ref(Math.max(0, n.value - 1))
/** 要停到的那一天：键盘 / 滚轮连按时从它往前推（sel 在弹簧途中会跟着经过的日子变，不能拿来算下一步） */
let targetIdx = sel.value
const offset = ref(0)
/** 游标放在偏右 70% 处：左边能多看到些过去的日子 */
const CURSOR = 0.7
const cursorX = computed(() => width.value * CURSOR)
/** 第 i 天落在游标上时，图表内容的平移量 */
const offsetFor = (i: number) => cursorX.value - i * STEP
const idxAt = (off: number) => Math.max(0, Math.min(n.value - 1, Math.round((cursorX.value - off) / STEP)))
// 松手后惯性滑动的途中，顶部的日期和数字也跟着经过的每一天实时变化
const sp = new Spring(0, x => {
  offset.value = x
  if (!dragging) sel.value = idxAt(x)
}, { stiffness: 260, damping: 26 })

const maxPlays = computed(() => Math.max(5, ...props.days.map(d => d.plays)))
const base = H - PAD_B
const yOf = (p: number) => PAD_T + (base - PAD_T) * (1 - p / maxPlays.value)
const pts = computed(() => props.days.map((d, i) => ({ x: i * STEP, y: yOf(d.plays) })))
/** 平滑曲线（Catmull-Rom 转贝塞尔），控制点不低于底线，没听歌的日子不会画到坐标轴下面 */
const curve = (ps: Array<{ x: number, y: number }>) => {
  if (!ps.length) return ''
  let d = `M${ps[0].x},${ps[0].y}`
  for (let i = 0; i < ps.length - 1; i++) {
    const p0 = ps[i - 1] ?? ps[i]
    const p1 = ps[i]
    const p2 = ps[i + 1]
    const p3 = ps[i + 2] ?? p2
    const c1y = Math.min(base, p1.y + (p2.y - p0.y) / 6)
    const c2y = Math.min(base, p2.y - (p3.y - p1.y) / 6)
    d += ` C${(p1.x + (p2.x - p0.x) / 6).toFixed(1)},${c1y.toFixed(1)} ${(p2.x - (p3.x - p1.x) / 6).toFixed(1)},${c2y.toFixed(1)} ${p2.x},${p2.y.toFixed(1)}`
  }
  return d
}
/** 以前没有按天记录：这一天之前的数据是估算的，画成虚线 */
const estIdx = computed(() => {
  if (!props.estimatedBefore) return 0
  const i = props.days.findIndex(d => d.date >= props.estimatedBefore!)
  return i < 0 ? n.value - 1 : i
})
const estPath = computed(() => estIdx.value > 0 ? curve(pts.value.slice(0, estIdx.value + 1)) : '')
const realPath = computed(() => curve(pts.value.slice(estIdx.value)))
const areaPath = computed(() => {
  const ps = pts.value
  if (!ps.length) return ''
  return `${curve(ps)} L${ps[ps.length - 1].x},${base} L${ps[0].x},${base} Z`
})
const labels = computed(() => props.days.map((d, i) => ({ i, text: `${+d.date.slice(5, 7)}/${+d.date.slice(8)}` })).filter(l => (n.value - 1 - l.i) % 7 == 0))

const cur = computed(() => props.days[sel.value] ?? { date: '', plays: 0 })
const WEEK = '日一二三四五六'
const curLabel = computed(() => {
  const d = cur.value.date
  if (!d) return ''
  const date = new Date(`${d}T12:00:00`)
  const parts = [`${date.getMonth() + 1} 月 ${date.getDate()} 日 · 周${WEEK[date.getDay()]}`]
  if (sel.value == n.value - 1) parts.push('今天')
  else if (sel.value == n.value - 2) parts.push('昨天')
  if (props.estimatedBefore && d < props.estimatedBefore) parts.push('估算')
  return parts.join(' · ')
})
const last30 = computed(() => props.days.slice(-30))
const sum30 = computed(() => last30.value.reduce((s, d) => s + d.plays, 0))
const activeDays = computed(() => last30.value.filter(d => d.plays > 0).length)

// ---- 拖动：跟手 + 两端橡皮筋 + 经过数据点时轻微磁吸；松手按速度惯性，吸附到最近的一天 ----
let dragging = false
let moved = false
let startX = 0
let startOff = 0
/** 只跟第一根手指：第二根手指的事件不再改起点，不会跳 */
let pointerId = -1
let samples: Array<{ x: number, t: number }> = []
const onDown = (e: PointerEvent) => {
  if (e.button != 0 || !box.value || dragging) return
  try { box.value.setPointerCapture(e.pointerId) } catch {}
  sp.stop()
  dragging = true
  moved = false
  pointerId = e.pointerId
  startX = e.clientX
  startOff = offset.value
  samples = [{ x: e.clientX, t: performance.now() }]
}
const onMove = (e: PointerEvent) => {
  if (!dragging || e.pointerId != pointerId) return
  const dx = e.clientX - startX
  if (Math.abs(dx) > 3) moved = true
  let raw = startOff + dx
  const max = offsetFor(0)
  const min = offsetFor(n.value - 1)
  if (raw > max) raw = max + rubberBand(raw - max, width.value)
  else if (raw < min) raw = min - rubberBand(min - raw, width.value)
  else {
    const near = offsetFor(idxAt(raw))
    const dist = near - raw
    if (Math.abs(dist) < STEP * 0.32) raw += dist * 0.45
  }
  offset.value = raw
  sel.value = idxAt(raw)
  samples.push({ x: e.clientX, t: performance.now() })
  if (samples.length > 6) samples.shift()
}
const clampIdx = (i: number) => Math.max(0, Math.min(n.value - 1, i))
/**
 * 滑到第 i 天。不在这里直接改 sel：弹簧第一帧还没走远，回调会按当前位置把 sel 改回去（远处点一下会先闪一下目标再跳回起点）；
 * sel 由弹簧回调按经过的日子更新，停稳时正好落在 i
 */
const snapTo = (i: number, velocity?: number) => {
  targetIdx = i
  if (reducedMotion()) {
    sp.set(offsetFor(i))
    sel.value = i
    return
  }
  sp.x = offset.value
  // 弹簧还在走（连按方向键 / 连续滚轮）就带着当前速度接着走，不清零
  if (velocity !== undefined) sp.v = velocity
  else if (!sp.moving) sp.v = 0
  sp.to(offsetFor(i), { stiffness: 260, damping: 26 }, () => { sel.value = targetIdx })
}
const endDrag = () => {
  dragging = false
  pointerId = -1
}
const onUp = (e: PointerEvent) => {
  if (!dragging || e.pointerId != pointerId) return
  endDrag()
  if (!moved && box.value) {
    // 点一下：跳到点中的那一天
    const r = box.value.getBoundingClientRect()
    return snapTo(clampIdx(Math.round((e.clientX - r.left - offset.value) / STEP)))
  }
  const a = samples[0]
  const b = samples[samples.length - 1]
  // 拖到一半停住、隔了一会儿才松手：不按之前的速度甩出去
  const v = a && b && b.t > a.t && performance.now() - b.t < 100 ? (b.x - a.x) / (b.t - a.t) * 1000 : 0
  snapTo(idxAt(offset.value + v * 0.22), v)
}
/** 浏览器接管了手势（手机上竖着划去滚页面）：只停下拖动，回到当前那一天，不当成「点了一下」 */
const onCancel = (e: PointerEvent) => {
  if (!dragging || e.pointerId != pointerId) return
  endDrag()
  snapTo(moved ? idxAt(offset.value) : targetIdx, 0)
}
let wheelAcc = 0
const onWheel = (e: WheelEvent) => {
  const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.shiftKey ? e.deltaY : 0
  if (!d) return
  e.preventDefault()
  wheelAcc += d
  if (Math.abs(wheelAcc) < 40) return
  const step = wheelAcc > 0 ? 1 : -1
  wheelAcc = 0
  snapTo(clampIdx(targetIdx + step))
}
const onKey = (e: KeyboardEvent) => {
  // 带 Ctrl / Alt / Meta 的是全局快捷键（切歌、后退），不归图表
  if (e.ctrlKey || e.altKey || e.metaKey) return
  if (e.key == 'ArrowLeft' || e.key == 'ArrowRight') {
    e.preventDefault()
    snapTo(clampIdx(targetIdx + (e.key == 'ArrowLeft' ? -1 : 1)))
  }
}
const jumpTo = (i: number) => {
  targetIdx = i
  sel.value = i
  sp.set(offsetFor(i))
}

let ro: ResizeObserver | null = null
onMounted(() => {
  if (box.value) {
    width.value = box.value.clientWidth || width.value
    ro = new ResizeObserver(() => {
      // 窗口最小化 / 页面被藏起来时宽度是 0，不要按 0 重新排；拖动中也不打断
      if (!box.value || !box.value.clientWidth || dragging) return
      width.value = box.value.clientWidth
      jumpTo(targetIdx)
    })
    ro.observe(box.value)
  }
  jumpTo(targetIdx)
})
// 页面被 KeepAlive 收起时直接停到目标那天，切回来不会接着播半截动画
onDeactivated(() => {
  endDrag()
  jumpTo(targetIdx)
})
onActivated(() => {
  if (box.value?.clientWidth && box.value.clientWidth != width.value) {
    width.value = box.value.clientWidth
    jumpTo(targetIdx)
  }
})
onBeforeUnmount(() => {
  ro?.disconnect()
  sp.stop()
})
watch(() => props.days.map(d => d.date + d.plays).join(), () => jumpTo(Math.max(0, n.value - 1)))
</script>

<template>
  <div class="trend">
    <div class="head">
      <div class="cur">
        <div class="big"><Odometer :value="cur.plays" /><small>首</small></div>
        <div class="date">{{ curLabel }}</div>
      </div>
      <div class="sum">
        <span class="dim">近 30 天</span>
        <b><Odometer :value="sum30" /></b>
        <span class="dim">首 · 听歌 {{ activeDays }} 天</span>
      </div>
    </div>
    <div
      ref="box" class="chart" tabindex="0" title="左右拖动查看每天听了多少首"
      @pointerdown="onDown" @pointermove="onMove" @pointerup="onUp" @pointercancel="onCancel" @wheel="onWheel" @keydown="onKey"
    >
      <div class="cursor" :style="{ left: cursorX + 'px' }" />
      <svg class="plot" :width="Math.max(1, (n - 1) * STEP)" :height="H" :style="{ transform: `translateX(${offset}px)` }">
        <defs>
          <!-- 渐变按画布坐标算（userSpaceOnUse）：默认按图形外框算，几天播放数一样时线是水平的、外框高度为 0，整段线就画不出来 -->
          <linearGradient :id="gid" gradientUnits="userSpaceOnUse" x1="0" :y1="PAD_T" x2="0" :y2="base">
            <stop offset="0%" stop-color="var(--accent)" stop-opacity="0.32" />
            <stop offset="100%" stop-color="var(--accent)" stop-opacity="0" />
          </linearGradient>
          <linearGradient :id="gid + '-l'" gradientUnits="userSpaceOnUse" x1="0" y1="0" :x2="Math.max(1, (n - 1) * STEP)" y2="0">
            <stop offset="0%" stop-color="#12dcd8" />
            <stop offset="55%" stop-color="#2a62ff" />
            <stop offset="100%" stop-color="#8a46fb" />
          </linearGradient>
        </defs>
        <line class="axis" x1="0" :y1="base" :x2="Math.max(1, (n - 1) * STEP)" :y2="base" />
        <path :d="areaPath" :fill="`url(#${gid})`" />
        <path v-if="estPath" :d="estPath" class="line est" />
        <path :d="realPath" class="line" :stroke="`url(#${gid}-l)`" />
        <circle v-for="(p, i) in pts" :key="i" class="pt" :class="{ on: i == sel, zero: !days[i].plays }" :cx="p.x" :cy="p.y" r="3.2" />
        <text v-for="l in labels" :key="'l' + l.i" class="lb" :x="l.i * STEP" :y="H - 6">{{ l.text }}</text>
      </svg>
    </div>
    <div v-if="estPath" class="note dim">虚线部分是按以前的播放记录估算的，从 {{ estimatedBefore }} 起按天准确记录</div>
  </div>
</template>

<style scoped>
.trend { border-radius: 18px; background: var(--card); border: 1px solid var(--border); padding: 16px 18px 10px; margin-bottom: 18px; }
.head { display: flex; align-items: flex-end; justify-content: space-between; gap: 16px; }
.big { display: flex; align-items: baseline; gap: 6px; font-size: 34px; font-weight: 800; letter-spacing: .5px; }
.big small { font-size: 14px; font-weight: 600; color: var(--text2); }
.date { font-size: 12.5px; color: var(--text2); margin-top: 4px; }
.sum { display: flex; align-items: baseline; gap: 6px; font-size: 12.5px; }
.sum b { font-size: 18px; }
.chart { position: relative; height: 150px; margin: 6px -18px 0; overflow: hidden; cursor: grab; touch-action: pan-y; outline: none;
  mask-image: linear-gradient(90deg, transparent, #000 8%, #000 92%, transparent); }
.chart:active { cursor: grabbing; }
/* 不用 color-mix()：安卓 WebView 109 不认识它，整条边框会被丢掉、游标线消失 */
.cursor { position: absolute; top: 10px; bottom: 26px; width: 0; border-left: 1.5px dashed var(--accent); opacity: .55; pointer-events: none; }
.plot { position: absolute; left: 0; top: 0; overflow: visible; will-change: transform; }
.axis { stroke: var(--border); stroke-width: 1; }
.line { fill: none; stroke-width: 2.6; stroke-linecap: round; stroke-linejoin: round; }
.line.est { stroke: var(--text3); stroke-dasharray: 4 5; stroke-width: 2; }
.pt { fill: var(--panel-strong); stroke: var(--accent); stroke-width: 1.6; transform-box: fill-box; transform-origin: center; transition: transform .45s cubic-bezier(.34, 1.56, .64, 1), fill .2s; }
.pt.zero { stroke: var(--text3); }
.pt.on { fill: var(--accent); transform: scale(1.9); }
.lb { font-size: 10.5px; fill: var(--text3); text-anchor: middle; }
.note { font-size: 11px; padding: 2px 0 4px; }
:root.mobile .trend { border-radius: 16px; padding: 14px 14px 8px; }
:root.mobile .chart { margin: 6px -14px 0; }
:root.mobile .head { flex-direction: column; align-items: flex-start; gap: 6px; }
@media (prefers-reduced-motion: reduce) {
  .pt { transition: none; }
}
</style>
