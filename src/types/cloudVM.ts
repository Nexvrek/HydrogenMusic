// 与来源无关的展示模型（ViewModel）
//
// 插件返回的裸 JSON 经 services/pluginValidation.ts 归一化成这些 VM，模板层只消费 VM 字段，平台自己的字段名不再泄漏到视图。ID 一律 string（平台内部要数字自己转，见 trackKey.ts 的跨来源碰撞说明）。封面 URL 的尺寸参数由插件拼好，模板永不再拼 URL。

/** 云平台账号用户信息 */
export interface CloudUserVM {
  id: string
  nickname: string
  avatarUrl: string
  /** 会员等级，插件给什么显示什么（"普通用户" 这类）。null 就不显示。纯展示字段：本体不认识任何平台的会员体系，更不许拿它推断能不能播，各家的等级可能比这里见过的多得多，能不能播一律以插件对每首歌的判定为准 */
  membership: string | null
}

/** 歌单（侧边栏列表 + 详情头共用） */
export interface PlaylistVM {
  id: string
  name: string
  /** 小图（列表用） */
  coverSmall: string | null
  /** 大图（详情头用） */
  coverLarge: string | null
  trackCount: number
  playCount: number | null
  description: string | null
  creatorName: string | null
  /** 是否本人创建（"我创建的/我收藏的"分组依据） */
  isOwn: boolean
  createTime: number | null
}

/** 专辑摘要卡（收藏专辑卡与歌手专辑卡合一） */
export interface AlbumSummaryVM {
  id: string
  name: string
  coverSmall: string | null
  size: number
  /** 歌手专辑列表有发行时间，收藏列表没有 */
  publishTime?: number
}

/** 歌手摘要卡（收藏歌手列表） */
export interface ArtistSummaryVM {
  id: string
  name: string
  coverSmall: string | null
}

/** 在线 MV 摘要卡（收藏 MV 卡与歌手 MV 卡合一） */
export interface OnlineMvSummaryVM {
  id: string
  name: string
  coverSmall: string | null
  /** 副标题行（创作者名等），无则 null 不渲染 */
  byline: string | null
  /** 歌手 MV 列表提供发布时间，收藏 MV 可能没有 */
  publishTime?: string | null
}

/** 在线 MV 播放器使用的平台无关播放数据 */
export interface OnlineMvPlaybackVM {
  title: string
  poster: string | null
  sources: Array<{ url: string; quality: number }>
}

/** 专辑详情 */
export interface AlbumDetailVM {
  id: string
  name: string
  coverLarge: string | null
  size: number
  /** 插件没给就是 null，不拿 0 充数 */
  publishTime: number | null
  description: string | null
  artist: { id: string; name: string } | null
}

/** 歌手详情 */
export interface ArtistDetailVM {
  id: string
  name: string
  coverLarge: string | null
  musicSize: number
  albumSize: number
  onlineMvCount: number
  description: string | null
  /** 关注数由独立 API 异步返回，先建 VM 再回填 */
  fansCount: number | null
}
