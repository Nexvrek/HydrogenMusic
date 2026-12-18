// 来源命名空间化的曲目身份（TrackKey）
//
// 不同来源的数字 id 会碰撞：本地库的 123 号和某个插件的 123 号是两首毫不相干的歌；所有"这两首是不是同一首"的比较、所有按曲目建键的存储（自定义曲绘/MV 映射/歌词黑名单/BPM 缓存键）一律使用 trackKey，禁止裸比较 track.id。
//
// 键格式：<source>:<id>，本地曲目是 local:42，云端曲目的 source 就是插件 id

/** 能算出 TrackKey 的最小形状（Track 与 CloudTrack 都满足） */
export interface TrackKeySource {
  id: string
  source: string
}

export function trackKey(t: TrackKeySource): string {
  return `${t.source}:${t.id}`
}

/** 从已建好的键里取回来源段。键格式的知识收在这个文件里，各处别自己拆字符串，将来改格式时能一处改完。形状非法返回空串，调用方按不属于任何来源处理 */
export function sourceOfKey(key: string): string {
  const colon = key.indexOf(':')
  return colon > 0 ? key.slice(0, colon) : ''
}

/** 判断两条曲目是否同一首（任一为空视为不同） */
export function sameTrack(
  a: TrackKeySource | null | undefined,
  b: TrackKeySource | null | undefined,
): boolean {
  return !!a && !!b && a.source === b.source && a.id === b.id
}
