import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  providers: new Map<string, { displayName: string }>(),
}))

vi.mock('@/services/cloudProviders', () => ({
  getProvider: (id: string | null) => (id ? mocks.providers.get(id) ?? null : null),
  listProviders: () => [...mocks.providers.values()],
}))

import { getSourceLabel } from '@/utils/trackInfo'
import type { Track } from '@/types/track'

function track(partial: Partial<Track>): Track {
  return {
    id: '1',
    title: '歌',
    artist: '歌手',
    album: '专辑',
    duration: 100,
    filePath: '',
    source: 'local',
    ...partial,
  }
}

beforeEach(() => {
  mocks.providers = new Map([['demo', { displayName: '示例插件' }]])
})

// 来源记在两个不同字段上，优先级不能搞反：喜欢列表里的云端曲目只看 originSource 会被显示成"本地"
describe('曲目来源标签', () => {
  it('纯本地文件显示本地', () => {
    expect(getSourceLabel(track({ source: 'local', filePath: 'C:\\a.flac' }))).toBe('本地')
  })

  it('云端曲目看 source，显示插件名', () => {
    expect(getSourceLabel(track({ source: 'demo' }))).toBe('示例插件')
  })

  it('下载到本地的文件 source 是 local，来源看 originSource', () => {
    expect(
      getSourceLabel(track({ source: 'local', filePath: 'C:\\a.flac', originSource: 'demo' })),
    ).toBe('示例插件')
  })

  it('插件卸载后退回 id，不谎称本地', () => {
    mocks.providers = new Map()
    expect(getSourceLabel(track({ source: 'demo' }))).toBe('demo')
  })

  it('originSource 显式写成 local 时按本地处理', () => {
    expect(getSourceLabel(track({ source: 'local', originSource: 'local' }))).toBe('本地')
  })
})
