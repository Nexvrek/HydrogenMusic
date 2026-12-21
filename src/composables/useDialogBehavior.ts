// 实例型 composable：确认框的焦点管理、Esc 取消与 Tab 焦点陷阱，每个弹窗实例各持一份状态
import { nextTick, onBeforeUnmount, watch, type Ref } from 'vue'

export interface DialogBehaviorOptions {
  /** 弹窗是否打开（getter 保留响应式跟踪） */
  open: () => boolean
  /** Esc 或点遮罩时调用 */
  onCancel: () => void
  /** 用于查询可聚焦按钮的弹窗容器 */
  dialogRef: Ref<HTMLElement | null>
  /** 打开后默认聚焦的按钮（取消按钮），关闭/卸载后焦点归还给打开前的元素 */
  initialFocusRef: Ref<HTMLButtonElement | null>
}

export function useDialogBehavior(options: DialogBehaviorOptions) {
  const { open, onCancel, dialogRef, initialFocusRef } = options
  let previousFocus: HTMLElement | null = null

  function onDialogKeydown(event: KeyboardEvent) {
    if (event.key === 'Escape') {
      event.preventDefault()
      onCancel()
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

  watch(open, isOpen => {
    if (isOpen) {
      previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
      void nextTick(() => initialFocusRef.value?.focus())
      return
    }
    void nextTick(() => previousFocus?.focus())
  })

  onBeforeUnmount(() => previousFocus?.focus())

  return { onDialogKeydown }
}
