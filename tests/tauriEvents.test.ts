// 单例事件监听原语的接管与清理语义，以及旧 window 哨兵键已从源码清除的机械验收
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const mocks = vi.hoisted(() => ({
  listen: vi.fn(),
}))

vi.mock('@tauri-apps/api/event', () => ({
  listen: mocks.listen,
  emitTo: vi.fn(),
}))

import { listenTauriSingleton, openTauriSingletonListener, resetTauriSingletonListenersForTest } from '@/services/tauriEvents'

type EventHandler = (event: { payload: unknown }) => void

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(res => { resolve = res })
  return { promise, resolve }
}

beforeEach(() => {
  resetTauriSingletonListenersForTest()
  vi.clearAllMocks()
})

describe('listenTauriSingleton', () => {
  it('同 (event, owner) 二次注册：旧 handler 失效、旧 unlisten 被调、新 handler 生效', async () => {
    const handlers: EventHandler[] = []
    const unlisten1 = vi.fn()
    const unlisten2 = vi.fn()
    mocks.listen
      .mockImplementationOnce(async (_event: string, handler: EventHandler) => {
        handlers.push(handler)
        return unlisten1
      })
      .mockImplementationOnce(async (_event: string, handler: EventHandler) => {
        handlers.push(handler)
        return unlisten2
      })
    const first = vi.fn()
    const second = vi.fn()

    await listenTauriSingleton('settings-changed', 'settings', first)
    await listenTauriSingleton('settings-changed', 'settings', second)

    expect(unlisten1).toHaveBeenCalledTimes(1)
    expect(unlisten2).not.toHaveBeenCalled()
    handlers[0]({ payload: 1 })
    expect(first).not.toHaveBeenCalled()
    handlers[1]({ payload: 2 })
    expect(second).toHaveBeenCalledWith(2)
  })

  it('旧 listen Promise 迟到 resolve：发现已被接管后立即注销自己', async () => {
    const firstGate = deferred<() => void>()
    const unlisten1 = vi.fn()
    const unlisten2 = vi.fn()
    const handlers: EventHandler[] = []
    mocks.listen
      .mockImplementationOnce((_event: string, handler: EventHandler) => {
        handlers.push(handler)
        return firstGate.promise
      })
      .mockImplementationOnce(async (_event: string, handler: EventHandler) => {
        handlers.push(handler)
        return unlisten2
      })
    const first = vi.fn()
    const second = vi.fn()

    const firstDone = listenTauriSingleton('settings-changed', 'settings', first)
    const secondDone = listenTauriSingleton('settings-changed', 'settings', second)
    // 旧注册还没 resolve 时已被接管：旧 handler 也不能再触发
    handlers[0]({ payload: 1 })
    expect(first).not.toHaveBeenCalled()

    firstGate.resolve(unlisten1)
    await firstDone
    await secondDone

    expect(unlisten1).toHaveBeenCalledTimes(1)
    expect(unlisten2).not.toHaveBeenCalled()
    handlers[1]({ payload: 2 })
    expect(second).toHaveBeenCalledWith(2)
  })

  it('不同 owner 的同一事件互不接管', async () => {
    mocks.listen.mockImplementation(async () => vi.fn())
    const a = vi.fn()
    const b = vi.fn()
    await listenTauriSingleton('download-progress', 'download-a', a)
    await listenTauriSingleton('download-progress', 'download-b', b)
    expect(mocks.listen).toHaveBeenCalledTimes(2)
  })

  it('句柄 close 注销本次注册；被后注册接管后旧句柄 close 不误伤新监听', async () => {
    const handlers: EventHandler[] = []
    const unlisten1 = vi.fn()
    const unlisten2 = vi.fn()
    mocks.listen
      .mockImplementationOnce(async (_event: string, handler: EventHandler) => {
        handlers.push(handler)
        return unlisten1
      })
      .mockImplementationOnce(async (_event: string, handler: EventHandler) => {
        handlers.push(handler)
        return unlisten2
      })
    const first = openTauriSingletonListener('media-controls', 'media-controls', vi.fn())
    await first.ready
    const second = openTauriSingletonListener('media-controls', 'media-controls', vi.fn())
    await second.ready
    expect(unlisten1).toHaveBeenCalledTimes(1)

    first.close()
    expect(unlisten2).not.toHaveBeenCalled()
    second.close()
    expect(unlisten2).toHaveBeenCalledTimes(1)
    second.close()
    expect(unlisten2).toHaveBeenCalledTimes(1)
  })

  it('句柄 close 时 listen 还没 resolve：之后 resolve 立即自清', async () => {
    const gate = deferred<() => void>()
    const unlisten = vi.fn()
    mocks.listen.mockImplementationOnce(() => gate.promise)
    const handle = openTauriSingletonListener('media-controls', 'media-controls', vi.fn())
    handle.close()
    gate.resolve(unlisten)
    await handle.ready
    expect(unlisten).toHaveBeenCalledTimes(1)
  })

  it('resetTauriSingletonListenersForTest 注销已持有监听，pending 的旧 listen 之后 resolve 仍自清，之后可重新注册', async () => {
    const unlisten1 = vi.fn()
    mocks.listen.mockResolvedValueOnce(unlisten1)
    await listenTauriSingleton('settings-changed', 'settings', vi.fn())
    resetTauriSingletonListenersForTest()
    expect(unlisten1).toHaveBeenCalledTimes(1)

    const gate = deferred<() => void>()
    const unlisten2 = vi.fn()
    mocks.listen.mockImplementationOnce(() => gate.promise).mockResolvedValueOnce(vi.fn())
    const staleDone = listenTauriSingleton('settings-changed', 'settings', vi.fn())
    resetTauriSingletonListenersForTest()
    gate.resolve(unlisten2)
    await staleDone
    expect(unlisten2).toHaveBeenCalledTimes(1)

    const fresh = vi.fn()
    await listenTauriSingleton('settings-changed', 'settings', fresh)
    expect(mocks.listen).toHaveBeenCalledTimes(3)
  })
})

const SRC_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'src')
const FORBIDDEN_WINDOW_KEYS = [
  '__settings_changed_gen',
  '__settings_changed_unlisten',
  '__updater_unlisten',
  '__download_progress_unlisten',
  '__flush_exit_unlisten',
  '__audio_event_gen',
  '__audio_event_unlisten',
  '__media_controls_gen',
  '__media_controls_unlisten',
  '__thumbbar_gen',
  '__thumbbar_unlistens',
]

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) walk(full, out)
    else if (/\.(ts|vue)$/.test(name)) out.push(full)
  }
  return out
}

describe('事件监听收口源码边界', () => {
  it('src 里没有旧 window 哨兵键', () => {
    const offenders: string[] = []
    for (const file of walk(SRC_DIR)) {
      const text = readFileSync(file, 'utf8')
      for (const key of FORBIDDEN_WINDOW_KEYS) {
        if (text.includes(key)) offenders.push(`${relative(SRC_DIR, file)}: ${key}`)
      }
    }
    expect(offenders, offenders.join('\n')).toEqual([])
  })
})
