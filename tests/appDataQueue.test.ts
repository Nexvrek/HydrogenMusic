import { describe, it, expect, vi, beforeEach } from 'vitest'

// ── 依赖打桩 ──
// invoke 换成可控延迟版：每次调用记录 (name, data)，resolve 时机由测试控制
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}))

import { invoke } from '@tauri-apps/api/core'
import { saveAppData, flushAppData } from '@/services/appData'

const invokeMock = vi.mocked(invoke)

/** 手动控制 resolve/reject 的 deferred */
function deferred<T = unknown>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** 让微任务队列跑空（promise 链推进用，不涉及计时器） */
async function flushMicrotasks() {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('appData 保存队列', () => {
  it('同名保存严格串行：前一次未落盘时后一次不发起 invoke', async () => {
    const first = deferred()
    const second = deferred()
    invokeMock.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)

    const p1 = saveAppData('mv', { v: 1 })
    const p2 = saveAppData('mv', { v: 2 })
    await flushMicrotasks()

    // 第一次在途，第二次必须还没发起（不交叠）
    expect(invokeMock).toHaveBeenCalledTimes(1)
    expect(invokeMock).toHaveBeenCalledWith('save_app_data', { name: 'mv', data: { v: 1 } })

    first.resolve({})
    await flushMicrotasks()
    // 第一次完成后第二次才发起，且按提交顺序带 v:2
    expect(invokeMock).toHaveBeenCalledTimes(2)
    expect(invokeMock).toHaveBeenLastCalledWith('save_app_data', { name: 'mv', data: { v: 2 } })

    second.resolve({})
    expect(await p1).toBe(true)
    expect(await p2).toBe(true)
  })

  it('异名保存并行：互不等待', async () => {
    const a = deferred()
    const b = deferred()
    invokeMock.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise)

    void saveAppData('mv', { v: 1 })
    void saveAppData('library', { v: 2 })
    await flushMicrotasks()

    // 两个不同文件名的保存同时在途
    expect(invokeMock).toHaveBeenCalledTimes(2)
    a.resolve({})
    b.resolve({})
  })

  it('失败 resolve(false) 且队列继续，不 reject', async () => {
    invokeMock
      .mockRejectedValueOnce(new Error('磁盘炸了'))
      .mockResolvedValueOnce({})

    const p1 = saveAppData('mv', { v: 1 })
    const p2 = saveAppData('mv', { v: 2 })

    // 失败不抛出，fire-and-forget 调用点不需要 catch
    expect(await p1).toBe(false)
    // 队列不因失败中断，下一次照常发起并成功
    expect(await p2).toBe(true)
    expect(invokeMock).toHaveBeenCalledTimes(2)
  })

  it('flushAppData 等到全部在途保存落盘', async () => {
    const slow = deferred()
    invokeMock.mockReturnValueOnce(slow.promise)

    void saveAppData('mv', { v: 1 })
    let flushed = false
    const flushP = flushAppData().then(() => {
      flushed = true
    })
    await flushMicrotasks()

    // 保存还在途，flush 不能提前返回
    expect(flushed).toBe(false)
    slow.resolve({})
    await flushP
    expect(flushed).toBe(true)
  })

  it('flushAppData 会继续等待 flush 期间追加的保存', async () => {
    const first = deferred<void>()
    const second = deferred<void>()
    invokeMock
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise)

    void saveAppData('mv', { version: 1 })
    const flushP = flushAppData()
    await Promise.resolve()
    void saveAppData('mv', { version: 2 })

    first.resolve()
    await Promise.resolve()
    let flushed = false
    void flushP.then(() => { flushed = true })
    await Promise.resolve()
    expect(flushed).toBe(false)

    second.resolve()
    await flushP
    expect(flushed).toBe(true)
  })
})
