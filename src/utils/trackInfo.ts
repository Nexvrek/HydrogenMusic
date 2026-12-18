// 歌手/专辑信息提取工具层：平台无关的统一接口，各使用处按需调用

import type { Track } from '@/types/track'
import type { CloudProvider } from '@/types/cloudProvider'
import { getProvider, listProviders } from '@/services/cloudProviders'

// ── 通用类型（平台无关）──

export interface ArtistInfo {
  id: string
  name: string
}

export interface AlbumInfo {
  id: string
  name: string
}

// ── 提取方法 ──

/** 纯展示用，返回拼接好的歌手名字符串 */
export function getArtistDisplayName(track: Track): string {
  if (track.artist) return track.artist
  if (track.artists?.length) return track.artists.map(a => a.name).join(' / ')
  return ''
}

/** 获取结构化歌手列表（含 ID），用于需要跳转/交互的场景 */
export function getArtists(track: Track): ArtistInfo[] {
  return track.artists ?? []
}

/** 获取专辑信息（含 ID），用于需要跳转/交互的场景 */
/** 曲目来源的显示名。列表里有两类非本地曲目，来源记在不同字段上：喜欢列表里的云端曲目 source 就是插件 id；下载到本地的文件 source 已经是 local，它原本来自哪个平台记在 originSource 上。先看 source 再退到 originSource，两个都没有才是本地。插件卸载后 provider 没了，退回 id 显示，条目仍然看得出是从哪来的，总好过把一首云端歌说成"本地" */
export function getSourceLabel(track: Track): string {
  const platform = track.source !== 'local' ? track.source : track.originSource
  if (!platform || platform === 'local') return '本地'
  return getProvider(platform)?.displayName ?? platform
}

export function getAlbumInfo(track: Track): AlbumInfo | null {
  return track.albumInfo ?? null
}

/**
 * 通过歌手名称反查 ID（从当前已加载的平台数据中查找）。兜底方案：当 track 只有 artist 字符串没有结构化数据时使用
 * @param name 歌手名称（精确匹配）
 * @param platform 限定平台，不传则搜索全部已加载平台数据
 */
export function lookupArtistId(name: string, platform?: string): string | null {
  const targets = platform ? [getProvider(platform)].filter(isProvider) : listProviders()
  for (const provider of targets) {
    const id = lookupIn(provider, name)
    if (id) return id
  }
  return null
}

function isProvider(value: CloudProvider | null): value is CloudProvider {
  return value !== null
}

/** 只读契约里的可选字段，不碰任何插件的内部集合。平台私有数据在插件的沙箱里，这里不能直接摸某个平台 store 的私有数组，摸不到也不该摸；能力没声明的 provider 对应字段根本不存在，可选链自然跳过 */
function lookupIn(provider: CloudProvider, name: string): string | null {
  const trackLists = [
    provider.currentTracks,
    provider.searchResults,
    provider.currentAlbumTracks,
    provider.artistTopSongs,
  ]
  for (const tracks of trackLists) {
    if (!tracks) continue
    for (const track of tracks) {
      if (track.missing === true) continue
      const found = track.artists.find(a => a.name === name)
      if (found) return found.id
    }
  }
  const artist = provider.subArtists?.find(a => a.name === name)
  return artist ? artist.id : null
}
