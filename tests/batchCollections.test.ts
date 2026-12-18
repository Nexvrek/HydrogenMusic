import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ errorFileLog: vi.fn() }))
vi.mock('@/utils/debug', () => ({ errorFileLog: mocks.errorFileLog }))

import { collectTracksToTargets, formatBatchCollectionResults } from '@/services/batchCollections'
import type { Track } from '@/types/track'

function track(id: string): Track {
  return { id, source: 'demo', title: id, artist: 'a', album: 'b', duration: 1, filePath: '' }
}

function stores() {
  const playlistRecords = [{ id: 'p1' }, { id: 'p2' }]
  return {
    like: { likeMany: vi.fn(() => 2), flush: vi.fn(async () => true) },
    playlist: {
      playlists: playlistRecords,
      addTracks: vi.fn((id: string) => ({ status: 'ok' as const, added: id === 'p1' ? 2 : 1 })),
      flush: vi.fn(async () => true),
    },
  }
}

describe('batchCollections', () => {
  // 日志 mock 是整个文件共用的，不清的话前一条用例留下的调用会让后面"写了错误日志"的断言恒真
  beforeEach(() => mocks.errorFileLog.mockClear())

  it('目标任一缺失时整体零修改', async () => {
    const state = stores()
    const report = await collectTracksToTargets([track('1')], [
      { kind: 'liked' },
      { kind: 'playlist', id: 'missing', name: '不存在' },
    ], state)

    expect(state.like.likeMany).not.toHaveBeenCalled()
    expect(state.playlist.addTracks).not.toHaveBeenCalled()
    expect(report.results.every(result => result.status === 'failure')).toBe(true)
    expect(mocks.errorFileLog).toHaveBeenCalled()
  })

  it('喜欢与多个歌单分别只 flush 一次，按目标报告数量', async () => {
    const state = stores()
    const report = await collectTracksToTargets([track('1'), track('2')], [
      { kind: 'liked' },
      { kind: 'playlist', id: 'p1', name: '甲' },
      { kind: 'playlist', id: 'p2', name: '乙' },
    ], state)

    expect(state.like.flush).toHaveBeenCalledTimes(1)
    expect(state.playlist.flush).toHaveBeenCalledTimes(1)
    expect(report.results).toEqual([
      { target: { kind: 'liked' }, status: 'success', count: 2 },
      { target: { kind: 'playlist', id: 'p1', name: '甲' }, status: 'success', count: 2 },
      { target: { kind: 'playlist', id: 'p2', name: '乙' }, status: 'success', count: 1 },
    ])
  })

  it('保存失败不报告成功并写错误日志', async () => {
    const state = stores()
    state.like.flush.mockResolvedValue(false)
    const report = await collectTracksToTargets([track('1')], [{ kind: 'liked' }], state)
    expect(report.results[0]).toMatchObject({ status: 'failure', reason: '喜欢数据保存失败' })
    expect(mocks.errorFileLog).toHaveBeenCalled()
  })

  it('全重复使用固定文案', () => {
    expect(formatBatchCollectionResults([
      { target: { kind: 'liked' }, status: 'success', count: 0 },
      { target: { kind: 'playlist', id: 'p1', name: '甲' }, status: 'success', count: 0 },
    ])).toBe('目标中均已存在，未新增')
  })
})
