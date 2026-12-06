<script setup lang="ts">
// 播放队列抽屉：打开时自动滚动到正在播放的歌曲
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { type Song } from '../api'
import { isLoved } from '../lists'
import { clearQueue, COMFORT_REASONS, dislikeQueueIndex, player, playQueueIndex, removeFromQueue, switchRadioMode } from '../player'
import { REC_MODES, settings, type RecMode } from '../settings'
import { openSongMenu } from '../songMenu'
import { go, pickListFor } from '../ui'
import Icon from './Icon.vue'
import Odometer from './Odometer.vue'

const ROW_H = 50
const scroller = ref<HTMLElement | null>(null)
const scrollTop = ref(0)
const viewH = ref(600)

const range = computed(() => {
  const start = Math.max(0, Math.floor(scrollTop.value / ROW_H) - 5)
  const end = Math.min(player.queue.length, Math.ceil((scrollTop.value + viewH.value) / ROW_H) + 5)
  return { start, end }
})
const visible = computed(() => player.queue.slice(range.value.start, range.value.end).map((song, i) => ({ song, index: range.value.start + i })))

const locate = (smooth = false) => {
  const el = scroller.value
  if (!el) return
  viewH.value = el.clientHeight || 600
  if (player.index < 0) {
    scrollTop.value = el.scrollTop
    return
  }
  const top = Math.max(0, player.index * ROW_H - el.clientHeight / 2 + ROW_H / 2)
  el.scrollTo({ top, behavior: smooth ? 'smooth' : 'auto' })
  if (!smooth) scrollTop.value = el.scrollTop
}
let ro: ResizeObserver | null = null
watch(scroller, el => {
  ro?.disconnect()
  ro = null
  if (!el) return
  viewH.value = el.clientHeight || 600
  scrollTop.value = el.scrollTop
  ro = new ResizeObserver(() => {
    if (!scroller.value) return
    viewH.value = scroller.value.clientHeight || 600
    scrollTop.value = scroller.value.scrollTop
  })
  ro.observe(el)
})
onBeforeUnmount(() => ro?.disconnect())
// 打开时这一屏的行交错弹入；播完就摘掉，之后滚动 / 增删不再重播
const entering = ref(false)
let enterTimer: ReturnType<typeof setTimeout> | undefined
/** 定位到正在播放之后的位置：用户从这里滚开，就结束入场（不然新滚进来的行要空白等延迟） */
let enterScroll = 0
const stopEnter = () => {
  clearTimeout(enterTimer)
  entering.value = false
}
watch(() => player.showQueue, show => {
  stopEnter()
  if (!show) return
  scrollTop.value = 0
  void nextTick(() => {
    locate()
    enterScroll = scroller.value?.scrollTop ?? 0
    entering.value = true
    enterTimer = setTimeout(stopEnter, 24 * 32 + 900)
  })
})
const onScroll = () => {
  if (!scroller.value) return
  scrollTop.value = scroller.value.scrollTop
  if (entering.value && Math.abs(scrollTop.value - enterScroll) > ROW_H / 2) stopEnter()
}
onBeforeUnmount(() => clearTimeout(enterTimer))

const gotoSource = () => {
  const route = player.source?.route
  if (!route) return
  player.showQueue = false
  player.showNowPlaying = false
  go(route.name, { ...route.params, _locate: Date.now() })
}

const activeRadioMode = computed<RecMode>(() => player.radioMode ?? settings.recMode ?? 'recommend')
const activeModeMeta = computed(() => REC_MODES.find(m => m.id == activeRadioMode.value) ?? REC_MODES[1])
const extendingText = computed(() => {
  if (activeRadioMode.value == 'comfort') return '正在从曲库补充爱歌…'
  if (activeRadioMode.value == 'explore') return '正在探索更多新风格…'
  return '正在补充推荐歌曲…'
})
const tailHint = computed(() => {
  if (activeRadioMode.value == 'comfort') return '舒适模式：快播完时自动从喜欢和歌单补充'
  if (activeRadioMode.value == 'explore') return '探索模式：快播完时自动探索更多新风格'
  return '推荐模式：快播完时自动补充贴合口味的新歌'
})

const canDislikeRow = (song: Song) => {
  if (song._comfort || song._revisit) return false
  if (player.radio && player.radioMode === 'comfort') return false
  if (song._reason && COMFORT_REASONS.has(song._reason)) return false
  return !!song._rec || !!song._reason || (player.radio && player.radioMode !== 'comfort') || player.source?.type == 'daily' || !isLoved(song)
}
</script>

<template>
  <Transition name="fade">
    <div v-if="player.showQueue" class="mask" @click="player.showQueue = false" />
  </Transition>
  <Transition name="slide">
    <aside v-if="player.showQueue" class="queue">
      <header>
        <div>
          <div class="title">播放队列 <small><Odometer :value="player.queue.length" /> 首</small></div>
          <button v-if="player.source" class="from ellipsis" :disabled="!player.source.route" @click="gotoSource">
            {{ player.radio ? '随心听' : '来自' }}：{{ player.source.name }}
          </button>
        </div>
        <span class="spacer" />
        <button class="icon-btn" title="定位到正在播放" :disabled="player.index < 0" @click="locate(true)"><Icon name="locate" /></button>
        <button class="icon-btn" title="全部添加到歌单" :disabled="!player.queue.length" @click="pickListFor(player.queue)"><Icon name="plus" /></button>
        <button class="icon-btn" title="清空队列" :disabled="!player.queue.length" @click="clearQueue"><Icon name="trash" /></button>
      </header>
      <div v-if="player.radio" class="radio-bar">
        <div class="rb-head">
          <span class="rb-label"><Icon name="radio" :size="14" />{{ activeModeMeta.label }}</span>
          <div class="rb-pills">
            <button
              v-for="m in REC_MODES" :key="m.id"
              :class="{ on: activeRadioMode == m.id }"
              :title="m.desc"
              @click="activeRadioMode != m.id && switchRadioMode(m.id)"
            >{{ m.short }}</button>
          </div>
        </div>
        <div class="rb-desc ellipsis">{{ activeModeMeta.desc }}</div>
      </div>
      <div ref="scroller" class="scroll" @scroll.passive="onScroll">
        <div :style="{ height: player.queue.length * ROW_H + 'px', position: 'relative' }">
          <div class="rows" :class="{ 'stagger-in': entering }" :style="{ transform: `translateY(${range.start * ROW_H}px)` }">
            <div
              v-for="row in visible" :key="`${row.song.id}-${row.index}`" class="q-row" :class="{ current: row.index == player.index }"
              @contextmenu="openSongMenu($event, row.song, { recommend: canDislikeRow(row.song), play: () => playQueueIndex(row.index), onDislike: wholeSinger => dislikeQueueIndex(row.index, wholeSinger) })"
            >
              <span class="idx">
                <span v-if="row.index == player.index" class="dot" />
                <template v-else>{{ row.index + 1 }}</template>
              </span>
              <div class="t" @click="playQueueIndex(row.index)">
                <div class="name ellipsis">{{ row.song.name }}</div>
                <div class="singer ellipsis">{{ row.song.singer }}</div>
              </div>
              <span class="time">{{ row.song.interval }}</span>
              <div class="q-acts">
                <button v-if="canDislikeRow(row.song)" class="icon-btn q-dislike" title="不喜欢，移除并减少此类推荐" @click.stop="dislikeQueueIndex(row.index)"><Icon name="thumb-down" :size="14" /></button>
                <button class="icon-btn rm" title="从队列移除" @click.stop="removeFromQueue(row.index)"><Icon name="close" :size="14" /></button>
              </div>
            </div>
          </div>
        </div>
        <div v-if="!player.queue.length" class="empty">队列是空的<br>去发现页找点想听的吧</div>
        <div v-else-if="player.radio || player.extending" class="tail dim">
          <span v-if="player.extending" class="spinner" style="width:14px;height:14px" />
          {{ player.extending ? extendingText : tailHint }}
        </div>
      </div>
    </aside>
  </Transition>
</template>

<style scoped>
.mask { position: absolute; inset: 0; z-index: 24; }
.queue {
  position: absolute; right: 12px; top: 52px; bottom: 90px; width: 380px; z-index: 25; display: flex; flex-direction: column;
  background: var(--panel-strong); border: 1px solid var(--border); border-radius: 18px; box-shadow: var(--shadow); backdrop-filter: blur(30px); overflow: hidden;
}
header { display: flex; align-items: center; gap: 4px; padding: 16px 12px 10px 18px; }
.title { font-size: 17px; font-weight: 700; }
.title small { font-size: 12px; font-weight: 400; color: var(--text3); margin-left: 4px; }
.from { display: block; max-width: 190px; font-size: 12px; color: var(--text3); margin-top: 2px; text-align: left; }
.from:not(:disabled):hover { color: var(--accent); }
.from:disabled { cursor: default; }
.radio-bar { margin: 0 12px 8px; padding: 9px 11px; border-radius: 12px; background: var(--hover); border: 1px solid var(--border); display: flex; flex-direction: column; gap: 5px; flex: none; min-width: 0; }
.rb-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-width: 0; }
.rb-label { display: inline-flex; align-items: center; gap: 5px; font-size: 12.5px; font-weight: 700; color: var(--accent); white-space: nowrap; }
.rb-pills { display: inline-flex; gap: 2px; padding: 2px; border-radius: 9px; background: var(--card); border: 1px solid var(--border); flex: none; }
.rb-pills button { height: 24px; padding: 0 9px; border-radius: 7px; font-size: 12px; font-weight: 600; color: var(--text2); transition: background .15s, color .15s; white-space: nowrap; }
.rb-pills button:hover { color: var(--text); }
.rb-pills button.on { background: var(--accent); color: #fff; }
.rb-desc { font-size: 11.5px; color: var(--text3); }
.scroll { flex: 1; overflow-y: auto; padding: 0 8px 10px; }
.rows { position: absolute; left: 0; right: 0; top: 0; }
.q-row { height: 50px; display: flex; align-items: center; gap: 10px; padding: 0 6px 0 4px; border-radius: 10px; }
.q-row:hover { background: var(--hover); }
.q-row.current { background: var(--active); }
.q-row.current .name { color: var(--accent); font-weight: 600; }
.idx { width: 34px; text-align: center; font-size: 12px; color: var(--text3); flex: none; display: flex; justify-content: center; }
.dot { width: 8px; height: 8px; border-radius: 50%; background: var(--grad); box-shadow: 0 0 8px var(--accent); }
.t { flex: 1; min-width: 0; cursor: pointer; }
.name { font-size: 13.500px; }
.singer { font-size: 12px; color: var(--text3); margin-top: 1px; }
.time { font-size: 12px; color: var(--text3); font-variant-numeric: tabular-nums; }
.q-acts { display: none; align-items: center; gap: 2px; flex: none; }
.q-dislike, .rm { width: 26px; height: 26px; }
.q-dislike:hover { color: var(--danger); background: rgba(229, 72, 77, 0.1); }
.q-row:hover .q-acts { display: flex; }
.q-row:hover .time { display: none; }
.tail { display: flex; align-items: center; justify-content: center; gap: 8px; font-size: 12px; padding: 14px 0 6px; }
.empty { line-height: 1.8; }
.slide-enter-active, .slide-leave-active { transition: transform .22s ease, opacity .22s; }
.slide-enter-from, .slide-leave-to { transform: translateX(30px); opacity: 0; }
.fade-enter-active, .fade-leave-active { transition: opacity .2s; }
.fade-enter-from, .fade-leave-to { opacity: 0; }

/* 手机：从底部弹出的面板，盖在播放页上面 */
:root.mobile .mask { position: fixed; z-index: 70; background: rgba(8, 12, 26, 0.4); }
:root.mobile .queue { position: fixed; left: 0; right: 0; top: auto; bottom: 0; width: auto; height: 72vh; z-index: 71; border-radius: 22px 22px 0 0; border-bottom: 0; padding-bottom: var(--safe-bottom, 0px); }
:root.mobile .q-acts { display: flex; gap: 0; }
:root.mobile .q-dislike, :root.mobile .rm { width: 34px; height: 34px; }
:root.mobile .q-dislike:active { color: var(--danger); }
:root.mobile .q-row .time { display: none; }
:root.mobile .q-row:hover { background: none; }
:root.mobile .q-row.current { background: var(--active); }
:root.mobile .name { font-size: 15px; }
:root.mobile .radio-bar { margin: 0 14px 8px; padding: 10px 12px; }
:root.mobile .rb-pills button { height: 28px; padding: 0 11px; font-size: 12.5px; }
:root.mobile .slide-enter-from, :root.mobile .slide-leave-to { transform: translateY(100%); opacity: 1; }
</style>
