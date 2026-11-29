<script setup lang="ts">
// 手机版播放页：整页玻璃（和电脑版一样的封面光 + 玻璃层），封面 ⇄ 歌词点一下切换，下滑收起
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { formatTime, qualityName, QUALITYS, sourceName, thumb } from '../api'
import { isLoved, toggleLove } from '../lists'
import { dislikeCurrent, getTime, modeNames, next, player, playModes, prev, seek, setMode, setQuality, startRadio, switchRadioMode, toggle, toggleDesktopLyric } from '../player'
import { REC_MODES, settings, type RecMode } from '../settings'
import { sleepLeft, sleepState } from '../sleep'
import { download } from '../songMenu'
import { sync } from '../sync'
import { go, openMenu, openSheet, pickListFor } from '../ui'
import Cover from './Cover.vue'
import Icon from './Icon.vue'
import KaraokeLine from './KaraokeLine.vue'
import Slider from './Slider.vue'

const WHITE = ['#ffffff', '#ffffff']
const view = ref<'cover' | 'lyric'>('cover')
const seeking = ref<number | null>(null)
const shownTime = computed(() => seeking.value ?? player.time)
const cur = computed(() => player.lyric[player.lyricIndex])
const nextLine = computed(() => player.lyric[player.lyricIndex + 1])

// 每秒刷新一次「定时关闭」剩余时间
const now = ref(Date.now())
const clock = setInterval(() => { if (sleepState.until && player.showNowPlaying) now.value = Date.now() }, 1000)
onBeforeUnmount(() => clearInterval(clock))

// ---- 歌词滚动 ----
const lyricEl = ref<HTMLElement | null>(null)
let userScrollAt = 0
const scrollToCurrent = (smooth = true) => {
  const box = lyricEl.value
  if (!box || Date.now() - userScrollAt < 3000) return
  const line = box.querySelector<HTMLElement>('.line.on') ?? box.querySelector<HTMLElement>('.line')
  if (!line) return
  box.scrollTo({ top: line.offsetTop - box.clientHeight * 0.4 + line.clientHeight / 2, behavior: smooth ? 'smooth' : 'auto' })
}
watch(() => player.lyricIndex, () => void nextTick(() => scrollToCurrent()))
watch(() => [view.value, player.showNowPlaying, player.lyric], () => {
  userScrollAt = 0
  void nextTick(() => scrollToCurrent(false))
})
const lineStyle = (i: number) => {
  const d = Math.abs(i - player.lyricIndex)
  if (!d || player.lyricIndex < 0 || Date.now() - userScrollAt < 3000) return {}
  return { opacity: String(Math.max(0.3, 0.7 - d * 0.1)) }
}

// ---- 下滑收起 ----
const dragY = ref(0)
let y0 = 0
let x0 = 0
let dragging = false
let locked = false
const onTouchStart = (e: TouchEvent, fromHeader = false) => {
  const t = e.touches[0]
  if (!t) return
  y0 = t.clientY
  x0 = t.clientX
  // 歌词视图下如果列表还能向上滚，不劫持下滑手势
  dragging = fromHeader || view.value != 'lyric' || (lyricEl.value?.scrollTop ?? 0) <= 0
  locked = false
  dragY.value = 0
}
const onTouchMove = (e: TouchEvent) => {
  if (!dragging) return
  const t = e.touches[0]
  if (!t) return
  const dy = t.clientY - y0
  const dx = Math.abs(t.clientX - x0)
  if (!locked) {
    if (view.value == 'lyric' && (lyricEl.value?.scrollTop ?? 0) > 0) {
      dragging = false
      dragY.value = 0
      return
    }
    if ((dx > 8 && dx >= Math.abs(dy)) || dy < -8) {
      dragging = false
      dragY.value = 0
      return
    }
    if (dy > 8 && dy > dx) locked = true
  }
  if (locked) dragY.value = dy > 0 ? dy : 0
}
const onTouchEnd = () => {
  const shouldClose = dragging && locked && dragY.value > 120
  dragging = false
  locked = false
  dragY.value = 0
  if (shouldClose) player.showNowPlaying = false
}
const onTouchCancel = () => {
  dragging = false
  locked = false
  dragY.value = 0
}
watch(() => player.showNowPlaying, v => { if (!v) onTouchCancel() })

const bgStyle = computed(() => {
  if (!player.cover) return {}
  const u = thumb(player.cover, 300).replace(/["\\\r\n]/g, encodeURIComponent)
  return { backgroundImage: `url("${u}")` }
})

const MODE_SHORT: Record<string, string> = { order: '顺序', loop: '循环', shuffle: '随机', single: '单曲' }
const COMFORT_REASONS = new Set(['我喜欢', '曲库重温', '好久没听的爱歌'])
const activeRadioMode = computed<RecMode>(() => player.radioMode ?? settings.recMode ?? 'recommend')
const activeModeMeta = computed(() => REC_MODES.find(m => m.id == activeRadioMode.value) ?? REC_MODES[1])
const canDislike = computed(() => {
  const s = player.song
  if (!s || s._comfort || s._revisit) return false
  if (player.radio && player.radioMode === 'comfort') return false
  if (s._reason && COMFORT_REASONS.has(s._reason)) return false
  return (player.radio && player.radioMode !== 'comfort') || !!s._rec || !!s._reason || player.source?.type == 'daily'
})

const openRadioModeMenu = (e: MouseEvent) => openMenu(e, REC_MODES.map(m => ({
  label: `${m.label} · ${m.desc}`,
  icon: activeRadioMode.value == m.id ? 'check' : (m.id == 'comfort' ? 'heart' : m.id == 'explore' ? 'discover' : 'sparkle'),
  action: () => { if (activeRadioMode.value != m.id) void switchRadioMode(m.id) },
})))

const openMode = (e: MouseEvent) => {
  const autoMode = settings.autoContinueMode ?? (settings.autoContinue ? 'recommend' : 'off')
  const autoSuffix = autoMode == 'off' ? '' : `（播完${REC_MODES.find(x => x.id == autoMode)?.short ?? '推荐'}续播）`
  openMenu(e, playModes.map(m => ({
    label: modeNames[m] + (m == 'order' ? autoSuffix : ''),
    icon: settings.playMode == m ? 'check' : m,
    action: () => setMode(m),
  })))
}

const locate = () => {
  const route = player.source?.route
  player.showNowPlaying = false
  if (route) go(route.name, { ...route.params, _locate: Date.now() })
  else player.showQueue = true
}
const searchSinger = () => {
  if (!player.song) return
  player.showNowPlaying = false
  go('search', { text: player.song.singer.split(/、|&/)[0] })
}
const more = (e: MouseEvent) => {
  const song = player.song
  if (!song) return
  const mainSinger = song.singer.split(/、|&|\/|,/)[0]?.trim()
  const showDislike = !song._comfort && !song._revisit && !(player.radio && player.radioMode === 'comfort') && (canDislike.value || player.radio || !!song._rec || !!song._reason || player.source?.type == 'daily')
  openMenu(e, [
    { label: '添加到歌单', icon: 'plus', action: () => pickListFor([song]) },
    { label: '下载', icon: 'download', action: () => void download([song]) },
    { label: '相似歌曲电台', icon: 'radio', action: () => void startRadio(song) },
    { label: '回到所在列表', icon: 'locate', action: locate },
    { label: `搜索歌手：${song.singer}`, icon: 'search', action: searchSinger },
    ...(showDislike ? [
      { label: '不喜欢这首歌', icon: 'ban', action: () => void dislikeCurrent(false) },
      { label: mainSinger ? `不再推荐「${mainSinger}」` : '不再推荐这位歌手', icon: 'ban', action: () => void dislikeCurrent(true) },
    ] : []),
    { divider: true },
    ...QUALITYS.slice().reverse().map(q => ({ label: `音质：${q.name}  ${q.desc}`, icon: settings.quality == q.id ? 'check' : undefined, action: () => setQuality(q.id) })),
  ])
}
const onlineOthers = computed(() => sync.devices.filter(d => d.online && d.id != sync.deviceId).length)
</script>

<template>
  <Transition name="up">
    <div v-if="player.showNowPlaying && player.song" class="mnp" :style="dragY ? { transform: `translateY(${dragY}px)`, transition: 'none' } : {}">
      <div class="bg" :style="bgStyle" />
      <div class="scrim" />
      <div class="orb a" /><div class="orb b" />
      <div class="sheet" />

      <header @touchstart.passive="onTouchStart($event, true)" @touchmove.passive="onTouchMove" @touchend="onTouchEnd" @touchcancel="onTouchCancel">
        <button class="icon-btn" @click="player.showNowPlaying = false"><Icon name="down" :size="26" /></button>
        <div class="head-mid">
          <button v-if="player.radio" class="radio-pill" @click="openRadioModeMenu">
            <Icon name="radio" :size="14" />
            <span>随心听 · {{ activeModeMeta.short }}</span>
            <Icon name="down" :size="13" />
          </button>
          <button v-else class="from ellipsis" @click="locate">{{ player.source ? '来自 · ' + player.source.name : '正在播放' }}</button>
        </div>
        <button class="icon-btn" @click="more"><Icon name="more" :size="22" /></button>
      </header>

      <div class="stage" @touchstart.passive="onTouchStart($event, false)" @touchmove.passive="onTouchMove" @touchend="onTouchEnd" @touchcancel="onTouchCancel">
        <div v-if="view == 'cover'" class="cover-view" @click="view = 'lyric'">
          <Cover class="big" :class="{ playing: player.playing }" :src="player.cover" :text="player.song.name" :size="320" :radius="26" :px="500" />
          <div class="mini-lyric">
            <div class="l1"><KaraokeLine v-if="cur" :text="cur.text" :words="cur.words" :start="cur.time" :dur="cur.dur" :active="player.showNowPlaying" :get-time="getTime" :stops="WHITE" /><span v-else class="dim">{{ player.lyricState == 'loading' ? '歌词加载中…' : player.lyric.length ? '' : '暂无歌词' }}</span></div>
            <div class="l2 ellipsis">{{ settings.showTranslation && cur?.trans ? cur.trans : nextLine?.text ?? '' }}</div>
          </div>
        </div>
        <div v-else ref="lyricEl" class="lyric" @click.self="view = 'cover'" @scroll.passive="userScrollAt = Date.now()">
          <template v-if="player.lyric.length">
            <div class="pad" @click="view = 'cover'" />
            <div v-for="(line, i) in player.lyric" :key="i" class="line" :class="{ on: i == player.lyricIndex }" :style="lineStyle(i)" @click="userScrollAt = 0; seek(line.time)">
              <KaraokeLine :text="line.text" :words="line.words" :start="line.time" :dur="line.dur" :active="i == player.lyricIndex" :get-time="getTime" :stops="WHITE" />
              <div v-if="line.trans && settings.showTranslation" class="trans">{{ line.trans }}</div>
            </div>
            <div class="pad" @click="view = 'cover'" />
          </template>
          <div v-else class="no-lyric" @click="view = 'cover'">{{ player.lyricState == 'loading' ? '歌词加载中…' : '暂无歌词，请欣赏' }}</div>
        </div>
      </div>

      <div class="info">
        <div class="t">
          <div class="name ellipsis">{{ player.song.name }}</div>
          <button class="singer ellipsis" @click="searchSinger">{{ player.song.singer }}</button>
          <div v-if="player.song._reason" class="reason ellipsis">{{ player.song._reason }}</div>
        </div>
        <div class="info-acts">
          <button v-if="canDislike" class="icon-btn dislike" title="不喜欢这首" aria-label="不喜欢这首" @click="dislikeCurrent(false)"><Icon name="ban" :size="23" /></button>
          <button class="icon-btn love" :class="{ on: isLoved(player.song) }" aria-label="喜欢" @click="toggleLove(player.song)"><Icon :name="isLoved(player.song) ? 'heart-fill' : 'heart'" :size="26" /></button>
        </div>
      </div>

      <div class="progress">
        <Slider class="bar" :value="player.time" :max="player.duration" @input="seeking = $event" @change="seek($event); seeking = null" />
        <div class="times">
          <span>{{ formatTime(shownTime) }}</span>
          <span class="q">{{ player.info ? `${qualityName(player.info.quality)} · ${sourceName((player.info.song ?? player.song).source)}` : '' }}</span>
          <span>{{ formatTime(player.duration) }}</span>
        </div>
      </div>

      <div class="controls">
        <button class="icon-btn side" @click="openMode"><Icon :name="settings.playMode" :size="22" /><small>{{ MODE_SHORT[settings.playMode] }}</small></button>
        <button class="icon-btn" @click="prev"><Icon name="prev" :size="32" /></button>
        <button class="play" @click="toggle">
          <span v-if="player.loading" class="spinner light" />
          <Icon v-else :name="player.playing ? 'pause' : 'play'" :size="32" />
        </button>
        <button class="icon-btn" @click="next()"><Icon name="next" :size="32" /></button>
        <button class="icon-btn side" @click="player.showQueue = true"><Icon name="queue" :size="22" /><small>队列</small></button>
      </div>

      <div class="tools">
        <button :class="{ on: player.lyricWindow }" @click="toggleDesktopLyric"><span class="ci">词</span><small>悬浮歌词</small></button>
        <button :class="{ on: !!sleepState.until || sleepState.waitingSong }" @click="openSheet('sleep')"><Icon name="timer" :size="21" /><small>{{ sleepLeft(now) || '定时关闭' }}</small></button>
        <button :class="{ on: onlineOthers > 0 }" @click="openSheet('devices')"><Icon name="cast" :size="21" /><small>{{ onlineOthers ? `${onlineOthers} 台设备` : '设备' }}</small></button>
        <button @click="download([player.song!])"><Icon name="download" :size="21" /><small>下载</small></button>
      </div>
    </div>
  </Transition>
</template>

<style scoped>
.mnp {
  position: fixed; inset: 0; z-index: 60; overflow: hidden; display: flex; flex-direction: column;
  padding: var(--safe-top, 0px) var(--inset-right, 0px) calc(var(--safe-bottom, 0px) + 10px) var(--inset-left, 0px);
  --text: #fff; --text2: rgba(255, 255, 255, 0.76); --text3: rgba(255, 255, 255, 0.52);
  --hover: rgba(255, 255, 255, 0.1); --card: rgba(255, 255, 255, 0.13); --border: rgba(255, 255, 255, 0.22);
  color: var(--text); background: linear-gradient(160deg, #1b2b4d, #3b2558);
  transition: transform .3s cubic-bezier(.2, .8, .2, 1);
}
.bg { position: absolute; inset: -80px; background-size: cover; background-position: center; filter: blur(58px) saturate(1.9) brightness(0.88); transform: scale(1.25); transition: background-image .6s; }
.scrim { position: absolute; inset: 0; background: linear-gradient(180deg, rgba(8, 10, 24, 0.12), rgba(8, 10, 24, 0.38)); }
.orb { position: absolute; width: 90vw; height: 90vw; border-radius: 50%; opacity: .3; mix-blend-mode: screen; pointer-events: none; }
.orb.a { left: -30vw; top: -20vw; background: radial-gradient(circle, #46d6f0 0%, rgba(70, 214, 240, 0.45) 30%, transparent 68%); animation: drift-a 26s ease-in-out infinite alternate; }
.orb.b { right: -30vw; bottom: 10vh; background: radial-gradient(circle, #9a5cff 0%, rgba(154, 92, 255, 0.45) 30%, transparent 68%); animation: drift-b 32s ease-in-out infinite alternate; }
@keyframes drift-a { to { transform: translate(20vw, 16vw) scale(1.15); } }
@keyframes drift-b { to { transform: translate(-16vw, -12vw) scale(0.9); } }
.sheet {
  position: absolute; inset: 0; pointer-events: none;
  background:
    linear-gradient(180deg, rgba(255, 255, 255, 0.16) 0, rgba(255, 255, 255, 0.04) 22%, transparent 45%),
    linear-gradient(118deg, transparent 30%, rgba(255, 255, 255, 0.09) 42%, rgba(255, 255, 255, 0.02) 52%, transparent 62%);
}
header, .stage, .info, .progress, .controls, .tools { position: relative; }
header { height: 52px; flex: none; display: flex; align-items: center; gap: 8px; padding: 0 10px; }
header .icon-btn { width: 44px; height: 44px; color: var(--text); }
.head-mid { flex: 1; min-width: 0; display: flex; justify-content: center; }
.from { max-width: 100%; text-align: center; font-size: 13px; color: var(--text2); }
.radio-pill {
  display: inline-flex; align-items: center; gap: 5px; height: 30px; padding: 0 12px; border-radius: 15px;
  font-size: 12.5px; font-weight: 700; color: #fff; white-space: nowrap;
  background: rgba(255, 255, 255, 0.16); border: 1px solid rgba(255, 255, 255, 0.28);
}
.radio-pill:active { background: rgba(255, 255, 255, 0.26); }
.stage { flex: 1; min-height: 0; display: flex; flex-direction: column; }
.cover-view { flex: 1; min-height: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 24px; padding: 0 28px; }
.big { width: min(78vw, 46vh) !important; height: min(78vw, 46vh) !important; box-shadow: 0 26px 70px rgba(0, 0, 0, 0.45), 0 0 0 1px rgba(255, 255, 255, 0.14); transform: scale(0.94); transition: transform .5s ease; }
.big.playing { transform: scale(1); }
.mini-lyric { width: 100%; text-align: center; min-height: 58px; }
.l1 { font-size: 19px; font-weight: 700; line-height: 1.5; --dim: rgba(255, 255, 255, 0.42); }
.l2 { font-size: 14px; color: var(--text2); margin-top: 4px; }
.lyric { flex: 1; min-height: 0; overflow-y: auto; padding: 0 24px; mask-image: linear-gradient(180deg, transparent 0, #000 12%, #000 84%, transparent 100%); scrollbar-width: none; }
.lyric::-webkit-scrollbar { display: none; }
.pad { height: 40%; }
.line { --dim: var(--text); padding: 10px 6px; font-size: 21px; font-weight: 700; line-height: 1.5; opacity: .5; transform: scale(0.94); transform-origin: left center; transition: transform .45s cubic-bezier(.2, .9, .25, 1.1), opacity .4s; }
.line.on { --dim: rgba(255, 255, 255, 0.4); opacity: 1; transform: scale(1); }
.trans { font-size: 0.65em; font-weight: 500; color: var(--text2); margin-top: 3px; }
.no-lyric { height: 100%; display: flex; align-items: center; justify-content: center; color: var(--text3); font-size: 16px; }
.info { display: flex; align-items: center; gap: 12px; padding: 4px 26px 0; flex: none; }
.info .t { flex: 1; min-width: 0; display: flex; flex-direction: column; align-items: flex-start; }
.name { font-size: 22px; font-weight: 700; max-width: 100%; text-shadow: 0 2px 14px rgba(0, 0, 0, 0.25); }
.singer { font-size: 15px; color: var(--text2); max-width: 100%; margin-top: 2px; text-align: left; }
.reason { font-size: 11.5px; color: rgba(255, 255, 255, 0.72); max-width: 100%; margin-top: 3px; padding: 1px 8px; border-radius: 9px; background: rgba(255, 255, 255, 0.12); }
.info-acts { display: flex; align-items: center; gap: 2px; flex: none; }
.dislike { width: 44px; height: 44px; color: var(--text2); }
.dislike:active { color: #ff7a88; }
.love { width: 46px; height: 46px; color: var(--text); }
.love.on { color: #ff5d7a; }
.progress { padding: 14px 26px 0; flex: none; }
.bar :deep(.track) { background: rgba(255, 255, 255, 0.24); }
.times { display: flex; justify-content: space-between; margin-top: 6px; font-size: 11.5px; color: var(--text3); font-variant-numeric: tabular-nums; }
.times .q { color: var(--text2); }
.controls { display: flex; align-items: center; justify-content: space-between; padding: 14px 22px 4px; flex: none; }
.controls .icon-btn { width: 54px; height: 54px; color: var(--text); border-radius: 50%; }
.controls .side { flex-direction: column; gap: 1px; color: var(--text2); }
.controls .side small { font-size: 10px; }
.play { width: 74px; height: 74px; border-radius: 50%; display: flex; align-items: center; justify-content: center; color: #1b2340; background: #fff; box-shadow: 0 10px 30px rgba(0, 0, 0, 0.3); transition: transform .12s; }
.play:active { transform: scale(0.94); }
.spinner.light { width: 26px; height: 26px; border-color: rgba(30, 40, 80, 0.25); border-top-color: #1b2340; }
.tools { display: flex; justify-content: space-around; padding: 14px 18px 0; flex: none; }
.tools button { display: flex; flex-direction: column; align-items: center; gap: 4px; min-width: 64px; color: var(--text2); }
.tools button.on { color: #fff; }
.tools button.on .ci, .tools button.on :deep(svg) { filter: drop-shadow(0 0 6px rgba(120, 200, 255, 0.9)); }
.tools small { font-size: 11px; }
.ci { font-size: 19px; font-weight: 800; line-height: 21px; }
.up-enter-active, .up-leave-active { transition: transform .32s cubic-bezier(.2, .8, .2, 1); }
.up-enter-from, .up-leave-to { transform: translateY(100%); }
html.win-hidden .orb, html.win-hidden .big { animation-play-state: paused !important; }

@media (max-height: 600px) {
  .mnp { overflow-y: auto; }
  .cover-view { gap: 12px; }
  .big { width: min(60vw, 34vh) !important; height: min(60vw, 34vh) !important; }
  .mini-lyric { min-height: 44px; }
  .l1 { font-size: 17px; }
  .controls { padding: 8px 20px 2px; }
  .play { width: 62px; height: 62px; }
  .tools { padding: 8px 14px 0; }
}
@media (orientation: landscape) and (max-height: 560px) {
  .mnp {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    grid-template-rows: auto auto auto auto 1fr;
    align-content: center;
    overflow-y: auto;
  }
  header { grid-column: 1 / -1; grid-row: 1; height: 44px; }
  .stage { grid-column: 1; grid-row: 2 / 6; min-height: 0; overflow: hidden; }
  .cover-view { padding: 0 16px; gap: 10px; }
  .big { width: min(34vw, 48vh) !important; height: min(34vw, 48vh) !important; }
  .info { grid-column: 2; grid-row: 2; padding: 4px 20px 0 8px; }
  .name { font-size: 19px; }
  .progress { grid-column: 2; grid-row: 3; padding: 8px 20px 0 8px; }
  .controls { grid-column: 2; grid-row: 4; padding: 8px 16px 2px 4px; }
  .controls .icon-btn { width: 44px; height: 44px; }
  .play { width: 58px; height: 58px; }
  .tools { grid-column: 2; grid-row: 5; padding: 6px 12px 0 4px; align-items: flex-start; }
}
</style>
