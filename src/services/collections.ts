import { useLikeStore } from '@/stores/likeStore'
import { usePlaylistStore } from '@/stores/playlistStore'
import { LIKED_PLAYLIST_ID } from '@/types/playlist'
import type { Track } from '@/types/track'
import { trackKey } from '@/utils/trackKey'

// 收藏两后端（likeStore 名单 / playlistStore 歌单集合）的统一编排层。
// 消费方只认这里的成员投影与动作，不直接对着两个 store 各写一套判断。
// 纯函数形态：内部读的都是 store 响应式字段，在 computed 里调用照常收集依赖

/**
 * 收藏集合 = 喜欢 + 用户歌单，本地歌曲不算：它是全库不是集合，算进去的话本地歌的喜欢按钮会恒激活
 */
export interface CollectionMembership {
  id: string
  name: string
  count: number
  contains: boolean
}

/** 这首歌相对每个收藏集合的成员关系，喜欢恒在首位 */
export function collectionMembership(track: Track): CollectionMembership[] {
  const key = trackKey(track)
  const like = useLikeStore()
  const playlist = usePlaylistStore()
  return [
    { id: LIKED_PLAYLIST_ID, name: '喜欢', count: like.likedCount, contains: like.isLiked(track) },
    ...playlist.playlists.map(record => ({
      id: record.id,
      name: record.name,
      count: record.keys.length,
      contains: record.keys.includes(key),
    })),
  ]
}

/** 喜欢按钮的激活态：存在于任意收藏集合 */
export function isInAnyCollection(track: Track | null | undefined): boolean {
  if (!track) return false
  const like = useLikeStore()
  const playlist = usePlaylistStore()
  return like.isLiked(track) || playlist.countContaining(trackKey(track)) > 0
}

/**
 * 喜欢按钮左键：不在喜欢里就加入喜欢，已经在了才从所有集合移除。
 *
 * 判据是"在不在喜欢里"而不是"在不在任意集合里"：一首歌只存在于某个用户歌单时，用户点喜欢的意图是把它也加进喜欢，不是把它从那个歌单里踢掉。所以 collection-only 是个能继续前进的中间态，点一下进喜欢、再点才清空
 */
export function toggleLikeMembership(track: Track): void {
  const like = useLikeStore()
  if (like.isLiked(track)) removeFromAllCollections(track)
  else like.like(track)
}

/** 从所有收藏集合移除。不动本地库，歌还在库里，只是不在任何集合里了 */
export function removeFromAllCollections(track: Track): void {
  const like = useLikeStore()
  const playlist = usePlaylistStore()
  const key = trackKey(track)
  if (like.isLiked(track)) like.unlike(track)
  for (const record of playlist.playlists) {
    if (record.keys.includes(key)) playlist.removeTrack(record.id, key)
  }
}

/**
 * 编辑面板确认后的单格应用，幂等且显式：喜欢格走 like/unlike 而不是 toggle，用户勾的是目标状态，实时状态可能已被异步导入改过，按目标写入才不会反转用户意图。
 * 歌单格走 playlistStore（addTrack 顺带拍云端快照，removeTrack 顺带修剪快照）
 */
export function setCollectionMembership(track: Track, collectionId: string, member: boolean): void {
  const like = useLikeStore()
  const playlist = usePlaylistStore()
  if (collectionId === LIKED_PLAYLIST_ID) {
    if (member) like.like(track)
    else like.unlike(track)
    return
  }
  if (member) playlist.addTrack(collectionId, track)
  else playlist.removeTrack(collectionId, trackKey(track))
}
