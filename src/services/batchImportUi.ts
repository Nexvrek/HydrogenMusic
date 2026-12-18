import type { CloudProvider } from '@/types/cloudProvider'
import type { AlbumTrackVM, CloudTrackVM } from '@/types/cloudTrack'
import type { Track } from '@/types/track'
import { MAX_SOURCE_TRACKS, PluginResponseError } from '@/services/pluginValidation'
import { runWithRetry } from '@/services/retrySchedule'

export type CloudImportKind = 'playlist' | 'album' | 'artist'

export interface CloudImportSourceSnapshot {
  pluginId: string
  kind: CloudImportKind
  id: string
  name: string
  tracks: CloudTrackVM[]
  missing: Array<{ title: string; reason: string }>
  complete: boolean
  total: number
}

export function albumSource(provider: CloudProvider, id: string, name: string, rows: AlbumTrackVM[]): CloudImportSourceSnapshot {
  const tracks = rows.filter((row): row is CloudTrackVM => row.missing !== true)
  return {
    pluginId: provider.platformId,
    kind: 'album',
    id,
    name,
    tracks,
    missing: rows.filter((row): row is Extract<AlbumTrackVM, { missing: true }> => row.missing === true)
      .map(row => ({ title: row.title, reason: row.reason })),
    complete: true,
    total: rows.length,
  }
}

export function playlistSource(provider: CloudProvider, id: string, name: string, tracks: CloudTrackVM[], total: number, complete: boolean): CloudImportSourceSnapshot {
  return { pluginId: provider.platformId, kind: 'playlist', id, name, tracks: [...tracks], missing: [], complete, total }
}

export function artistSource(provider: CloudProvider, id: string, name: string, tracks: CloudTrackVM[], total: number, complete: boolean): CloudImportSourceSnapshot {
  return { pluginId: provider.platformId, kind: 'artist', id, name, tracks: [...tracks], missing: [], complete, total }
}

export function playerTracks(provider: CloudProvider, tracks: CloudTrackVM[]): Track[] {
  return tracks.map(track => provider.toPlayerTrack(track))
}

/** 后台全量取数用无页面副作用的 fetch 原语；歌手允许失败后把已拿到部分交给用户裁决。 */
export async function loadCompleteSource(
  provider: CloudProvider,
  source: CloudImportSourceSnapshot,
  onPage?: (tracks: CloudTrackVM[], total: number, offset: number) => void,
): Promise<{ tracks: Track[]; partial?: { reason: string } }> {
  if (source.kind === 'album') return { tracks: playerTracks(provider, source.tracks) }
  if (source.complete) return { tracks: playerTracks(provider, source.tracks) }

  const pageSize = Math.min(provider.pageSize, 1000)
  const fetchPage = source.kind === 'artist' ? provider.fetchArtistTracksPage : provider.fetchPlaylistTracksPage
  if (!fetchPage) throw new Error(source.kind === 'artist' ? '当前插件版本不支持完整歌手歌曲导入，请更新插件' : '插件未提供歌单分页能力')

  const tracks: CloudTrackVM[] = []
  let offset = 0
  let total = source.total
  try {
    while (offset < total || offset === 0) {
      // 插件返回的形状不对是确定的结果，重试只会再拿到一样的东西
      const page = await runWithRetry(() => fetchPage(source.id, offset, pageSize), {
        shouldContinue: error => !(error instanceof PluginResponseError),
      })
      if (!page) throw new Error('插件已不可用')
      if (tracks.length + page.tracks.length > MAX_SOURCE_TRACKS) {
        throw new PluginResponseError('sourcePage', `累计超过 ${MAX_SOURCE_TRACKS} 首`)
      }
      tracks.push(...page.tracks)
      onPage?.(page.tracks, page.total, offset)
      total = page.total
      if (page.nextOffset === null) break
      offset = page.nextOffset
    }
  } catch (error) {
    if (source.kind === 'artist' && tracks.length > 0) {
      return { tracks: playerTracks(provider, tracks), partial: { reason: String(error) } }
    }
    throw error
  }
  return { tracks: playerTracks(provider, tracks) }
}
