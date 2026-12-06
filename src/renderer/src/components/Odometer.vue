<script setup lang="ts">
// 滚动计数器：每一位数字是一条 0-9 的竖条，数值变化时各位带弹性滚到新数字
import { computed } from 'vue'

const props = defineProps<{ value: number }>()
/** 只显示非负整数；NaN / Infinity / 超大数（String 会变成科学计数法）都兜成能显示的值 */
const shown = computed(() => {
  const v = Math.round(Number(props.value))
  return Number.isFinite(v) ? Math.min(Math.max(0, v), Number.MAX_SAFE_INTEGER) : 0
})
/** 从个位往左编号，位数变化时已有的位不会重建、能接着滚 */
const digits = computed(() => {
  const s = String(shown.value)
  return [...s].map((d, i) => ({ key: s.length - i, d: +d }))
})
</script>

<template>
  <span class="odo" role="img" :aria-label="String(shown)">
    <TransitionGroup name="odo-col">
      <span v-for="c in digits" :key="c.key" class="col" aria-hidden="true">
        <span class="strip" :style="{ transform: `translateY(${-c.d * 10}%)` }"><i v-for="n in 10" :key="n">{{ n - 1 }}</i></span>
      </span>
    </TransitionGroup>
  </span>
</template>

<style scoped>
.odo { display: inline-flex; height: 1em; line-height: 1; overflow: hidden; font-variant-numeric: tabular-nums; vertical-align: -0.12em; }
.col { position: relative; display: inline-block; width: 0.62em; height: 1em; overflow: hidden; }
.strip { position: absolute; left: 0; top: 0; display: flex; flex-direction: column; width: 100%; text-align: center;
  transition: transform .7s cubic-bezier(.34, 1.3, .64, 1);
  transition: transform .72s linear(0, 0.111, 0.334, 0.57, 0.767, 0.908, 0.995, 1.038, 1.052, 1.049, 1.038, 1.026, 1.015, 1.007, 1.001, 0.998, 0.997, 0.997, 0.998, 0.998, 0.999, 1, 1);
}
.strip i { display: block; height: 1em; font-style: normal; }
.odo-col-enter-active, .odo-col-leave-active { transition: width .3s, opacity .3s; }
.odo-col-enter-from, .odo-col-leave-to { width: 0; opacity: 0; }
@media (prefers-reduced-motion: reduce) { .strip, .odo-col-enter-active, .odo-col-leave-active { transition: none; } }
</style>
