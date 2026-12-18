// 离线 MV 导入任务表：代次判定 / 并发隔离 / 取消与失败态生命周期
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import {
  useOfflineMvImportStore,
  type OfflineMvImportTask,
  type OfflineMvImportTarget,
} from '@/stores/offlineMvImportStore'

const trackA: OfflineMvImportTarget = { id: '1', source: 'local', title: '歌 A' }
const trackB: OfflineMvImportTarget = { id: '1', source: 'demo', title: '歌 B' } // 同数字 id 不同平台

function makeTask(target: OfflineMvImportTarget, taskId: number, cancel = () => {}): OfflineMvImportTask {
  return {
    taskId,
    target,
    videoPath: 'C:/videos/a.mp4',
    status: 'running',
    stage: 'hashing',
    percent: 0,
    error: null,
    cancel,
  }
}

describe('offlineMvImportStore 任务表', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('代次判定：旧 taskId、失败态、缺记录都不通过', () => {
    const store = useOfflineMvImportStore()
    store.beginTask(makeTask(trackA, 1))
    expect(store.isCurrent(trackA, 1)).toBe(true)
    expect(store.isCurrent(trackA, 99)).toBe(false)
    expect(store.isCurrent(trackB, 1)).toBe(false) // 平台不同 = 不同键

    store.failTask(trackA, 1, '坏了')
    expect(store.isCurrent(trackA, 1)).toBe(false) // failed 不再是 current
  })

  it('携带旧 taskId 的进度/终态更新整体丢弃', () => {
    const store = useOfflineMvImportStore()
    store.beginTask(makeTask(trackA, 1))
    store.updateProgress(trackA, 99, 'scanning', 50)
    expect(store.getTask(trackA)?.stage).toBe('hashing')
    store.failTask(trackA, 99, '旧任务错误')
    expect(store.getTask(trackA)?.status).toBe('running')
    store.finishTask(trackA, 99)
    expect(store.getTask(trackA)).not.toBeNull()
  })

  it('取消：调用 cancel 句柄并删除记录（UI 立即恢复 + 代次作废）', () => {
    const store = useOfflineMvImportStore()
    const cancel = vi.fn()
    store.beginTask(makeTask(trackA, 1, cancel))
    store.cancelTask(trackA)
    expect(cancel).toHaveBeenCalledOnce()
    expect(store.getTask(trackA)).toBeNull()
    // 失败态不可取消（只能清除）
    store.beginTask(makeTask(trackA, 2, cancel))
    store.failTask(trackA, 2, 'x')
    store.cancelTask(trackA)
    expect(store.getTask(trackA)?.status).toBe('failed')
  })

  // saving 阶段候选事务已进入写盘，取消无法回滚副作用，cancelTask 必须 no-op，否则"UI 已取消实际已导入"哑状态
  it('saving 阶段不可取消', () => {
    const store = useOfflineMvImportStore()
    const cancel = vi.fn()
    store.beginTask(makeTask(trackA, 1, cancel))
    store.updateProgress(trackA, 1, 'saving', 100)
    store.cancelTask(trackA)
    expect(cancel).not.toHaveBeenCalled()
    expect(store.getTask(trackA)?.status).toBe('running') // 任务仍在，等提交结果裁决
    // 提交完成后 finishTask 正常收尾
    store.finishTask(trackA, 1)
    expect(store.getTask(trackA)).toBeNull()
  })

  // 退出语义：saving 任务是不可撤销的提交，退出作废只管还没进提交的
  it('cancelAllTasks 保留 saving 任务，作废其余', () => {
    const store = useOfflineMvImportStore()
    const cancelA = vi.fn()
    const cancelB = vi.fn()
    store.beginTask(makeTask(trackA, 1, cancelA))
    store.updateProgress(trackA, 1, 'saving', 100) // A 已进提交
    store.beginTask(makeTask(trackB, 2, cancelB)) // B 还在校验

    store.cancelAllTasks()

    expect(store.getTask(trackA)?.stage).toBe('saving') // 保留，等提交完成
    expect(cancelA).not.toHaveBeenCalled()
    expect(store.getTask(trackB)).toBeNull() // 校验中的照常作废
    expect(cancelB).toHaveBeenCalledOnce()
  })

  it('clearFailed 只清失败态；不同 trackKey 任务并存互不影响', () => {
    const store = useOfflineMvImportStore()
    store.beginTask(makeTask(trackA, 1))
    store.beginTask(makeTask(trackB, 2))
    store.updateProgress(trackA, 1, 'scanning', 30)
    expect(store.getTask(trackB)?.stage).toBe('hashing') // 不串台

    store.clearFailed(trackA) // running 不受 clearFailed 影响
    expect(store.getTask(trackA)).not.toBeNull()
    store.failTask(trackA, 1, '坏')
    store.clearFailed(trackA)
    expect(store.getTask(trackA)).toBeNull()
    expect(store.getTask(trackB)?.status).toBe('running')
  })
})
