import type { CloudTrackSnapshot } from '@/types/track'

/** 内置"喜欢"歌单的保留 id。它不是 playlistStore 里的记录：数据与语义都在 likeStore，只在歌单横条里表现为一个不可删除的常驻 chip。activeId 取这个值表示选中的是喜欢 */
export const LIKED_PLAYLIST_ID = 'liked'

/** 内置"本地歌曲"歌单的保留 id：整个音乐库的派生视图（库序），不是收藏集合。同样不是 playlistStore 里的记录，数据就是 libraryStore.tracks，横条上表现为不可删除的常驻 chip */
export const LIBRARY_PLAYLIST_ID = 'library'

/** 用户歌单不得占用的保留 id（sanitize 与 remove 的兜底判断用） */
export const RESERVED_PLAYLIST_IDS: readonly string[] = [LIKED_PLAYLIST_ID, LIBRARY_PLAYLIST_ID]

/** 本地歌单。keys 是插顶序（新加的在最前），显示与播放都按这个顺序走，与喜欢视图"最近在顶"同构；不支持歌单内手动排曲，顺序完全由加入时间决定。歌单不认识云端歌单：从云端导入就是克隆一份到本地，名字只用来区分是从哪导入的，同一个云端歌单导两次就是两个各过各的本地歌单。曲目以 trackKey 为唯一身份，数据刷新只按 id 更新这些曲目的信息，永远不拿云端此刻的成员来对账 */
export interface PlaylistRecord {
  id: string
  name: string
  /** 用户自定义封面图片路径。null 时回退：歌单内最新歌曲封面，再回退首字块 */
  coverPath: string | null
  keys: string[]
  createdAt: string
}

export interface PlaylistData {
  version: 1
  /** 数组顺序就是横条展示顺序，左移右移直接重排这里 */
  playlists: PlaylistRecord[]
  /** 云端曲目展示快照池，跨歌单共享去重，键为 trackKey，形状与喜欢快照一致（插件不在场时压暗保留，沿用喜欢系统的既有语义）。本地曲目不存快照：本地库是本地音乐的唯一管理器，库里删除即全局移除索引，歌单显示跟随库，重新扫描回库自动恢复 */
  cloudTracks: Record<string, CloudTrackSnapshot>
}
