import { invoke } from '@tauri-apps/api/core'
import type { Track } from '@/types/track'
import type { LyricKind, ManagedLyricBundle } from '@/types/lyrics'

export interface RawTrackMeta {
  id: string
  title: string
  artist: string
  album: string
  duration: number
  filePath: string
  trackNumber: number | null
  year: number | null
  sampleRate: number | null
  bitDepth: number | null
  bitrate: number | null
  bpm: number | null
  format: string
}

/** complete=false 表示 walk 途中有条目读不了，tracks 只是部分结果：增量合并可用，整表替换禁用（会把临时读不到的歌当成已删除） */
export interface ScanResult {
  tracks: RawTrackMeta[]
  complete: boolean
  /** 枚举到但解析失败的文件（按永久无效处理），标灰 broken 用；不影响 complete（损坏是持久状态） */
  unsupported: string[]
}

export async function scanMusicDirectory(
  path: string,
  excluded: string[],
  whitelisted: string[],
): Promise<ScanResult> {
  return invoke('scan_music_directory', { path, excluded, whitelisted })
}

/** missing=确认路径不存在（真丢了）；unsupported=文件在但按永久无效处理（损坏/非音频，打开成功后的解析失败都算），两者都可清理记录；
 * 三边都不在的=存在性确认不了或打开阶段临时失败（被占用/权限/盘断开），保留原记录别当丢失 */
export interface TrackMetadataResult {
  tracks: RawTrackMeta[]
  missing: string[]
  unsupported: string[]
}

export async function getTrackMetadata(paths: string[]): Promise<TrackMetadataResult> {
  return invoke('get_track_metadata', { paths })
}

export async function getCoverArt(filePath: string): Promise<string | null> {
  return invoke('get_cover_art', { filePath })
}

export interface LyricFiles {
  original: string | null
  translation: string | null
  romanization: string | null
  originalUnreadable: boolean
  translationUnreadable: boolean
  romanizationUnreadable: boolean
}

export async function readLyricFiles(musicPath: string): Promise<LyricFiles> {
  return invoke('read_lyric_files', { musicPath })
}

export async function readManagedLyricBundle(lyricKey: string): Promise<ManagedLyricBundle> {
  return invoke('read_managed_lyric_bundle', { lyricKey })
}

export async function importManagedLyric(
  lyricKey: string,
  kind: LyricKind,
  sourcePath: string,
): Promise<ManagedLyricBundle> {
  return invoke('import_managed_lyric', { lyricKey, kind, sourcePath })
}

export async function deleteManagedLyric(
  lyricKey: string,
  kind: LyricKind,
): Promise<ManagedLyricBundle> {
  return invoke('delete_managed_lyric', { lyricKey, kind })
}

export interface DownloadResult {
  path: string
  filename: string
  size: number
}

export interface DownloadedFileInfo {
  path: string
  exists: boolean
  size: number | null
}

export interface DeleteDownloadedFileResult {
  path: string
  deleted: boolean
  alreadyMissing: boolean
}

export async function downloadSong(
  taskId: string,
  url: string,
  filename: string,
  expectedBytes: number | null,
): Promise<DownloadResult> {
  return invoke('download_song', { request: { taskId, url, filename, expectedBytes } })
}

export async function pauseDownload(taskId: string): Promise<void> {
  return invoke('pause_download', { taskId })
}

export async function resumeDownload(taskId: string): Promise<void> {
  return invoke('resume_download', { taskId })
}

export async function cancelDownload(taskId: string): Promise<void> {
  return invoke('cancel_download', { taskId })
}

export async function getDownloadedFile(taskId: string): Promise<DownloadedFileInfo | null> {
  return invoke('get_downloaded_file', { taskId })
}

export async function deleteDownloadedFile(taskId: string): Promise<DeleteDownloadedFileResult> {
  return invoke('delete_downloaded_file', { taskId })
}

// ── 离线 MV 导入校验（sha256 白名单在 cache 分区，Rust 侧 mv_verify.rs） ──

export async function mvVideoDigest(taskId: number, path: string): Promise<string> {
  return invoke('mv_video_digest', { taskId, path })
}

/** 协作取消进行中的摘要任务（未命中 no-op）；fire-and-forget 调用 */
export async function mvVideoDigestCancel(taskId: number): Promise<void> {
  return invoke('mv_video_digest_cancel', { taskId })
}

export async function mvVideoIsVerified(sha256: string): Promise<boolean> {
  return invoke('mv_video_is_verified', { sha256 })
}

export async function mvVideoMarkVerified(sha256: string): Promise<void> {
  return invoke('mv_video_mark_verified', { sha256 })
}

// ── 外链视频嗅探（Rust 侧 commands/external_video.rs） ──

/** 单文件直链下下来就能用；分片清单要先合流 */
export type VideoCandidateKind = 'file' | 'hls'

export interface VideoCandidate {
  url: string
  kind: VideoCandidateKind
  label: string
  /** 字节数。嗅探能从响应头拿到，静态抓取拿不到 */
  size: number | null
  /** 上面那个是算出来的不是量出来的：分片清单没有总长度，只能拿码率乘时长估，显示时带"约" */
  sizeEstimated: boolean
  /** 画面尺寸，解容器得来，用来区分同一视频的不同档位 */
  width: number | null
  height: number | null
  /** 帧率。60fps 与 30fps 值得在挑之前就看见 */
  fps: number | null
  /** 时长。分片流的头里没有总时长，拿不到就别显示一个错的 */
  durationSecs: number | null
}

/** 抓一个地址找出其中的视频。地址本身就是直链时直接返回它，不抓页面 */
export async function probeVideoSources(url: string): Promise<VideoCandidate[]> {
  return invoke('probe_video_sources', { url })
}

export interface SniffResult {
  /** 拦到多少个请求。用来分辨"页面没发媒体请求"和"嗅探没挂上" */
  totalRequests: number
  candidates: VideoCandidate[]
}

/** 开隐藏 WebView 让页面自己跑一遍，听它发出的请求。比静态抓取慢，但能拿到 JS 现算的地址 */
export async function sniffPageForVideo(url: string): Promise<SniffResult> {
  return invoke('sniff_page_for_video', { url })
}

export interface DownloadHeader {
  name: string
  value: string
}

export interface DownloadCredentialSummary {
  domain: string
  /** 只有头名没有值。读取值的 command 不存在，值写进去就拿不回来了 */
  headerNames: string[]
}

export async function listDownloadCredentials(): Promise<DownloadCredentialSummary[]> {
  return invoke('list_download_credentials')
}

/** 整域替换而非追加，空数组等同删除。域名对其子域一并生效 */
export async function setDownloadCredential(
  domain: string,
  headers: DownloadHeader[],
): Promise<void> {
  return invoke('set_download_credential', { domain, headers })
}

export async function deleteDownloadCredential(domain: string): Promise<void> {
  return invoke('delete_download_credential', { domain })
}

/** 清掉解析网页时留下的浏览数据。配的凭证不受影响，下次解析仍会按配置重新登录 */
export async function clearSnifferProfile(): Promise<void> {
  return invoke('clear_sniffer_profile')
}

export function rawMetaToTrack(meta: RawTrackMeta): Track {
  return {
    id: meta.id,
    title: meta.title,
    artist: meta.artist,
    album: meta.album,
    duration: meta.duration,
    filePath: meta.filePath,
    trackNumber: meta.trackNumber ?? undefined,
    year: meta.year ?? undefined,
    sampleRate: meta.sampleRate ?? undefined,
    bitDepth: meta.bitDepth ?? undefined,
    bitrate: meta.bitrate ?? undefined,
    bpm: meta.bpm ?? undefined,
    format: meta.format,
    source: 'local',
  }
}
