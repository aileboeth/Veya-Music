<script setup lang="ts">
// 可滚动的页面容器：向子组件提供滚动元素（歌曲列表的虚拟滚动/定位要用），并在 KeepAlive 切换时恢复滚动位置
import { onActivated, onDeactivated, provide, ref } from 'vue'

const el = ref<HTMLElement | null>(null)
let saved = 0
let visited = false
provide('scroller', el)
onActivated(() => {
  if (!el.value) return
  el.value.scrollTop = saved
  // KeepAlive 把页面放回文档时，浏览器会把交错入场（veya-rise）整组重播一遍，卡片先隐身再弹出、一闪一闪。
  // 回到看过的页面就直接跳到播完的状态；之后新加进来的内容照常弹入
  if (visited && typeof el.value.getAnimations == 'function') {
    for (const a of el.value.getAnimations({ subtree: true })) {
      if ((a as CSSAnimation).animationName == 'veya-rise') a.finish()
    }
  }
})
onDeactivated(() => { visited = true })
const onScroll = () => { if (el.value) saved = el.value.scrollTop }
defineExpose({ el })
</script>

<template>
  <div ref="el" class="page" @scroll.passive="onScroll">
    <slot />
  </div>
</template>
