import { describe, expect, it } from 'vitest'

import { isReactiveLocalSource, parseQueueSource, sameQueueSource } from '@/types/queue'
import type { QueueSource } from '@/types/queue'

const library: QueueSource = { kind: 'local-library', filter: null }
const liked: QueueSource = { kind: 'local-liked', filter: null }
const playlist: QueueSource = { kind: 'local-playlist', id: 'p1', filter: null }
const cloud: QueueSource = { kind: 'cloud', pluginId: 'demo', list: 'playlist', id: 'c1' }

describe('sameQueueSource', () => {
  it('null 与 kind 不同一律 false', () => {
    expect(sameQueueSource(null, library)).toBe(false)
    expect(sameQueueSource(library, liked)).toBe(false)
    expect(sameQueueSource(playlist, cloud)).toBe(false)
  })

  // if 链漏了这个 kind 会让两个歌单来源掉进 cloud 分支恒 false，正在播放的歌单加歌/删歌/删单队列全都不跟随。这条测试钉住接线本身
  it('local-playlist 按歌单 id 与 filter 比较', () => {
    expect(sameQueueSource(playlist, { kind: 'local-playlist', id: 'p1', filter: null })).toBe(true)
    expect(sameQueueSource(playlist, { kind: 'local-playlist', id: 'p2', filter: null })).toBe(false)
    expect(sameQueueSource(
      playlist,
      { kind: 'local-playlist', id: 'p1', filter: { type: 'artist', artist: 'a' } },
    )).toBe(false)
  })

  it('local-library 比较 filter', () => {
    expect(sameQueueSource(library, { kind: 'local-library', filter: null })).toBe(true)
    expect(sameQueueSource(
      { kind: 'local-library', filter: { type: 'artist', artist: 'a' } },
      { kind: 'local-library', filter: { type: 'artist', artist: 'a' } },
    )).toBe(true)
    expect(sameQueueSource(
      { kind: 'local-library', filter: { type: 'artist', artist: 'a' } },
      { kind: 'local-library', filter: { type: 'artist', artist: 'b' } },
    )).toBe(false)
    expect(sameQueueSource(
      { kind: 'local-library', filter: { type: 'album', album: 'x', artist: 'a' } },
      { kind: 'local-library', filter: null },
    )).toBe(false)
  })

  it('local-liked 比较 filter', () => {
    expect(sameQueueSource(liked, { kind: 'local-liked', filter: null })).toBe(true)
    expect(sameQueueSource(
      liked,
      { kind: 'local-liked', filter: { type: 'artist', artist: 'a' } },
    )).toBe(false)
  })

  it('cloud 比较 pluginId、list 与 id', () => {
    expect(sameQueueSource(cloud, { kind: 'cloud', pluginId: 'demo', list: 'playlist', id: 'c1' })).toBe(true)
    expect(sameQueueSource(cloud, { kind: 'cloud', pluginId: 'other', list: 'playlist', id: 'c1' })).toBe(false)
    expect(sameQueueSource(cloud, { kind: 'cloud', pluginId: 'demo', list: 'album', id: 'c1' })).toBe(false)
    expect(sameQueueSource(cloud, { kind: 'cloud', pluginId: 'demo', list: 'playlist', id: 'c2' })).toBe(false)
  })
})

describe('isReactiveLocalSource', () => {
  it('三种本地来源为真（含 local-playlist），cloud 与 null 为假', () => {
    expect(isReactiveLocalSource(library)).toBe(true)
    expect(isReactiveLocalSource(liked)).toBe(true)
    expect(isReactiveLocalSource(playlist)).toBe(true)
    expect(isReactiveLocalSource(cloud)).toBe(false)
    expect(isReactiveLocalSource(null)).toBe(false)
  })
})

describe('parseQueueSource', () => {
  it('四种合法来源解析回原形', () => {
    expect(parseQueueSource(library)).toEqual(library)
    expect(parseQueueSource(liked)).toEqual(liked)
    expect(parseQueueSource(playlist)).toEqual(playlist)
    expect(parseQueueSource(cloud)).toEqual(cloud)
  })

  it('带 filter 的本地来源解析回原形', () => {
    const filtered: QueueSource = {
      kind: 'local-playlist',
      id: 'p1',
      filter: { type: 'album', album: 'x', artist: 'a' },
    }
    expect(parseQueueSource(filtered)).toEqual(filtered)
    const likedFiltered: QueueSource = { kind: 'local-liked', filter: { type: 'artist', artist: 'a' } }
    expect(parseQueueSource(likedFiltered)).toEqual(likedFiltered)
  })

  // 旧 session 可能没有 filter 字段，也可能带着不再使用的 query 字段。
  // 两种旧数据都要平滑恢复成无过滤来源，不能整个丢掉
  it('旧 session 形状宽容：缺 filter 当 null，多余 query 忽略', () => {
    expect(parseQueueSource({ kind: 'local-liked' })).toEqual(liked)
    expect(parseQueueSource({ kind: 'local-playlist', id: 'p1' })).toEqual(playlist)
    expect(parseQueueSource({ kind: 'local-library', query: '', filter: null })).toEqual(library)
    expect(parseQueueSource({ kind: 'local-liked', query: '' })).toEqual(liked)
  })

  it('损坏输入只丢来源不抛错', () => {
    expect(parseQueueSource(null)).toBeNull()
    expect(parseQueueSource('junk')).toBeNull()
    expect(parseQueueSource({ kind: 'local-playlist', id: '', filter: null })).toBeNull()
    expect(parseQueueSource({ kind: 'local-playlist', filter: null })).toBeNull()
    expect(parseQueueSource({ kind: 'cloud', pluginId: 'demo', list: 'nope', id: 'x' })).toBeNull()
    expect(parseQueueSource({ kind: 'unknown' })).toBeNull()
    // filter 形状非法＝来源元数据损坏，丢整个来源（缺失才是宽容路径，两者不能混）
    expect(parseQueueSource({ kind: 'local-library', filter: 'junk' })).toBeNull()
    expect(parseQueueSource({ kind: 'local-liked', filter: { type: 'artist' } })).toBeNull()
    expect(parseQueueSource({ kind: 'local-playlist', id: 'p1', filter: { type: 'album', album: 'x' } })).toBeNull()
  })
})
