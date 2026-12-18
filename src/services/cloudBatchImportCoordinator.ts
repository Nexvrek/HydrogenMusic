import type { CloudProvider } from '@/types/cloudProvider'
import type { AlbumTrackVM, CloudTrackVM } from '@/types/cloudTrack'
import { useCloudBatchImportStore } from '@/stores/cloudBatchImportStore'
import { useLikeStore } from '@/stores/likeStore'
import { usePlaylistStore } from '@/stores/playlistStore'
import type { BatchCollectionTarget } from '@/components/shared/BatchCollectionPanel.vue'
import { LIKED_PLAYLIST_ID } from '@/types/playlist'
import {
  albumSource,
  artistSource,
  loadCompleteSource,
  playlistSource,
  type CloudImportSourceSnapshot,
} from '@/services/batchImportUi'

export function targetsForBatch(items: BatchCollectionTarget[]) {
  return items.map(item => item.id === LIKED_PLAYLIST_ID
    ? { kind: 'liked' as const, name: item.name }
    : { kind: 'playlist' as const, id: item.id, name: item.name })
}

export function enqueueCloudCollectionImport(provider: CloudProvider, source: CloudImportSourceSnapshot, targets: BatchCollectionTarget[]) {
  const tasks = useCloudBatchImportStore()
  const playlist = usePlaylistStore()
  const like = useLikeStore()
  tasks.enqueue({
    pluginId: provider.platformId,
    sourceKey: `${source.kind}:${source.id}`,
    sourceLabel: source.name,
    mode: { kind: 'selected-targets', targets: targetsForBatch(targets) },
    loader: () => loadCompleteSource(provider, source),
    missing: source.missing,
    stores: { like, playlist },
  })
}

export function enqueueCloudPlaylistClone(provider: CloudProvider, source: CloudImportSourceSnapshot) {
  const tasks = useCloudBatchImportStore()
  const playlist = usePlaylistStore()
  const like = useLikeStore()
  tasks.enqueue({
    pluginId: provider.platformId,
    sourceKey: `${source.kind}:${source.id}`,
    sourceLabel: source.name,
    mode: { kind: 'new-playlist', name: source.name },
    loader: () => loadCompleteSource(provider, source),
    missing: source.missing,
    stores: { like, playlist },
  })
}

export { albumSource, artistSource, playlistSource }
export type { AlbumTrackVM, CloudTrackVM }
