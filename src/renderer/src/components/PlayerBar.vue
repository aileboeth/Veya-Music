<script setup lang="ts">
import { computed, ref } from 'vue'
import { formatTime, QUALITYS, qualityName } from '../api'
import { isLoved, toggleLove } from '../lists'
import { dislikeCurrent, isDislikeable, modeNames, next, player, playModes, prev, seek, setMode, setQuality, switchRadioMode, toggle, toggleDesktopLyric } from '../player'
import { REC_MODES, settings, type RecMode } from '../settings'
import { go, openMenu, openSheet } from '../ui'
import { flyShared } from '../motion'
import { sleepLeft, sleepState } from '../sleep'
import { sync } from '../sync'
import RemoteBanner from './RemoteBanner.vue'
import Cover from './Cover.vue'
import Icon from './Icon.vue'
import Slider from './Slider.vue'

const seeking = ref<number | null>(null)
const shownTime = computed(() => seeking.value ?? player.time)
const lastVolume = ref(0.8)

const toggleMute = () => {
  if (settings.volume > 0) {
    lastVolume.value = settings.volume
    settings.volume = 0
  } else settings.volume = lastVolume.value || 0.8
}
const onWheelVolume = (e: WheelEvent) => {
  settings.volume = Math.max(0, Math.min(1, Math.round((settings.volume + (e.deltaY < 0 ? 0.05 : -0.05)) * 100) / 100))
}

const openQualityMenu = (e: MouseEvent) => {
  const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
  openMenu({ x: rect.left - 40, y: rect.top - 8 - QUALITYS.length * 36 }, QUALITYS.slice().reverse().map(q => ({
    label: `${q.name}  ${q.desc}`,
    icon: settings.quality == q.id ? 'check' : undefined,
    action: () => setQuality(q.id),
  })), { anchor: e.currentTarget as HTMLElement })
}

const MODE_SHORT: Record<string, string> = { order: '顺序', loop: '循环', shuffle: '随机', single: '单曲' }
const MODE_MENU_DESC: Record<RecMode, string> = {
  comfort: '只听喜欢和收藏歌单',
  recommend: '80% 新歌 + 20% 重温',
  explore: '跳出舒适圈发现新风格',
}
const activeRadioMode = computed<RecMode>(() => player.radioMode ?? settings.recMode ?? 'recommend')
const activeModeMeta = computed(() => REC_MODES.find(m => m.id == activeRadioMode.value) ?? REC_MODES[1])
const canDislike = computed(() => isDislikeable(player.song))

/** 随心听模式切换：不打断当前曲，立即替换后续队列 */
const openRadioModeMenu = (e: MouseEvent) => {
  const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
  openMenu({ x: rect.left - 30, y: rect.top - 8 - REC_MODES.length * 36 }, REC_MODES.map(m => ({
    label: `${m.short} · ${MODE_MENU_DESC[m.id]}`,
    icon: activeRadioMode.value == m.id ? 'check' : (m.id == 'comfort' ? 'heart' : m.id == 'explore' ? 'discover' : 'sparkle'),
    action: () => { if (activeRadioMode.value != m.id) void switchRadioMode(m.id) },
  })), { anchor: e.currentTarget as HTMLElement })
}

/** 播放模式：点开菜单直接选，不用一下一下轮着切 */
const openModeMenu = (e: MouseEvent) => {
  const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
  const autoMode = settings.autoContinueMode ?? (settings.autoContinue ? 'recommend' : 'off')
  const autoSuffix = autoMode == 'off' ? '' : `（播完${REC_MODES.find(x => x.id == autoMode)?.short ?? '推荐'}续播）`
  openMenu({ x: rect.left - 30, y: rect.top - 8 - playModes.length * 36 }, playModes.map(m => ({
    label: modeNames[m] + (m == 'order' ? autoSuffix : ''),
    icon: settings.playMode == m ? 'check' : m,
    action: () => setMode(m),
  })), { anchor: e.currentTarget as HTMLElement })
}

/** 打开播放页：小封面飞到播放页大封面的位置（共享元素转场）；收起时的回程在 NowPlaying 里 */
const coverBtn = ref<HTMLElement | null>(null)
const toggleNowPlaying = () => {
  if (player.showNowPlaying) return void (player.showNowPlaying = false)
  void flyShared(coverBtn.value?.querySelector<HTMLElement>('.cover') ?? null, '.now .big-cover', () => { player.showNowPlaying = true }, { targetOffsetY: 40, hideSource: true })
}

/** 回到这首歌所在的列表并定位到它 */
const locate = () => {
  const route = player.source?.route
  player.showNowPlaying = false
  if (route) go(route.name, { ...route.params, _locate: Date.now() })
  else player.showQueue = true
}
</script>

<template>
  <div class="player-bar">
    <div class="left">
      <template v-if="player.song">
        <button ref="coverBtn" class="cover-btn" title="打开播放页" @click="toggleNowPlaying">
          <Cover :src="player.cover" :text="player.song.name" :size="52" :radius="10" :px="300" />
          <span class="expand"><Icon :name="player.showNowPlaying ? 'down' : 'up'" :size="20" /></span>
        </button>
        <div class="meta">
          <div class="name ellipsis" :title="player.song.name">{{ player.song.name }}</div>
          <div class="singer ellipsis">{{ player.song.singer }}</div>
          <button v-if="player.source" class="from ellipsis" :title="player.source.route ? '回到这个列表并定位到正在播放的歌曲' : '打开播放队列'" @click="locate">
            <Icon name="locate" :size="12" />
            <span class="ellipsis">{{ player.source.name }}</span>
          </button>
        </div>
        <button class="icon-btn love" :class="{ loved: isLoved(player.song) }" :title="isLoved(player.song) ? '取消喜欢' : '喜欢'" @click="toggleLove(player.song)">
          <Icon :name="isLoved(player.song) ? 'heart-fill' : 'heart'" :size="19" />
        </button>
        <button v-if="canDislike" class="icon-btn dislike" title="不喜欢，切下一首并减少此类推荐" @click="dislikeCurrent(false)">
          <Icon name="thumb-down" :size="18" />
        </button>
      </template>
      <div v-else class="idle dim">Veya Music · 听见你的喜欢</div>
      <RemoteBanner class="remote" />
    </div>

    <div class="center">
      <div class="controls">
        <div class="wing wing-l">
          <button
            v-if="player.radio"
            class="radio-pill"
            :class="'m-' + activeRadioMode"
            :title="`随心听：${activeModeMeta.label}（点击切换）`"
            @click="openRadioModeMenu"
          ><span>{{ activeModeMeta.short }}</span><Icon name="down" :size="12" /></button>
          <button class="mode" :class="{ on: settings.playMode != 'order' }" :title="`播放模式：${modeNames[settings.playMode]}（点击切换）`" @click="openModeMenu"><Icon :name="settings.playMode" :size="17" /><span>{{ MODE_SHORT[settings.playMode] }}</span></button>
        </div>
        <button class="icon-btn big" title="上一首 (Ctrl+←)" @click="prev"><Icon name="prev" :size="22" /></button>
        <button class="play" :title="player.playing ? '暂停 (空格)' : '播放 (空格)'" @click="toggle">
          <span v-if="player.loading" class="spinner light" />
          <Icon v-else :name="player.playing ? 'pause' : 'play'" :size="22" />
        </button>
        <button class="icon-btn big" title="下一首 (Ctrl+→)" @click="next()"><Icon name="next" :size="22" /></button>
        <div class="wing wing-r">
          <button class="icon-btn" :class="{ on: player.lyricWindow }" title="桌面歌词" @click="toggleDesktopLyric"><span class="ci">词</span></button>
        </div>
      </div>
      <div class="progress">
        <span class="time">{{ formatTime(shownTime) }}</span>
        <Slider class="bar" :value="player.time" :max="player.duration" :disabled="!player.song" @input="seeking = $event" @change="seek($event); seeking = null" @cancel="seeking = null" />
        <span class="time">{{ formatTime(player.duration) }}</span>
      </div>
    </div>

    <div class="right">
      <button class="quality" :title="player.info ? `当前音质：${qualityName(player.info.quality)} · 音源：${player.info.scriptName}` : '选择音质'" @click="openQualityMenu">
        {{ qualityName(player.info?.quality ?? settings.quality) }}
      </button>
      <div class="volume" @wheel.prevent="onWheelVolume">
        <button class="icon-btn" :title="`音量 ${Math.round(settings.volume * 100)}%`" @click="toggleMute"><Icon :name="settings.volume > 0 ? 'volume' : 'mute'" :size="18" /></button>
        <Slider class="vol-bar" :value="settings.volume" :max="1" @input="settings.volume = $event" @change="settings.volume = $event" />
      </div>
      <button class="icon-btn" :class="{ on: !!sleepState.until || sleepState.waitingSong }" :title="sleepState.until || sleepState.waitingSong ? '定时关闭：' + sleepLeft() : '定时关闭'" @click="openSheet('sleep')"><Icon name="timer" :size="19" /></button>
      <button v-if="sync.paired" class="icon-btn" :class="{ on: sync.devices.some(d => d.online && d.id != sync.deviceId) }" title="设备：接力播放、推歌、一起听" @click="openSheet('devices')"><Icon name="cast" :size="19" /></button>
      <button class="icon-btn" :class="{ on: player.showQueue }" title="播放队列" @click="player.showQueue = !player.showQueue">
        <Icon name="queue" :size="19" />
      </button>
    </div>
  </div>
</template>

<style scoped>
.player-bar {
  height: 78px; flex: none; display: grid; grid-template-columns: minmax(220px, 1fr) minmax(396px, 1.3fr) minmax(220px, 1fr); align-items: center; gap: 16px;
  padding: 0 20px; background: var(--panel-strong); border-top: 1px solid var(--border); backdrop-filter: blur(24px); position: relative; z-index: 30;
}
.left { display: flex; align-items: center; gap: 12px; min-width: 0; }
.cover-btn { position: relative; border-radius: 10px; overflow: hidden; flex: none; box-shadow: var(--shadow-sm); }
.cover-btn .expand { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; background: rgba(0, 0, 0, 0.38); color: #fff; opacity: 0; transition: opacity .15s; }
.cover-btn:hover .expand { opacity: 1; }
.meta { min-width: 0; display: flex; flex-direction: column; gap: 1px; }
.name { font-weight: 600; font-size: 14px; }
.singer { font-size: 12px; color: var(--text2); }
.from { display: flex; align-items: center; gap: 3px; max-width: 100%; font-size: 11px; color: var(--text3); width: fit-content; transition: color .15s; }
.from:hover { color: var(--accent); }
.love.loved { color: #ff4d6d; }
.dislike:hover { color: var(--danger); background: rgba(229, 72, 77, 0.1); }
.idle { font-size: 13px; padding-left: 4px; }
.remote { position: absolute; left: 20px; bottom: 84px; max-width: 420px; }

.center { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.controls { display: flex; align-items: center; justify-content: center; gap: 10px; }
.icon-btn.big { width: 36px; height: 36px; color: var(--text); }
/* 两侧等宽弹性占位：不管有没有随心听模式胶囊，播放键始终保持在正中 */
.wing { flex: 1; display: flex; align-items: center; gap: 4px; min-width: 0; }
.wing-l { justify-content: flex-end; }
.wing-r { justify-content: flex-start; }
.mode { display: inline-flex; align-items: center; justify-content: center; gap: 4px; height: 30px; padding: 0 8px; border-radius: 15px; font-size: 12px; font-weight: 600; color: var(--text2); transition: all .15s; flex: none; white-space: nowrap; }
.mode:hover { background: var(--hover); color: var(--text); }
.mode.on { color: var(--accent); }
.radio-pill {
  display: inline-flex; align-items: center; gap: 2px; height: 24px; padding: 0 8px; border-radius: 12px;
  font-size: 11.5px; font-weight: 700; flex: none; white-space: nowrap; transition: filter .15s, background .15s;
  color: var(--accent); background: var(--active); border: 1px solid color-mix(in srgb, var(--accent) 24%, transparent);
}
.radio-pill.m-comfort { color: #d6407a; background: rgba(229, 72, 128, 0.12); border-color: rgba(229, 72, 128, 0.24); }
.radio-pill.m-explore { color: #0b98a8; background: rgba(14, 165, 183, 0.13); border-color: rgba(14, 165, 183, 0.26); }
:root[data-theme='dark'] .radio-pill.m-comfort { color: #ff7fa8; }
:root[data-theme='dark'] .radio-pill.m-explore { color: #36d7e6; }
.radio-pill:hover { filter: brightness(1.06); }
.play {
  width: 42px; height: 42px; border-radius: 50%; display: flex; align-items: center; justify-content: center; color: #fff; background: var(--grad);
  box-shadow: 0 6px 18px rgba(42, 98, 255, 0.35); transition: transform .12s, filter .15s;
}
.play:hover { transform: scale(1.06); filter: brightness(1.08); }
.spinner.light { border-color: rgba(255, 255, 255, 0.35); border-top-color: #fff; width: 18px; height: 18px; }
.ci { font-size: 14px; font-weight: 700; line-height: 1; }
.progress { display: flex; align-items: center; gap: 10px; }
.progress .bar { flex: 1; }
.time { font-size: 11px; color: var(--text3); width: 36px; text-align: center; font-variant-numeric: tabular-nums; }

.right { display: flex; align-items: center; justify-content: flex-end; gap: 8px; min-width: 0; }
.quality { height: 22px; padding: 0 8px; border-radius: 6px; border: 1px solid var(--border); font-size: 11px; font-weight: 700; color: var(--text2); transition: all .15s; white-space: nowrap; }
.quality:hover { color: var(--accent); border-color: var(--accent); }
.volume { display: flex; align-items: center; gap: 2px; }
.vol-bar { width: 84px; }
</style>
