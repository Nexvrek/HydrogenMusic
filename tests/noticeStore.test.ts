// 全局通知 store：倒计时自动消失 / 暂停常驻 / 相同通知聚合 xN
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useNoticeStore, NOTICE_DURATION_MS } from '@/stores/noticeStore'

describe('noticeStore 全局通知', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    setActivePinia(createPinia())
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('倒计时走完自动消失', () => {
    const store = useNoticeStore()
    store.push('测试通知')
    expect(store.notices).toHaveLength(1)
    vi.advanceTimersByTime(NOTICE_DURATION_MS + 10)
    expect(store.notices).toHaveLength(0)
  })

  it('相同通知聚合计数并重置倒计时，不同类型不聚合', () => {
    const store = useNoticeStore()
    store.push('同一条')
    vi.advanceTimersByTime(NOTICE_DURATION_MS - 1000)
    store.push('同一条')
    expect(store.notices).toHaveLength(1)
    expect(store.notices[0].count).toBe(2)
    // 倒计时已重置：再过 9s 仍在
    vi.advanceTimersByTime(NOTICE_DURATION_MS - 1000)
    expect(store.notices).toHaveLength(1)
    vi.advanceTimersByTime(2000)
    expect(store.notices).toHaveLength(0)

    store.push('另一条', { type: 'info' })
    store.push('另一条', { type: 'error' })
    expect(store.notices).toHaveLength(2)
  })

  it('暂停后常驻不消失，点 × 关闭；固定的通知聚合不恢复倒计时', () => {
    const store = useNoticeStore()
    store.push('常驻通知')
    const id = store.notices[0].id
    store.pin(id)
    expect(store.notices[0].pinned).toBe(true)
    vi.advanceTimersByTime(NOTICE_DURATION_MS * 3)
    expect(store.notices).toHaveLength(1)

    // 已固定的通知再次 push：只累计数，不重启倒计时
    store.push('常驻通知')
    expect(store.notices[0].count).toBe(2)
    vi.advanceTimersByTime(NOTICE_DURATION_MS * 2)
    expect(store.notices).toHaveLength(1)

    store.dismiss(id)
    expect(store.notices).toHaveLength(0)
  })

  it('动作入口保存在通知上', () => {
    const store = useNoticeStore()
    const handler = vi.fn()
    store.push('带动作', { action: { label: '打开设置', handler } })
    store.notices[0].action?.handler()
    expect(handler).toHaveBeenCalledOnce()
  })
})
