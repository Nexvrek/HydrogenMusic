import { describe, expect, it } from 'vitest'
import { shouldCollapsePlayerFrame, theoreticalLyricWidth } from '@/utils/playerLayout'

describe('播放器自适应布局', () => {
  it('按展开布局下歌词区的理论宽度计算', () => {
    expect(theoreticalLyricWidth(1024, 672)).toBeCloseTo(611.76)
  })

  it('歌词区不足窗口宽度一半时才收起 player-frame', () => {
    expect(shouldCollapsePlayerFrame(1100, 1000)).toBe(false)
    expect(shouldCollapsePlayerFrame(1099, 1000)).toBe(true)
  })
})
