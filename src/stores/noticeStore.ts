// 全局通知：异步/后台事件的用户提醒通道。
// 定位分工：红震 = 操作级即时反馈；全局通知 = 异步事件提醒。两通道并存不混用。
// 通知只承担"提醒用户"，排查依据必须由调用方配对写 err 日志（errorFileLog）。
// 纯内存状态：不持久化、不注册 flush，重启即清。
import { ref, markRaw } from 'vue'
import { defineStore } from 'pinia'

/** 默认悬停时长：圆环倒计时走完自动消失 */
export const NOTICE_DURATION_MS = 10_000

export interface AppNoticeAction {
  label: string
  handler: () => void
}

export interface AppNotice {
  id: number
  text: string
  type: 'info' | 'error'
  /** 相同通知聚合计数（DevTools 风格 xN）；再次 push 时 +1 并重置倒计时 */
  count: number
  /** 用户点了暂停：停止倒计时转为常驻，按钮变 ×（仅内存） */
  pinned: boolean
  /** 倒计时代次：每次重置倒计时递增，驱动圆环动画重启（组件以此为 key） */
  timerGen: number
  /** 可选动作入口（如"打开 MV 设置"）；markRaw 存放，非响应式 */
  action?: AppNoticeAction
}

export const useNoticeStore = defineStore('notice', () => {
  const notices = ref<AppNotice[]>([])
  let nextId = 1
  // 每条通知的自动消失计时器（pinned 后清除）
  const timers = new Map<number, ReturnType<typeof setTimeout>>()

  function clearTimer(id: number) {
    const timer = timers.get(id)
    if (timer) clearTimeout(timer)
    timers.delete(id)
  }

  function startTimer(notice: AppNotice) {
    clearTimer(notice.id)
    timers.set(
      notice.id,
      setTimeout(() => dismiss(notice.id), NOTICE_DURATION_MS),
    )
  }

  /** 发布通知：相同文本+类型聚合为一条（count+1 并重置倒计时），否则新建 */
  function push(text: string, options: { type?: 'info' | 'error'; action?: AppNoticeAction } = {}) {
    const type = options.type ?? 'info'
    const existing = notices.value.find(n => n.text === text && n.type === type)
    if (existing) {
      existing.count += 1
      existing.timerGen += 1
      // 已被用户固定的通知只累计数，不恢复倒计时（尊重"常驻"意图）
      if (!existing.pinned) startTimer(existing)
      return
    }
    const notice: AppNotice = {
      id: nextId++,
      text,
      type,
      count: 1,
      pinned: false,
      timerGen: 0,
      action: options.action ? markRaw(options.action) : undefined,
    }
    notices.value.push(notice)
    startTimer(notice)
  }

  /** 暂停倒计时 → 常驻（按钮由暂停符变 ×） */
  function pin(id: number) {
    const notice = notices.value.find(n => n.id === id)
    if (!notice || notice.pinned) return
    notice.pinned = true
    clearTimer(id)
  }

  /** 关闭一条通知（倒计时走完或用户点 ×） */
  function dismiss(id: number) {
    clearTimer(id)
    const index = notices.value.findIndex(n => n.id === id)
    if (index !== -1) notices.value.splice(index, 1)
  }

  return { notices, push, pin, dismiss }
})
