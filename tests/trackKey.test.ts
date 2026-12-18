import { describe, it, expect } from 'vitest'
import { trackKey, sameTrack } from '@/utils/trackKey'

describe('trackKey', () => {
  it('生成平台命名空间键', () => {
    expect(trackKey({ id: '42', source: 'local' })).toBe('local:42')
    expect(trackKey({ id: '1968493', source: 'demo' })).toBe('demo:1968493')
  })

  it('跨平台同 id 不是同一首歌', () => {
    const local = { id: '123', source: 'local' }
    const cloud = { id: '123', source: 'demo' }
    expect(trackKey(local)).not.toBe(trackKey(cloud))
    expect(sameTrack(local, cloud)).toBe(false)
  })

  it('同平台同 id 是同一首歌', () => {
    expect(sameTrack({ id: '7', source: 'demo' }, { id: '7', source: 'demo' })).toBe(true)
  })

  it('任一为空视为不同', () => {
    expect(sameTrack(null, { id: '1', source: 'local' })).toBe(false)
    expect(sameTrack({ id: '1', source: 'local' }, undefined)).toBe(false)
    expect(sameTrack(null, null)).toBe(false)
  })
})
