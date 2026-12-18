import type { ArtistInfo, AlbumInfo } from '@/utils/trackInfo'

// 曲目来源。'local' 是本地文件的保留值，其余取值是插件 id，插件 id 的集合在运行时才知道，所以是 string 而不是联合类型；判别云端曲目一律用 source !== 'local' 或 registry 命中，禁止枚举具体平台字面量

export interface Track {
  /** 播放队列条目的稳定身份。同一首歌允许重复插队，trackKey 不能再区分两份条目。 */
  queueEntryId?: string
  id: string
  title: string
  artist: string
  album: string
  duration: number
  filePath: string
  coverUrl?: string
  trackNumber?: number
  year?: number
  sampleRate?: number
  bitDepth?: number
  bitrate?: number
  format?: string
  bpm?: number
  qualitySr?: Record<string, number>
  source: string
  /** 本地曲目不可用标记（快捷方式模型：不可用=可逆标灰，不自动删记录）。missing=未找到文件；broken=文件损坏或格式不受支持（导入时就读不出的也算）。undefined=可用。重扫/核对/播放失败时刷新，删除只由用户操作触发 */
  unavailable?: 'missing' | 'broken'
  /** 插件判定的可用性。能不能播由插件说了算，播放器不自己猜，它看不出平台给的地址是完整音频还是一段试听，也不该认识 VIP、版权这些概念。缺失即可播：本地曲目一律如此，老数据也按能播处理 */
  playable?: boolean
  /** 不可播的原因，插件给什么就展示什么（如「无版权」「仅限 VIP 会员」） */
  unplayableReason?: string | null
  /** 本地下载文件的原始云平台；播放来源仍保持 local */
  originSource?: string
  originTrackId?: string
  artists?: ArtistInfo[]
  albumInfo?: AlbumInfo | null
}

/** 云端曲目的展示快照，喜欢与歌单共用一个形状（各自的快照池独立存储）。本地曲目的元数据在音乐库里，云端曲目的元数据却只存在于插件进程里，插件被停用、卸载或断网时列表还得能把条目显示出来（压暗不可播），所以收进喜欢或歌单的云端曲目要在本地留一份展示信息。快照只读不更新。 */
export interface CloudTrackSnapshot {
  id: string
  /** 来源 id，等于插件 manifest 的 id */
  source: string
  title: string
  artist: string
  album: string
  duration: number
  coverUrl: string
  /** 结构化歌手与专辑。存的是 id，为的是列表里点歌手名能跳到详情页，只留展示串的话那两列就是死文本。插件不在场时跳不动，但 id 还在，装回来就又能用了 */
  artists: ArtistInfo[]
  albumInfo: AlbumInfo | null
  /** 各音质档位的采样率（播放器音质标签的赫兹段）。老快照没有，缺了只是标签少一段 */
  qualitySr?: Record<string, number>
  /** 拍快照那一刻插件给的可用性结论。会过时（买了会员、版权变了都不会自动刷新），但过时的方向是安全的：标着不可播实际能播，重新进一次列表就更新了；反过来标着可播实际不能播，取地址那层还有一道判定兜着 */
  playable?: boolean
  unplayableReason?: string | null
}

export interface Album {
  id: string
  name: string
  artist: string
  coverUrl?: string
  year?: number
  tracks: Track[]
}

export interface Artist {
  id: string
  name: string
  coverUrl?: string
  albums: Album[]
  tracks: Track[]
}
