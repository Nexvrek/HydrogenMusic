// 云音乐平台契约（CloudProvider）
//
// 契约按 Pinia store 实例（ref 解包后）的形态书写，store satisfies CloudProvider 在 services/cloudProviders.ts 做编译期结构校验；必需接口所有平台必须实现，可选组按"字段存在性 = 平台能力"约定（不支持的字段不 export），UI 据 capabilities 与字段存在性按需渲染；登录流程（QR/账密）保持平台特定，不进契约。

import type { UnwrapRef } from 'vue'
import type { AlbumTrackVM, CloudTrackVM } from '@/types/cloudTrack'
import type { LyricData } from '@/types/lyrics'
import type { Track } from '@/types/track'
import type { NavStack } from '@/utils/navStack'
import type {
  CloudUserVM,
  PlaylistVM,
  AlbumSummaryVM,
  ArtistSummaryVM,
  OnlineMvSummaryVM,
  AlbumDetailVM,
  ArtistDetailVM,
  OnlineMvPlaybackVM,
} from '@/types/cloudVM'

/** 平台能力声明（侧边栏 Tab / 工具栏按钮按此显示） */
export interface CloudCapabilities {
  playlist: boolean
  collect: boolean
  lyric: boolean
  /** 恒为 true：manifest 解析期就要求它必须声明，跟 search 一样是底线能力。每首歌都有创作者和专辑，点进去看不了等于半个界面是死链接。字段保留是为了 manifest 形状不变（deny_unknown_fields 下删字段是破坏性变更） */
  albumArtistDetail: boolean
  onlineMv: boolean
  /** 免登录的榜单/热门推荐 */
  recommendPublic: boolean
  /** 每日推荐/私人雷达这类需要认证的推荐 */
  recommendPersonal: boolean
  /** 能一次性导出云端喜欢列表供本地导入。只读，没有写回对偶 */
  likeImport: boolean
}

/** 推荐分区的类型。宿主按它决定这一区渲染成首页的哪一栏，插件给不了的类型就别返回、那一栏不画。不按数组顺序认栏：插件少返回一区就会让后面全体错位，而这种错位不报错、只是显示成别的东西 */
export type RecommendKind = 'banner' | 'daily' | 'latest' | 'playlists' | 'artists' | 'albums'

/** 轮播图点开之后去哪。平台的轮播位指向站内的歌单、专辑、歌手、某一首歌或一支 MV，插件负责把平台自己的目标类型翻译成这五种之一。除单曲外都给 id 就够，歌单专辑歌手是本体已有的页面，进去之后自己会加载；MV 交给根级在线 MV 播放器，标题封面由 getOnlineMvPlayback 解析出来。单曲不一样：点了是直接播放，而播放队列要的是一条完整曲目（曲名、歌手、时长、可播判定），不是一个 id，所以由插件把曲目详情一并带来 */
export type BannerTarget =
  | { kind: 'playlist'; id: string }
  | { kind: 'album'; id: string }
  | { kind: 'artist'; id: string }
  | { kind: 'mv'; id: string }
  | { kind: 'track'; track: CloudTrackVM }

/** 轮播图一张。站内目标走 target（应用内跳转）；落不进本体抽象的（活动页、专题）才走 url 交给系统浏览器。两者都没有的那张图是纯展示位，不可点。url 会被送进系统浏览器打开，是插件能触达外部世界的一个口子，因此校验层只放行 https（见 pluginValidation） */
export interface BannerVM {
  id: string
  imageUrl: string
  /** 平台给的角标文案（"独家""新歌"这类），没有就不显示 */
  title: string | null
  target: BannerTarget | null
  url: string | null
}

/** 推荐区块。公共与个性化推荐共用同一形状，区别只在要不要登录。由已有的 VM 组合而成，不引入新的展示字段。各 kind 该填哪个字段：banner banners（首页轮播位）；daily playlists（长度 1，点击走 selectPlaylist；平台没有对应歌单实体时插件自己造 id）；latest tracks（整栏进播放队列，从点的那首开始）；playlists playlists / artists artists / albums albums。title 由插件给：同一个 latest 分区，有"最新歌曲"接口就叫最新歌曲，没有就自己从公共推荐里凑一批叫"推荐歌曲"。宿主不认识这些平台概念，只管照着画 */
export interface RecommendSectionVM {
  id: string
  kind: RecommendKind
  title: string
  banners?: BannerVM[]
  playlists?: PlaylistVM[]
  tracks?: CloudTrackVM[]
  artists?: ArtistSummaryVM[]
  albums?: AlbumSummaryVM[]
}

/** 搜索类型。插件必须四种都支持：任何一首歌都有创作者和专辑，"按歌手找歌""按专辑找歌"是音乐平台的基本盘，不是可选能力。宿主这边可以暂时只消费 track，契约仍要包含四种，免得扩展时全部重签 */
export type SearchKind = 'track' | 'artist' | 'album' | 'playlist'

/** 参与"后发顶掉先发"的取消组名。只给用户切歌这条链用：切歌时旧的解析与旧的歌词请求立刻作废，最后停下那首不必排在几十次无人认领的请求后面。组名在这里定义而不是各调用点手写字面量：两处写岔了就是各排各的队，表面看着都传了组、实际一个都没作废，而这种失效不会有任何报错 */
export const STREAM_CANCEL_GROUP = 'stream'
export const LYRIC_CANCEL_GROUP = 'lyric'

/** 播放流信息（getStreamUrl 返回） */
export interface StreamInfo {
  url: string
  br: number | null
  type: string | null
  size: number | null
  /** 服务端实际给出的音质档位，跟请求的档位会不一样：账号权限不够时平台会静默降到低一档，只显示请求值等于界面在说一件没发生的事。插件给不出就退回显示请求值 */
  level: string | null
  /** 播放地址过期时间（epoch ms）。插件拿得到就给；缺失或 null 时按 PRELOAD_STREAM_TTL_MS 兜底 */
  expiresAt?: number | null
}

/** 插件取流时明确说这首放不了，并给出原因（契约级别 6 的 resolveStream，比如账号没有播放权限）。与 null 的区别：null 是插件也说不清，宿主只能报"无法播放"；这里有话可说，宿主把原因原样告诉用户 */
export interface StreamUnavailable {
  unavailableReason: string
}

/** 二级导航栈在 store 实例上的解包形态 */
export type NavStackInstance = UnwrapRef<NavStack>

export interface PlaylistTracksPage {
  tracks: CloudTrackVM[]
  total: number
  nextOffset: number | null
}

export interface ArtistTracksPage {
  tracks: CloudTrackVM[]
  total: number
  nextOffset: number | null
}

export interface CloudProvider {
  // ── 必需 ──
  /** 平台标识，同时是曲目 trackKey 的 source 前缀。它由插件 manifest 的 id 决定，取值集合在运行时才知道，所以这里是 string 而不是联合类型。判别云端曲目一律用 source !== 'local' 或 registry 命中，禁止枚举具体平台字面量 */
  platformId: string
  displayName: string
  /** 插件契约级别与统一分页上限，页面只读它判断新能力，不反查 registry 第二份真源。 */
  schemaVersion: number
  pageSize: number
  loggedIn: boolean
  userProfile: CloudUserVM | null
  /** 查一次登录态。页面进入时用于恢复已登录状态（宿主保管的凭证仍有效时）。afterAuth 在用户刚完成一次认证后传 true：显式登出会立起一个标记阻止残留凭证复活登录态，而主动认证意味着那次登出的意图已经作废，必须放下它 */
  checkLoginStatus(afterAuth?: boolean): Promise<void>
  logout(): Promise<void>
  /** 管理操作开始前只作废请求，不清响应式状态；操作失败时原 provider 可继续使用 */
  invalidateRequests(): void
  /** provider 被停用、卸载或覆盖前作废全部在途请求，不执行凭证清理 */
  dispose(): void
  capabilities: CloudCapabilities
  /** 插件声明的音质档位，按声明顺序。宿主照着列，不认识任何档位名 */
  qualities: string[]
  /** 用户没为这个插件选过音质时用的档位，一定是 qualities 里的一项 */
  defaultQuality: string
  /** CloudTrackVM → 播放器 Track（source 标平台） */
  toPlayerTrack(ct: CloudTrackVM): Track
  /** 解析播放/下载流 URL（quality 取自 cloudProviders.selectedQuality） */
  /** undefined=这次结果作废（provider 生命周期结束，或被同组更新的调用取代），调用方整体丢弃；null=真实无地址/解析失败；StreamUnavailable=插件说了放不了、为什么（契约级别 6 起）。cancelGroup 由调用方决定，不能由这里代定：插件宿主串行执行，同组内后发的会把还在排队的顶掉。只有"用户切歌触发的播放解析"该这么做，后台预载、BPM 取样、下载任务各有各的去处，被切歌顺手作废就是预载顶掉真正要播的那首、下载任务直接失败 */
  getStreamUrl(
    id: string,
    quality: string,
    cancelGroup?: string,
  ): Promise<StreamInfo | StreamUnavailable | null | undefined>
  /** 平台内二级导航历史栈（歌单→歌手→专辑） */
  nav: NavStackInstance

  // ── 可选：歌单组（capabilities.playlist 为 true 时实现） ──
  playlists?: PlaylistVM[]
  /** 用户歌单最近一次拉取失败的文案；已有列表时只用来提醒，列表为空时侧栏把它画出来 */
  playlistsLoadError?: string | null
  /** 重拉用户歌单（侧栏失败重试入口） */
  reloadPlaylists?(): Promise<void>
  currentPlaylistId?: string | null
  currentPlaylist?: PlaylistVM | null
  /** 当前歌单的详情头部没拿到（按 id 问插件失败、或插件契约级别低于 7），下一次 selectPlaylist 开始时清掉 */
  playlistLoadError?: string | null
  currentTracks?: CloudTrackVM[]
  currentTrackTotal?: number
  loadingTracks?: boolean
  loadingMoreTracks?: boolean
  trackLoadError?: string | null
  /** 后台分页只受 provider 会话与销毁影响，不读取也不修改当前歌单页面状态。 */
  fetchPlaylistTracksPage?(playlistId: string, offset: number, limit?: number): Promise<PlaylistTracksPage | null>
  selectPlaylist?(id: string): Promise<void>

  // ── 可选：搜索组 ──
  /** 搜索层是否处于激活状态：发起搜索即 true，结果为空或失败也保持，只有 clearSearch / 会话重置才回到 false */
  searchActive?: boolean
  searchResults?: CloudTrackVM[]
  /** 当前服务器搜索关键词。搜索队列来源用它做身份，不在播放器侧重建或解释查询 */
  searchKeyword?: string
  searchTotal?: number
  searching?: boolean
  searchLoadingMore?: boolean
  searchHasMore?: boolean
  /** 当前这次搜索失败的文案（首屏或追加页），null 表示没失败。失败不折成空结果，结果区要分得清"没搜到"和"没搜成" */
  searchError?: string | null
  /** kind 省略即按 'track'。宿主目前只搜单曲，其余三种是给分类搜索页留的位置，插件侧必须都实现（见 SearchKind） */
  search?(keyword: string, kind?: SearchKind): Promise<void>
  searchMore?(): Promise<void>
  clearSearch?(): void

  // ── 可选：收藏组（capabilities.collect 为 true 时实现） ──
  subAlbums?: AlbumSummaryVM[]
  subArtists?: ArtistSummaryVM[]
  subscribedOnlineMvs?: OnlineMvSummaryVM[]
  loadingCollect?: boolean
  /** 最近一次收藏列表拉取失败的文案，下一次拉取开始时清掉 */
  collectLoadError?: string | null
  fetchSubAlbums?(): Promise<void>
  fetchSubArtists?(): Promise<void>
  fetchSubscribedOnlineMvs?(): Promise<void>

  // ── 可选：专辑/歌手详情组（收藏/浏览跳转的落点） ──
  currentAlbum?: AlbumDetailVM | null
  /** 专辑按原始顺序保留缺失项；播放/建队前必须筛掉 missing 行 */
  currentAlbumTracks?: AlbumTrackVM[]
  loadingAlbumTracks?: boolean
  /** 专辑详情加载失败的文案，下一次 selectAlbum 开始时清掉 */
  albumLoadError?: string | null
  selectAlbum?(id: string): Promise<void>
  currentArtist?: ArtistDetailVM | null
  /** 歌手详情加载失败的文案，下一次 selectArtist 开始时清掉 */
  artistLoadError?: string | null
  artistTopSongs?: CloudTrackVM[]
  /** 歌手全部歌曲分页结果，schema v4 插件才提供；老插件只有 artistTopSongs */
  artistTracks?: CloudTrackVM[]
  /** 插件报的歌曲总数。null = 还没有任何一页落地，总数未知：0 是合法值（真没歌），拿它当未知会把"第一页就失败"判成"已经加载完" */
  artistTrackTotal?: number | null
  loadingArtistTracks?: boolean
  artistTrackLoadError?: string | null
  /** 后台分页只受 provider 会话与销毁影响，不读取也不修改当前歌手页面状态。 */
  fetchArtistTracksPage?(artistId: string, offset: number, limit?: number): Promise<ArtistTracksPage | null>
  /** 页面分页会把独立 fetch 的结果写入当前歌手展示，并额外受歌手页面代次约束。 */
  getArtistTracksPage?(artistId: string, offset: number, limit?: number): Promise<ArtistTracksPage | null>
  artistAlbums?: AlbumSummaryVM[]
  artistOnlineMvs?: OnlineMvSummaryVM[]
  loadingArtist?: boolean
  selectArtist?(id: string): Promise<void>
  /** 在线 MV（MV 页面中直接在线播放的独立视频，不是播放面板内的离线 MV） */
  /** undefined=这次结果作废（登出、插件被停用）；null=返回值里没有可用源或源列表没通过校验；调用抛错时 reject */
  getOnlineMvPlayback?(id: string): Promise<OnlineMvPlaybackVM | null | undefined>

  // ── 可选：推荐组（capabilities.recommendPublic / recommendPersonal） ──
  // 推荐形状属于契约，即使 v1 功能面里没有推荐 UI 也要定齐。插件包是签名分发的，契约改一次所有插件都要重打包重签，不能等加界面时再补形状
  /** 插件真失败 reject；会话作废（登出、插件被停用、插件管理操作）返回空数组，与"插件没给推荐"不区分，取舍见 pluginProvider 的 loadRecommend */
  getPublicRecommend?(): Promise<RecommendSectionVM[]>
  getPersonalRecommend?(): Promise<RecommendSectionVM[]>

  // ── 可选：喜欢导入组（capabilities.likeImport 为 true 时实现） ──
  /** 一次性导出云端喜欢列表供本地 likeStore 导入。只读，没有写回对偶：喜欢是本地功能，云端数据只在首次登录与用户手动重新同步时读一次 */
  /** provider 生命周期在请求期间结束时返回 null，调用方不得把它当合法空列表提交 */
  getLikedTracks?(): Promise<CloudTrackVM[] | null>

  // ── 可选：曲目详情组（capabilities.trackDetail 为 true 时实现） ──
  /** 按 id 批量查曲目详情。数据刷新拿它更新本地已有曲目的展示信息与可用性，刷的是"信息"不是"成员"，所以这里只管查，查回来往哪写是调用方的事。返回条数允许少于传入：少掉的那几首就是平台上查不到了。null 是另一回事，表示这次调用作废（provider 生命周期结束），调用方要整体丢弃并停掉后续批次。两者绝不能混为一谈，插件被停用那一刻返回空列表的话，剩下几千首会一路被判成查不到，最后弹给用户一份满屏的假报告 */
  getTracksByIds?(ids: string[]): Promise<CloudTrackVM[] | null>

  // ── 可选：歌词组（capabilities.lyric 为 true 时实现） ──
  /** 返回已解析的平台无关 LyricData（原文/翻译/罗马音与可用性状态由各平台 adapter 内部解释，共享 parser 集中在 services/lrcParser，不复制进平台）。播放器只做显示选项投影，不认识任何平台歌词字段 */
  /** null=没有歌词，或这次结果作废（被切歌取代、会话已换）；插件真失败 reject */
  getLyric?(id: string, cancelGroup?: string): Promise<LyricData | null>
}
