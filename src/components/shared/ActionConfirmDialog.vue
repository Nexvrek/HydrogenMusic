<script setup lang="ts">
// 通用操作确认框（黄色 QUERY 级），普通决策确认用这个；红色 CAUTION 级的 WarningConfirmDialog 是性能警告专用，不同场景用不同的框。骨架跟警告框一样（Teleport + 焦点陷阱 + Esc 取消 + 点遮罩取消），不放警告专属的假读数条，符号位用 "?"。
import { ref } from 'vue'
import { useDialogBehavior } from '@/composables/useDialogBehavior'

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
  /** 确认按钮对应的是删除、移除这类破坏性操作时用红色强调，默认黄色主确认 */
  confirmDanger?: boolean
}>(), {
  code: 'QRY / 01',
  note: '',
  warning: '',
  confirmLabel: '确认',
  cancelLabel: '取消',
  extraLabel: '',
  confirmDanger: false,
})

const emit = defineEmits<{
  confirm: []
  cancel: []
  extra: []
}>()

const dialogRef = ref<HTMLElement | null>(null)
const cancelButtonRef = ref<HTMLButtonElement | null>(null)

function cancel() {
  emit('cancel')
}

function confirm() {
  emit('confirm')
}

// 默认落在取消按钮（不做任何更改是安全默认）；Tab 限制在决策按钮之间
const { onDialogKeydown } = useDialogBehavior({
  open: () => props.open,
  onCancel: cancel,
  dialogRef,
  initialFocusRef: cancelButtonRef,
})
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
            <button class="query-button confirm-button" :class="{ 'confirm-danger': confirmDanger }" @click="confirm">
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
@use '@/assets/styles/dialog' as *;

.query-mask {
  @include system-dialog-mask;
}

.query-dialog {
  --dialog-accent: #{$color-warning};
  --dialog-cyan: #22c8ed;

  @include system-dialog-frame(min(600px, calc(100vw - 64px)));
}

.query-rail {
  @include system-dialog-rail;
}

.query-header {
  @include system-dialog-header(96px);
}

.query-index {
  @include system-dialog-index;
}

.query-heading {
  @include system-dialog-heading(22px);
}

.query-level {
  @include system-dialog-level;
}

.query-body {
  @include system-dialog-body(150px);
}

.query-symbol {
  @include system-dialog-symbol(rgba($color-warning, 0.08));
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
  @include system-dialog-note(16px);
}

// 红色强调行：不可取消/不可恢复这类话，比正文醒目比 note 重
.query-warning {
  margin: 8px 0 0;
  color: $color-danger-bright;
  font: 13px/1.6 $font-cn-bold;
}

.query-actions {
  @include system-dialog-actions(62px);

  // 三按钮形态：状态区收窄给按钮让位，长文案按钮（如"移除所有不可用歌曲"）占尾列
  &.has-extra { grid-template-columns: 1fr 96px 128px 176px; }
}

.action-status {
  @include system-dialog-status;
}

.status-square {
  @include system-dialog-status-square;
}

.query-button {
  @include system-dialog-button;
}

.cancel-button {
  @include system-dialog-cancel-button;
}

.confirm-button {
  color: var(--dialog-accent);
  background: transparent;

  &:hover,
  &:focus-visible {
    color: black;
    background: var(--dialog-accent);
  }
}

.confirm-button.confirm-danger {
  color: $color-danger-bright;

  &:hover,
  &:focus-visible {
    color: white;
    background: $color-danger;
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
