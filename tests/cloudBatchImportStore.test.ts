import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const mocks = vi.hoisted(() => ({ notices: [] as Array<{ text: string; type?: string }>, errorFileLog: vi.fn() }))
vi.mock('@/stores/noticeStore', () => ({
  useNoticeStore: () => ({ push: (text: string, options: { type?: string } = {}) => mocks.notices.push({ text, type: options.type }) }),
}))
vi.mock('@/utils/debug', () => ({ errorFileLog: mocks.errorFileLog }))

import { useCloudBatchImportStore } from '@/stores/cloudBatchImportStore'
import type { Track } from '@/types/track'

function track(id: string): Track {
  return { id, source: 'demo', title: id, artist: 'a', album: 'b', duration: 1, filePath: '' }
}

function request(pluginId: string, sourceKey: string, loader: () => Promise<{ tracks: Track[]; partial?: { reason: string } }>) {
  return {
    pluginId,
    sourceKey,
    sourceLabel: sourceKey,
    mode: { kind: 'selected-targets' as const, targets: [{ kind: 'liked' as const }] },
    loader,
    stores: {
      like: { likeMany: vi.fn(() => 1), flush: vi.fn(async () => true) },
      playlist: {
        playlists: [], addTracks: vi.fn(() => ({ status: 'ok' as const, added: 0 })),
        importTracks: vi.fn(() => 'p1'), flush: vi.fn(async () => true),
      },
    },
  }
}

beforeEach(() => {
  setActivePinia(createPinia())
  mocks.notices = []
  vi.clearAllMocks()
})

describe('cloudBatchImportStore', () => {
  it('同插件保存 FIFO，不同插件可并行', async () => {
    const store = useCloudBatchImportStore()
    const events: string[] = []
    let release!: () => void
    const first = request('a', 'one', async () => ({ tracks: [track('1')] }))
    first.stores.like.likeMany.mockImplementation(() => { events.push('a1-save'); return 1 })
    first.stores.like.flush.mockImplementation(async () => {
      events.push('a1-flush-start')
      await new Promise<void>(resolve => { release = resolve })
      events.push('a1-flush-end')
      return true
    })
    const second = request('a', 'two', async () => ({ tracks: [track('2')] }))
    second.stores.like.likeMany.mockImplementation(() => { events.push('a2-save'); return 1 })
    const other = request('b', 'three', async () => ({ tracks: [track('3')] }))
    other.stores.like.likeMany.mockImplementation(() => { events.push('b-save'); return 1 })

    store.enqueue(first)
    store.enqueue(second)
    store.enqueue(other)
    await vi.waitFor(() => expect(events).toContain('b-save'))
    expect(events).not.toContain('a2-save')
    release()
    await vi.waitFor(() => expect(store.activeCount).toBe(0))
    expect(events.indexOf('a2-save')).toBeGreaterThan(events.indexOf('a1-flush-end'))
  })

  // 一张专辑报上百首缺失时一首一条会把通知刷成墙，日志也逐条写；少量缺失照旧逐条提示
  it('缺失曲目逐条提示有上限，其余合成一条，日志只写一条', async () => {
    const store = useCloudBatchImportStore()
    const req = {
      ...request('a', 'album', async () => ({ tracks: [track('1')] })),
      missing: Array.from({ length: 1_000 }, (_, i) => ({ title: `缺${i}`, reason: '下架' })),
    }
    store.enqueue(req)
    await vi.waitFor(() => expect(store.activeCount).toBe(0))

    const missingNotices = mocks.notices.filter(n => n.text.includes('下架') || n.text.includes('无法导入'))
    expect(missingNotices.map(n => n.text)).toEqual(['缺0：下架', '缺1：下架', '缺2：下架', '另有 997 首无法导入'])
    const logs = mocks.errorFileLog.mock.calls.filter(call => call[1] === 'source-tracks-missing')
    expect(logs).toHaveLength(1)
    expect((logs[0][2] as Record<string, unknown>).count).toBe(1_000)
  })

  it('同来源并发请求共享一次 fetch', async () => {
    const store = useCloudBatchImportStore()
    const loader = vi.fn(async () => ({ tracks: [track('1')] }))
    store.enqueue(request('a', 'same', loader))
    store.enqueue(request('b', 'same', loader))
    await vi.waitFor(() => expect(store.activeCount).toBe(0))
    expect(loader).toHaveBeenCalledTimes(2) // pluginId 不同，来源池隔离

    const shared = vi.fn(async () => ({ tracks: [track('1')] }))
    store.enqueue(request('a', 'shared', shared))
    store.enqueue(request('a', 'shared', shared))
    await vi.waitFor(() => expect(store.activeCount).toBe(0))
    expect(shared).toHaveBeenCalledTimes(1)
  })

  it('部分结果进入 pendingDecisions，confirm 后继续，不创建上游取消', async () => {
    const store = useCloudBatchImportStore()
    const req = request('a', 'artist:1', async () => ({ tracks: [track('1')], partial: { reason: '第二页失败' } }))
    const id = store.enqueue(req)
    await vi.waitFor(() => expect(store.pendingDecisions).toHaveLength(1))
    expect(req.stores.like.likeMany).not.toHaveBeenCalled()
    expect(store.confirm(id)).toBe(true)
    await vi.waitFor(() => expect(store.activeCount).toBe(0))
    expect(req.stores.like.likeMany).toHaveBeenCalled()
  })

  it('获取整体失败按目标报告并 errorFileLog', async () => {
    const store = useCloudBatchImportStore()
    const id = store.enqueue(request('a', 'broken', async () => { throw new Error('boom') }))
    await vi.waitFor(() => expect(store.activeCount).toBe(0))
    const task = store.tasks.find(item => item.id === id)!
    expect(task.status).toBe('failed')
    expect(task.report?.results[0]).toMatchObject({ status: 'failure', count: 0 })
    expect(mocks.errorFileLog).toHaveBeenCalled()
  })
})
