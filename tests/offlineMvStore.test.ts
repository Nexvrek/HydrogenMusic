import { beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'

const mocks = vi.hoisted(() => ({
  loadAppData: vi.fn(),
  saveAppData: vi.fn(),
}))

vi.mock('@/services/appData', () => ({
  loadAppData: mocks.loadAppData,
  saveAppData: mocks.saveAppData,
}))
vi.mock('@/services/flushRegistry', () => ({ registerFlush: vi.fn() }))

import { useOfflineMvStore } from '@/stores/offlineMvStore'

const track = { id: '1', source: 'local' }

beforeEach(() => setActivePinia(createPinia()))

describe('离线 MV 状态', () => {
  it('时间轴匹配只决定当前是否播放，并返回命中的覆盖段', () => {
    const offlineMv = useOfflineMvStore()
    offlineMv.saveForTrack(track, 'C:/video.mp4', [{ start: 10, end: 20, videoTiming: 3 }])

    expect(offlineMv.resolveAtTime(5, track)).toEqual({ play: false, videoTime: 0, segment: null })
    expect(offlineMv.resolveAtTime(12, track)).toMatchObject({
      play: true,
      videoTime: 5,
      segment: { start: 10, end: 20, videoTiming: 3 },
    })
    expect(offlineMv.resolveAtTime(20, track)).toEqual({ play: false, videoTime: 0, segment: null })
  })

  it('视频自然结束只停止当前显示，不关闭 MV 总开关', () => {
    const offlineMv = useOfflineMvStore()
    offlineMv.enabled = true
    offlineMv.segmentActive = true
    offlineMv.activeSegment = { start: 10, end: 20, videoTiming: 3 }
    offlineMv.playerPanelVisible = false

    offlineMv.stopActiveSegment()

    expect(offlineMv.enabled).toBe(true)
    expect(offlineMv.segmentActive).toBe(false)
    expect(offlineMv.activeSegment).toBeNull()
    expect(offlineMv.playerPanelVisible).toBe(true)
  })

  it('切歌清理旧视频运行态时保留 MV 总开关', () => {
    const offlineMv = useOfflineMvStore()
    offlineMv.enabled = true
    offlineMv.segmentActive = true
    offlineMv.activeSegment = { start: 10, end: 20, videoTiming: 3 }

    offlineMv.stopActiveSegment()

    expect(offlineMv.enabled).toBe(true)
    expect(offlineMv.segmentActive).toBe(false)
    expect(offlineMv.activeSegment).toBeNull()
  })

  it('关闭总开关同时清理当前视频状态', () => {
    const offlineMv = useOfflineMvStore()
    offlineMv.enabled = true
    offlineMv.segmentActive = true

    offlineMv.disable()

    expect(offlineMv.enabled).toBe(false)
    expect(offlineMv.segmentActive).toBe(false)
  })
})

// 导入候选事务：并发提交不丢失更新 / 写盘期间删除不被复活
describe('offlineMvStore 候选事务', () => {
  const trackA = { id: 'a', source: 'local' as const }
  const trackB = { id: 'b', source: 'local' as const }

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.loadAppData.mockResolvedValue({ status: 'missing' })
    mocks.saveAppData.mockResolvedValue(true)
  })

  // 并发提交若各自提前构造整表候选，后落盘的旧快照会覆盖先提交的条目。
  // 事务队列让候选构造推迟到轮到执行时、基于前一事务已提交的最新内存
  it('并发提交两首歌不丢失更新', async () => {
    const store = useOfflineMvStore()
    await store.hydrate()

    const [okA, okB] = await Promise.all([
      store.commitForTrack(trackA, 'C:\\a.mp4', []),
      store.commitForTrack(trackB, 'C:\\b.mp4', []),
    ])

    expect(okA).toBe(true)
    expect(okB).toBe(true)
    // 内存与最后一次落盘 payload 都同时含两条
    expect(Object.keys(store.entriesByTrack).sort()).toEqual(['local:a', 'local:b'])
    const lastPayload = mocks.saveAppData.mock.calls.at(-1)![1] as Record<string, unknown>
    expect(Object.keys(lastPayload).sort()).toEqual(['local:a', 'local:b'])
  })

  // 成功提交只合并自己的条目而非整表覆盖：写盘等待期间其他曲目的删除不被候选快照复活
  it('提交写盘期间删除其他 MV 不被复活', async () => {
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded',
      data: { 'local:b': { trackKey: 'local:b', videoPath: 'C:\\b.mp4', timing: [] } },
    })
    let resolveSave!: (ok: boolean) => void
    mocks.saveAppData.mockReturnValueOnce(new Promise<boolean>(resolve => { resolveSave = resolve }))
    const store = useOfflineMvStore()
    await store.hydrate()

    const commit = store.commitForTrack(trackA, 'C:\\a.mp4', [])
    await new Promise(resolve => setTimeout(resolve, 0)) // 让事务进入写盘等待
    store.removeForTrack(trackB) // 写盘期间用户删除 B 的 MV
    resolveSave(true)

    expect(await commit).toBe(true)
    expect(store.entriesByTrack['local:a']).toBeDefined()
    expect(store.entriesByTrack['local:b']).toBeUndefined() // 删除不被候选整表覆盖复活
  })

  it('写盘失败不提交内存', async () => {
    mocks.saveAppData.mockResolvedValue(false)
    const store = useOfflineMvStore()
    await store.hydrate()

    expect(await store.commitForTrack(trackA, 'C:\\a.mp4', [])).toBe(false)
    expect(store.entriesByTrack['local:a']).toBeUndefined()
    expect(store.saveFailed).toBe(true)
  })

  // 退出语义：flush 排进 commitChain 尾部，快照必在所有在途提交之后拍，不然退出时 flush 抢先拿旧内存排队，后落盘的旧快照会把刚提交的导入盖掉
  it('flush 排在在途提交之后，最终盘上含提交结果', async () => {
    let resolveSave!: (ok: boolean) => void
    mocks.saveAppData.mockReturnValueOnce(new Promise<boolean>(resolve => { resolveSave = resolve }))
    const store = useOfflineMvStore()
    await store.hydrate()

    const commit = store.commitForTrack(trackA, 'C:\\a.mp4', [])
    await new Promise(resolve => setTimeout(resolve, 0)) // 事务进入写盘等待
    const flushed = store.flush() // 退出 flush 在提交完成前发起
    resolveSave(true)

    expect(await commit).toBe(true)
    expect(await flushed).toBe(true)
    // flush 的快照拍在提交内存之后：最后一次落盘（若发生）必含导入结果
    const lastPayload = mocks.saveAppData.mock.calls.at(-1)![1] as Record<string, unknown>
    expect(Object.keys(lastPayload)).toContain('local:a')
  })

  // 候选事务成功后内容没变的重复保存直接跳过：不做重复 I/O，也不会出现"导入完成"后一次多余保存失败弹"保存失败"的自相矛盾
  it('内容未变化的重复保存被跳过', async () => {
    const store = useOfflineMvStore()
    await store.hydrate()

    expect(await store.commitForTrack(trackA, 'C:\\a.mp4', [])).toBe(true)
    const callsAfterCommit = mocks.saveAppData.mock.calls.length
    expect(await store.flush()).toBe(true) // 内容与已落盘一致
    expect(mocks.saveAppData.mock.calls.length).toBe(callsAfterCommit) // 没有再写一次
  })

  // 内容一致的快路径也要清旧的失败标记：盘上就是这份内容，失败态已经不成立，不能让红字挂一辈子
  it('内容一致的快路径清除旧保存失败标记', async () => {
    const store = useOfflineMvStore()
    await store.hydrate()
    expect(await store.commitForTrack(trackA, 'C:\\a.mp4', [])).toBe(true)

    store.saveFailed = true // 之后某次保存失败留下的标记
    expect(await store.flush()).toBe(true) // 内容与已落盘一致，快路径
    expect(store.saveFailed).toBe(false)
  })

  // 防抖保存也必须进 commitChain：链外写入带旧快照排队，赶上 flush 内容去重跳过时，最后落盘的旧快照会盖掉刚提交的导入
  it('防抖保存已排队时导入提交不被旧快照覆盖', async () => {
    vi.useFakeTimers()
    try {
      mocks.loadAppData.mockResolvedValue({
        status: 'loaded',
        data: { 'local:b': { trackKey: 'local:b', videoPath: 'C:\\b.mp4', timing: [] } },
      })
      const store = useOfflineMvStore()
      await store.hydrate()

      store.addTimingSegment({ id: 'b', source: 'local' }, { start: 0, end: 5, videoTiming: 0 }) // 触发防抖
      await nextTick() // watch 回调执行，防抖 timer 排上
      let resolveSave!: (ok: boolean) => void
      mocks.saveAppData.mockReturnValueOnce(new Promise<boolean>(resolve => { resolveSave = resolve }))
      const commit = store.commitForTrack(trackA, 'C:\\a.mp4', []) // 候选写盘挂起
      await Promise.resolve()
      await Promise.resolve()
      vi.advanceTimersByTime(1000) // 防抖到期，persist 排进链（在候选之后）
      const flushed = store.flush() // 退出 flush 再排最后
      resolveSave(true)

      expect(await commit).toBe(true)
      expect(await flushed).toBe(true)
      // 最后一次真实落盘必含导入结果与轴编辑，旧快照不可能盖到最后
      const lastPayload = mocks.saveAppData.mock.calls.at(-1)![1] as Record<string, { timing: unknown[] }>
      expect(Object.keys(lastPayload).sort()).toEqual(['local:a', 'local:b'])
      expect(lastPayload['local:b'].timing).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })
})
