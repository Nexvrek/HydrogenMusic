import { beforeEach, describe, expect, it, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'

const mocks = vi.hoisted(() => ({
  loadAppData: vi.fn(async () => ({ status: 'missing' as const })),
  saveAppData: vi.fn(async () => true),
  backupAppData: vi.fn(async () => 'x.bak'),
  registerFlush: vi.fn(),
  errorFileLog: vi.fn(),
  usable: [] as { id: string }[],
  libraryTracks: [] as unknown[],
}))

vi.mock('@/services/appData', () => ({
  loadAppData: mocks.loadAppData,
  saveAppData: mocks.saveAppData,
  backupAppData: mocks.backupAppData,
}))
vi.mock('@/services/flushRegistry', () => ({ registerFlush: mocks.registerFlush }))
vi.mock('@/utils/debug', () => ({
  DEBUG: false,
  errorFileLog: mocks.errorFileLog,
  debugFileLog: vi.fn(),
}))
vi.mock('@/services/pluginHost', () => ({
  describePluginErrorForLog: (e: unknown) => String(e),
}))
vi.mock('@/stores/pluginRegistryStore', () => ({
  usePluginRegistryStore: () => ({ usable: mocks.usable }),
}))
vi.mock('@/stores/libraryStore', () => ({
  useLibraryStore: () => ({ tracks: mocks.libraryTracks, likedQueueTracks: [] }),
}))

import {
  collectionMembership,
  isInAnyCollection,
  removeFromAllCollections,
  setCollectionMembership,
  toggleLikeMembership,
} from '@/services/collections'
import { useLikeStore } from '@/stores/likeStore'
import { usePlaylistStore } from '@/stores/playlistStore'
import { LIKED_PLAYLIST_ID } from '@/types/playlist'
import type { CloudProvider } from '@/types/cloudProvider'
import type { Track } from '@/types/track'
import { trackKey } from '@/utils/trackKey'

function cloudTrack(id: string): Track {
  return {
    id,
    title: `曲目${id}`,
    artist: '歌手',
    album: '专辑',
    duration: 100,
    filePath: '',
    source: 'demo',
  }
}

/** 只实现 importFrom 用得上的字段 */
function likeProvider(tracks: Track[]): CloudProvider {
  return {
    platformId: 'demo',
    loggedIn: true,
    userProfile: { id: 'u1', nickname: 'u', avatarUrl: '' },
    capabilities: { likeImport: true },
    getLikedTracks: async () => tracks,
  } as unknown as CloudProvider
}

beforeEach(async () => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
  mocks.loadAppData.mockResolvedValue({ status: 'missing' as const })
  mocks.saveAppData.mockResolvedValue(true)
  mocks.libraryTracks = []
  await useLikeStore().hydrate()
  await usePlaylistStore().hydrate()
})

describe('收藏集合编排（collections）', () => {
  it('激活态＝存在于任意收藏集合：喜欢或任一用户歌单', () => {
    const like = useLikeStore()
    const playlist = usePlaylistStore()
    const track = cloudTrack('1')
    expect(isInAnyCollection(track)).toBe(false)

    like.toggle(track)
    expect(isInAnyCollection(track)).toBe(true)
    like.unlike(track)
    expect(isInAnyCollection(track)).toBe(false)

    const id = playlist.create('甲')!
    playlist.addTrack(id, track)
    expect(isInAnyCollection(track)).toBe(true)
    expect(isInAnyCollection(null)).toBe(false)
  })

  // 只在别的歌单里的歌，用户点喜欢的意图是把它也加进喜欢，不是把它从那个歌单里踢掉
  it('左键按在不在喜欢里分流：只在别的歌单里时加入喜欢，不动那个歌单', () => {
    const like = useLikeStore()
    const playlist = usePlaylistStore()
    const track = cloudTrack('1')
    const key = trackKey(track)
    const other = playlist.create('甲')!
    playlist.addTrack(other, track)

    toggleLikeMembership(track)

    expect(like.isLiked(track)).toBe(true)
    expect(playlist.playlists.find(p => p.id === other)!.keys).toContain(key)
  })

  it('左键在喜欢里时才清空：喜欢与所有歌单一起退出', () => {
    const like = useLikeStore()
    const playlist = usePlaylistStore()
    const track = cloudTrack('1')
    const key = trackKey(track)
    const other = playlist.create('甲')!
    playlist.addTrack(other, track)
    like.like(track)

    toggleLikeMembership(track)

    expect(like.isLiked(track)).toBe(false)
    expect(playlist.playlists.find(p => p.id === other)!.keys).not.toContain(key)
    expect(isInAnyCollection(track)).toBe(false)
  })

  it('都不在时左键只加入喜欢', () => {
    const like = useLikeStore()
    const track = cloudTrack('1')

    toggleLikeMembership(track)

    expect(like.isLiked(track)).toBe(true)
  })

  it('从所有收藏集合移除：喜欢与各歌单都退出，无关歌单不动', () => {
    const like = useLikeStore()
    const playlist = usePlaylistStore()
    const track = cloudTrack('1')
    const key = trackKey(track)
    like.toggle(track)
    const inA = playlist.create('甲')!
    const inB = playlist.create('乙')!
    const outside = playlist.create('丙')!
    playlist.addTrack(inA, track)
    playlist.addTrack(inB, track)

    removeFromAllCollections(track)

    expect(like.isLiked(track)).toBe(false)
    for (const id of [inA, inB]) {
      expect(playlist.playlists.find(p => p.id === id)!.keys).not.toContain(key)
    }
    // 本来就不在的歌单一个字不动
    expect(playlist.playlists.find(p => p.id === outside)!.keys).toEqual([])
    expect(isInAnyCollection(track)).toBe(false)
  })

  it('编辑应用双后端：喜欢格走 likeStore，歌单格走 playlistStore，且幂等', () => {
    const like = useLikeStore()
    const playlist = usePlaylistStore()
    const track = cloudTrack('1')
    const key = trackKey(track)
    const id = playlist.create('甲')!

    setCollectionMembership(track, LIKED_PLAYLIST_ID, true)
    expect(like.isLiked(track)).toBe(true)
    setCollectionMembership(track, LIKED_PLAYLIST_ID, true) // 重复应用无副作用
    expect(like.isLiked(track)).toBe(true)

    setCollectionMembership(track, id, true)
    const record = () => playlist.playlists.find(p => p.id === id)!
    expect(record().keys).toContain(key)

    setCollectionMembership(track, id, false)
    expect(record().keys).not.toContain(key)

    setCollectionMembership(track, LIKED_PLAYLIST_ID, false)
    expect(like.isLiked(track)).toBe(false)
  })

  // 面板开着时导入可能改掉实时状态，所以确认走的是 like/unlike 的目标状态语义
  // 而不是 toggle，toggle 在这种边缘情况下会把用户勾的"要喜欢"反转成取消
  it('编辑确认按目标状态写入，实时状态被导入改过也不反转用户意图', async () => {
    const like = useLikeStore()
    const track = cloudTrack('1')
    // 面板编辑期间异步导入落地，这首歌已经变成喜欢了
    await like.importFrom(likeProvider([track]))
    expect(like.isLiked(track)).toBe(true)

    // 用户勾的是"要喜欢"：目标状态与实时状态相同，结果仍是喜欢（toggle 会取消掉）
    setCollectionMembership(track, LIKED_PLAYLIST_ID, true)
    expect(like.isLiked(track)).toBe(true)

    // 反过来，勾"不要"就是取消，同样不看实时状态
    setCollectionMembership(track, LIKED_PLAYLIST_ID, false)
    expect(like.isLiked(track)).toBe(false)
  })

  it('成员关系列表：喜欢恒在首位，contains 与实际成员一致', () => {
    const like = useLikeStore()
    const playlist = usePlaylistStore()
    const track = cloudTrack('1')
    const inId = playlist.create('乙')!
    playlist.create('甲')
    playlist.addTrack(inId, track)
    like.toggle(track)

    const membership = collectionMembership(track)
    expect(membership[0]).toMatchObject({ id: LIKED_PLAYLIST_ID, name: '喜欢', contains: true })
    expect(membership.find(m => m.id === inId)?.contains).toBe(true)
    expect(membership.filter(m => m.contains)).toHaveLength(2)
  })

})
