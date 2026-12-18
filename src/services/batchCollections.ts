import type { Track } from '@/types/track'
import { errorFileLog } from '@/utils/debug'

export type CollectionTarget =
  | { kind: 'liked'; name?: string }
  | { kind: 'playlist'; id: string; name: string }

export type CollectionTargetResult =
  | { target: CollectionTarget; status: 'success'; count: number }
  | { target: CollectionTarget; status: 'failure'; count: number; reason: string }

export interface BatchCollectionStores {
  like: {
    likeMany(tracks: Track[]): number
    flush(): Promise<boolean>
  }
  playlist: {
    playlists: Array<{ id: string }>
    addTracks(id: string, tracks: Track[]): { status: 'ok'; added: number } | { status: 'missing'; added: 0 }
    flush(): Promise<boolean>
  }
}

export interface BatchCollectionReport {
  results: CollectionTargetResult[]
  message: string
}

function targetName(target: CollectionTarget): string {
  return target.kind === 'liked' ? target.name ?? '喜欢' : target.name
}

function failure(target: CollectionTarget, count: number, reason: string): CollectionTargetResult {
  return { target, status: 'failure', count, reason }
}

/**
 * 分组文案保留每个目标的状态与数量。成功组同状态同数量合并，失败还要求原因相同才合并，不然两个完全不同的故障会被一句笼统文案盖掉。
 */
export function formatBatchCollectionResultMessages(results: CollectionTargetResult[]): string[] {
  if (results.length > 0 && results.every(result => result.status === 'success' && result.count === 0)) {
    return ['目标中均已存在，未新增']
  }

  const groups = new Map<string, { labels: string[]; result: CollectionTargetResult }>()
  for (const result of results) {
    const key = result.status === 'success'
      ? `success:${result.count}`
      : `failure:${result.count}:${result.reason}`
    const group = groups.get(key)
    if (group) group.labels.push(targetName(result.target))
    else groups.set(key, { labels: [targetName(result.target)], result })
  }

  return [...groups.values()].map(({ labels, result }) => {
    const names = labels.join('、')
    if (result.status === 'success') return result.count === 0
      ? `${names}中均已存在，未新增`
      : `${names}，新增 ${result.count} 首`
    return `${names}因${result.reason}添加失败 ${result.count} 首`
  })
}

export function formatBatchCollectionResults(results: CollectionTargetResult[]): string {
  return formatBatchCollectionResultMessages(results).join('；')
}

/**
 * 目标先整体校验，任一歌单缺失时零修改。喜欢与歌单各自只 flush 一次，只有真实落盘成功才报告成功；一侧保存失败不抹掉另一侧已经独立落盘的结果。
 */
export async function collectTracksToTargets(
  tracks: Track[],
  targets: CollectionTarget[],
  stores: BatchCollectionStores,
): Promise<BatchCollectionReport> {
  const missing = targets.find(target => target.kind === 'playlist'
    && !stores.playlist.playlists.some(playlist => playlist.id === target.id))
  if (missing) {
    const reason = `目标“${targetName(missing)}”不存在`
    const results = targets.map(target => failure(target, 0, reason))
    void errorFileLog('batch-collections', 'target-missing', { target: targetName(missing), targets: targets.length })
    return { results, message: formatBatchCollectionResults(results) }
  }

  const likedTargets = targets.filter(target => target.kind === 'liked')
  const playlistTargets = targets.filter((target): target is Extract<CollectionTarget, { kind: 'playlist' }> => target.kind === 'playlist')

  // 校验之后到全部内存提交完成之间不 await，避免喜欢落地等待期间目标歌单被删掉，把“目标缺失零修改”撕成喜欢已改、歌单没改的半笔操作。
  const likedCount = likedTargets.length > 0 ? stores.like.likeMany(tracks) : 0
  const playlistCounts = new Map(playlistTargets.map(target => [target.id, stores.playlist.addTracks(target.id, tracks).added]))
  const [likeOk, playlistOk] = await Promise.all([
    likedTargets.length > 0 ? stores.like.flush() : Promise.resolve(true),
    playlistTargets.length > 0 ? stores.playlist.flush() : Promise.resolve(true),
  ])

  const results = targets.map(target => {
    if (target.kind === 'liked') {
      return likeOk
        ? { target, status: 'success' as const, count: likedCount }
        : failure(target, likedCount, '喜欢数据保存失败')
    }
    const count = playlistCounts.get(target.id) ?? 0
    return playlistOk
      ? { target, status: 'success' as const, count }
      : failure(target, count, '歌单数据保存失败')
  })

  if (!likeOk) void errorFileLog('batch-collections', 'like-flush-failed', { count: likedCount, targets: likedTargets.length })
  if (!playlistOk) void errorFileLog('batch-collections', 'playlist-flush-failed', {
    count: [...playlistCounts.values()].reduce((sum, count) => sum + count, 0),
    targets: playlistTargets.length,
  })
  return { results, message: formatBatchCollectionResults(results) }
}
