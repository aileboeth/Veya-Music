<script setup lang="ts">
import { onActivated, onMounted, ref } from 'vue'
import { api, type Song } from '../api'
import Icon from '../components/Icon.vue'
import Page from '../components/Page.vue'
import SongList from '../components/SongList.vue'
import TrendChart from '../components/TrendChart.vue'
import { playList } from '../player'

defineProps<{ params: Record<string, any> }>()

const songs = ref<Song[]>([])
const loaded = ref(false)
const trend = ref<{ days: Array<{ date: string, plays: number }>, estimatedBefore?: string } | null>(null)
const queueSource = { type: 'recent', name: '最近播放', route: { name: 'recent', params: {} } }
const load = async() => {
  void api<typeof trend.value>('stats.trend', 60).then(r => { trend.value = r }).catch(() => {})
  songs.value = await api<Song[]>('stats.recent').catch(() => [])
  loaded.value = true
}
onMounted(load)
onActivated(load)
</script>

<template>
  <Page>
    <div class="row" style="justify-content: space-between">
      <h1 class="page-title">最近播放</h1>
      <button class="btn primary" :disabled="!songs.length" @click="playList(songs, 0, queueSource)"><Icon name="play" :size="16" />播放全部</button>
    </div>
    <TrendChart v-if="trend?.days.length" :days="trend.days" :estimated-before="trend.estimatedBefore" />
    <SongList v-if="loaded" :songs="songs" :source="queueSource" allow-dislike show-source :locate-key="params._locate" empty-text="还没有播放记录" />
  </Page>
</template>
