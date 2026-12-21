// 插件返回值校验
//
// 插件是不可信代码，它返回的东西不能直接塞进 UI。这里的口径是：
//   必填字段缺失或类型不对 → 拒绝这一条，并在日志里说明是哪条哪个字段
//   可选字段缺失 → 宽容，留 null/undefined
//   列表里坏一条 → 只丢这一条，其余照常展示
//
// 最后那条很重要：30 首歌里坏 1 首就让整个歌单变空，用户看到的是"这功能坏了"，而实际只是少一首。反过来也不能用 ?? 把必填字段兜底成空串，那是把插件的 bug 悄悄咽下去，界面上表现成歌名是空的，日志里什么都没有。
//
// "坏一条丢一条"只适用于展示列表。结果要落进用户数据的（喜欢导入）必须走严格版：那不是一屏可以刷新重看的展示，是一次落盘，裁短的列表会静默少并几首，而用户无从知道少的是哪几首。
//
// 长度与条数也是契约的一部分。插件给的字符串与数组会一路进界面、投影、持久化，单个超长字段也会被反复传输（悬浮播放器每 200 毫秒发一次当前曲目），所以按字段设上限。超了算违约：这一条整条拒收，不截短，截短等于替插件改数据。
// 丢弃按一次响应汇总成一条日志：逐条写的话，一份十万项的非法列表就是十万次写文件。

import type { AuthStep } from '@/types/authFlow'
import type { AlbumTrackVM, CloudTrackVM, MissingCloudTrackVM } from '@/types/cloudTrack'
import type { BannerVM, RecommendKind, RecommendSectionVM, StreamInfo, StreamUnavailable } from '@/types/cloudProvider'
import type {
  AlbumDetailVM,
  AlbumSummaryVM,
  ArtistDetailVM,
  ArtistSummaryVM,
  CloudUserVM,
  OnlineMvPlaybackVM,
  OnlineMvSummaryVM,
  PlaylistVM,
} from '@/types/cloudVM'
import { errorFileLog } from '@/utils/debug'

export class PluginResponseError extends Error {
  constructor(
    readonly field: string,
    message: string,
  ) {
    super(message)
    this.name = 'PluginResponseError'
  }
}

// ── 长度与条数上限 ──

const MAX_ID_CHARS = 256
/** 歌名、歌手名、专辑名、标签这一类短文本 */
const MAX_NAME_CHARS = 1_000
/** 封面、播放地址。带签名参数的 CDN 地址一两千字符 */
const MAX_URL_CHARS = 8_192
/** 简介、失败原因这类长文本 */
const MAX_DESCRIPTION_CHARS = 20_000
/** 展示列表的项数。一页最多一千首，用户收藏的歌单、专辑上千也够 */
const MAX_LIST_ITEMS = 10_000
/** 喜欢导入一次交回整份列表 */
const MAX_LIKED_TRACKS = 100_000
/**
 * 一个歌单或歌手分页拉完最多多少首。宿主会替插件一页页自动往下取并把结果攒着，每页都合规也挡不住插件把 total 报成十亿，所以累计量单独设上限，超了明确失败
 */
export const MAX_SOURCE_TRACKS = 100_000
const MAX_TRACK_ARTISTS = 64
const MAX_QUALITY_ENTRIES = 16
const MAX_MV_SOURCES = 16
/** 首页分区个数。真实首页五六个 */
const MAX_RECOMMEND_SECTIONS = 32
/** 一次响应的丢弃汇总里带几条样本，其余只计数。日志单个字段本来就截到 300 字符，带多了也看不到 */
const MAX_DROP_SAMPLES = 3

type Raw = Record<string, unknown>

/**
 * 一次响应里丢掉的东西。整份响应校验完只写一条日志：丢了多少、前几条是什么
 */
class DropLog {
  private count = 0
  private readonly samples: Record<string, unknown>[] = []

  constructor(
    readonly pluginId: string,
    private readonly what: string,
  ) {}

  record(detail: Record<string, unknown>) {
    this.count += 1
    if (this.samples.length < MAX_DROP_SAMPLES) this.samples.push(detail)
  }

  flush() {
    if (this.count === 0) return
    void errorFileLog('plugin', 'invalid-entries', {
      plugin: this.pluginId,
      what: this.what,
      dropped: this.count,
      samples: JSON.stringify(this.samples),
    })
  }
}

/** 对外的每个入口都是一次响应：建一份丢弃记录，校验完（含抛错）汇总写出 */
function collect<T>(pluginId: string, what: string, run: (drops: DropLog) => T): T {
  const drops = new DropLog(pluginId, what)
  try {
    return run(drops)
  } finally {
    drops.flush()
  }
}

function describe(error: unknown): string {
  return String(error instanceof Error ? error.message : error)
}

function asObject(value: unknown, what: string): Raw {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new PluginResponseError(what, `${what} 不是对象`)
  }
  return value as Raw
}

function checkLength(value: string, max: number, field: string): string {
  if (value.length > max) {
    throw new PluginResponseError(field, `${field} 超过 ${max} 字符上限`)
  }
  return value
}

function requireString(raw: Raw, key: string, what: string, max: number): string {
  const value = raw[key]
  if (typeof value !== 'string' || value.length === 0) {
    throw new PluginResponseError(`${what}.${key}`, `${what}.${key} 必须是非空字符串`)
  }
  return checkLength(value, max, `${what}.${key}`)
}

/** 非空字符串才算有值，空串和别的类型都是 null */
function optionalString(raw: Raw, key: string, what: string, max: number): string | null {
  const value = raw[key]
  return typeof value === 'string' && value.length > 0 ? checkLength(value, max, `${what}.${key}`) : null
}

/** 字符串就收（空串也收），别的类型是 undefined，交给调用方决定缺省 */
function looseString(raw: Raw, key: string, what: string, max: number): string | undefined {
  const value = raw[key]
  return typeof value === 'string' ? checkLength(value, max, `${what}.${key}`) : undefined
}

/** id 允许插件返回数字，统一转成字符串（trackKey 的 source:id 约定要求 string）。有限数字或非空字符串才算 id，其余一律 null */
function optionalId(raw: Raw, key: string, what: string): string | null {
  const value = raw[key]
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value === 'string' && value.length > 0) return checkLength(value, MAX_ID_CHARS, `${what}.${key}`)
  return null
}

function requireId(raw: Raw, key: string, what: string): string {
  const id = optionalId(raw, key, what)
  if (id === null) throw new PluginResponseError(`${what}.${key}`, `${what}.${key} 必须是非空 id`)
  return id
}

function requireNumber(raw: Raw, key: string, what: string): number {
  const value = raw[key]
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new PluginResponseError(`${what}.${key}`, `${what}.${key} 必须是数字`)
  }
  return value
}

function optionalNumber(raw: Raw, key: string): number | null {
  const value = raw[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function optionalBool(raw: Raw, key: string): boolean {
  return raw[key] === true
}

/** 严格版列表：不是数组或超过项数都整次抛错 */
function requireArray(value: unknown, what: string, max: number): unknown[] {
  if (!Array.isArray(value)) throw new PluginResponseError(what, `${what} 不是数组`)
  if (value.length > max) throw new PluginResponseError(what, `${what} 超过 ${max} 项`)
  return value
}

/**
 * 逐条校验一个展示列表，坏的丢掉好的留下。丢弃必须留痕：记下第几条、哪个字段，不然插件作者无从下手。
 * 不是数组、或者项数超了上限，整个列表算违约，给空列表，不在一份超长的列表里逐项抛错
 */
function listOf<T>(
  value: unknown,
  what: string,
  drops: DropLog,
  max: number,
  convert: (raw: Raw, index: number) => T,
): T[] {
  if (!Array.isArray(value)) {
    drops.record({ what, reason: '不是数组' })
    return []
  }
  if (value.length > max) {
    drops.record({ what, reason: `超过 ${max} 项`, length: value.length })
    return []
  }
  const result: T[] = []
  for (let index = 0; index < value.length; index += 1) {
    try {
      result.push(convert(asObject(value[index], `${what}[${index}]`), index))
    } catch (error) {
      drops.record({
        what,
        index,
        field: error instanceof PluginResponseError ? error.field : what,
        message: describe(error),
      })
    }
  }
  return result
}

// 曲目的歌手条目缺 id 或名字就丢那一个歌手，曲目本身照留，丢掉的记进这次响应的汇总，插件有 bug 时查得到
function trackArtists(value: unknown, drops: DropLog, what: string): { id: string; name: string }[] {
  if (!Array.isArray(value)) return []
  if (value.length > MAX_TRACK_ARTISTS) {
    throw new PluginResponseError(`${what}.artists`, `${what}.artists 超过 ${MAX_TRACK_ARTISTS} 项`)
  }
  const artists: { id: string; name: string }[] = []
  value.forEach((entry, index) => {
    const raw = typeof entry === 'object' && entry !== null ? (entry as Raw) : null
    try {
      const id = raw ? optionalId(raw, 'id', `${what}.artists[${index}]`) : null
      const name = raw ? optionalString(raw, 'name', `${what}.artists[${index}]`, MAX_NAME_CHARS) : null
      if (id !== null && name !== null) {
        artists.push({ id, name })
        return
      }
      drops.record({ what: `${what}.artists`, index })
    } catch (error) {
      drops.record({ what: `${what}.artists`, index, message: describe(error) })
    }
  })
  return artists
}

/**
 * 音质 → 采样率的映射。先数键再取值：数组按契约不是映射，直接不收（Object.entries 会给一百万项的数组造出一百万个键值对）；对象先拿 Object.keys 判个数，键数组只是引用对象里已有的字符串，键值对要等判过之后才建
 */
function qualityOf(value: unknown, what: string): Record<string, number> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const raw = value as Raw
  const keys = Object.keys(raw)
  if (keys.length > MAX_QUALITY_ENTRIES) {
    throw new PluginResponseError(`${what}.qualitySr`, `${what}.qualitySr 超过 ${MAX_QUALITY_ENTRIES} 项`)
  }
  // 用 fromEntries 建，不逐个赋值：档位名可以合法地叫 __proto__，赋值会走到原型的 setter 上，值就丢了
  return Object.fromEntries(
    keys
      .filter(key => typeof raw[key] === 'number' && key.length <= MAX_NAME_CHARS)
      .map(key => [key, raw[key] as number]),
  )
}

function trackVM(value: unknown, pluginId: string, drops: DropLog, index: number): CloudTrackVM {
  const what = `track[${index}]`
  const raw = asObject(value, what)
  const artists = trackArtists(raw.artists, drops, what)
  const albumInfoRaw = typeof raw.albumInfo === 'object' && raw.albumInfo !== null ? (raw.albumInfo as Raw) : null
  const albumInfoId = albumInfoRaw ? optionalId(albumInfoRaw, 'id', `${what}.albumInfo`) : null
  const albumInfoName = albumInfoRaw ? looseString(albumInfoRaw, 'name', `${what}.albumInfo`, MAX_NAME_CHARS) : undefined
  return {
    id: requireId(raw, 'id', what),
    // source 由宿主按插件 id 覆写，不信插件自报家门：报错了会让 trackKey 串平台
    source: pluginId,
    title: requireString(raw, 'title', what, MAX_NAME_CHARS),
    // 插件没给 artist（或给了空串）时由各个歌手名拼出来，拼出来的同样守短文本上限，不然省掉这个字段就能绕开它。
    // 空串也在这里拼：展示层（getArtistDisplayName）把空串当没有，会自己再拼一遍，那一遍就没人管长度了
    artist: optionalString(raw, 'artist', what, MAX_NAME_CHARS)
      ?? checkLength(artists.map(a => a.name).join(' / '), MAX_NAME_CHARS, `${what}.artist`),
    album: looseString(raw, 'album', what, MAX_NAME_CHARS) ?? '',
    artists,
    albumInfo: albumInfoId !== null && albumInfoName !== undefined ? { id: albumInfoId, name: albumInfoName } : null,
    duration: typeof raw.duration === 'number' && Number.isFinite(raw.duration) ? raw.duration : 0,
    coverUrl: looseString(raw, 'coverUrl', what, MAX_URL_CHARS) ?? '',
    qualitySr: qualityOf(raw.qualitySr, what),
    // 只有显式 false 才算不可播：字段缺失、类型不对都当能播（理由见 CloudTrackVM 的注释）
    playable: raw.playable !== false,
    unplayableReason: raw.playable === false ? optionalString(raw, 'unplayableReason', what, MAX_NAME_CHARS) : null,
  }
}

export function toCloudTrackVMList(value: unknown, pluginId: string): CloudTrackVM[] {
  return collect(pluginId, 'tracks', drops =>
    listOf(value, 'tracks', drops, MAX_LIST_ITEMS, (raw, index) => trackVM(raw, pluginId, drops, index)),
  )
}

/** 专辑顺序是批量导入真源，任一条非法都整次失败，不能丢一条后把后面的曲目向前挪。 */
export function toAlbumTrackVMList(value: unknown, pluginId: string): AlbumTrackVM[] {
  return collect(pluginId, 'albumTracks', drops =>
    requireArray(value, 'albumTracks', MAX_LIST_ITEMS).map((item, index) => {
      const raw = asObject(item, `albumTracks[${index}]`)
      if (raw.missing !== true) return trackVM(raw, pluginId, drops, index)
      const what = `albumTracks[${index}]`
      const reason = requireString(raw, 'reason', what, MAX_NAME_CHARS)
      return {
        missing: true,
        id: requireId(raw, 'id', what),
        source: pluginId,
        title: requireString(raw, 'title', what, MAX_NAME_CHARS),
        artist: '',
        album: '',
        artists: [],
        albumInfo: null,
        duration: 0,
        coverUrl: '',
        qualitySr: {},
        playable: false,
        unplayableReason: reason,
        reason,
      } satisfies MissingCloudTrackVM
    }),
  )
}

/** 歌手分页是批量导入真源，分页元数据和每一首曲目都必须完整，不能裁短后冒充成功。本页条数也不能超过请求的 limit */
export function toArtistTracksPage(
  value: unknown,
  pluginId: string,
  offset: number,
  limit: number,
): { tracks: CloudTrackVM[]; total: number; nextOffset: number | null } {
  return collect(pluginId, 'artistTracksPage', drops => {
    const raw = asObject(value, 'artistTracksPage')
    const tracks = requireArray(raw.tracks, 'artistTracksPage.tracks', limit)
      .map((item, index) => trackVM(item, pluginId, drops, index))
    const total = requireNumber(raw, 'total', 'artistTracksPage')
    if (!Number.isInteger(total) || total < 0) throw new PluginResponseError('artistTracksPage.total', 'artistTracksPage.total 必须是非负整数')
    if (total > MAX_SOURCE_TRACKS) throw new PluginResponseError('artistTracksPage.total', `歌手曲目超过 ${MAX_SOURCE_TRACKS} 首`)
    const expectedNextOffset = offset + tracks.length
    const next = raw.nextOffset
    const nextOffset = next === null
      ? null
      : typeof next === 'number' && Number.isInteger(next) && next === expectedNextOffset && next <= total
        ? next
        : undefined
    if (nextOffset === undefined || (nextOffset !== null && tracks.length === 0)) {
      throw new PluginResponseError('artistTracksPage.nextOffset', 'artistTracksPage.nextOffset 必须等于 offset 加本页条数')
    }
    if (nextOffset === null && expectedNextOffset !== total) {
      throw new PluginResponseError('artistTracksPage.total', '歌手曲目终页累计数量与 total 不一致')
    }
    return { tracks, total, nextOffset }
  })
}

/**
 * 严格版：任一条非法整次抛错，只给"结果要落进用户数据"的消费用（喜欢导入）。
 * 宽容版丢一条之后 UI 照样提示导入成功，用户不知道少了哪几首也没法补；这里宁可整次失败让他重试，也不静默少歌
 */
export function toCloudTrackVMListStrict(value: unknown, pluginId: string): CloudTrackVM[] {
  return collect(pluginId, 'likedTracks', drops =>
    requireArray(value, 'tracks', MAX_LIKED_TRACKS).map((item, index) => trackVM(item, pluginId, drops, index)),
  )
}

export function toCloudUserVM(value: unknown, pluginId: string): CloudUserVM {
  void pluginId
  const raw = asObject(value, 'user')
  return {
    id: requireId(raw, 'id', 'user'),
    nickname: requireString(raw, 'nickname', 'user', MAX_NAME_CHARS),
    avatarUrl: looseString(raw, 'avatarUrl', 'user', MAX_URL_CHARS) ?? '',
    // 老插件不给这个字段，不显示就是了，不算数据坏
    membership: optionalString(raw, 'membership', 'user', MAX_NAME_CHARS),
  }
}

function playlistVM(raw: Raw, index: number): PlaylistVM {
  return playlistFields(raw, `playlists[${index}]`)
}

/** 按 id 取回的单个歌单（契约级别 7 的 getPlaylistDetail）。形状与列表里的一项相同，坏了整个抛错：详情头部没有"丢掉坏的那条"可言 */
export function toPlaylistDetailVM(value: unknown, pluginId: string): PlaylistVM {
  void pluginId
  return playlistFields(asObject(value, 'playlist'), 'playlist')
}

function playlistFields(raw: Raw, what: string): PlaylistVM {
  return {
    id: requireId(raw, 'id', what),
    name: requireString(raw, 'name', what, MAX_NAME_CHARS),
    coverSmall: optionalString(raw, 'coverSmall', what, MAX_URL_CHARS),
    coverLarge: optionalString(raw, 'coverLarge', what, MAX_URL_CHARS),
    trackCount: optionalNumber(raw, 'trackCount') ?? 0,
    playCount: optionalNumber(raw, 'playCount'),
    description: optionalString(raw, 'description', what, MAX_DESCRIPTION_CHARS),
    creatorName: optionalString(raw, 'creatorName', what, MAX_NAME_CHARS),
    isOwn: optionalBool(raw, 'isOwn'),
    createTime: optionalNumber(raw, 'createTime'),
  }
}

export function toPlaylistVMList(value: unknown, pluginId: string): PlaylistVM[] {
  return collect(pluginId, 'playlists', drops => listOf(value, 'playlists', drops, MAX_LIST_ITEMS, playlistVM))
}

function albumSummaryVM(raw: Raw, index: number): AlbumSummaryVM {
  const what = `albums[${index}]`
  const publishTime = optionalNumber(raw, 'publishTime')
  return {
    id: requireId(raw, 'id', what),
    name: requireString(raw, 'name', what, MAX_NAME_CHARS),
    coverSmall: optionalString(raw, 'coverSmall', what, MAX_URL_CHARS),
    size: optionalNumber(raw, 'size') ?? 0,
    ...(publishTime === null ? {} : { publishTime }),
  }
}

export function toAlbumSummaryVMList(value: unknown, pluginId: string): AlbumSummaryVM[] {
  return collect(pluginId, 'albums', drops => listOf(value, 'albums', drops, MAX_LIST_ITEMS, albumSummaryVM))
}

function artistSummaryVM(raw: Raw, index: number): ArtistSummaryVM {
  const what = `artists[${index}]`
  return {
    id: requireId(raw, 'id', what),
    name: requireString(raw, 'name', what, MAX_NAME_CHARS),
    coverSmall: optionalString(raw, 'coverSmall', what, MAX_URL_CHARS),
  }
}

export function toArtistSummaryVMList(value: unknown, pluginId: string): ArtistSummaryVM[] {
  return collect(pluginId, 'artists', drops => listOf(value, 'artists', drops, MAX_LIST_ITEMS, artistSummaryVM))
}

export function toOnlineMvSummaryVMList(value: unknown, pluginId: string): OnlineMvSummaryVM[] {
  return collect(pluginId, 'onlineMvs', drops =>
    listOf(value, 'onlineMvs', drops, MAX_LIST_ITEMS, (raw, index) => {
      const what = `onlineMvs[${index}]`
      return {
        id: requireId(raw, 'id', what),
        name: requireString(raw, 'name', what, MAX_NAME_CHARS),
        coverSmall: optionalString(raw, 'coverSmall', what, MAX_URL_CHARS),
        byline: optionalString(raw, 'byline', what, MAX_NAME_CHARS),
        publishTime: optionalString(raw, 'publishTime', what, MAX_NAME_CHARS),
      }
    }),
  )
}

export function toAlbumDetailVM(value: unknown, pluginId: string): AlbumDetailVM {
  void pluginId
  const raw = asObject(value, 'album')
  const artistRaw = typeof raw.artist === 'object' && raw.artist !== null ? (raw.artist as Raw) : null
  return {
    id: requireId(raw, 'id', 'album'),
    name: requireString(raw, 'name', 'album', MAX_NAME_CHARS),
    coverLarge: optionalString(raw, 'coverLarge', 'album', MAX_URL_CHARS),
    size: optionalNumber(raw, 'size') ?? 0,
    publishTime: optionalNumber(raw, 'publishTime'),
    description: optionalString(raw, 'description', 'album', MAX_DESCRIPTION_CHARS),
    artist: albumArtist(artistRaw),
  }
}

// 专辑歌手是可点跳转的，缺 id 或名字就整个不给，不造一个 id 为空串、点了跳不到任何地方的歌手
function albumArtist(artistRaw: Raw | null): { id: string; name: string } | null {
  if (!artistRaw) return null
  const name = optionalString(artistRaw, 'name', 'album.artist', MAX_NAME_CHARS)
  const id = optionalId(artistRaw, 'id', 'album.artist')
  return name === null || id === null ? null : { id, name }
}

export function toArtistDetailVM(value: unknown, pluginId: string): ArtistDetailVM {
  void pluginId
  const raw = asObject(value, 'artist')
  return {
    id: requireId(raw, 'id', 'artist'),
    name: requireString(raw, 'name', 'artist', MAX_NAME_CHARS),
    coverLarge: optionalString(raw, 'coverLarge', 'artist', MAX_URL_CHARS),
    musicSize: optionalNumber(raw, 'musicSize') ?? 0,
    albumSize: optionalNumber(raw, 'albumSize') ?? 0,
    onlineMvCount: optionalNumber(raw, 'onlineMvCount') ?? 0,
    description: optionalString(raw, 'description', 'artist', MAX_DESCRIPTION_CHARS),
    fansCount: optionalNumber(raw, 'fansCount'),
  }
}

export function toOnlineMvPlaybackVM(value: unknown, pluginId: string): OnlineMvPlaybackVM | null {
  if (value === null || value === undefined) return null
  return collect(pluginId, 'mvPlayback', drops => {
    const raw = asObject(value, 'mvPlayback')
    if (Array.isArray(raw.sources) && raw.sources.length > MAX_MV_SOURCES) {
      drops.record({ what: 'mvPlayback.sources', reason: `超过 ${MAX_MV_SOURCES} 项` })
      return null
    }
    const sources = Array.isArray(raw.sources)
      ? raw.sources
          .filter((s): s is Raw => typeof s === 'object' && s !== null)
          .filter(s => typeof s.url === 'string' && s.url.length > 0 && s.url.length <= MAX_URL_CHARS)
          .map(s => ({ url: s.url as string, quality: typeof s.quality === 'number' ? s.quality : 0 }))
      : []
    if (sources.length === 0) {
      drops.record({ what: 'mvPlayback.sources', reason: '没有可用播放源' })
      return null
    }
    return {
      title: looseString(raw, 'title', 'mvPlayback', MAX_NAME_CHARS) ?? '',
      poster: optionalString(raw, 'poster', 'mvPlayback', MAX_URL_CHARS),
      sources,
    }
  })
}

function streamInfo(raw: Raw, drops: DropLog): StreamInfo {
  const expiresRaw = raw.expiresAt
  let expiresAt: number | null = null
  if (expiresRaw !== undefined && expiresRaw !== null) {
    if (typeof expiresRaw === 'number' && Number.isFinite(expiresRaw) && expiresRaw > 0) {
      expiresAt = expiresRaw
    } else {
      drops.record({ what: 'stream.expiresAt', reason: '不是有限正数，已忽略' })
    }
  }
  return {
    url: requireString(raw, 'url', 'stream', MAX_URL_CHARS),
    br: optionalNumber(raw, 'br'),
    type: optionalString(raw, 'type', 'stream', MAX_NAME_CHARS),
    size: optionalNumber(raw, 'size'),
    level: optionalString(raw, 'level', 'stream', MAX_NAME_CHARS),
    expiresAt,
  }
}

/** 播放流（getStreamUrl，契约级别 6 以下）。url 是必填，缺了就没法播，返回 null 让上层走"解析失败"的既有路径 */
export function toStreamInfo(
  value: unknown,
  pluginId: string,
): StreamInfo | null {
  if (value === null || value === undefined) return null
  return collect(pluginId, 'stream', drops => {
    try {
      return streamInfo(asObject(value, 'stream'), drops)
    } catch (error) {
      drops.record({ what: 'stream', message: describe(error) })
      return null
    }
  })
}

/**
 * 取流结果（resolveStream，契约级别 6）。三种：拿到了流；插件明确说放不了并给出原因；null 是插件也说不清（与 getStreamUrl 的 null 同义）。
 * 形状不对按说不清处理，留痕
 */
export function toStreamResolution(
  value: unknown,
  pluginId: string,
): StreamInfo | StreamUnavailable | null {
  if (value === null || value === undefined) return null
  return collect(pluginId, 'streamResolution', drops => {
    try {
      const raw = asObject(value, 'streamResolution')
      switch (raw.kind) {
        case 'stream':
          return streamInfo(raw, drops)
        case 'unavailable':
          return { unavailableReason: requireString(raw, 'reason', 'streamResolution', MAX_NAME_CHARS) }
        default:
          throw new PluginResponseError('streamResolution.kind', `未知的取流结果类型: ${String(raw.kind).slice(0, 32)}`)
      }
    } catch (error) {
      drops.record({ what: 'streamResolution', message: describe(error) })
      return null
    }
  })
}

const RECOMMEND_KINDS: readonly RecommendKind[] = [
  'banner',
  'daily',
  'latest',
  'playlists',
  'artists',
  'albums',
]

/**
 * 轮播图。没有图的条目留着没有意义，imageUrl 必填。
 *
 * url 会被送进系统浏览器，是插件唯一能把用户带出应用的口子，所以只放行 https：其余协议里 file:// 能拉起本地文件、自定义协议能唤起任意已注册的程序，那是把沙箱外的执行面交给了插件。不合规的丢掉链接而不是丢掉整张图，图还能当展示位用
 */
function bannerList(value: unknown, pluginId: string, drops: DropLog): BannerVM[] {
  return listOf(value, 'banners', drops, MAX_LIST_ITEMS, (raw, index) => {
    const what = `banners[${index}]`
    const url = optionalString(raw, 'url', what, MAX_URL_CHARS)
    const safeUrl = url !== null && url.startsWith('https://') ? url : null
    if (url !== null && safeUrl === null) {
      drops.record({ what, reason: '链接不是 https，已去掉' })
    }
    return {
      id: requireId(raw, 'id', what),
      imageUrl: requireString(raw, 'imageUrl', what, MAX_URL_CHARS),
      title: optionalString(raw, 'title', what, MAX_NAME_CHARS),
      target: bannerTarget(raw.target, pluginId, drops, what),
      url: safeUrl,
    }
  })
}

/** 只带 id 的目标：前三种是本体已有的页面，mv 交给根级在线 MV 播放器 */
const BANNER_ID_KINDS = ['playlist', 'album', 'artist', 'mv']

/** 站内跳转目标。类型不认识、或者该带的东西没带全，就当没有，那张图退化成展示位，不猜 */
function bannerTarget(value: unknown, pluginId: string, drops: DropLog, what: string): BannerVM['target'] {
  if (typeof value !== 'object' || value === null) return null
  const raw = value as Raw
  const kind = typeof raw.kind === 'string' ? raw.kind : ''
  try {
    // 单曲带的是整条曲目而不是 id：点了直接播，队列要的是完整曲目。曲目本身走与列表同一套校验，坏数据在这里就被挡住，不会带着空歌名进队列
    if (kind === 'track') {
      return { kind, track: trackVM(raw.track, pluginId, drops, 0) }
    }
    if (BANNER_ID_KINDS.includes(kind)) {
      return { kind, id: requireId(raw, 'id', `${what}.target`) } as BannerVM['target']
    }
    drops.record({ what: `${what}.target`, reason: '不认识的目标类型', kind: kind.slice(0, 32) })
    return null
  } catch (error) {
    drops.record({ what: `${what}.target`, kind: kind.slice(0, 32), message: describe(error) })
    return null
  }
}

/**
 * 推荐分区。kind 不认识的整条丢弃并留痕，不猜也不兜底：宿主按 kind 决定渲染成哪一栏，猜错的后果是把一堆专辑画进"推荐歌手"那栏，比少一栏难查得多。
 *
 * 内容字段按 kind 各取各的，取空了照样保留这一区：区在、内容为空，首页那一栏画出标题和空位，比整区消失更容易看出是插件没给数据
 */
export function toRecommendSectionVMList(value: unknown, pluginId: string): RecommendSectionVM[] {
  return collect(pluginId, 'recommendSections', drops =>
    listOf(value, 'recommendSections', drops, MAX_RECOMMEND_SECTIONS, (raw, index) => {
      const what = `recommendSections[${index}]`
      const kind = requireString(raw, 'kind', what, MAX_NAME_CHARS)
      if (!RECOMMEND_KINDS.includes(kind as RecommendKind)) {
        throw new PluginResponseError('kind', `未知的推荐分区类型: ${kind.slice(0, 32)}`)
      }
      const section: RecommendSectionVM = {
        id: requireId(raw, 'id', what),
        kind: kind as RecommendKind,
        title: requireString(raw, 'title', what, MAX_NAME_CHARS),
      }
      // 只解析这个 kind 该有的那一种内容：daily 传了 albums 也不读，免得插件的多余字段在界面上冒出来
      if (kind === 'banner') {
        section.banners = bannerList(raw.banners, pluginId, drops)
      } else if (kind === 'daily' || kind === 'playlists') {
        section.playlists = listOf(raw.playlists, `${what}.playlists`, drops, MAX_LIST_ITEMS, playlistVM)
      } else if (kind === 'latest') {
        section.tracks = listOf(raw.tracks, `${what}.tracks`, drops, MAX_LIST_ITEMS, (track, i) => trackVM(track, pluginId, drops, i))
      } else if (kind === 'artists') {
        section.artists = listOf(raw.artists, `${what}.artists`, drops, MAX_LIST_ITEMS, artistSummaryVM)
      } else {
        section.albums = listOf(raw.albums, `${what}.albums`, drops, MAX_LIST_ITEMS, albumSummaryVM)
      }
      return section
    }),
  )
}

// ── 登录向导 ──
// 一步是一个整体，坏了就整步拒收（不是展示列表，没有"丢一条留其余"这回事）：半个选项表或少一个输入框的表单，用户照着操作只会走进插件没设计过的状态

/** 一屏放得下、也点得过来的上限。超了多半是插件把数据当选项塞进来了 */
const MAX_AUTH_OPTIONS = 16
const MAX_AUTH_FIELDS = 8
/** 二维码图片 base64 的长度上限。真实登录码几 KB，这里放宽到 512 KB；尺寸上限另在解码处（qrDecode）拦 */
const MAX_QR_IMAGE_BASE64_CHARS = 512 * 1024
/**
 * 二维码文字的长度上限。界面按 Q 级纠错出图，Q 级最多装 3993 个数字，再长的二维码库也只会在做完一大堆分段计算之后报"内容过大"。
 * 图片解出来的文字与插件直接给的文字在界面上汇合进同一个出图入口，那里按同一个数再判一次
 */
export const MAX_QR_CONTENT_CHARS = 4_096
/**
 * state 对宿主不透明，但它会随历史栈留着、每次轮询都传一遍。有的插件把二维码图片一起编进 state，上限按图片上限再留一点
 */
const MAX_AUTH_STATE_CHARS = MAX_QR_IMAGE_BASE64_CHARS + 4 * 1024

function requireState(raw: Raw): string {
  // state 对宿主不透明，空串也是插件的合法编码，只要求是字符串
  if (typeof raw.state !== 'string') {
    throw new PluginResponseError('authStep.state', 'authStep.state 必须是字符串')
  }
  return checkLength(raw.state, MAX_AUTH_STATE_CHARS, 'authStep.state')
}

function uniqueIds<T extends { id: string }>(items: T[], what: string): T[] {
  if (new Set(items.map(item => item.id)).size !== items.length) {
    throw new PluginResponseError(what, `${what} 的 id 有重复`)
  }
  return items
}

function toAuthItems<T>(
  value: unknown,
  what: string,
  max: number,
  convert: (raw: Raw, what: string) => T,
): T[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > max) {
    throw new PluginResponseError(what, `${what} 必须是 1 到 ${max} 项的数组`)
  }
  return value.map((item, index) => convert(asObject(item, `${what}[${index}]`), `${what}[${index}]`))
}

export function toAuthStep(value: unknown): AuthStep {
  const raw = asObject(value, 'authStep')
  const kind = raw.kind
  switch (kind) {
    case 'choice':
      return {
        kind,
        state: requireState(raw),
        title: requireString(raw, 'title', 'authStep', MAX_NAME_CHARS),
        hint: optionalString(raw, 'hint', 'authStep', MAX_NAME_CHARS),
        options: uniqueIds(toAuthItems(raw.options, 'authStep.options', MAX_AUTH_OPTIONS, (item, what) => ({
          id: requireString(item, 'id', what, MAX_ID_CHARS),
          label: requireString(item, 'label', what, MAX_NAME_CHARS),
        })), 'authStep.options'),
      }
    case 'input':
      return {
        kind,
        state: requireState(raw),
        title: requireString(raw, 'title', 'authStep', MAX_NAME_CHARS),
        hint: optionalString(raw, 'hint', 'authStep', MAX_NAME_CHARS),
        error: optionalString(raw, 'error', 'authStep', MAX_NAME_CHARS),
        submitLabel: optionalString(raw, 'submitLabel', 'authStep', MAX_NAME_CHARS),
        fields: uniqueIds(toAuthItems(raw.fields, 'authStep.fields', MAX_AUTH_FIELDS, (item, what) => ({
          id: requireString(item, 'id', what, MAX_ID_CHARS),
          label: requireString(item, 'label', what, MAX_NAME_CHARS),
          secret: optionalBool(item, 'secret'),
        })), 'authStep.fields'),
      }
    case 'qr': {
      const content = optionalString(raw, 'qrContent', 'authStep', MAX_QR_CONTENT_CHARS)
      const image = optionalString(raw, 'qrImage', 'authStep', MAX_QR_IMAGE_BASE64_CHARS)
      // 两个都不给 = 码还在取；两个都给是插件违约
      if (content !== null && image !== null) {
        throw new PluginResponseError('authStep.qr', 'authStep 的 qrContent 与 qrImage 最多给一个')
      }
      return {
        kind,
        state: requireState(raw),
        title: requireString(raw, 'title', 'authStep', MAX_NAME_CHARS),
        hint: optionalString(raw, 'hint', 'authStep', MAX_NAME_CHARS),
        qr: content !== null
          ? { kind: 'content', value: content }
          : image !== null ? { kind: 'image', base64: image } : null,
        scanned: optionalBool(raw, 'scanned'),
      }
    }
    case 'done':
      return { kind }
    case 'failed':
      return { kind, message: requireString(raw, 'message', 'authStep', MAX_DESCRIPTION_CHARS) }
    default:
      throw new PluginResponseError('authStep.kind', `未知的登录步骤类型: ${String(kind).slice(0, 32)}`)
  }
}
