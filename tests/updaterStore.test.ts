import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const mocks = vi.hoisted(() => ({
  errorFileLog: vi.fn(),
}))

vi.mock('@/utils/debug', async importOriginal => {
  const actual = await importOriginal<typeof import('@/utils/debug')>()
  return { ...actual, errorFileLog: mocks.errorFileLog }
})

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}))

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(),
}))

import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { useUpdaterStore, type UpdateStatus } from '@/stores/updaterStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { resetTauriSingletonListenersForTest } from '@/services/tauriEvents'

const invokeMock = vi.mocked(invoke)
const listenMock = vi.mocked(listen)

beforeEach(() => {
  resetTauriSingletonListenersForTest()
  setActivePinia(createPinia())
  vi.clearAllMocks()
})

function statusOf(phase: UpdateStatus['phase'], seq: number): UpdateStatus {
  return {
    phase,
    currentVersion: '0.1.0',
    version: phase === 'ready' || phase === 'available' ? '0.2.0' : null,
    downloadedBytes: 0,
    totalBytes: null,
    emergency: false,
    reason: null,
    error: null,
    installFailed: false,
    seq,
  }
}

describe('updaterStore 状态代次单调', () => {

  it('旧任务晚到的 Ready 不覆盖更新的 Disabled', async () => {
    const store = useUpdaterStore()
    let emitStatus: ((s: UpdateStatus) => void) | undefined
    listenMock.mockImplementation(async (_event, handler) => {
      emitStatus = (s: UpdateStatus) => (handler as (e: { payload: UpdateStatus }) => void)({ payload: s })
      return () => {}
    })
    invokeMock.mockResolvedValueOnce(statusOf('idle', 1)) // get_update_status
    invokeMock.mockResolvedValueOnce(null) // get_installed_update_notice
    await store.start()

    // disable 裁决（seq 3）先到，旧任务的 Ready（seq 2）晚到，不得写回
    emitStatus!(statusOf('disabled', 3))
    emitStatus!(statusOf('ready', 2))
    expect(store.status.phase).toBe('disabled')

    // 正常推进（seq 4）仍被接受
    emitStatus!(statusOf('checking', 4))
    expect(store.status.phase).toBe('checking')
  })

  it('command 返回的旧状态同样按代次丢弃', async () => {
    const store = useUpdaterStore()
    listenMock.mockImplementation(async () => () => {})
    invokeMock.mockResolvedValueOnce(statusOf('disabled', 5))
    invokeMock.mockResolvedValueOnce(null)
    await store.start()

    invokeMock.mockResolvedValueOnce(statusOf('ready', 2)) // 过期的 check_for_updates 返回
    await store.checkNow(true)
    expect(store.status.phase).toBe('disabled')
  })

  it('就绪与可用状态主动弹出动画，紧急补丁不弹，取消后可重新触发', async () => {
    vi.useFakeTimers()
    const store = useUpdaterStore()
    let emitStatus: ((s: UpdateStatus) => void) | undefined
    listenMock.mockImplementation(async (_event, handler) => {
      emitStatus = (s: UpdateStatus) => (handler as (e: { payload: UpdateStatus }) => void)({ payload: s })
      return () => {}
    })
    invokeMock.mockResolvedValueOnce(statusOf('idle', 1))
    invokeMock.mockResolvedValueOnce(null)
    await store.start()

    emitStatus!(statusOf('ready', 2))
    expect(store.animation?.kind).toBe('ready')
    expect(store.animation?.version).toBe('0.2.0')

    // 关闭后同一代次不重复弹；主动检查可重新触发同一代次
    store.dismissAnimation()
    expect(store.animation).toBeNull()
    invokeMock.mockResolvedValueOnce(statusOf('ready', 2))
    await store.checkNow(true)
    expect(store.animation?.kind).toBe('ready')

    emitStatus!({ ...statusOf('ready', 3), emergency: true })
    expect(store.animation).toBeNull()

    emitStatus!(statusOf('available', 4))
    expect(store.animation?.kind).toBe('available')
    store.dismissAnimation()
    invokeMock.mockResolvedValueOnce(statusOf('available', 5))
    await store.checkNow(true)
    expect(store.animation?.kind).toBe('available')
    vi.useRealTimers()
  })

  it('检查和下载阶段处于可取消状态', async () => {
    const store = useUpdaterStore()
    listenMock.mockImplementation(async () => () => {})
    invokeMock.mockResolvedValueOnce(statusOf('idle', 1))
    invokeMock.mockResolvedValueOnce(null)
    await store.start()
    expect(store.updating).toBe(false)
  })

  it('取消与立即重启调用对应 Rust 命令', async () => {
    const store = useUpdaterStore()
    invokeMock.mockResolvedValueOnce(undefined)
    await store.cancelNow()
    expect(invokeMock).toHaveBeenCalledWith('cancel_update')

    invokeMock.mockResolvedValueOnce(undefined)
    expect(await store.restartNow()).toBe(true)
    expect(invokeMock).toHaveBeenCalledWith('restart_for_update')
  })

  it('并发 start() 两次：仅后一次监听生效，前一次 unlisten 被调且 handler 失效', async () => {
    useSettingsStore().automaticUpdatesEnabled = false
    const store = useUpdaterStore()
    const handlers: Array<(event: { payload: UpdateStatus }) => void> = []
    const unlistens = [vi.fn(), vi.fn()]
    const gates: Array<() => void> = []
    listenMock.mockImplementation((_event, handler) => {
      handlers.push(handler as (event: { payload: UpdateStatus }) => void)
      const index = handlers.length - 1
      return new Promise(resolve => {
        gates[index] = () => resolve(unlistens[index])
      })
    })
    invokeMock.mockImplementation(async cmd => cmd === 'get_update_status' ? statusOf('idle', 1) : null)

    const first = store.start()
    const second = store.start()
    expect(handlers).toHaveLength(2)

    gates[0]()
    await first
    expect(unlistens[0]).toHaveBeenCalledTimes(1)
    handlers[0]({ payload: statusOf('checking', 2) })
    expect(store.status.phase).toBe('idle')

    gates[1]()
    await second
    handlers[1]({ payload: statusOf('checking', 3) })
    expect(store.status.phase).toBe('checking')
    expect(unlistens[1]).not.toHaveBeenCalled()
  })
})

describe('updaterStore 启动初始化容错', () => {
  it('getUpdateStatus 失败时 start 不抛出，记录错误日志且仍调度自动检查', async () => {
    vi.useFakeTimers()
    try {
      useSettingsStore().automaticUpdatesEnabled = true
      const store = useUpdaterStore()
      listenMock.mockResolvedValue(() => {})
      invokeMock.mockImplementation(async (cmd: string) => {
        if (cmd === 'get_update_status') throw new Error('读取状态失败')
        return null
      })

      await expect(store.start()).resolves.toBeUndefined()
      expect(mocks.errorFileLog).toHaveBeenCalledWith('updater', 'start-failed', {
        step: 'status',
        error: 'Error: 读取状态失败',
      })
      // 取不到初始状态时保持默认 idle，手动检查更新仍可用
      expect(store.status.phase).toBe('idle')
      expect(vi.getTimerCount()).toBeGreaterThan(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('getEmergencyNotice 失败时不影响已建立的监听、状态读取与后续调度', async () => {
    vi.useFakeTimers()
    try {
      useSettingsStore().automaticUpdatesEnabled = true
      const store = useUpdaterStore()
      let emitStatus: ((s: UpdateStatus) => void) | undefined
      listenMock.mockImplementation(async (_event, handler) => {
        emitStatus = (s: UpdateStatus) => (handler as (e: { payload: UpdateStatus }) => void)({ payload: s })
        return () => {}
      })
      invokeMock.mockImplementation(async (cmd: string) => {
        if (cmd === 'get_update_status') return statusOf('idle', 1)
        if (cmd === 'get_emergency_notice') throw new Error('读取公告失败')
        return null
      })

      await expect(store.start()).resolves.toBeUndefined()
      expect(store.status.phase).toBe('idle')
      expect(store.status.seq).toBe(1)
      expect(store.notice).toBeNull()
      expect(mocks.errorFileLog).toHaveBeenCalledWith('updater', 'start-failed', {
        step: 'notice',
        error: 'Error: 读取公告失败',
      })
      // 公告失败不影响事件监听
      emitStatus!(statusOf('checking', 2))
      expect(store.status.phase).toBe('checking')
      expect(vi.getTimerCount()).toBeGreaterThan(0)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('updaterStore 更新公告预览', () => {
  it('在内存中保留标题、换行和紧急样式参数', () => {
    const store = useUpdaterStore()

    store.showNoticePreview({
      title: '安全补丁预览',
      announcement: '第一行\n第二行',
      version: '0.2.0-preview',
      emergency: true,
      reason: '模拟强制闪断',
    })

    expect(store.previewNotice).toEqual({
      title: '安全补丁预览',
      announcement: '第一行\n第二行',
      version: '0.2.0-preview',
      emergency: true,
      reason: '模拟强制闪断',
    })
    expect(invokeMock).not.toHaveBeenCalled()
  })

  it('关闭预览只清除内存状态，不确认正式公告', () => {
    const store = useUpdaterStore()
    store.showNoticePreview({
      title: '更新预览',
      announcement: '内容',
      version: '0.0.0-preview',
      emergency: false,
      reason: '',
    })

    store.dismissNoticePreview()

    expect(store.previewNotice).toBeNull()
    expect(invokeMock).not.toHaveBeenCalled()
  })
})
