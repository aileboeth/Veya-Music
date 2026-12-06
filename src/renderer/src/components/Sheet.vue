<script setup lang="ts">
// 底部弹出面板（手机）/ 居中小窗（电脑）
// 手机：按住把手或内容滚到顶后往下拖可以收起，往上拉过头有橡皮筋阻尼，松手按速度决定收起还是弹回
import { onBeforeUnmount, ref, watch } from 'vue'
import { attachSheetDrag } from '../motion'
import { isAndroid } from '../platform'

defineProps<{ show: boolean, title?: string, glass?: boolean }>()
const emit = defineEmits<{ close: [] }>()

const sheetEl = ref<HTMLElement | null>(null)
let detach: (() => void) | null = null
watch(sheetEl, el => {
  detach?.()
  detach = null
  if (el && isAndroid) detach = attachSheetDrag(el, () => emit('close'), { handle: '.grip, .sheet-title' })
})
onBeforeUnmount(() => detach?.())
</script>

<template>
  <Transition name="sheet">
    <div v-if="show" class="sheet-mask" @click.self="emit('close')">
      <div ref="sheetEl" class="sheet" :class="{ glass }">
        <div class="grip" />
        <div v-if="title" class="sheet-title">{{ title }}</div>
        <slot />
      </div>
    </div>
  </Transition>
</template>

<style scoped>
.sheet-mask { position: fixed; inset: 0; z-index: 110; background: rgba(8, 12, 26, 0.38); display: flex; align-items: center; justify-content: center; }
.sheet { width: 420px; max-width: calc(100vw - 40px); max-height: 80vh; overflow-y: auto; padding: 18px 18px 20px; border-radius: 20px; background: var(--panel-strong); border: 1px solid var(--border); box-shadow: var(--shadow); backdrop-filter: blur(30px); }
.grip { display: none; }
.sheet-title { font-size: 16px; font-weight: 700; margin: 2px 4px 12px; }
.sheet-enter-active, .sheet-leave-active { transition: opacity .2s; }
.sheet-enter-active .sheet { transition: transform .5s cubic-bezier(.2, .8, .2, 1); transition: transform .5s linear(0, 0.111, 0.334, 0.57, 0.767, 0.908, 0.995, 1.038, 1.052, 1.049, 1.038, 1.026, 1.015, 1.007, 1.001, 0.998, 0.997, 0.997, 0.998, 0.998, 0.999, 1, 1); }
.sheet-leave-active .sheet { transition: transform .26s cubic-bezier(.2, .8, .2, 1); }
.sheet-enter-from, .sheet-leave-to { opacity: 0; }
.sheet-enter-from .sheet, .sheet-leave-to .sheet { transform: scale(0.96); }

:root.mobile .sheet-mask { align-items: flex-end; }
:root.mobile .sheet { width: 100%; max-width: none; max-height: 86vh; border-radius: 22px 22px 0 0; padding: 8px 16px calc(var(--safe-bottom, 0px) + 16px); border-left: 0; border-right: 0; border-bottom: 0; overscroll-behavior: contain; }
:root.mobile .grip { display: block; position: relative; width: 38px; height: 4px; border-radius: 2px; background: var(--text3); opacity: .5; margin: 4px auto 10px; }
/* 把手本身只有 4px 高：用伪元素把能按住的范围扩大（box-shadow 不参与点击命中） */
:root.mobile .grip::before { content: ''; position: absolute; inset: -12px -40px; }
@media (prefers-reduced-motion: reduce) {
  .sheet-enter-active .sheet, .sheet-leave-active .sheet { transition: none; }
}
:root.mobile .sheet-enter-from .sheet, :root.mobile .sheet-leave-to .sheet { transform: translateY(100%); }
</style>
