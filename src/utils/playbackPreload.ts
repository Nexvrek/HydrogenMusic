// 播放预载的档位与预载带取法。纯函数，状态在 services/playbackPreloader.ts，接线在 playerStore
import type { Track } from '@/types/track'

/** 往下一首方向预载几首。不给 0：开着预载却一首都不往下载，开关就没有意义 */
export const PRELOAD_NEXT_OPTIONS: readonly number[] = [1, 2, 3]
/** 往上一首方向预载几首。可以给 0，只想要下一首秒切的不必多占一份 */
export const PRELOAD_PREV_OPTIONS: readonly number[] = [0, 1, 2, 3]
export const DEFAULT_PRELOAD_NEXT = 1
export const DEFAULT_PRELOAD_PREV = 1
/** 每首预载多少秒：网络歌按"秒数 × 码率"下开头那一段，本地歌只探格式、解好第一块 */
export const DEFAULT_PRELOAD_SECONDS = 20

/** 设置文件是外部输入：认不出的档位回落默认 */
export function preloadNextCountOf(count: number): number {
  return PRELOAD_NEXT_OPTIONS.includes(count) ? count : DEFAULT_PRELOAD_NEXT
}

export function preloadPrevCountOf(count: number): number {
  return PRELOAD_PREV_OPTIONS.includes(count) ? count : DEFAULT_PRELOAD_PREV
}

/** 下一首方向在任何模式下到队尾都绕回队首（用户按下一首会绕）；上一首方向只有列表循环才绕，与传输键一致 */
export type PreloadWrap = { next: boolean; prev: boolean }

/** 预载带：从当前位置往两边，按用户连按下一首 / 上一首会依次到达的顺序各取若干首，下一首方向优先、两边交替排，排在前面的先预载。skip 的曲目（注定放不了的、本地灰歌）不占名额，跳过去接着找，与传输键的预判一样。同一首歌（keyOf 相同）只取一次，当前曲本身不取：重复入队的副本播的是同一个地址，不用另预载一份 */
export function preloadBand(
  list: readonly Track[],
  current: number,
  counts: { next: number; prev: number },
  wrap: PreloadWrap,
  skip: (track: Track) => boolean,
  keyOf: (track: Track) => string,
): Track[] {
  const length = list.length
  if (current < 0 || current >= length) return []
  const currentKey = keyOf(list[current])
  // 重复的副本在收集时就跳过、不占名额：先收满再去重的话，a b a b c 往下要 3 首只剩一首 b
  const collect = (step: 1 | -1, shouldWrap: boolean, count: number): Track[] => {
    const found: Track[] = []
    const keys = new Set([currentKey])
    for (let offset = 1; offset < length && found.length < count; offset += 1) {
      const raw = current + step * offset
      if (!shouldWrap && (raw < 0 || raw >= length)) break
      const track = list[((raw % length) + length) % length]
      const key = keyOf(track)
      if (skip(track) || keys.has(key)) continue
      keys.add(key)
      found.push(track)
    }
    return found
  }
  const next = collect(1, wrap.next, counts.next)
  const prev = collect(-1, wrap.prev, counts.prev)
  // 两个方向各自去过重了，这里只剩跨方向的重复：队列比两边要的首数加起来还短、绕一圈撞上了同一首
  const seen = new Set([currentKey])
  const band: Track[] = []
  for (let i = 0; i < Math.max(next.length, prev.length); i += 1) {
    for (const track of [next[i], prev[i]]) {
      if (track === undefined) continue
      const key = keyOf(track)
      if (seen.has(key)) continue
      seen.add(key)
      band.push(track)
    }
  }
  return band
}
