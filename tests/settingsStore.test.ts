import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import type { AppSettings } from '@/types/settings'

const eventMocks = vi.hoisted(() => ({
  listen: vi.fn(),
}))

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}))
vi.mock('@tauri-apps/api/event', () => ({
  listen: eventMocks.listen,
}))

import { invoke } from '@tauri-apps/api/core'
import { useSettingsStore } from '@/stores/settingsStore'
import { resetTauriSingletonListenersForTest } from '@/services/tauriEvents'

const invokeMock = vi.mocked(invoke)

function settings(overrides: Partial<AppSettings> = {}): AppSettings {
  return {
    schemaVersion: 1,
    minimizeToTray: false,
    playerAlwaysOnTop: false,
    playbackFade: true,
    playbackPreload: false,
    playbackPreloadNext: 1,
    playbackPreloadPrev: 1,
    debugFileLogging: false,
    automaticUpdatesEnabled: true,
    logoHomePath: '/',
    downloadDir: '',
    pluginQualities: {},
    coverBlur: false,
    lyricBlur: false,
    backgroundMode: 'default',
    backgroundColor: '#b0d1d9',
    backgroundImage: null,
    backgroundImageBlur: 0,
    backgroundVeil: 15,
    playerFollowsBackground: true,
    scanFolders: [],
    scanBlacklist: [],
    shortcuts: {},
    desktopLyricEnabled: false,
    desktopLyricLocked: false,
    desktopLyricLineCount: 2,
    desktopLyricSecondary: 'next',
    desktopLyricFontSize: 32,
    desktopLyricOpacityLevel: 10,
    desktopLyricWidth: null,
    ...overrides,
  }
}

// Rust 返回/广播的带序号快照；测试内 revision 手动递增模拟提交顺序
function versioned(revision: number, overrides: Partial<AppSettings> = {}) {
  return { revision, settings: settings(overrides) }
}

beforeEach(() => {
  resetTauriSingletonListenersForTest()
  setActivePinia(createPinia())
  vi.clearAllMocks()
})

describe('settingsStore 模糊设置', () => {
  it('hydrate 从 Rust 完整设置回填两个开关', async () => {
    invokeMock.mockResolvedValueOnce(versioned(1, { coverBlur: true, lyricBlur: true }))
    const store = useSettingsStore()

    await store.hydrate()

    expect(invokeMock).toHaveBeenCalledWith('get_settings')
    expect(store.coverBlur).toBe(true)
    expect(store.lyricBlur).toBe(true)
  })

  it('update 发送部分 patch，并以 Rust 返回的完整设置为准', async () => {
    invokeMock.mockResolvedValueOnce(versioned(1, { coverBlur: true }))
    const store = useSettingsStore()

    await store.update({ coverBlur: true })

    expect(invokeMock).toHaveBeenCalledWith('update_settings', { patch: { coverBlur: true } })
    expect(store.coverBlur).toBe(true)
    expect(store.lyricBlur).toBe(false)
  })

  it('晚到的旧序号快照被丢弃，不回退镜像', async () => {
    invokeMock.mockResolvedValueOnce(versioned(5, { coverBlur: true }))
    const store = useSettingsStore()
    await store.hydrate()

    // 乱序投递：更晚到达的却是旧提交（revision 3），必须丢弃
    invokeMock.mockResolvedValueOnce(versioned(3, { coverBlur: false }))
    await store.update({ coverBlur: false })

    expect(store.coverBlur).toBe(true)
  })
})

describe('settingsStore 跨窗口监听', () => {
  it('同窗口重建 store 两次：旧 handler 失效、旧 unlisten 被调、window 不残留哨兵键', async () => {
    const win: Record<string, unknown> = { __TAURI_INTERNALS__: {} }
    vi.stubGlobal('window', win)
    const handlers: Array<(event: { payload: unknown }) => void> = []
    const unlisten1 = vi.fn()
    const unlisten2 = vi.fn()
    eventMocks.listen.mockImplementation(async (_event: string, handler: (event: { payload: unknown }) => void) => {
      handlers.push(handler)
      return handlers.length === 1 ? unlisten1 : unlisten2
    })
    try {
      setActivePinia(createPinia())
      const first = useSettingsStore()
      await new Promise(resolve => setTimeout(resolve, 0))

      setActivePinia(createPinia())
      const second = useSettingsStore()
      await new Promise(resolve => setTimeout(resolve, 0))

      expect(unlisten1).toHaveBeenCalledTimes(1)
      expect(Object.keys(win)).toEqual(['__TAURI_INTERNALS__'])

      // 第一次重建前的 handler 已被作废：即使被调用也不改 state
      handlers[0]({ payload: versioned(2, { coverBlur: true }) })
      expect(first.coverBlur).toBe(false)
      expect(second.coverBlur).toBe(false)

      handlers[1]({ payload: versioned(3, { coverBlur: true }) })
      expect(second.coverBlur).toBe(true)
    } finally {
      resetTauriSingletonListenersForTest()
      vi.unstubAllGlobals()
    }
  })
})

describe('settingsStore.runExclusive', () => {
  it('读改写段严格串行，后来者基于前者的结果构造 patch', async () => {
    const store = useSettingsStore()
    // update mock 模拟 Rust 合并落盘：把 patch 的 scanFolders 回填成完整设置返回
    let revision = 0
    invokeMock.mockImplementation(async (_cmd, args) => {
      await new Promise(resolve => setTimeout(resolve, 0))
      const patch = (args as { patch: { scanFolders?: string[] } }).patch
      return versioned(++revision, { scanFolders: patch.scanFolders ?? [] })
    })

    // 两段并发的"读当前值 → 追加一项 → update"，不 await 第一段就发起第二段
    const first = store.runExclusive(async () => {
      await store.update({ scanFolders: [...store.scanFolders, 'C:\\A'] })
    })
    const second = store.runExclusive(async () => {
      await store.update({ scanFolders: [...store.scanFolders, 'C:\\B'] })
    })
    await Promise.all([first, second])

    // 串行保证第二段看到第一段的结果：两项都在，谁也没盖掉谁
    expect(store.scanFolders).toEqual(['C:\\A', 'C:\\B'])
  })

  it('某段抛出不断链，后续段照常执行', async () => {
    const store = useSettingsStore()
    invokeMock.mockResolvedValue(versioned(1, { scanFolders: ['C:\\OK'] }))

    await expect(store.runExclusive(async () => { throw new Error('boom') })).rejects.toThrow('boom')
    await store.runExclusive(async () => { await store.update({ scanFolders: ['C:\\OK'] }) })

    expect(store.scanFolders).toEqual(['C:\\OK'])
  })
})
