// 本地喜欢列表的数据模型
//
// 喜欢是播放器自己的功能，不是任何平台账号的镜像：本地是唯一真源，平台那边的喜欢列表只作为素材导入进来，永远不写回去。
//
// 就一份本地名单，加入顺序即自然序（展示时整体反转成"最近喜欢在顶"）。导入只合并不删，已有的不挪位：用户按下导入表达的是"把云端那份也并进来"，云端后来少了谁跟本地无关。取消过的歌重新导入回来是预期行为，用户知道那首歌在云端喜欢里、导入是他自己按的。别再为了挡住这种复活引入墓碑或按账号分桶，那套结构的唯一作用就是挡它，代价是重新导入会整桶覆盖，把本地收藏过的歌静默冲掉。

import type { CloudTrackSnapshot } from '@/types/track'

/** 一次导入的结果。三态分开是因为它们对用户的含义完全不同：merged 读到了一份列表（count 可能是 0，那是真的没有新歌）；voided 是这次调用作废（插件被停用/卸载），什么都没读到；failed 是没登录、插件不支持、或者插件抛错 */
export type LikeImportResult =
  | { status: 'merged'; count: number }
  | { status: 'voided' }
  | { status: 'failed' }

/** data/like.json 的整体形状 */
export interface LikeData {
  version: 2
  /** trackKey 列表，加入顺序即自然序 */
  keys: string[]
  /** trackKey → 展示快照，只存云端曲目 */
  cloudTracks: Record<string, CloudTrackSnapshot>
}

/** 旧的三段结构（version 1），只有读入迁移还认识它。有效集 = (⋃ cloudBases[*].keys ∪ added) − removed */
export interface LegacyLikeData {
  version: 1
  cloudBases: Record<string, { keys: string[]; syncedAt: string }>
  added: string[]
  removed: string[]
  cloudTracks: Record<string, CloudTrackSnapshot>
}
