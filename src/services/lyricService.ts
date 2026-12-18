import {
  deleteManagedLyric,
  importManagedLyric,
  readLyricFiles,
  readManagedLyricBundle,
} from '@/services/tauriCommands'
import { emptyLyricData, parseLyrics } from '@/services/lrcParser'
import { getProvider } from '@/services/cloudProviders'
import { LYRIC_CANCEL_GROUP } from '@/types/cloudProvider'
import type { LyricData, LyricKind, ManagedLyricBundle } from '@/types/lyrics'
import type { Track } from '@/types/track'

// 歌词统一加载入口（平台无关）
//
// 所有曲目先查应用自有 managed bundle；本地曲目再查 sidecar；最后按策略查平台网络歌词。
// 消费方（MusicPlayer 等）只认 LyricData，不接触任何平台歌词字段或文件格式细节。
// 竞态处理（切歌代次）由调用方负责，本函数只管"给定曲目拿歌词"。

export type LyricNetworkFallback = 'default' | 'never' | 'include-origin'

export interface LoadLyricOptions {
  /** 默认由 source + id 构造；仅用于调用 Rust 的受限键，不是文件路径。 */
  managedLyricKey?: string
  /** default 仅云端曲目；include-origin 也允许下载入库曲目按原平台回退。 */
  networkFallback?: LyricNetworkFallback
}

export function networkFallbackForTrack(
  track: Track,
  networkEnabled: boolean,
): LyricNetworkFallback {
  if (!networkEnabled) return 'never'
  if (track.source !== 'local') return 'default'
  return track.originSource && track.originTrackId ? 'include-origin' : 'never'
}

export function managedLyricKeyForTrack(track: Track): string | null {
  const key = `${track.source}_${track.id}`
  return /^[A-Za-z0-9_-]{1,96}$/.test(key) ? key : null
}

function requireManagedLyricKey(track: Track): string {
  const key = managedLyricKeyForTrack(track)
  if (!key) throw new Error('曲目无法生成合法歌词键')
  return key
}

export function getManagedLyricStatus(track: Track): Promise<ManagedLyricBundle> {
  return readManagedLyricBundle(requireManagedLyricKey(track))
}

export function importManagedLyricForTrack(
  track: Track,
  kind: LyricKind,
  sourcePath: string,
): Promise<ManagedLyricBundle> {
  return importManagedLyric(requireManagedLyricKey(track), kind, sourcePath)
}

export function deleteManagedLyricForTrack(
  track: Track,
  kind: LyricKind,
): Promise<ManagedLyricBundle> {
  return deleteManagedLyric(requireManagedLyricKey(track), kind)
}

async function loadNetworkLyric(source: string, id: string): Promise<LyricData | null> {
  const provider = getProvider(source)
  if (!provider?.capabilities.lyric || !provider.getLyric) return null
  // 歌词跟着当前曲走，切歌后旧的那份没人要了，让它继续占住串行的插件队列只会拖慢新歌。与解析流地址各占一个组，互不作废
  return provider.getLyric(id, LYRIC_CANCEL_GROUP)
}

export async function loadLyricForTrack(
  track: Track,
  options: LoadLyricOptions = {},
): Promise<LyricData | null> {
  const lyricKey = options.managedLyricKey ?? managedLyricKeyForTrack(track)
  // 托管原文存在却读不了：先记下，后面的来源真拿到了歌词就用后面的；补不上时交 malformed（没读成），不能当成"这首歌没有歌词"
  let managedUnreadable = false
  if (lyricKey) {
    const bundle = await readManagedLyricBundle(lyricKey)
    if (bundle.usable && bundle.original.content !== null) {
      return parseLyrics(
        bundle.original.content,
        bundle.translation.unreadable ? undefined : bundle.translation.content ?? undefined,
        bundle.romanization.unreadable ? undefined : bundle.romanization.content ?? undefined,
      )
    }
    managedUnreadable = bundle.original.unreadable
  }
  const fallback = await loadFallbackLyric(track, options)
  // 后面的来源说"没有歌词""未收录""纯音乐"不算补上：用户自己导入的那份确实存在，只是没读成。插件对没词的歌给的正是这几种空状态而不是 null
  return managedUnreadable && fallback?.availability !== 'available' ? emptyLyricData('malformed') : fallback
}

/** 托管歌词之后的来源：本地曲目的同名歌词文件，再按策略查网络歌词 */
async function loadFallbackLyric(track: Track, options: LoadLyricOptions): Promise<LyricData | null> {
  if (track.source === 'local' && track.filePath) {
    const files = await readLyricFiles(track.filePath)
    if (files.original !== null) {
      return parseLyrics(
        files.original,
        files.translation || undefined,
        files.romanization || undefined,
      )
    }
    if (files.originalUnreadable) return emptyLyricData('malformed')
  }

  const fallback = options.networkFallback ?? 'default'
  if (fallback === 'never') return null
  if (track.source !== 'local') return loadNetworkLyric(track.source, track.id)
  if (fallback === 'include-origin' && track.originSource && track.originTrackId) {
    return loadNetworkLyric(track.originSource, track.originTrackId)
  }
  return null
}
