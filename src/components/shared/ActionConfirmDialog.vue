<script setup lang="ts">
// 通用操作确认框（黄色 QUERY 级），普通决策确认用这个；红色 CAUTION 级的 WarningConfirmDialog 是性能警告专用，不同场景用不同的框。骨架跟警告框一样（Teleport + 焦点陷阱 + Esc 取消 + 点遮罩取消），不放警告专属的假读数条，符号位用 "?"。
import { nextTick, onBeforeUnmount, ref, watch } from 'vue'

const props = withDefaults(defineProps<{
  open: boolean
  title: string
  message: string
  code?: string
  note?: string
  /** 红色强调行（不可取消/不可恢复这类必须被看到的话），显示在正文之后 */
  warning?: string
  confirmLabel?: string
  cancelLabel?: string
  /** 传了就出现第三个按钮，用于"仅移除/全部移除/保留"这类三分决策 */
  extraLabel?: string
}>(), {
  code: 'QRY / 01',
  note: '',
  warning: '',
  confirmLabel: '确认',
  cancelLabel: '取消',
  extraLabel: '',
})

const emit = defineEmits<{
  confirm: []
  cancel: []
  extra: []
}>()

const dialogRef = ref<HTMLElement | null>(null)
const cancelButtonRef = ref<HTMLButtonElement | null>(null)
let previousFocus: HTMLElement | null = null

function cancel() {
  emit('cancel')
}

function confirm() {
  emit('confirm')
}

// 默认落在取消按钮（不做任何更改是安全默认）；Tab 限制在决策按钮之间
function onDialogKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') {
    event.preventDefault()
    cancel()
    return
  }
  if (event.key !== 'Tab') return

  const buttons = dialogRef.value?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')
  if (!buttons?.length) return
  const first = buttons[0]
  const last = buttons[buttons.length - 1]
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault()
    last.focus()
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault()
    first.focus()
  }
}

watch(() => props.open, open => {
  if (open) {
    previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    void nextTick(() => cancelButtonRef.value?.focus())
    return
  }
  void nextTick(() => previousFocus?.focus())
})

onBeforeUnmount(() => previousFocus?.focus())
</script>

<template>
  <Teleport to="body">
    <Transition name="system-query">
      <div v-if="open" class="query-mask" @pointerdown.self="cancel">
        <section
          ref="dialogRef"
          class="query-dialog"
          role="alertdialog"
          aria-modal="true"
          aria-labelledby="query-dialog-title"
          aria-describedby="query-dialog-message"
          @keydown="onDialogKeydown"
        >
          <div class="query-rail" aria-hidden="true">
            <span></span><span></span><span></span><span></span><span></span>
          </div>

          <header class="query-header">
            <div class="query-index">
              <span>SYS</span>
              <strong>08</strong>
            </div>
            <div class="query-heading">
              <span>USER DECISION REQUIRED</span>
              <h2 id="query-dialog-title">{{ title }}</h2>
            </div>
            <div class="query-level">
              <span>QUERY</span>
              <strong>{{ code }}</strong>
            </div>
          </header>

          <div class="query-body">
            <aside class="query-symbol" aria-hidden="true">
              <strong>?</strong>
              <span>USER<br>INPUT</span>
            </aside>

            <div class="query-copy">
              <p id="query-dialog-message" class="query-message">{{ message }}</p>
              <p v-if="warning" class="query-warning">{{ warning }}</p>
              <p v-if="note" class="query-note">{{ note }}</p>
            </div>
          </div>

          <footer class="query-actions" :class="{ 'has-extra': extraLabel }">
            <div class="action-status">
              <span class="status-square"></span>
              <span>AWAITING USER DECISION</span>
            </div>
            <button ref="cancelButtonRef" class="query-button cancel-button" @click="cancel">
              <span>01</span>{{ cancelLabel }}
            </button>
            <button class="query-button confirm-button" @click="confirm">
              <span>02</span>{{ confirmLabel }}
            </button>
            <button v-if="extraLabel" class="query-button confirm-button" @click="emit('extra')">
              <span>03</span>{{ extraLabel }}
            </button>
          </footer>
        </section>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

.query-mask {
  position: fixed;
  inset: 0;
  z-index: $z-float-dialog;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 32px;
  background:
    repeating-linear-gradient(0deg, transparent 0 3px, rgba(255, 255, 255, 0.012) 3px 4px),
    rgba(4, 7, 9, 0.76);
}

.query-dialog {
  --query-yellow: #f5c400;
  --query-cyan: #22c8ed;

  position: relative;
  width: min(600px, calc(100vw - 64px));
  color: white;
  background: #111517;
  border: 1px solid rgba(255, 255, 255, 0.2);
  box-shadow: 18px 18px 0 rgba(0, 0, 0, 0.36);
  outline: none;

  &::before,
  &::after {
    content: '';
    position: absolute;
    z-index: 3;
    width: 22px;
    height: 22px;
    pointer-events: none;
  }

  &::before {
    top: -5px;
    left: -5px;
    border-top: 2px solid var(--query-yellow);
    border-left: 2px solid var(--query-yellow);
  }

  &::after {
    right: -5px;
    bottom: -5px;
    border-right: 2px solid var(--query-yellow);
    border-bottom: 2px solid var(--query-yellow);
  }
}

.query-rail {
  height: 5px;
  display: grid;
  grid-template-columns: 1fr 12px 12px 12px 52px;
  gap: 4px;
  background: black;

  span { background: var(--query-yellow); }
  span:last-child { background: var(--query-cyan); }
}

.query-header {
  min-height: 96px;
  display: grid;
  grid-template-columns: 70px 1fr auto;
  align-items: stretch;
  color: white;
  background:
    linear-gradient(115deg, transparent 0 72%, rgba(255, 255, 255, 0.035) 72% 73%, transparent 73%),
    #090c0e;
  border-bottom: 1px solid rgba(255, 255, 255, 0.13);
}

.query-index {
  padding: 18px 12px;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  color: var(--query-yellow);
  border-right: 1px solid rgba(255, 255, 255, 0.14);

  span { font: 10px $font-en-geo; letter-spacing: 0.12em; }
  strong { font: 30px/0.9 $font-en-title; }
}

.query-heading {
  padding: 18px 20px;
  display: flex;
  flex-direction: column;
  justify-content: center;

  > span {
    margin-bottom: 5px;
    color: var(--query-yellow);
    font: 10px $font-en-geo;
    letter-spacing: 0.12em;
  }

  h2 {
    margin: 0;
    font: 22px/1.2 $font-cn-heavy;
  }
}

.query-level {
  min-width: 112px;
  padding: 18px 16px;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  align-items: flex-end;
  color: var(--query-yellow);
  border-left: 1px solid rgba(255, 255, 255, 0.14);

  span { font: 11px $font-en-title; letter-spacing: 0.1em; }
  strong { font: 11px $font-en-geo; color: rgba(255, 255, 255, 0.56); }
}

.query-body {
  min-height: 150px;
  display: grid;
  grid-template-columns: 112px 1fr;
  background:
    linear-gradient(rgba(255, 255, 255, 0.035) 1px, transparent 1px),
    linear-gradient(90deg, rgba(255, 255, 255, 0.035) 1px, transparent 1px),
    #15191b;
  background-size: 32px 32px;
}

.query-symbol {
  padding: 24px 18px;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  background: rgba(245, 196, 0, 0.08);
  border-right: 1px solid rgba(255, 255, 255, 0.1);

  strong {
    width: 52px;
    height: 52px;
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--query-yellow);
    border: 2px solid var(--query-yellow);
    font: 38px/1 $font-en-title;
  }

  span {
    color: var(--query-yellow);
    font: 10px/1.15 $font-en-geo;
    letter-spacing: 0.1em;
  }
}

.query-copy {
  padding: 24px 28px 22px;
  display: flex;
  flex-direction: column;
}

.query-message {
  max-width: 420px;
  margin: 0;
  font: 15px/1.75 $font-cn-bold;
  overflow-wrap: break-word;
}

.query-note {
  margin: auto 0 0;
  padding-top: 16px;
  color: rgba(255, 255, 255, 0.42);
  font: 11px/1.55 $font-cn-bold;
}

// 红色强调行：不可取消/不可恢复这类话，比正文醒目比 note 重
.query-warning {
  margin: 8px 0 0;
  color: #ff5a48;
  font: 13px/1.6 $font-cn-bold;
}

.query-actions {
  min-height: 62px;
  display: grid;
  grid-template-columns: 1fr 132px 148px;
  align-items: stretch;
  background: #0b0e10;
  border-top: 1px solid rgba(255, 255, 255, 0.12);

  // 三按钮形态：状态区收窄给按钮让位，长文案按钮（如"移除所有不可用歌曲"）占尾列
  &.has-extra { grid-template-columns: 1fr 96px 128px 176px; }
}

.action-status {
  padding: 0 18px;
  display: flex;
  align-items: center;
  gap: 9px;
  color: rgba(255, 255, 255, 0.42);
  font: 8px $font-en-geo;
  letter-spacing: 0.08em;
}

.status-square {
  width: 7px;
  height: 7px;
  flex-shrink: 0;
  background: var(--query-cyan);
}

.query-button {
  position: relative;
  padding: 0 16px;
  border: 0;
  border-left: 1px solid rgba(255, 255, 255, 0.14);
  font: 13px $font-cn-bold;
  cursor: pointer;
  transition: background 0.22s, color 0.22s;

  span {
    position: absolute;
    top: 7px;
    left: 9px;
    font: 8px $font-en-title;
    opacity: 0.46;
  }

  &:focus-visible {
    outline: 2px solid white;
    outline-offset: -5px;
  }
}

.cancel-button {
  color: #ff5a48;
  background: transparent;

  &:hover,
  &:focus-visible {
    color: white;
    background: #c42b1c;
  }
}

.confirm-button {
  color: var(--query-yellow);
  background: transparent;

  &:hover,
  &:focus-visible {
    color: black;
    background: var(--query-yellow);
  }
}

.system-query-enter-active,
.system-query-leave-active {
  transition: opacity 0.2s linear;
}

.system-query-enter-active .query-dialog {
  animation: query-dialog-in 0.32s cubic-bezier(0.16, 1, 0.3, 1) both;
}

.system-query-leave-active .query-dialog {
  animation: query-dialog-out 0.18s cubic-bezier(0.3, 0, 0.12, 1) both;
}

.system-query-enter-from,
.system-query-leave-to {
  opacity: 0;
}

@keyframes query-dialog-in {
  from { opacity: 0; transform: translateX(24px); clip-path: inset(0 0 100% 0); }
  35% { opacity: 1; transform: translateX(0); clip-path: inset(0 0 100% 0); }
  to { opacity: 1; transform: translateX(0); clip-path: inset(0); }
}

@keyframes query-dialog-out {
  from { opacity: 1; transform: translateX(0); clip-path: inset(0); }
  to { opacity: 0; transform: translateX(-16px); clip-path: inset(100% 0 0 0); }
}

@media (max-width: 620px) {
  .query-mask { padding: 18px; }
  .query-dialog { width: calc(100vw - 36px); box-shadow: 10px 10px 0 rgba(0, 0, 0, 0.36); }
  .query-header { grid-template-columns: 56px 1fr; }
  .query-level { display: none; }
  .query-heading { padding: 16px; }
  .query-heading h2 { font-size: 19px; }
  .query-body { grid-template-columns: 78px 1fr; }
  .query-symbol { padding: 20px 12px; }
  .query-symbol strong { width: 44px; height: 44px; }
  .query-copy { padding: 20px 18px; }
  .query-message { font-size: 14px; }
  .query-actions { grid-template-columns: 1fr 1fr; }
  .query-actions.has-extra { grid-template-columns: 1fr 1fr 1fr; }
  .action-status { display: none; }
}
</style>
