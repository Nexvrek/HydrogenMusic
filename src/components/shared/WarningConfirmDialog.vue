<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref, watch } from 'vue'

const props = withDefaults(defineProps<{
  open: boolean
  title: string
  message: string
  code?: string
  note?: string
  confirmLabel?: string
  cancelLabel?: string
}>(), {
  code: 'GFX / 01',
  note: '该设置可随时关闭，不会影响音频文件或播放数据。',
  confirmLabel: '仍然开启',
  cancelLabel: '保持关闭',
})

const emit = defineEmits<{
  confirm: []
  cancel: []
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

// 警告默认落在取消按钮；Tab 限制在两个决策按钮之间，避免焦点穿透浮层。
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
    <Transition name="system-warning">
      <div v-if="open" class="warning-mask" @pointerdown.self="cancel">
        <section
          ref="dialogRef"
          class="warning-dialog"
          role="alertdialog"
          aria-modal="true"
          aria-labelledby="warning-dialog-title"
          aria-describedby="warning-dialog-message"
          @keydown="onDialogKeydown"
        >
          <div class="warning-rail" aria-hidden="true">
            <span></span><span></span><span></span><span></span><span></span>
          </div>

          <header class="warning-header">
            <div class="warning-index">
              <span>SYS</span>
              <strong>07</strong>
            </div>
            <div class="warning-heading">
              <span>PERFORMANCE ADVISORY</span>
              <h2 id="warning-dialog-title">{{ title }}</h2>
            </div>
            <div class="warning-level">
              <span>CAUTION</span>
              <strong>{{ code }}</strong>
            </div>
          </header>

          <div class="warning-body">
            <aside class="warning-symbol" aria-hidden="true">
              <strong>!</strong>
              <span>RENDER<br>LOAD</span>
            </aside>

            <div class="warning-copy">
              <p id="warning-dialog-message" class="warning-message">{{ message }}</p>

              <div class="load-readout" aria-hidden="true">
                <div class="readout-label">
                  <span>GRAPHICS COMPOSITE LOAD</span>
                  <span>DEVICE DEPENDENT</span>
                </div>
                <div class="readout-track">
                  <span></span><span></span><span></span><span></span><span></span><span></span>
                </div>
              </div>

              <p class="warning-note">{{ note }}</p>
            </div>
          </div>

          <footer class="warning-actions">
            <div class="action-status">
              <span class="status-square"></span>
              <span>AWAITING USER AUTHORIZATION</span>
            </div>
            <button ref="cancelButtonRef" class="warning-button cancel-button" @click="cancel">
              <span>01</span>{{ cancelLabel }}
            </button>
            <button class="warning-button confirm-button" @click="confirm">
              <span>02</span>{{ confirmLabel }}
            </button>
          </footer>
        </section>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

.warning-mask {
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

.warning-dialog {
  --warning-cyan: #22c8ed;
  --warning-red: #e4473f;

  position: relative;
  width: min(650px, calc(100vw - 64px));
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
    border-top: 2px solid var(--warning-red);
    border-left: 2px solid var(--warning-red);
  }

  &::after {
    right: -5px;
    bottom: -5px;
    border-right: 2px solid var(--warning-red);
    border-bottom: 2px solid var(--warning-red);
  }
}

.warning-rail {
  height: 5px;
  display: grid;
  grid-template-columns: 1fr 12px 12px 12px 52px;
  gap: 4px;
  background: black;

  span { background: var(--warning-red); }
  span:last-child { background: var(--warning-cyan); }
}

.warning-header {
  min-height: 102px;
  display: grid;
  grid-template-columns: 70px 1fr auto;
  align-items: stretch;
  color: white;
  background:
    linear-gradient(115deg, transparent 0 72%, rgba(255, 255, 255, 0.035) 72% 73%, transparent 73%),
    #090c0e;
  border-bottom: 1px solid rgba(255, 255, 255, 0.13);
}

.warning-index {
  padding: 18px 12px;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  color: var(--warning-red);
  border-right: 1px solid rgba(255, 255, 255, 0.14);

  span { font: 10px $font-en-geo; letter-spacing: 0.12em; }
  strong { font: 30px/0.9 $font-en-title; }
}

.warning-heading {
  padding: 18px 20px;
  display: flex;
  flex-direction: column;
  justify-content: center;

  > span {
    margin-bottom: 5px;
    color: var(--warning-red);
    font: 10px $font-en-geo;
    letter-spacing: 0.12em;
  }

  h2 {
    margin: 0;
    font: 24px/1.2 $font-cn-heavy;
  }
}

.warning-level {
  min-width: 112px;
  padding: 18px 16px;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  align-items: flex-end;
  color: var(--warning-red);
  border-left: 1px solid rgba(255, 255, 255, 0.14);

  span { font: 11px $font-en-title; letter-spacing: 0.1em; }
  strong { font: 11px $font-en-geo; color: rgba(255, 255, 255, 0.56); }
}

.warning-body {
  min-height: 202px;
  display: grid;
  grid-template-columns: 112px 1fr;
  background:
    linear-gradient(rgba(255, 255, 255, 0.035) 1px, transparent 1px),
    linear-gradient(90deg, rgba(255, 255, 255, 0.035) 1px, transparent 1px),
    #15191b;
  background-size: 32px 32px;
}

.warning-symbol {
  padding: 24px 18px;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  background: rgba(228, 71, 63, 0.1);
  border-right: 1px solid rgba(255, 255, 255, 0.1);

  strong {
    width: 52px;
    height: 52px;
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--warning-red);
    border: 2px solid var(--warning-red);
    font: 38px/1 $font-en-title;
  }

  span {
    color: var(--warning-red);
    font: 10px/1.15 $font-en-geo;
    letter-spacing: 0.1em;
  }
}

.warning-copy {
  padding: 26px 28px 24px;
  display: flex;
  flex-direction: column;
}

.warning-message {
  max-width: 440px;
  margin: 0;
  font: 16px/1.75 $font-cn-bold;
}

.load-readout {
  margin-top: 22px;
}

.readout-label {
  margin-bottom: 6px;
  display: flex;
  justify-content: space-between;
  gap: 16px;
  color: rgba(255, 255, 255, 0.42);
  font: 8px $font-en-geo;
  letter-spacing: 0.08em;
}

.readout-track {
  height: 8px;
  display: grid;
  grid-template-columns: repeat(6, 1fr);
  gap: 3px;

  span { background: rgba(255, 255, 255, 0.22); }
  span:nth-child(n + 4) { background: var(--warning-red); }
  span:last-child { background: #8f1f1a; }
}

.warning-note {
  margin: auto 0 0;
  padding-top: 18px;
  color: rgba(255, 255, 255, 0.42);
  font: 11px/1.55 $font-cn-bold;
}

.warning-actions {
  min-height: 66px;
  display: grid;
  grid-template-columns: 1fr 132px 148px;
  align-items: stretch;
  background: #0b0e10;
  border-top: 1px solid rgba(255, 255, 255, 0.12);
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
  background: var(--warning-cyan);
}

.warning-button {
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
  color: var(--warning-red);
  background: transparent;

  &:hover,
  &:focus-visible {
    color: white;
    background: var(--warning-red);
  }
}

.confirm-button {
  color: var(--warning-red);
  background: transparent;

  &:hover,
  &:focus-visible {
    color: white;
    background: var(--warning-red);
  }
}

.system-warning-enter-active,
.system-warning-leave-active {
  transition: opacity 0.2s linear;
}

.system-warning-enter-active .warning-dialog {
  animation: warning-dialog-in 0.32s cubic-bezier(0.16, 1, 0.3, 1) both;
}

.system-warning-leave-active .warning-dialog {
  animation: warning-dialog-out 0.18s cubic-bezier(0.3, 0, 0.12, 1) both;
}

.system-warning-enter-from,
.system-warning-leave-to {
  opacity: 0;
}

@keyframes warning-dialog-in {
  from { opacity: 0; transform: translateX(24px); clip-path: inset(0 0 100% 0); }
  35% { opacity: 1; transform: translateX(0); clip-path: inset(0 0 100% 0); }
  to { opacity: 1; transform: translateX(0); clip-path: inset(0); }
}

@keyframes warning-dialog-out {
  from { opacity: 1; transform: translateX(0); clip-path: inset(0); }
  to { opacity: 0; transform: translateX(-16px); clip-path: inset(100% 0 0 0); }
}

@media (max-width: 620px) {
  .warning-mask { padding: 18px; }
  .warning-dialog { width: calc(100vw - 36px); box-shadow: 10px 10px 0 rgba(0, 0, 0, 0.36); }
  .warning-header { grid-template-columns: 56px 1fr; }
  .warning-level { display: none; }
  .warning-heading { padding: 16px; }
  .warning-heading h2 { font-size: 20px; }
  .warning-body { grid-template-columns: 78px 1fr; }
  .warning-symbol { padding: 20px 12px; }
  .warning-symbol strong { width: 44px; height: 44px; }
  .warning-copy { padding: 22px 18px; }
  .warning-message { font-size: 14px; }
  .warning-actions { grid-template-columns: 1fr 1fr; }
  .action-status { display: none; }
}
</style>
