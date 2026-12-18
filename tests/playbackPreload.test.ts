import { describe, it, expect } from 'vitest'
import type { Track } from '@/types/track'
import {
  DEFAULT_PRELOAD_NEXT,
  DEFAULT_PRELOAD_PREV,
  preloadBand,
  preloadNextCountOf,
  preloadPrevCountOf,
} from '@/utils/playbackPreload'

function t(id: string): Track {
  return {
    id,
    title: id,
    artist: 'artist',
    album: 'album',
    duration: 180,
    filePath: `C:\\music\\${id}.flac`,
    source: 'local',
  }
}

const list = ['a', 'b', 'c', 'd', 'e', 'f'].map(t)
const ids = (tracks: Track[]) => tracks.map(track => track.id)
const keyOf = (track: Track) => track.id
const none = () => false
const sequential = { next: true, prev: false }

describe('预载带', () => {
  it('下一首方向优先，两边交替排，各取设定的首数', () => {
    expect(ids(preloadBand(list, 2, { next: 2, prev: 2 }, sequential, none, keyOf))).toEqual(['d', 'b', 'e', 'a'])
    expect(ids(preloadBand(list, 2, { next: 3, prev: 1 }, sequential, none, keyOf))).toEqual(['d', 'b', 'e', 'f'])
    expect(ids(preloadBand(list, 2, { next: 1, prev: 0 }, sequential, none, keyOf))).toEqual(['d'])
  })

  // 用户在队尾按下一首会绕回队首，所以下一首方向一律绕；上一首在队首只有列表循环才绕，别的模式是回到本曲开头
  it('下一首方向到队尾绕回队首，上一首方向只有列表循环才绕', () => {
    expect(ids(preloadBand(list, 5, { next: 2, prev: 1 }, sequential, none, keyOf))).toEqual(['a', 'e', 'b'])
    expect(ids(preloadBand(list, 0, { next: 1, prev: 2 }, sequential, none, keyOf))).toEqual(['b'])
    expect(ids(preloadBand(list, 0, { next: 1, prev: 2 }, { next: true, prev: true }, none, keyOf))).toEqual(['b', 'f', 'e'])
  })

  // 传输键会跳过注定放不了的歌，预载也跟着跳，名额留给真正会到达的那几首
  it('跳过的曲目不占名额', () => {
    const skip = (track: Track) => track.id === 'd' || track.id === 'b'
    expect(ids(preloadBand(list, 2, { next: 2, prev: 1 }, sequential, skip, keyOf))).toEqual(['e', 'a', 'f'])
  })

  // 重复入队的副本播的是同一个地址，预载一份就够；当前曲自己正在用，不另备
  it('同一首歌只取一次，当前曲本身不取', () => {
    const repeated = [t('a'), t('b'), t('a'), t('b'), t('c')]
    expect(ids(preloadBand(repeated, 0, { next: 3, prev: 0 }, sequential, none, keyOf))).toEqual(['b', 'c'])
  })

  // 队列比两边要的首数加起来还短时，绕一圈会撞上另一边已经取到的那首
  it('短队列两边撞到同一首时只留一份', () => {
    const short = [t('a'), t('b'), t('c')]
    expect(ids(preloadBand(short, 1, { next: 2, prev: 2 }, { next: true, prev: true }, none, keyOf))).toEqual(['c', 'a'])
  })

  it('没有当前曲（下标越界）时不预载', () => {
    expect(preloadBand(list, -1, { next: 1, prev: 1 }, sequential, none, keyOf)).toEqual([])
    expect(preloadBand([], 0, { next: 1, prev: 1 }, sequential, none, keyOf)).toEqual([])
  })
})

describe('预载档位归一', () => {
  // 设置文件是外部输入，手改坏了不能让预载拿着 0 或 99 去跑
  it('认不出的档位回落默认', () => {
    expect(preloadNextCountOf(2)).toBe(2)
    expect(preloadNextCountOf(0)).toBe(DEFAULT_PRELOAD_NEXT)
    expect(preloadNextCountOf(99)).toBe(DEFAULT_PRELOAD_NEXT)
    expect(preloadPrevCountOf(0)).toBe(0)
    expect(preloadPrevCountOf(-1)).toBe(DEFAULT_PRELOAD_PREV)
    expect(preloadPrevCountOf(1.5)).toBe(DEFAULT_PRELOAD_PREV)
  })
})
