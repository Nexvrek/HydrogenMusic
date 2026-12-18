import { beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import type { InvokeArgs } from '@tauri-apps/api/core'

// 绑生产签名：日志函数改参数表时这里一起红
const logs = vi.hoisted(() => ({
  errorFileLog: vi.fn<typeof import('@/utils/debug')['errorFileLog']>(async () => {}),
  debugFileLog: vi.fn<typeof import('@/utils/debug')['debugFileLog']>(async () => {}),
}))
vi.mock('@/utils/debug', async importOriginal => ({
  ...(await importOriginal<typeof import('@/utils/debug')>()),
  errorFileLog: logs.errorFileLog,
  debugFileLog: logs.debugFileLog,
}))
// 这里拉起的是真的 playerStore，连着真的音频层：它会监听引擎事件、往引擎发命令。测试里没有原生引擎，给一条什么都不做的总线，其余命令照旧
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async () => () => {}),
}))
vi.mock('@tauri-apps/api/core', async importOriginal => {
  const original = await importOriginal<typeof import('@tauri-apps/api/core')>()
  return {
    ...original,
    // invoke 的返回类型是调用方指定的泛型，桩给不出任意的 T，这里如实写 unknown
    invoke: vi.fn(async (cmd: string, args?: InvokeArgs): Promise<unknown> =>
      cmd.startsWith('audio_') ? undefined : original.invoke(cmd, args)),
  }
})

import { useOnlineMvStore } from '@/stores/onlineMvStore'
import { useOfflineMvStore } from '@/stores/offlineMvStore'
import { usePlayerStore } from '@/stores/playerStore'
import type { OnlineMvPlaybackVM, OnlineMvSummaryVM } from '@/types/cloudVM'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(res => { resolve = res })
  return { promise, resolve }
}

const first: OnlineMvSummaryVM = {
  id: '1',
  name: 'FIRST',
  coverSmall: null,
  byline: null,
}

const second: OnlineMvSummaryVM = {
  id: '2',
  name: 'SECOND',
  coverSmall: null,
  byline: null,
}

function onlineMvPlayback(title: string, quality: number): OnlineMvPlaybackVM {
  return { title, poster: null, sources: [{ url: `https://example.com/${title}.mp4`, quality }] }
}

beforeEach(() => setActivePinia(createPinia()))

describe('在线 MV 请求代次', () => {
  it('快速打开两个 MV 时旧响应不能覆盖最后一次选择', async () => {
    const store = useOnlineMvStore()
    const a = deferred<OnlineMvPlaybackVM | null>()
    const b = deferred<OnlineMvPlaybackVM | null>()

    const firstPlay = store.play('demo', first, () => a.promise)
    const secondPlay = store.play('qq', second, () => b.promise)
    b.resolve(onlineMvPlayback('SECOND', 1080))
    await secondPlay
    a.resolve(onlineMvPlayback('FIRST', 720))
    await firstPlay

    expect(store.currentId).toBe('2')
    expect(store.currentPlatform).toBe('qq')
    expect(store.title).toBe('SECOND')
    expect(store.sources[0]?.quality).toBe(1080)
  })

  it('关闭播放器后在途响应不能重新写回或打开', async () => {
    const store = useOnlineMvStore()
    const pending = deferred<OnlineMvPlaybackVM | null>()
    const opening = store.play('demo', first, () => pending.promise)

    store.close()
    pending.resolve(onlineMvPlayback('FIRST', 1080))
    await opening

    expect(store.open).toBe(false)
    expect(store.currentId).toBeNull()
    expect(store.currentPlatform).toBeNull()
    expect(store.sources).toEqual([])
  })

  it('打开任意平台在线 MV 时停止播放面板内的离线 MV', async () => {
    const store = useOnlineMvStore()
    const offlineMv = useOfflineMvStore()
    offlineMv.enabled = true
    offlineMv.segmentActive = true
    offlineMv.playerPanelVisible = false

    await store.play('demo-b', first, async () => onlineMvPlayback('FIRST', 720))

    expect(offlineMv.enabled).toBe(false)
    expect(offlineMv.segmentActive).toBe(false)
    expect(offlineMv.playerPanelVisible).toBe(true)
    expect(store.currentPlatform).toBe('demo-b')
  })

  // 默认暂停的作用域是播放器会话：closed→open 只暂停一次，会话内切换 MV 是用户手动操作，不撤销已做出的叠加播放表态
  it('A 切 B 不再次暂停歌曲：用户叠加表态在切换后保留', async () => {
    const store = useOnlineMvStore()
    const player = usePlayerStore()
    let pauseCalls = 0
    player.pauseForOnlineMv = () => { pauseCalls++ }

    player.desiredPlaying = true
    await store.play('demo', first, async () => onlineMvPlayback('FIRST', 720))
    expect(pauseCalls).toBe(1) // closed→open 默认暂停一次

    // 用户主动播放歌曲（叠加），然后切换到另一条 MV
    player.desiredPlaying = true
    await store.play('demo', second, async () => onlineMvPlayback('SECOND', 1080))
    expect(pauseCalls).toBe(1) // 会话内切换不再暂停
    expect(store.currentId).toBe('2')

    // 关闭后重新打开：新会话，重新获得默认暂停权
    store.close()
    await store.play('demo', first, async () => onlineMvPlayback('FIRST', 720))
    expect(pauseCalls).toBe(2)
  })

  // "MV 期间用户自己表态就不再自动恢复"这条语义由 playerStore 负责（代按标记 mvIntentRestore），MV store 这边不持有任何播放意图，对应用例见 tests/playRace.test.ts「MV 代按暂停后用户又显式暂停」
})

// 三态各走各的：作废不是故障（不进错误日志），真失败的日志要记得下原因，不能记成"没有源"
describe('在线 MV 地址三态', () => {
  beforeEach(() => vi.clearAllMocks())

  // 真实的插件调用失败是 Rust 交回来的结构化对象，不是 Error：直接 String 会记成 [object Object]
  it('真失败：进错误态，错误日志里是原因', async () => {
    const store = useOnlineMvStore()
    await store.play('demo', first, () => Promise.reject({ kind: 'pluginError', message: 'network down' }))

    expect(store.loading).toBe(false)
    expect(store.error).toBe('MV 播放地址获取失败')
    expect(logs.errorFileLog).toHaveBeenCalledWith('online-mv', 'load-failed', expect.objectContaining({ error: 'pluginError: network down' }))
  })

  it('作废（登出、插件被停用）：界面收在错误态不转圈，但不进错误日志', async () => {
    const store = useOnlineMvStore()
    await store.play('demo', first, async () => undefined)

    expect(store.loading).toBe(false)
    expect(store.error).toBe('MV 播放地址获取失败')
    expect(logs.errorFileLog).not.toHaveBeenCalled()
    expect(logs.debugFileLog).toHaveBeenCalledWith('online-mv', 'load-voided', expect.anything())
  })

  it('插件说没有可播的源：照旧记成 empty-sources', async () => {
    const store = useOnlineMvStore()
    await store.play('demo', first, async () => null)

    expect(store.error).toBe('MV 播放地址获取失败')
    expect(logs.errorFileLog).toHaveBeenCalledWith('online-mv', 'load-failed', expect.objectContaining({ error: 'empty-sources' }))
  })
})
