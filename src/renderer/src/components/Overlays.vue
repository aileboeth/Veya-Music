<script setup lang="ts">
// 全局弹层：轻提示、右键菜单、对话框、「添加到歌单」
import { nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { addSongs, createList, lists } from '../lists'
import { closeDialog, closeMenu, dialog, dismissToast, listPicker, menu, toast, toasts, type MenuItem, type ToastAction } from '../ui'
import { isAndroid } from '../platform'
import { attachSheetDrag, cancelMorph, morph, rectOf, reducedMotion } from '../motion'
import Icon from './Icon.vue'

// ----- 右键菜单：防止超出窗口；从胶囊按钮打开时，胶囊流体形变成面板，关闭时再缩回胶囊 -----
const menuEl = ref<HTMLElement | null>(null)
const innerEl = ref<HTMLElement | null>(null)
const pos = ref({ x: 0, y: 0 })
const menuOpen = ref(false)
const morphing = ref(false)
const closing = ref(false)
let morphAnchor: HTMLElement | null = null
let morphSeq = 0
const MENU_RADIUS = 12
const resetInline = (el: HTMLElement) => {
  for (const k of ['width', 'height', 'borderRadius', 'minWidth', 'overflow', 'transform', 'transformOrigin'] as const) el.style[k] = ''
  // 手机上菜单是贴底的抽屉，位置全靠 CSS；电脑上 left / top 下面马上会重新写
  if (isAndroid) el.style.left = el.style.top = ''
  if (innerEl.value) innerEl.value.style.opacity = ''
}
const restoreAnchor = () => {
  if (morphAnchor) morphAnchor.style.opacity = ''
  morphAnchor = null
}
watch(() => [menu.show, menu.x, menu.y], async() => {
  const seq = ++morphSeq
  // 上一次的形变（例如胶囊菜单正在缩回）还在跑：先停掉，不然它的弹簧会把新菜单拽回旧胶囊那里
  cancelMorph(menuEl.value)
  if (!menu.show) {
    // 关闭：从面板缩回到胶囊，再卸载
    const el = menuEl.value
    const anchor = morphAnchor
    if (el && anchor?.isConnected && !isAndroid) {
      closing.value = true
      await morph(el, innerEl.value, rectOf(el), rectOf(anchor), false)
      if (seq != morphSeq) return
    }
    closing.value = false
    restoreAnchor()
    menuOpen.value = false
    return
  }
  const anchor = !isAndroid && !reducedMotion() && menu.anchor?.isConnected ? menu.anchor : null
  if (morphAnchor && morphAnchor != anchor) restoreAnchor()
  closing.value = false
  morphing.value = !!anchor
  menuOpen.value = true
  pos.value = { x: menu.x, y: menu.y }
  await nextTick()
  const el = menuEl.value
  if (!el || seq != morphSeq) return
  resetInline(el)
  // 手机：底部抽屉，不按点击位置摆
  if (isAndroid) return
  const { offsetWidth: w, offsetHeight: h } = el
  const x = Math.max(8, Math.min(menu.x, window.innerWidth - w - 8))
  const y = Math.max(8, Math.min(menu.y, window.innerHeight - h - 8))
  pos.value = { x, y }
  el.style.left = `${x}px`
  el.style.top = `${y}px`
  if (!anchor) return
  morphAnchor = anchor
  const from = rectOf(anchor)
  anchor.style.opacity = '0'
  await morph(el, innerEl.value, from, { x, y, w, h, r: MENU_RADIUS }, true)
  if (seq != morphSeq) return
  resetInline(el)
})
// 手机：菜单是底部抽屉，可以拖动，按松手速度决定收起还是弹回
let detachDrag: (() => void) | null = null
watch(menuEl, el => {
  detachDrag?.()
  detachDrag = null
  if (el && isAndroid) detachDrag = attachSheetDrag(el, closeMenu, { handle: '.grip' })
})
onBeforeUnmount(() => {
  detachDrag?.()
  cancelMorph(menuEl.value)
  restoreAnchor()
})
const runItem = (item: MenuItem) => {
  if (item.disabled) return
  closeMenu()
  item.action?.()
}

// ----- 对话框 -----
const inputEl = ref<HTMLInputElement | null>(null)
const dialogEl = ref<HTMLElement | null>(null)
const pickerEl = ref<HTMLElement | null>(null)
watch(() => dialog.show, show => {
  if (!show) return
  void nextTick(() => {
    if (dialog.type == 'prompt') { inputEl.value?.focus(); inputEl.value?.select() }
    else dialogEl.value?.focus()
  })
})
watch(() => listPicker.show, show => {
  if (show) void nextTick(() => pickerEl.value?.focus())
})
const ok = () => closeDialog(dialog.type == 'prompt' ? dialog.value.trim() || null : true)
const onDialogEnter = (e: KeyboardEvent) => {
  if ((e.target as HTMLElement)?.tagName == 'BUTTON') return
  e.preventDefault()
  ok()
}

// ----- 添加到歌单 -----
const addTo = (listId: string, name: string) => {
  const n = addSongs(listId, listPicker.songs)
  toast(n ? `已添加 ${n} 首到「${name}」` : `歌曲已在「${name}」中`, n ? 'success' : 'info')
  listPicker.show = false
}
const newListName = ref('')
const createAndAdd = () => {
  const name = newListName.value.trim()
  if (!name) return
  const list = createList(name)
  newListName.value = ''
  addTo(list.id, list.name)
}
const runToastAction = (id: number, act: ToastAction) => {
  dismissToast(id)
  void act.onClick()
}
</script>

<template>
  <!-- 轻提示 -->
  <TransitionGroup name="toast" tag="div" class="toasts">
    <div v-for="t in toasts" :key="t.id" class="toast" :class="[t.type, { 'has-actions': t.actions?.length }]">
      <span class="toast-text">{{ t.text }}</span>
      <div v-if="t.actions?.length" class="toast-acts">
        <button
          v-for="(act, idx) in t.actions"
          :key="idx"
          type="button"
          class="toast-btn"
          :class="{ primary: act.primary }"
          @click.stop="runToastAction(t.id, act)"
        >{{ act.label }}</button>
      </div>
    </div>
  </TransitionGroup>

  <!-- 右键菜单 -->
  <div v-if="menu.show" class="menu-mask" :class="{ sheet: isAndroid }" @mousedown="closeMenu" @contextmenu.prevent="closeMenu" />
  <Transition :name="isAndroid ? 'msheet' : morphing ? 'none' : 'menu'" :css="isAndroid || !morphing">
    <div v-if="menuOpen" ref="menuEl" class="menu" :class="{ sheet: isAndroid, closing }" :style="isAndroid ? {} : { left: pos.x + 'px', top: pos.y + 'px' }">
      <div v-if="isAndroid" class="grip" />
      <div ref="innerEl" class="menu-inner">
        <template v-for="(item, i) in menu.items" :key="i">
          <div v-if="item.divider" class="divider" />
          <button v-else class="item" :class="{ danger: item.danger, disabled: item.disabled }" @click="runItem(item)">
            <span class="ic"><Icon v-if="item.icon" :name="item.icon" :size="16" /></span>
            <span class="ellipsis">{{ item.label }}</span>
          </button>
        </template>
      </div>
    </div>
  </Transition>

  <!-- 对话框 -->
  <Transition name="modal">
    <div v-if="dialog.show" class="modal-mask" @mousedown.self="closeDialog(null)">
      <div ref="dialogEl" class="modal" tabindex="-1" @keydown.enter="onDialogEnter" @keydown.esc.stop="closeDialog(null)">
        <h3>{{ dialog.title }}</h3>
        <p v-if="dialog.message" class="msg">{{ dialog.message }}</p>
        <input v-if="dialog.type == 'prompt'" ref="inputEl" v-model="dialog.value" class="input" :placeholder="dialog.placeholder" maxlength="200" spellcheck="false" />
        <div class="btns">
          <button v-if="dialog.type != 'alert'" class="btn" @click="closeDialog(null)">取消</button>
          <button class="btn primary" :class="{ 'danger-bg': dialog.danger }" @click="ok">{{ dialog.okText }}</button>
        </div>
      </div>
    </div>
  </Transition>

  <!-- 添加到歌单 -->
  <Transition name="modal">
    <div v-if="listPicker.show" class="modal-mask" @mousedown.self="listPicker.show = false">
      <div ref="pickerEl" class="modal picker" tabindex="-1" @keydown.esc.stop="listPicker.show = false">
        <h3>添加到歌单 <small class="dim">{{ listPicker.songs.length }} 首</small></h3>
        <div class="list">
          <button v-for="l in lists" :key="l.id" class="pick" @click="addTo(l.id, l.name)">
            <span class="pic" :class="{ love: l.id == 'love' }"><Icon :name="l.id == 'love' ? 'heart-fill' : 'music'" :size="17" /></span>
            <span class="ellipsis">{{ l.name }}</span>
            <span class="spacer" />
            <small class="dim">{{ l.songs.length }} 首</small>
          </button>
        </div>
        <div class="new">
          <input v-model="newListName" class="input" placeholder="新建歌单并添加" maxlength="60" spellcheck="false" @keydown.enter.stop="createAndAdd" />
          <button class="btn primary" :disabled="!newListName.trim()" @click="createAndAdd">新建</button>
        </div>
      </div>
    </div>
  </Transition>
</template>

<style scoped>
.toasts { position: fixed; left: 0; right: 0; bottom: 100px; z-index: 200; display: flex; flex-direction: column; align-items: center; gap: 8px; pointer-events: none; padding: 0 16px; }
.toast { display: inline-flex; align-items: center; justify-content: center; gap: 10px; flex-wrap: wrap; max-width: min(560px, 100%); padding: 10px 18px; border-radius: 12px; background: rgba(28, 33, 50, 0.92); color: #fff; font-size: 13px; box-shadow: var(--shadow); backdrop-filter: blur(12px); line-height: 1.5; }
.toast.has-actions { pointer-events: auto; padding: 8px 12px 8px 16px; border: 1px solid rgba(255, 255, 255, 0.12); }
.toast-text { line-height: 1.45; }
.toast-acts { display: inline-flex; align-items: center; gap: 6px; flex: none; flex-wrap: wrap; }
.toast-btn { height: 26px; padding: 0 10px; border-radius: 8px; font-size: 12px; font-weight: 600; color: #fff; background: rgba(255, 255, 255, 0.16); border: 1px solid rgba(255, 255, 255, 0.22); white-space: nowrap; transition: background .15s, transform .1s; }
.toast-btn:hover { background: rgba(255, 255, 255, 0.26); }
.toast-btn.primary { background: rgba(91, 147, 255, 0.34); border-color: rgba(130, 175, 255, 0.52); color: #e2eeff; }
.toast-btn.primary:hover { background: rgba(91, 147, 255, 0.48); }
.toast.error { background: rgba(190, 40, 50, 0.94); }
.toast.success { background: linear-gradient(90deg, rgba(20, 150, 190, 0.96), rgba(60, 90, 235, 0.96)); }
.toast-enter-active, .toast-leave-active { transition: all .25s ease; }
.toast-enter-from, .toast-leave-to { opacity: 0; transform: translateY(12px); }

.menu-mask { position: fixed; inset: 0; z-index: 150; }
.menu { position: fixed; z-index: 151; min-width: 190px; max-width: 280px; padding: 6px; border-radius: 12px; background: var(--panel-strong); border: 1px solid var(--border); box-shadow: var(--shadow); backdrop-filter: blur(30px); }
.menu.closing { pointer-events: none; }
.menu-inner { min-width: 178px; }
.menu.sheet .menu-inner { min-width: 0; }
.item { display: flex; align-items: center; gap: 8px; width: 100%; height: 34px; padding: 0 10px 0 6px; border-radius: 8px; text-align: left; font-size: 13px; }
.item:hover { background: var(--active); color: var(--accent); }
.item.danger { color: var(--danger); }
.item.danger:hover { background: rgba(229, 72, 77, 0.12); color: var(--danger); }
.item.disabled { opacity: .4; pointer-events: none; }
.ic { width: 20px; display: flex; justify-content: center; flex: none; }
.divider { height: 1px; background: var(--border); margin: 5px 8px; }
.menu-enter-active { transition: opacity .12s, transform .12s; }
.menu-enter-from { opacity: 0; transform: scale(0.96); }

.modal-mask { position: fixed; inset: 0; z-index: 120; background: rgba(10, 14, 30, 0.35); display: flex; align-items: center; justify-content: center; backdrop-filter: blur(3px); }
.modal { width: 400px; max-width: calc(100vw - 40px); padding: 24px; border-radius: 18px; background: var(--panel-strong); border: 1px solid var(--border); box-shadow: var(--shadow); outline: none; }
.modal h3 { margin: 0 0 12px; font-size: 17px; }
.modal h3 small { font-size: 12px; font-weight: 400; margin-left: 6px; }
.msg { margin: 0 0 14px; color: var(--text2); line-height: 1.7; white-space: pre-wrap; user-select: text; max-height: 50vh; overflow-y: auto; }
.modal .input { width: 100%; }
.btns { display: flex; justify-content: flex-end; gap: 10px; margin-top: 20px; }
.danger-bg { background: linear-gradient(90deg, #f0555b, #d93a55) !important; box-shadow: 0 6px 18px rgba(229, 72, 77, 0.3) !important; }
.picker .list { max-height: 320px; overflow-y: auto; margin: 0 -8px; }
.pick { display: flex; align-items: center; gap: 12px; width: 100%; height: 48px; padding: 0 10px; border-radius: 10px; text-align: left; }
.pick:hover { background: var(--hover); }
.pic { width: 34px; height: 34px; border-radius: 9px; display: flex; align-items: center; justify-content: center; background: var(--grad-soft); color: var(--accent); flex: none; }
.pic.love { color: #ff4d6d; background: rgba(255, 77, 109, 0.12); }
.new { display: flex; gap: 10px; margin-top: 14px; }
.modal-enter-active, .modal-leave-active { transition: opacity .18s; }
.modal-enter-active .modal, .modal-leave-active .modal { transition: transform .18s; }
.modal-enter-from, .modal-leave-to { opacity: 0; }
.modal-enter-from .modal, .modal-leave-to .modal { transform: scale(0.96); }

/* 手机：菜单从底部弹出，按钮大一些 */
.menu-mask.sheet { background: rgba(8, 12, 26, 0.38); }
.menu.sheet { left: 0; right: 0; bottom: 0; top: auto; min-width: 0; max-width: none; max-height: 80vh; overflow-y: auto; border-radius: 22px 22px 0 0; border-bottom: 0; padding: 6px 10px calc(var(--safe-bottom, 0px) + 10px); }
.menu.sheet .item { height: 50px; font-size: 15.5px; gap: 12px; padding: 0 12px; }
.menu.sheet .item:hover { background: none; color: inherit; }
.menu.sheet .item:active { background: var(--active); }
.menu.sheet .grip { position: relative; width: 38px; height: 4px; border-radius: 2px; background: var(--text3); opacity: .5; margin: 6px auto 8px; }
/* 把手本身只有 4px 高：用伪元素把能按住的范围扩大（box-shadow 不参与点击命中） */
.menu.sheet .grip::before { content: ''; position: absolute; inset: -12px -40px; }
.msheet-enter-active, .msheet-leave-active { transition: transform .24s cubic-bezier(.2, .8, .2, 1); }
.msheet-enter-from, .msheet-leave-to { transform: translateY(100%); }
:root.mobile .toasts { bottom: calc(var(--safe-bottom, 0px) + 150px); padding: 0 14px; }
:root.mobile .toast { font-size: 13.5px; }
:root.mobile .toast.has-actions { padding: 9px 12px 9px 14px; gap: 8px 10px; }
:root.mobile .toast-btn { height: 32px; padding: 0 12px; font-size: 12.5px; border-radius: 10px; }
:root.mobile .toast-btn:hover { background: rgba(255, 255, 255, 0.16); }
:root.mobile .toast-btn.primary:hover { background: rgba(91, 147, 255, 0.34); }
:root.mobile .toast-btn:active { background: rgba(255, 255, 255, 0.28); }
:root.mobile .modal { padding: 22px 20px; border-radius: 22px; }
:root.mobile .modal .btn { height: 42px; padding: 0 22px; }
</style>
