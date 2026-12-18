import type { CloudTrackSnapshot, Track } from '@/types/track'
import { trackKey } from '@/utils/trackKey'

// 云端曲目展示快照的读入校验，歌单与喜欢两个持久化边界共用同一口径

/** trackKey 的合法形状：source:id，两段都非空。原型属性名（toString 这类）与空段键在这里被挡下，它们进了成员列表会变成正常 UI 删不掉的假条目 */
export function isTrackKeyShape(key: string): boolean {
  const colon = key.indexOf(':')
  return colon > 0 && colon < key.length - 1
}

/** 会打到对象原型链上的键一律拒收：obj['__proto__'] = x 这种赋值语法走的是原型 setter 而不是建自有属性，桶或成员会静默消失，draft[id] 还会从 Object.prototype 读出真值把没加入的歌单显示成已勾选 */
export function isSafeObjectKey(key: string): boolean {
  return key !== '__proto__' && key !== 'constructor' && key !== 'prototype'
}

function isNamedRef(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const r = value as Record<string, unknown>
  return typeof r.id === 'string' && typeof r.name === 'string'
}

// 音质档位到采样率的映射（键是插件声明的档位名，值是赫兹数）
function isSampleRateMap(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  return Object.values(value as Record<string, unknown>).every(v => typeof v === 'number')
}

/** 校验并归一化一条快照，非法返回 null。key 是快照池的 map 键，必须等于快照自述身份的 trackKey，否则产出的曲目移除时会按错误身份查询，形成删不掉的条目；source='local' 的伪本地快照由调用方先行丢弃（本地曲目从不拍快照），这里按普通非法处理。artists/albumInfo/playable 这几个字段缺失时按缺省回填而不是判非法：早期版本落盘的快照没有它们，这里是读入边界的一次性迁移点，归一化后内存与再落盘都是完整形状 */
export function sanitizeCloudSnapshot(key: string, value: unknown): CloudTrackSnapshot | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const s = value as Record<string, unknown>
  const valid = typeof s.id === 'string'
    && typeof s.source === 'string'
    && s.source !== 'local'
    && key === trackKey({ source: s.source, id: s.id })
    && typeof s.title === 'string'
    && typeof s.artist === 'string'
    && typeof s.album === 'string'
    && typeof s.duration === 'number'
    && typeof s.coverUrl === 'string'
    && (s.artists === undefined || (Array.isArray(s.artists) && s.artists.every(isNamedRef)))
    && (s.albumInfo === undefined || s.albumInfo === null || isNamedRef(s.albumInfo))
    && (s.playable === undefined || typeof s.playable === 'boolean')
    && (s.unplayableReason === undefined || s.unplayableReason === null || typeof s.unplayableReason === 'string')
    && (s.qualitySr === undefined || isSampleRateMap(s.qualitySr))
  if (!valid) return null
  return {
    id: s.id as string,
    source: s.source as string,
    title: s.title as string,
    artist: s.artist as string,
    album: s.album as string,
    duration: s.duration as number,
    coverUrl: s.coverUrl as string,
    artists: (s.artists as CloudTrackSnapshot['artists']) ?? [],
    albumInfo: (s.albumInfo as CloudTrackSnapshot['albumInfo']) ?? null,
    qualitySr: s.qualitySr as CloudTrackSnapshot['qualitySr'],
    playable: s.playable as boolean | undefined,
    // 不变量与插件入口同口径：只有明确判了不可播、且原因非空才保留。playable:true 配一段原因会让列表不压暗却显示不可播文案；空串原因会穿过下游的 ?? 兜底弹出无正文通知（插件入口本来就只保留非空原因）
    unplayableReason: s.playable === false && typeof s.unplayableReason === 'string' && s.unplayableReason !== ''
      ? s.unplayableReason
      : null,
  }
}

/** 整个快照池的读入清洗，歌单与喜欢两个持久化边界共用。非法返回 'malformed'。source='local' 的伪本地快照丢条目即可（本地曲目从不拍快照，出现即外部改坏，而它会让消费方产出 filePath 为空的假本地曲目）；其余形状非法整体按损坏处理。早期落盘缺 artists/albumInfo 的老快照在 sanitizeCloudSnapshot 里归一化回填 */
export function sanitizeSnapshotPool(
  raw: unknown,
): Record<string, CloudTrackSnapshot> | 'malformed' {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'malformed'
  const clean: Record<string, CloudTrackSnapshot> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (value && typeof value === 'object' && (value as Record<string, unknown>).source === 'local') continue
    const snapshot = sanitizeCloudSnapshot(key, value)
    if (snapshot === null) return 'malformed'
    clean[key] = snapshot
  }
  return clean
}

/** Track 到快照的投影，歌单与喜欢两个池共用。快照字段增减只改这里 */
export function toCloudSnapshot(track: Track): CloudTrackSnapshot {
  return {
    id: track.id,
    source: track.source,
    title: track.title,
    artist: track.artist,
    album: track.album,
    duration: track.duration,
    coverUrl: track.coverUrl ?? '',
    artists: track.artists ?? [],
    albumInfo: track.albumInfo ?? null,
    qualitySr: track.qualitySr,
    playable: track.playable,
    unplayableReason: track.unplayableReason ?? null,
  }
}

/** 数据刷新：用新查到的曲目覆盖池里的同 key 条目。只覆盖已存在的，绝不新增成员，刷新的是信息不是成员。一条都没命中时返回传入的那个池对象本身（引用相等），调用方据此跳过赋值，免得白惊动落盘 watcher 写一次内容完全相同的盘 */
export function refreshSnapshotPool(
  pool: Record<string, CloudTrackSnapshot>,
  tracks: Track[],
): { pool: Record<string, CloudTrackSnapshot>; updated: number } {
  let updated = 0
  const next = { ...pool }
  for (const track of tracks) {
    if (track.source === 'local') continue
    const key = trackKey(track)
    if (!next[key]) continue
    next[key] = toCloudSnapshot(track)
    updated += 1
  }
  return updated > 0 ? { pool: next, updated } : { pool, updated: 0 }
}
