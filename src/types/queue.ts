import type { LibraryViewFilter } from '@/utils/librarySearch'
import type { Track } from '@/types/track'

/** 云端来源的列表种类。值集合与类型写在一处：分开写的话加一种就要记得改两个地方，漏了 parse 那边会让这类来源在恢复会话时被整条丢掉，而且不报错 */
export const CLOUD_SOURCE_LISTS = ['playlist', 'search', 'album', 'artist', 'recommend'] as const
export type CloudSourceList = (typeof CLOUD_SOURCE_LISTS)[number]

// 本地来源身份统一带 filter（专辑/歌手过滤是视图条件，保留进建队，对任何歌单生效）。搜索词不进来源身份：搜索只帮定位歌，建队剥掉搜索层，恒空的字段没必要存
export type QueueSource =
  | { kind: 'local-library'; filter: LibraryViewFilter | null }
  | { kind: 'local-liked'; filter: LibraryViewFilter | null }
  | { kind: 'local-playlist'; id: string; filter: LibraryViewFilter | null }
  | {
      kind: 'cloud'
      pluginId: string
      list: CloudSourceList
      id: string
    }

export interface QueueSourceUpdate {
  source: QueueSource
  tracks: Track[]
}

/** 来源身份比较。穷尽 switch 强制覆盖每个 kind：新增 kind 时漏写分支直接编译报错。if 链漏掉 local-playlist 会掉进 cloud 比较恒 false，让歌单的队列跟随整个失效。 */
export function sameQueueSource(a: QueueSource | null, b: QueueSource): boolean {
  if (!a || a.kind !== b.kind) return false
  switch (b.kind) {
    case 'local-library':
      return a.kind === 'local-library'
        && JSON.stringify(a.filter) === JSON.stringify(b.filter)
    case 'local-liked':
      return a.kind === 'local-liked'
        && JSON.stringify(a.filter) === JSON.stringify(b.filter)
    case 'local-playlist':
      return a.kind === 'local-playlist'
        && a.id === b.id
        && JSON.stringify(a.filter) === JSON.stringify(b.filter)
    case 'cloud':
      return a.kind === 'cloud'
        && a.pluginId === b.pluginId
        && a.list === b.list
        && a.id === b.id
    default: {
      const exhaustive: never = b
      return exhaustive
    }
  }
}

/** 本地响应式来源：有真实真源，来源列表变化时队列跟随重算，session 恢复时要抑制首次响应。cloud 没有推送能力，只接受 provider 显式提交。判定收口在这里，别在各处手写 kind 列表。 */
export function isReactiveLocalSource(source: QueueSource | null): boolean {
  if (!source) return false
  switch (source.kind) {
    case 'local-library':
    case 'local-liked':
    case 'local-playlist':
      return true
    case 'cloud':
      return false
    default: {
      const exhaustive: never = source
      return exhaustive
    }
  }
}

// filter 三态：缺失/null 都当无过滤（旧 session 没有这个字段，不能因此丢整个来源），形状非法返回 'invalid' 由调用方丢弃整个来源
function parseViewFilter(value: unknown): LibraryViewFilter | null | 'invalid' {
  if (value === undefined || value === null) return null
  if (typeof value !== 'object') return 'invalid'
  const f = value as Record<string, unknown>
  if (f.type === 'artist' && typeof f.artist === 'string') {
    return { type: 'artist', artist: f.artist }
  }
  if (f.type === 'album' && typeof f.album === 'string' && typeof f.artist === 'string') {
    return { type: 'album', album: f.album, artist: f.artist }
  }
  return 'invalid'
}

/** session 是可丢弃的外部输入，来源元数据损坏时只丢来源跟踪，不能拖垮有效队列恢复 */
export function parseQueueSource(value: unknown): QueueSource | null {
  if (typeof value !== 'object' || value === null) return null
  const raw = value as Record<string, unknown>
  if (raw.kind === 'local-library' || raw.kind === 'local-liked') {
    const filter = parseViewFilter(raw.filter)
    if (filter === 'invalid') return null
    return { kind: raw.kind, filter }
  }
  if (raw.kind === 'local-playlist' && typeof raw.id === 'string' && raw.id.length > 0) {
    const filter = parseViewFilter(raw.filter)
    if (filter === 'invalid') return null
    return { kind: 'local-playlist', id: raw.id, filter }
  }
  if (
    raw.kind === 'cloud'
    && typeof raw.pluginId === 'string'
    && raw.pluginId.length > 0
    && typeof raw.id === 'string'
    && (CLOUD_SOURCE_LISTS as readonly string[]).includes(String(raw.list))
  ) {
    return {
      kind: 'cloud',
      pluginId: raw.pluginId,
      list: raw.list as CloudSourceList,
      id: raw.id,
    }
  }
  return null
}
