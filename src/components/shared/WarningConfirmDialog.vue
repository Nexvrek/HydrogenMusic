<script setup lang="ts">
import { ref } from 'vue'
import { useDialogBehavior } from '@/composables/useDialogBehavior'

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

function cancel() {
  emit('cancel')
}

function confirm() {
  emit('confirm')
}

// 警告默认落在取消按钮；Tab 限制在两个决策按钮之间，避免焦点穿透浮层。
const { onDialogKeydown } = useDialogBehavior({
  open: () => props.open,
  onCancel: cancel,
  dialogRef,
  initialFocusRef: cancelButtonRef,
})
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
@use '@/assets/styles/dialog' as *;

.warning-mask {
  @include system-dialog-mask;
}

.warning-dialog {
  --warning-red: #e4473f;
  --dialog-accent: var(--warning-red);
  --dialog-cyan: #22c8ed;

  @include system-dialog-frame(min(650px, calc(100vw - 64px)));
}

.warning-rail {
  @include system-dialog-rail;
}

.warning-header {
  @include system-dialog-header(102px);
}

.warning-index {
  @include system-dialog-index;
}

.warning-heading {
  @include system-dialog-heading(24px);
}

.warning-level {
  @include system-dialog-level;
}

.warning-body {
  @include system-dialog-body(202px);
}

.warning-symbol {
  @include system-dialog-symbol(rgba(228, 71, 63, 0.1));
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
  @include system-dialog-note(18px);
}

.warning-actions {
  @include system-dialog-actions(66px);
}

.action-status {
  @include system-dialog-status;
}

.status-square {
  @include system-dialog-status-square;
}

.warning-button {
  @include system-dialog-button;
}

.cancel-button {
  @include system-dialog-cancel-button;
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
