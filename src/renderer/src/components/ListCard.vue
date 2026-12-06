<script setup lang="ts">
import { ref } from 'vue'
import { sourceName } from '../api'
import { formatCount } from '../listFilter'
import { flyShared } from '../motion'
import { go } from '../ui'
import Cover from './Cover.vue'
import Icon from './Icon.vue'

const props = defineProps<{ list: any }>()
const coverEl = ref<InstanceType<typeof Cover> | null>(null)
// 共享元素转场：封面从卡片飞到详情页的大封面位置，详情页从卡片处连续放大出来
const open = () => void flyShared(
  (coverEl.value?.$el as HTMLElement | undefined) ?? null,
  '[data-shared="list-cover"]',
  () => go('listdetail', { source: props.list.source, id: String(props.list.id), _name: props.list.name, _img: props.list.img ?? '' }),
  { fromRadius: 14, page: t => t.closest('.page') },
)
</script>

<template>
  <button class="list-card" :title="list.name" @click="open">
    <div v-tilt class="pic">
      <Cover ref="coverEl" :src="list.img" :text="list.name" :size="150" :radius="14" :px="300" class="c" />
      <span v-if="list.play_count" class="count"><Icon name="play" :size="10" />{{ list.play_count }}</span>
      <span v-if="list.collect_num > 0" class="fav" title="收藏数"><Icon name="heart-fill" :size="10" />{{ formatCount(list.collect_num) }}</span>
      <span class="src">{{ sourceName(list.source) }}</span>
      <span class="go"><Icon name="play" :size="20" /></span>
    </div>
    <div class="name">{{ list.name }}</div>
    <div v-if="list._reason || list.author" class="sub ellipsis">{{ list._reason || list.author }}</div>
  </button>
</template>

<style scoped>
.list-card { display: flex; flex-direction: column; text-align: left; min-width: 0; }
.pic { position: relative; aspect-ratio: 1; border-radius: 14px; overflow: hidden; box-shadow: var(--shadow-sm); transition: transform .2s, box-shadow .2s; }
.pic .c { width: 100% !important; height: 100% !important; }
.list-card:hover .pic { box-shadow: var(--shadow); }
/* 有 3D 倾斜时上浮由倾斜自己做（只在封面上）；两边都上浮的话，指针从封面移到标题时封面会先落下再被拉起 */
.list-card:hover .pic:not(.tilt) { transform: translateY(-4px); }
.fav { position: absolute; left: 8px; bottom: 8px; display: flex; align-items: center; gap: 3px; height: 20px; padding: 0 7px; border-radius: 10px; background: rgba(0, 0, 0, 0.62); color: #fff; font-size: 11px; }
.fav :deep(svg) { color: #ff6f9c; }
.count, .src { position: absolute; top: 8px; display: flex; align-items: center; gap: 3px; height: 20px; padding: 0 7px; border-radius: 10px; background: rgba(0, 0, 0, 0.62); color: #fff; font-size: 11px; }
.count { right: 8px; }
.src { left: 8px; }
.go { position: absolute; right: 10px; bottom: 10px; width: 38px; height: 38px; border-radius: 50%; display: flex; align-items: center; justify-content: center; background: rgba(255, 255, 255, 0.92); color: #2a62ff; opacity: 0; transform: translateY(6px); transition: all .2s; box-shadow: 0 4px 14px rgba(0, 0, 0, 0.25); }
.list-card:hover .go { opacity: 1; transform: none; }
.name { margin-top: 9px; font-size: 13.500px; line-height: 1.45; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.sub { margin-top: 3px; font-size: 12px; color: var(--text3); width: 100%; max-width: 100%; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
</style>
