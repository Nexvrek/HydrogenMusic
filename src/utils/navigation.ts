// 全局跳转工具：提供平台无关的导航动作，任何组件都能调用；跳转时自动收起全屏播放器（如果正在展开）

import router from '@/router'
import { getProvider } from '@/services/cloudProviders'
import { useUiStore } from '@/stores/uiStore'
import { usePlayerStore } from '@/stores/playerStore'

/** 当前平台真源是路由 query；selectedCloudPlatform 只记“下次从别处进入插件页”的最近选择。 */
export function navigateToCloud(platform: string | null): void {
  const ui = useUiStore()
  if (platform !== null) ui.selectedCloudPlatform = platform
  router.push(platform ? { path: '/cloud', query: { platform } } : '/cloud')
}

/** 去插件首页而不是插件当前那一页：先清空这个插件的二级导航历史，连同盖在上面的搜索那层一起清掉，进去就落在推荐首页（插件没有推荐能力时是 NONE）。只留着搜索层的话落下去看到的还是搜索结果。platform 为 null 是还没选过插件，去的是插件卡片选择页，没有要清的 */
export function navigateToCloudHome(platform: string | null): void {
  const provider = getProvider(platform)
  provider?.clearSearch?.()
  provider?.nav.reset()
  navigateToCloud(platform)
}

/** 收起全屏播放器（如果正在展开）。所有离开播放器页面的跳转都应调用此方法，确保状态一致 */
export function collapsePlayer(): void {
  const player = usePlayerStore()
  if (!player.widgetState) {
    player.widgetState = true
  }
}

/**
 * 跳转到歌手详情页
 * @param artistId 歌手 ID（string，与 ArtistInfo.id 一致）
 * @param platform 目标插件 id，必传：本体不认识任何具体平台，也就没有默认值可取
 */
export function navigateToArtist(artistId: string, platform: string): void {
  const ui = useUiStore()
  collapsePlayer()
  ui.pendingNavigation = { type: 'artist', id: artistId, platform }
  navigateToCloud(platform)
}

/**
 * 跳转到专辑详情页
 * @param albumId 专辑 ID（string，与 AlbumInfo.id 一致）
 * @param platform 目标插件 id，必传：本体不认识任何具体平台，也就没有默认值可取
 */
export function navigateToAlbum(albumId: string, platform: string): void {
  const ui = useUiStore()
  collapsePlayer()
  ui.pendingNavigation = { type: 'album', id: albumId, platform }
  navigateToCloud(platform)
}
