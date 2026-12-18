// 退出链组合测试：真实 appData 串行队列 + flushRegistry + offlineMvStore + 导入任务表，只在 tauri invoke 层打桩。
// 覆盖"saving 中退出 → cancelAllTasks → flushAll"这条队列时序，单元级 mock 掉 appData 模块是测不到它的
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: mocks.invoke,
  convertFileSrc: (p: string) => p,
}))

import { flushAppData } from '@/services/appData'
import { flushAll } from '@/services/flushRegistry'
import { useOfflineMvStore } from '@/stores/offlineMvStore'
import { useOfflineMvImportStore } from '@/stores/offlineMvImportStore'

const trackA = { id: 'a', source: 'local' as const }

describe('离线 MV 退出链（真实保存队列）', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
  })

  it('saving 中退出：候选事务保留完成，最终盘上含导入结果', async () => {
    // invoke 打桩：get_app_data 返回 missing；save_app_data 记录 payload，第一次（候选写盘）挂起
    let resolveFirstSave!: () => void
    const savedPayloads: Record<string, unknown>[] = []
    let saveCount = 0
    mocks.invoke.mockImplementation(async (cmd: string, args?: { data?: Record<string, unknown> }) => {
      if (cmd === 'get_app_data') return { status: 'missing' }
      if (cmd === 'save_app_data') {
        savedPayloads.push(args?.data ?? {})
        if (++saveCount === 1) await new Promise<void>(resolve => { resolveFirstSave = resolve })
        return undefined
      }
      return undefined
    })

    const offlineMv = useOfflineMvStore()
    const importStore = useOfflineMvImportStore()
    await offlineMv.hydrate() // 注册退出 flush

    // 模拟 service 的 saving 阶段：任务标 saving，候选事务进入写盘等待
    importStore.beginTask({
      taskId: 1,
      target: { id: 'a', source: 'local', title: '歌 A' },
      videoPath: 'C:\\a.mp4',
      status: 'running',
      stage: 'saving',
      percent: 100,
      error: null,
      cancel: () => {},
    })
    const commit = offlineMv.commitForTrack(trackA, 'C:\\a.mp4', [])
    await new Promise(resolve => setTimeout(resolve, 0)) // 候选写盘挂起中

    // 退出链（main.ts 同款顺序）：先作废任务再 flushAll，最后等保存队列排干
    importStore.cancelAllTasks()
    expect(importStore.getTask(trackA)?.stage).toBe('saving') // saving 任务被保留
    const flushed = flushAll()
    resolveFirstSave() // 候选写盘完成
    await commit
    await flushed
    await flushAppData()

    // 最后真实落盘的内容必须包含导入结果：flush 的快照拍在候选提交之后，旧快照不可能收尾
    expect(savedPayloads.length).toBeGreaterThan(0)
    expect(Object.keys(savedPayloads.at(-1)!)).toContain('local:a')
  })

  it('校验中退出：任务作废，退出 flush 不落导入内容', async () => {
    mocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_app_data') return { status: 'missing' }
      return undefined
    })
    const offlineMv = useOfflineMvStore()
    const importStore = useOfflineMvImportStore()
    await offlineMv.hydrate()

    const cancel = vi.fn()
    importStore.beginTask({
      taskId: 2,
      target: { id: 'a', source: 'local', title: '歌 A' },
      videoPath: 'C:\\a.mp4',
      status: 'running',
      stage: 'scanning',
      percent: 40,
      error: null,
      cancel,
    })

    importStore.cancelAllTasks()
    await flushAll()
    await flushAppData()

    expect(importStore.getTask(trackA)).toBeNull() // 校验中任务被作废
    expect(cancel).toHaveBeenCalledOnce()
    // 从未进入提交，任何已落盘 payload 都不含这首歌
    const savePayloads = mocks.invoke.mock.calls
      .filter(([cmd]) => cmd === 'save_app_data')
      .map(([, args]) => (args as { data: Record<string, unknown> }).data)
    for (const payload of savePayloads) {
      expect(Object.keys(payload)).not.toContain('local:a')
    }
  })
})
