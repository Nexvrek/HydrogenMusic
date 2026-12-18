import type { ArtistInfo, AlbumInfo } from '@/utils/trackInfo'

// 平台无关的云端曲目模型（HydrogenMusic 自己的形状）
//
// 通用组件（曲目表/详情视图）、CloudProvider 契约、协调层一律消费本类型；平台 API 的原始 DTO 只存在于插件 JS 里，进不了本体；插件返回的形状由 services/pluginValidation.ts 在入库时转换成本类型。平台自己的字段命名与私有含义不得泄漏到本文件之外的通用代码。

export interface CloudTrackVM {
  /** 普通曲目没有该标记；专辑缺失占位行用 true，调用方可据此收窄类型 */
  missing?: boolean
  /** 平台内曲目 id，一律 string（与 TrackKey 的 <source>:<id> 约定对齐） */
  id: string
  /** 来源 id，等于插件 manifest 的 id，由宿主在校验时覆写，不信插件自报 */
  source: string
  title: string
  /** 聚合展示串（"歌手A / 歌手B"），列表直接显示用 */
  artist: string
  album: string
  /** 结构化歌手列表（点击跳转详情用） */
  artists: ArtistInfo[]
  albumInfo: AlbumInfo | null
  /** 时长（秒） */
  duration: number
  coverUrl: string
  /** 各音质等级的采样率（Hz），键为平台音质等级名 */
  qualitySr: Record<string, number>
  /** 这首歌当前这个账号能不能放。判定全在插件里做，VIP、付费专辑、无版权、已下架这些概念每个平台形状都不一样，本体不认识也不该认识。缺字段时默认 true（fail-open）：判错成"能播"的代价是点了播不出来，那条路有红震和日志兜底；判错成"不能播"却会让整个列表看着像坏了 */
  playable: boolean
  /** 不可播的原因，插件给什么就显示什么（如「仅限 VIP 会员」「无版权」）。可播时为 null */
  unplayableReason: string | null
}

/** 专辑响应保留的缺失曲目占位。字段补成普通 VM 形状是为了现有曲目表能原位显示，missing=true 仍是播放转换前的硬边界。 */
export interface MissingCloudTrackVM extends CloudTrackVM {
  missing: true
  reason: string
}

export type AlbumTrackVM = CloudTrackVM | MissingCloudTrackVM
