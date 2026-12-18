import { describe, expect, it } from 'vitest'
import {
  clampOfflineMvSeekTime,
  decideOfflineMvSeekSettlement,
  offlineMvSeekLockBlocks,
  shouldSuppressEndedOfflineMvSegment,
  offlineMvSegmentKey,
} from '@/utils/offlineMvPlayback'

const segment = { start: 10, end: 30, videoTiming: 3 }

describe('离线 MV seek 失败冷却锁', () => {
  const key = offlineMvSegmentKey(segment)
  const lock = { generation: 2, segmentKey: key, until: 1000 }

  it('冷却窗口内锁住失败段', () => {
    expect(offlineMvSeekLockBlocks(lock, 2, key, 500)).toBe(true)
  })

  it('其他段不受单段失败连坐', () => {
    const otherKey = offlineMvSegmentKey({ start: 40, end: 50, videoTiming: 0 })
    expect(offlineMvSeekLockBlocks(lock, 2, otherKey, 500)).toBe(false)
  })

  it('冷却到期后自动恢复尝试', () => {
    expect(offlineMvSeekLockBlocks(lock, 2, key, 1000)).toBe(false)
  })

  it('媒体会话重建（代次变化）后旧锁失效', () => {
    expect(offlineMvSeekLockBlocks(lock, 3, key, 500)).toBe(false)
  })

  it('无锁时不阻止', () => {
    expect(offlineMvSeekLockBlocks(null, 2, key, 500)).toBe(false)
  })
})

describe('离线 MV 结束段锁', () => {
  it('同一覆盖段仍位于视频尾部时抑制末帧重新显示', () => {
    const key = offlineMvSegmentKey(segment)
    expect(shouldSuppressEndedOfflineMvSegment(key, 12, segment, 12.2)).toBe(true)
  })

  it('向前 seek 超过同步容差后允许重新播放', () => {
    const key = offlineMvSegmentKey(segment)
    expect(shouldSuppressEndedOfflineMvSegment(key, 12, segment, 10)).toBe(false)
  })

  it('进入另一覆盖段时不沿用旧段结束锁', () => {
    const key = offlineMvSegmentKey(segment)
    expect(shouldSuppressEndedOfflineMvSegment(key, 12, { start: 40, end: 50, videoTiming: 0 }, 1)).toBe(false)
  })
})

describe('离线 MV seek 目标钳制', () => {
  it('metadata duration 可用时限制到视频范围', () => {
    expect(clampOfflineMvSeekTime(-2, 12)).toBe(0)
    expect(clampOfflineMvSeekTime(8, 12)).toBe(8)
    expect(clampOfflineMvSeekTime(15, 12)).toBe(12)
  })

  it('直播式无限 duration 时只保证目标非负且有限', () => {
    expect(clampOfflineMvSeekTime(15, Number.POSITIVE_INFINITY)).toBe(15)
    expect(clampOfflineMvSeekTime(Number.NaN, Number.POSITIVE_INFINITY)).toBe(0)
  })
})

describe('离线 MV seek settle 上限', () => {
  it('容差内直接完成', () => {
    expect(decideOfflineMvSeekSettlement(9.96, 10, 20, 0.08, 0, 3)).toBe('settled')
  })

  it('未到上限时继续重试，到达上限后不再重试', () => {
    expect(decideOfflineMvSeekSettlement(8, 10, 20, 0.08, 2, 3)).toBe('retry')
    expect(decideOfflineMvSeekSettlement(8, 10, 20, 0.08, 3, 3)).toBe('stop')
  })

  it('超限后接受靠近钳制边界的实际可用帧', () => {
    expect(decideOfflineMvSeekSettlement(11.7, 12, 12, 0.08, 3, 3)).toBe('accept-available')
  })

  it('超限后拒绝偏离目标过远或无效的媒体位置', () => {
    expect(decideOfflineMvSeekSettlement(2, 12, 12, 0.08, 3, 3)).toBe('stop')
    expect(decideOfflineMvSeekSettlement(Number.NaN, 12, 12, 0.08, 3, 3)).toBe('stop')
  })
})
