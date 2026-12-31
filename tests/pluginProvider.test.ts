import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  callPlugin: vi.fn(),
  logoutPlugin: vi.fn(),
  errorFileLog: vi.fn(),
  debugFileLog: vi.fn(),
  publishQueueSourceUpdate: vi.fn(),
}))

vi.mock('@/services/pluginHost', async importOriginal => {
  const actual = await importOriginal<typeof import('@/services/pluginHost')>()
  return { ...actual, callPlugin: mocks.callPlugin, logoutPlugin: mocks.logoutPlugin }
})

vi.mock('@/utils/debug', () => ({
  DEBUG: false,
  errorFileLog: mocks.errorFileLog,
  debugFileLog: mocks.debugFileLog,
}))
vi.mock('@/services/queueSourceUpdates', () => ({
  publishQueueSourceUpdate: mocks.publishQueueSourceUpdate,
}))

import { createPluginProvider, tierForLog, UNKNOWN_TIER } from '@/services/pluginProvider'
import { searchAvailability } from '@/services/cloudProviders'
import {
  MAX_SOURCE_TRACKS,
  toAlbumTrackVMList,
  toArtistTracksPage,
  toCloudTrackVMList,
  toCloudTrackVMListStrict,
  toOnlineMvSummaryVMList,
  toRecommendSectionVMList,
} from '@/services/pluginValidation'
import type { PluginCapabilities, PluginSummary } from '@/services/pluginHost'
import type { CloudProvider } from '@/types/cloudProvider'
import type { Mock } from 'vitest'

/** 失败通知回调，绑 createPluginProvider 第三个参数的签名 */
type NotifyFailure = NonNullable<Parameters<typeof createPluginProvider>[2]>

/** 带一个可断言的失败通知回调的 provider */
interface ProviderWithNotify {
  provider: CloudProvider
  notify: Mock<NotifyFailure>
}

const ALL_CAPS: PluginCapabilities = {
  search: true,
  playlist: true,
  collect: true,
  albumArtistDetail: true,
  onlineMv: true,
  lyric: true,
  recommendPublic: true,
  recommendPersonal: true,
  likeImport: true,
  trackDetail: true,
}

function summary(
  capabilities: Partial<PluginCapabilities> = {},
  requiresAuth = true,
  schemaVersion = 1,
  pageSize = 500,
): PluginSummary {
  return {
    id: 'demo',
    enabled: true,
    installedAt: '2026-07-28T00:00:00Z',
    displayName: '测试插件',
    description: '测试',
    author: 'test',
    version: '1.0.0',
    hosts: ['example.com'],
    qualities: ['standard'],
    defaultQuality: 'standard',
    pageSize,
    schemaVersion,
    capabilities: {
      search: false,
      playlist: false,
      collect: false,
      albumArtistDetail: false,
      onlineMv: false,
      lyric: false,
      recommendPublic: false,
      recommendPersonal: false,
      likeImport: false,
      trackDetail: false,
      ...capabilities,
    },
    requiresAuth,
    signature: { status: 'verified' },
    brokenReason: null,
    hasCredentials: false,
  }
}

function track(id: string, name = `曲目${id}`) {
  return { id, title: name, artist: '歌手', album: '专辑', duration: 1, coverUrl: '', artists: [] }
}

/** 手动控制 resolve 时机的 promise，用来精确制造"在途请求" */
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(r => {
    resolve = r
  })
  return { promise, resolve }
}

beforeEach(() => {
  vi.clearAllMocks()
})

// 多个能力组必须共用会话代次，不能在建 provider 时把它快照一份。
// 快照之后 logout 递增的是另一个值，"登出作废在途请求"整个失效，而且平时完全看不出来：只有真的连续登出加在途请求才会暴露
describe('会话代次必须每次现读', () => {
  it('登出会同时作废歌单、搜索、详情三条在途请求', async () => {
    const provider = createPluginProvider(summary(ALL_CAPS))
    const playlist = deferred<unknown>()
    const search = deferred<unknown>()
    const album = deferred<unknown>()
    mocks.callPlugin.mockImplementation((_id: string, method: string) => {
      if (method === 'getPlaylistTracksPage') return playlist.promise
      if (method === 'search') return search.promise
      if (method === 'getAlbum') return album.promise
      return Promise.resolve(null)
    })
    mocks.logoutPlugin.mockResolvedValue(undefined)

    const pending = [
      provider.selectPlaylist!('p1'),
      provider.search!('keyword'),
      provider.selectAlbum!('a1'),
    ]

    await provider.logout()

    // 三条请求在登出之后才落地，全部应当被丢弃
    playlist.resolve({ tracks: [track('1')], total: 1, nextOffset: null })
    search.resolve({ tracks: [track('2')], total: 1 })
    album.resolve({ album: { id: 'a1', name: '专辑' }, tracks: [track('3')] })
    await Promise.all(pending)

    expect(provider.currentTracks).toEqual([])
    expect(provider.searchActive).toBe(false)
    expect(provider.searchResults).toEqual([])
    expect(provider.currentAlbum).toBeNull()
    expect(provider.currentAlbumTracks).toEqual([])
    expect(provider.loggedIn).toBe(false)
  })

  it('登出后端失败时不动任何前端状态', async () => {
    const provider = createPluginProvider(summary(ALL_CAPS))
    mocks.callPlugin.mockResolvedValue({ tracks: [track('1')], total: 1, nextOffset: null })
    await provider.selectPlaylist!('p1')
    expect(provider.currentTracks).toHaveLength(1)

    mocks.logoutPlugin.mockRejectedValueOnce(new Error('删除凭证失败'))
    await expect(provider.logout()).rejects.toThrow()
    // 后端没清干净就保留现状，让 UI 报错可重试，不能装作已登出
    expect(provider.currentTracks).toHaveLength(1)
  })

  it('登出后端失败时作废在途请求并复位全部加载标志，登录态与已有数据保留', async () => {
    const provider = createPluginProvider(summary(ALL_CAPS, true, 4))
    provider.loggedIn = true
    const playlist = deferred<unknown>()
    const search = deferred<unknown>()
    const collect = deferred<unknown>()
    const album = deferred<unknown>()
    const artist = deferred<unknown>()
    const artistTracks = deferred<unknown>()
    mocks.callPlugin.mockImplementation((_id: string, method: string) => {
      if (method === 'getPlaylistTracksPage') return playlist.promise
      if (method === 'search') return search.promise
      if (method === 'getSubAlbums') return collect.promise
      if (method === 'getAlbum') return album.promise
      if (method === 'getArtist') return artist.promise
      if (method === 'getArtistTracksPage') return artistTracks.promise
      return Promise.resolve(null)
    })

    const pending = [
      provider.selectPlaylist!('p1'),
      provider.search!('keyword'),
      provider.fetchSubAlbums!(),
      provider.selectAlbum!('a1'),
      provider.selectArtist!('ar1'),
      provider.getArtistTracksPage!('ar1', 0),
    ]
    // 追加页这两个标志没有天然的在途时机可造，直接置位验证同样被复位
    provider.loadingMoreTracks = true
    provider.searchLoadingMore = true
    expect(provider.loadingTracks).toBe(true)
    expect(provider.searching).toBe(true)
    expect(provider.loadingCollect).toBe(true)
    expect(provider.loadingAlbumTracks).toBe(true)
    expect(provider.loadingArtist).toBe(true)
    expect(provider.loadingArtistTracks).toBe(true)

    mocks.logoutPlugin.mockRejectedValueOnce(new Error('删除凭证失败'))
    await expect(provider.logout()).rejects.toThrow('删除凭证失败')

    expect(provider.loadingTracks).toBe(false)
    expect(provider.loadingMoreTracks).toBe(false)
    expect(provider.searching).toBe(false)
    expect(provider.searchLoadingMore).toBe(false)
    expect(provider.loadingCollect).toBe(false)
    expect(provider.loadingAlbumTracks).toBe(false)
    expect(provider.loadingArtist).toBe(false)
    expect(provider.loadingArtistTracks).toBe(false)
    // 后端没清干净时登录态保留，UI 才能报错后重试
    expect(provider.loggedIn).toBe(true)

    // 被代次作废的旧请求稍后落地，不得写回数据，也不得把加载标志翻回 true
    playlist.resolve({ tracks: [track('1')], total: 1, nextOffset: null })
    search.resolve({ tracks: [track('2')], total: 1 })
    collect.resolve([])
    album.resolve({ album: { id: 'a1', name: '专辑' }, tracks: [track('3')] })
    artist.resolve({ artist: { id: 'ar1', name: '歌手' }, topSongs: [], albums: [], onlineMvs: [] })
    artistTracks.resolve({ tracks: [track('4')], total: 1, nextOffset: null })
    await Promise.all(pending)

    expect(provider.currentTracks).toEqual([])
    expect(provider.searchResults).toEqual([])
    expect(provider.subAlbums).toEqual([])
    expect(provider.currentAlbum).toBeNull()
    expect(provider.currentArtist).toBeNull()
    expect(provider.artistTracks).toEqual([])
    expect(provider.loggedIn).toBe(true)
  })
})

// 不支持某能力 = 契约上对应字段不存在，不是存在但值为 undefined。
// 写成三元赋值的话两个分支都会赋值，字段照样出现在 Object.keys 里，枚举能力时会把"不支持"误判成"支持但暂时没数据"
describe('schema v4 统一分页契约', () => {
  it('老插件歌单仍按 500 分页且没有完整歌手歌曲方法', async () => {
    const provider = createPluginProvider(summary({ playlist: true, albumArtistDetail: true }))
    mocks.callPlugin.mockResolvedValue({ tracks: [], total: 0, nextOffset: null })
    await provider.selectPlaylist!('p1')
    expect(mocks.callPlugin).toHaveBeenCalledWith('demo', 'getPlaylistTracksPage', ['p1', 0, 500])
    expect(provider.fetchArtistTracksPage).toBeUndefined()
    expect(provider.getArtistTracksPage).toBeUndefined()
  })

  it('v4 默认使用 pageSize，允许更小 limit 并拒绝更大 limit', async () => {
    const provider = createPluginProvider(summary({ playlist: true, albumArtistDetail: true }, true, 4, 320))
    mocks.callPlugin.mockResolvedValue({ tracks: [track('1')], total: 1, nextOffset: null })

    await expect(provider.fetchArtistTracksPage!('a1', 0, 100)).resolves.toMatchObject({ total: 1 })
    expect(mocks.callPlugin).toHaveBeenLastCalledWith('demo', 'getArtistTracksPage', ['a1', 0, 100])
    await expect(provider.fetchArtistTracksPage!('a1', 0, 321)).rejects.toThrow(/1 到 320/)
    await expect(provider.fetchPlaylistTracksPage!('p1', 0, 321)).rejects.toThrow(/1 到 320/)
  })

  it('后台歌手分页不受页面切换代次影响且不写展示状态', async () => {
    const provider = createPluginProvider(summary({ albumArtistDetail: true }, true, 4, 320))
    const page = deferred<unknown>()
    mocks.callPlugin.mockImplementation((_id: string, method: string) => {
      if (method === 'getArtistTracksPage') return page.promise
      if (method === 'getArtist') return Promise.resolve({
        artist: { id: 'a2', name: '新歌手' },
        topSongs: [],
        albums: [],
        onlineMvs: [],
      })
      return Promise.resolve(null)
    })

    const pending = provider.fetchArtistTracksPage!('a1', 0, 100)
    await provider.selectArtist!('a2')
    page.resolve({ tracks: [track('1')], total: 1, nextOffset: null })

    await expect(pending).resolves.toMatchObject({ tracks: [expect.objectContaining({ id: '1' })] })
    expect(provider.currentArtist?.id).toBe('a2')
    expect(provider.artistTracks).toEqual([])
    // 切到新歌手后一页都还没落地，总数未知是 null，不是 0
    expect(provider.artistTrackTotal).toBeNull()
  })

  it('后台分页只受 session/disposed 影响，失效后的成功和失败都返回 null', async () => {
    const provider = createPluginProvider(summary({ playlist: true, albumArtistDetail: true }, true, 4, 320))
    const playlistPage = deferred<unknown>()
    const artistPage = deferred<unknown>()
    mocks.callPlugin.mockImplementation((_id: string, method: string) => {
      if (method === 'getPlaylistTracksPage') return playlistPage.promise
      if (method === 'getArtistTracksPage') return artistPage.promise
      return Promise.resolve(null)
    })

    const pendingPlaylist = provider.fetchPlaylistTracksPage!('p1', 0, 100)
    const pendingArtist = provider.fetchArtistTracksPage!('a1', 0, 100)
    provider.invalidateRequests()
    playlistPage.resolve({ tracks: [track('1')], total: 1, nextOffset: null })
    artistPage.resolve(Promise.reject(new Error('late failure')))

    await expect(pendingPlaylist).resolves.toBeNull()
    await expect(pendingArtist).resolves.toBeNull()
  })

  it('后台歌单分页不写页面状态，也不受 selectPlaylist 代次影响', async () => {
    const provider = createPluginProvider(summary({ playlist: true }, true, 4, 320))
    const backgroundPage = deferred<unknown>()
    mocks.callPlugin.mockImplementation((_id: string, method: string, args: unknown[]) => {
      if (method === 'getPlaylistTracksPage' && args[0] === 'background') return backgroundPage.promise
      if (method === 'getPlaylistTracksPage') return Promise.resolve({ tracks: [], total: 0, nextOffset: null })
      return Promise.resolve(null)
    })

    const pending = provider.fetchPlaylistTracksPage!('background', 0, 100)
    await provider.selectPlaylist!('visible')
    backgroundPage.resolve({ tracks: [track('1')], total: 1, nextOffset: null })

    await expect(pending).resolves.toMatchObject({ tracks: [expect.objectContaining({ id: '1' })] })
    expect(provider.currentPlaylistId).toBe('visible')
    expect(provider.currentTracks).toEqual([])
  })

  it('歌手分页严格核对 nextOffset 与本页条数', () => {
    expect(() => toArtistTracksPage({ tracks: [track('1')], total: 2, nextOffset: 1 }, 'demo', 0, 10))
      .not.toThrow()
    expect(() => toArtistTracksPage({ tracks: [track('1')], total: 2, nextOffset: 2 }, 'demo', 0, 10))
      .toThrow(/offset 加本页条数/)
    expect(() => toArtistTracksPage({ tracks: [track('2')], total: 2, nextOffset: null }, 'demo', 1, 10))
      .not.toThrow()
  })

  it('歌手分页本页条数不能超过请求的 limit，total 不能超过累计上限', () => {
    expect(() => toArtistTracksPage({ tracks: [track('1'), track('2')], total: 5, nextOffset: 2 }, 'demo', 0, 1))
      .toThrow(/超过 1 项/)
    expect(() => toArtistTracksPage({ tracks: [track('1')], total: MAX_SOURCE_TRACKS + 1, nextOffset: 1 }, 'demo', 0, 10))
      .toThrow(/超过/)
  })
})

describe('专辑缺失曲目占位', () => {
  it('保持原位置并拒绝非法占位，缺失项不会进入播放器队列', async () => {
    const rows = [track('1'), { missing: true, id: '2', title: '缺失歌曲', reason: '歌曲详情未返回' }, track('3')]
    const converted = toAlbumTrackVMList(rows, 'demo')
    expect(converted.map(row => row.id)).toEqual(['1', '2', '3'])
    expect(converted[1]).toMatchObject({ missing: true, playable: false, reason: '歌曲详情未返回' })
    expect(() => toAlbumTrackVMList([track('1'), { missing: true, id: '2', title: '缺失歌曲' }], 'demo'))
      .toThrow(/reason/)

    const provider = createPluginProvider(summary({ albumArtistDetail: true }))
    mocks.callPlugin.mockResolvedValue({ album: { id: 'a1', name: '专辑' }, tracks: rows })
    await provider.selectAlbum!('a1')
    expect(mocks.publishQueueSourceUpdate).toHaveBeenCalledWith(expect.objectContaining({
      tracks: [expect.objectContaining({ id: '1' }), expect.objectContaining({ id: '3' })],
    }))
  })
})

describe('能力未声明时字段根本不存在', () => {
  it('只开搜索时其余能力的字段一个都不出现', () => {
    const provider = createPluginProvider(summary({ search: true }))
    const keys = Object.keys(provider)

    expect(keys).toContain('search')
    expect(keys).toContain('searchResults')
    // 歌手/专辑详情是底线能力，恒挂不看能力位（manifest 解析期就强制声明），所以它们不在"未声明就不出现"这份名单里
    expect(keys).toContain('selectAlbum')
    expect(keys).toContain('selectArtist')
    for (const absent of [
      'selectPlaylist',
      'fetchPlaylistTracksPage',
      'playlists',
      'fetchSubAlbums',
      'getOnlineMvPlayback',
      'getLyric',
      'getPublicRecommend',
      'getPersonalRecommend',
      'getLikedTracks',
      'getTracksByIds',
    ]) {
      expect(keys, `${absent} 不该存在`).not.toContain(absent)
    }
  })

  it('全开且使用当前契约时对应字段都在', () => {
    const keys = Object.keys(createPluginProvider(summary(ALL_CAPS, true, 4)))
    for (const present of [
      'selectPlaylist',
      'fetchPlaylistTracksPage',
      'fetchArtistTracksPage',
      'getArtistTracksPage',
      'search',
      'fetchSubArtists',
      'selectAlbum',
      'getOnlineMvPlayback',
      'getLyric',
      'getPublicRecommend',
      'getLikedTracks',
      'getTracksByIds',
    ]) {
      expect(keys, `${present} 该存在`).toContain(present)
    }
  })
})

// 宿主按 kind 决定这一区画成首页的哪一栏。认错了比少画一栏难查得多：一堆专辑出现在"推荐歌手"那栏，界面上看着像是插件返回错了数据
describe('推荐分区校验', () => {
  it('按 kind 各取各的内容字段', () => {
    const sections = toRecommendSectionVMList(
      [
        { id: 'd', kind: 'daily', title: '每日推荐', playlists: [{ id: 'p1', name: '每日 30 首' }] },
        { id: 'l', kind: 'latest', title: '最新歌曲', tracks: [track('1')] },
        { id: 'a', kind: 'artists', title: '推荐歌手', artists: [{ id: 'a1', name: '某人' }] },
        { id: 'b', kind: 'albums', title: '推荐专辑', albums: [{ id: 'b1', name: '某辑' }] },
      ],
      'demo',
    )

    expect(sections.map(s => s.kind)).toEqual(['daily', 'latest', 'artists', 'albums'])
    expect(sections[0].playlists).toHaveLength(1)
    expect(sections[1].tracks).toHaveLength(1)
    expect(sections[2].artists).toHaveLength(1)
    expect(sections[3].albums).toHaveLength(1)
  })

  // 轮播图的 url 会被送进系统浏览器，是插件唯一能把用户带出应用的口子。
  // file:// 能拉起本地文件，自定义协议能唤起任意已注册的程序
  it('轮播图只放行 https 链接，其余协议丢掉链接但留下图', () => {
    const [section] = toRecommendSectionVMList(
      [
        {
          id: 'b',
          kind: 'banner',
          title: '新闻',
          banners: [
            { id: '1', imageUrl: 'https://example.com/1.jpg', url: 'https://example.com/a' },
            { id: '2', imageUrl: 'https://example.com/2.jpg', url: 'file:///C:/Windows/System32/calc.exe' },
            { id: '3', imageUrl: 'https://example.com/3.jpg', url: 'http://example.com/c' },
            { id: '4', imageUrl: 'https://example.com/4.jpg', url: 'javascript:alert(1)' },
          ],
        },
      ],
      'demo',
    )

    expect(section.banners?.map(b => b.url)).toEqual([
      'https://example.com/a',
      null,
      null,
      null,
    ])
    // 链接不合规不影响这张图当展示位用
    expect(section.banners).toHaveLength(4)
  })

  // 单曲目标带的是整条曲目：点了直接播，队列要的是完整曲目而不是 id。
  // 曲目走与列表同一套校验，坏数据挡在这里，不会带着空歌名进队列
  it('轮播图的单曲目标带完整曲目，曲目非法则退化成展示位', () => {
    const [section] = toRecommendSectionVMList(
      [
        {
          id: 'b',
          kind: 'banner',
          title: '新闻',
          banners: [
            { id: '1', imageUrl: 'https://e.com/1.jpg', target: { kind: 'track', track: track('9') } },
            // 缺 title 的曲目：整条 target 作废，图还留着
            { id: '2', imageUrl: 'https://e.com/2.jpg', target: { kind: 'track', track: { id: '8' } } },
          ],
        },
      ],
      'demo',
    )

    const first = section.banners?.[0].target
    expect(first?.kind).toBe('track')
    expect(first && first.kind === 'track' ? first.track.id : null).toBe('9')
    expect(first && first.kind === 'track' ? first.track.source : null).toBe('demo')
    expect(section.banners?.[1].target).toBeNull()
    expect(section.banners).toHaveLength(2)
  })

  it('轮播图的站内目标只收认识的那几种，其余当没有', () => {
    const [section] = toRecommendSectionVMList(
      [
        {
          id: 'b',
          kind: 'banner',
          title: '新闻',
          banners: [
            { id: '1', imageUrl: 'https://e.com/1.jpg', target: { kind: 'album', id: '280573395' } },
            { id: '2', imageUrl: 'https://e.com/2.jpg', target: { kind: 'artist', id: '9999' } },
            { id: '3', imageUrl: 'https://e.com/3.jpg', target: { kind: 'playlist', id: '77' } },
            // MV 与前三种一样只给 id，标题封面由 getOnlineMvPlayback 解析出来
            { id: '4', imageUrl: 'https://e.com/4.jpg', target: { kind: 'mv', id: '34790893' } },
            // 契约里没有"单曲页"，banner 也给不出足以进队列的曲目
            { id: '5', imageUrl: 'https://e.com/5.jpg', target: { kind: 'track', id: '123' } },
            { id: '6', imageUrl: 'https://e.com/6.jpg', target: { kind: 'album' } },
            { id: '7', imageUrl: 'https://e.com/7.jpg', target: { kind: 'radio', id: '5' } },
          ],
        },
      ],
      'demo',
    )

    expect(section.banners?.map(b => b.target?.kind ?? null)).toEqual([
      'album',
      'artist',
      'playlist',
      'mv',
      null,
      null,
      null,
    ])
    expect(section.banners?.[3].target).toEqual({ kind: 'mv', id: '34790893' })
  })

  it('轮播图缺图片的那条丢掉，其余照常', () => {
    const [section] = toRecommendSectionVMList(
      [
        {
          id: 'b',
          kind: 'banner',
          title: '新闻',
          banners: [
            { id: '1', imageUrl: 'https://example.com/1.jpg' },
            { id: '2' },
          ],
        },
      ],
      'demo',
    )

    expect(section.banners).toHaveLength(1)
  })

  it('不认识的 kind 整条丢弃，不猜也不兜底', () => {
    const sections = toRecommendSectionVMList(
      [
        { id: 'x', kind: 'toplist', title: '排行榜', playlists: [{ id: 'p1', name: '飙升榜' }] },
        { id: 'p', kind: 'playlists', title: '推荐歌单', playlists: [{ id: 'p2', name: '歌单' }] },
      ],
      'demo',
    )

    expect(sections).toHaveLength(1)
    expect(sections[0].kind).toBe('playlists')
  })

  it('只读这个 kind 该有的字段，多给的不认', () => {
    const [section] = toRecommendSectionVMList(
      [
        {
          id: 'd',
          kind: 'daily',
          title: '每日推荐',
          playlists: [{ id: 'p1', name: '每日 30 首' }],
          albums: [{ id: 'b1', name: '不该出现' }],
        },
      ],
      'demo',
    )

    expect(section.playlists).toHaveLength(1)
    expect(section.albums).toBeUndefined()
  })

  it('内容空了仍保留这一区：栏在但没数据，比整区消失更容易看出是插件没给', () => {
    const [section] = toRecommendSectionVMList(
      [{ id: 'l', kind: 'latest', title: '最新歌曲', tracks: [] }],
      'demo',
    )

    expect(section.title).toBe('最新歌曲')
    expect(section.tracks).toEqual([])
  })
})

// 30 首歌里坏 1 首，用户该看到 29 首而不是"这功能坏了"；但也不能用 ?? 把必填字段兜底成空串，那是把插件的 bug 悄悄咽下去
describe('列表校验的粒度', () => {
  it('中间一条坏掉只丢那一条，并留下可排查的日志', () => {
    const result = toCloudTrackVMList(
      [track('1'), { id: '2' /* 缺 title */ }, track('3')],
      'demo',
    )
    expect(result.map(t => t.id)).toEqual(['1', '3'])
    expect(mocks.errorFileLog).toHaveBeenCalledTimes(1)
    const payload = mocks.errorFileLog.mock.calls[0][2] as Record<string, unknown>
    expect(payload.dropped).toBe(1)
    const [sample] = JSON.parse(String(payload.samples)) as Array<Record<string, unknown>>
    expect(sample.index).toBe(1)
    expect(String(sample.field)).toContain('title')
  })

  // 逐条写日志的话，一份十万项的非法列表就是十万次写文件
  it('一次响应里丢再多条也只写一条汇总日志', () => {
    const raw = [track('ok'), ...Array.from({ length: 500 }, () => null), { id: 'x', title: 't', artists: [null, null] }]
    const result = toCloudTrackVMList(raw, 'demo')
    expect(result.map(t => t.id)).toEqual(['ok', 'x'])
    expect(mocks.errorFileLog).toHaveBeenCalledTimes(1)
    expect((mocks.errorFileLog.mock.calls[0][2] as Record<string, unknown>).dropped).toBe(502)
  })

  it('推荐分区里嵌套的各个列表也合进同一条汇总', () => {
    toRecommendSectionVMList([
      { id: 'a', kind: 'latest', title: '新歌', tracks: [null, null] },
      { id: 'b', kind: 'playlists', title: '歌单', playlists: [null] },
      { id: 'c', kind: 'nope', title: '?' },
    ], 'demo')
    expect(mocks.errorFileLog).toHaveBeenCalledTimes(1)
    expect((mocks.errorFileLog.mock.calls[0][2] as Record<string, unknown>).dropped).toBe(4)
  })

  it('项数超过上限的列表整个算违约，不逐项处理', () => {
    expect(toCloudTrackVMList(Array.from({ length: 10_001 }, () => null), 'demo')).toEqual([])
    expect(mocks.errorFileLog).toHaveBeenCalledTimes(1)
  })

  // 一个几 MB 的歌名会被悬浮播放器每 200 毫秒发一次、随收藏落盘，超长字段整条拒收而不是截短
  it('字段超过长度上限整条拒收', () => {
    const result = toCloudTrackVMList([track('1'), { ...track('2'), title: 'x'.repeat(1_001) }, { ...track('3'), coverUrl: 'x'.repeat(9_000) }], 'demo')
    expect(result.map(t => t.id)).toEqual(['1'])
  })

  it('没给 artist 时拼出来的歌手名同样守长度上限', () => {
    const artists = Array.from({ length: 64 }, (_, i) => ({ id: String(i), name: 'n'.repeat(1_000) }))
    const { artist: _omitted, ...withoutArtist } = track('1')
    expect(toCloudTrackVMList([{ ...withoutArtist, artists }], 'demo')).toEqual([])
    expect(toCloudTrackVMList([{ ...withoutArtist, artists: artists.slice(0, 1) }], 'demo')).toHaveLength(1)
    // 空串在展示层同样会回落去拼，校验这里一并拼、一并判
    expect(toCloudTrackVMList([{ ...withoutArtist, artist: '', artists }], 'demo')).toEqual([])
    const [joined] = toCloudTrackVMList([{ ...withoutArtist, artist: '', artists: [{ id: 'a', name: '甲' }, { id: 'b', name: '乙' }] }], 'demo')
    expect(joined.artist).toBe('甲 / 乙')
  })

  // 数组按契约不是音质映射；大对象先数键再建键值对
  it('音质字段是数组时不收，键数超过上限整条拒收', () => {
    const [arrayQuality] = toCloudTrackVMList([{ ...track('1'), qualitySr: Array(1_000).fill(0) }], 'demo')
    expect(arrayQuality.qualitySr).toEqual({})
    const many = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`q${i}`, i]))
    expect(toCloudTrackVMList([{ ...track('2'), qualitySr: many }], 'demo')).toEqual([])
    const [ok] = toCloudTrackVMList([{ ...track('3'), qualitySr: { standard: 44100, lossless: 'x' } }], 'demo')
    expect(ok.qualitySr).toEqual({ standard: 44100 })
  })

  // 档位名的字符集允许 __proto__；逐个赋值会走到原型 setter 上把值吞掉
  it('档位名叫 __proto__ 时采样率照样留下', () => {
    const qualitySr = JSON.parse('{"__proto__": 44100, "standard": 48000}') as Record<string, number>
    const [vm] = toCloudTrackVMList([{ ...track('1'), qualitySr }], 'demo')
    expect(Object.prototype.hasOwnProperty.call(vm.qualitySr, '__proto__')).toBe(true)
    expect(Object.getOwnPropertyDescriptor(vm.qualitySr, '__proto__')?.value).toBe(44100)
    expect(vm.qualitySr.standard).toBe(48000)
  })

  it('歌手条目字段过长只丢那个歌手', () => {
    const [vm] = toCloudTrackVMList([{ ...track('1'), artists: [{ id: 'a', name: 'ok' }, { id: 'b', name: 'x'.repeat(1_001) }] }], 'demo')
    expect(vm.artists).toEqual([{ id: 'a', name: 'ok' }])
  })

  it('必填字段缺失不会被兜底成空串', () => {
    expect(toCloudTrackVMList([{ id: '1', title: '' }], 'demo')).toEqual([])
  })

  it('source 由宿主按插件 id 覆写，不信插件自报家门', () => {
    const [vm] = toCloudTrackVMList([{ ...track('1'), source: 'forged' }], 'demo')
    expect(vm.source).toBe('demo')
  })

  it('不是数组时返回空列表并留痕，不抛到 UI', () => {
    expect(toCloudTrackVMList('not an array', 'demo')).toEqual([])
    expect(mocks.errorFileLog).toHaveBeenCalled()
  })

  // 严格版给喜欢导入这类"结果整桶覆盖已有快照"的破坏性消费用：宽容版丢一条后剩下的会被当完整结果落盘，同步一次悄悄少一批喜欢
  it('严格版：任一条非法整次抛错，不产出裁短的列表', () => {
    expect(() => toCloudTrackVMListStrict(
      [track('1'), { id: '2' /* 缺 title */ }, track('3')],
      'demo',
    )).toThrow()
    expect(() => toCloudTrackVMListStrict('not an array', 'demo')).toThrow()
    // 全部合法时行为与宽容版一致
    expect(toCloudTrackVMListStrict([track('1'), track('2')], 'demo').map(t => t.id)).toEqual(['1', '2'])
  })

  // 以下两条测的是原始曲目数据到 VM 的映射，这批归一化行为由 pluginValidation 负责
  it('数字 id 统一成 string（TrackKey 约定，旧例：数字 id 防御性转换）', () => {
    const [vm] = toCloudTrackVMList([{ ...track('x'), id: 1968493 }], 'demo')
    expect(vm.id).toBe('1968493')
  })

  // 可用性判定在插件里做，本体只负责别把它弄丢。默认必须是"能播"：判错成能播只是点了播不出来（有红震与日志兜底），判错成不能播会让整个列表看着像坏了
  it('没声明可用性时默认能播', () => {
    const [vm] = toCloudTrackVMList([track('1')], 'demo')
    expect(vm.playable).toBe(true)
    expect(vm.unplayableReason).toBeNull()
  })

  it('只有显式 false 才算不可播，原因原样透传', () => {
    const [vm] = toCloudTrackVMList(
      [{ ...track('1'), playable: false, unplayableReason: '仅限 VIP 会员' }],
      'demo',
    )
    expect(vm.playable).toBe(false)
    expect(vm.unplayableReason).toBe('仅限 VIP 会员')
  })

  it('可播时不带原因，插件多给了也丢掉', () => {
    const [vm] = toCloudTrackVMList(
      [{ ...track('1'), playable: true, unplayableReason: '不该出现' }],
      'demo',
    )
    expect(vm.unplayableReason).toBeNull()
  })

  it('说了不可播却没给原因时不编一个', () => {
    const [vm] = toCloudTrackVMList([{ ...track('1'), playable: false }], 'demo')
    expect(vm.playable).toBe(false)
    expect(vm.unplayableReason).toBeNull()
  })

  it('在线 MV 保留发布时间并统一 id 类型（旧例：toArtistOnlineMvSummaryVM）', () => {
    const [vm] = toOnlineMvSummaryVMList(
      [{ id: 10875991, name: 'MV', coverSmall: 'http://cover', publishTime: '2021-01-01' }],
      'demo',
    )
    expect(vm.id).toBe('10875991')
    expect(vm.publishTime).toBe('2021-01-01')
  })
})

// 契约里声明的 currentPlaylist 必须由通用工厂赋值，否则右侧视图的渲染条件恒假，点歌单没反应。可选字段漏实现类型检查不报，所以测试要按能力位逐组核对字段齐不齐
describe('能力位对应的字段必须齐全', () => {
  const FIELDS_BY_CAPABILITY: Record<string, string[]> = {
    playlist: [
      'playlists',
      'currentPlaylistId',
      'currentPlaylist',
      'currentTracks',
      'loadingTracks',
      'selectPlaylist',
    ],
    search: [
      'searchActive',
      'searchResults',
      'searchTotal',
      'searching',
      'searchLoadingMore',
      'searchHasMore',
      'search',
      'searchMore',
      'clearSearch',
    ],
    collect: [
      'subAlbums',
      'subArtists',
      'subscribedOnlineMvs',
      'loadingCollect',
      'fetchSubAlbums',
      'fetchSubArtists',
      'fetchSubscribedOnlineMvs',
    ],
    albumArtistDetail: [
      'currentAlbum',
      'currentAlbumTracks',
      'loadingAlbumTracks',
      'selectAlbum',
      'currentArtist',
      'artistTopSongs',
      'artistAlbums',
      'artistOnlineMvs',
      'loadingArtist',
      'selectArtist',
    ],
  }

  for (const [capability, fields] of Object.entries(FIELDS_BY_CAPABILITY)) {
    it(`声明 ${capability} 就凑齐它那一组`, () => {
      const provider = createPluginProvider(summary({ [capability]: true }))
      for (const field of fields) {
        expect(provider, `${capability} 组缺少 ${field}`).toHaveProperty(field)
      }
    })
  }
})

describe('歌单详情', () => {
  it('选中歌单时从已加载的列表里取详情，不额外请求', async () => {
    const provider = createPluginProvider(summary({ playlist: true }))
    provider.playlists = [
      {
        id: 'p1',
        name: '我的歌单',
        coverSmall: null,
        coverLarge: null,
        trackCount: 2,
        playCount: null,
        description: null,
        creatorName: null,
        // creatorId 与 isCreated 不在生产契约里：不传 creatorId，分组用 isOwn（"我创建的"与"我收藏的"分组依据）
        isOwn: true,
        createTime: null,
      },
    ]
    mocks.callPlugin.mockResolvedValue({ tracks: [], total: 0, nextOffset: null })

    await provider.selectPlaylist!('p1')

    expect(provider.currentPlaylist?.name).toBe('我的歌单')
    // 只发了一次分页调用，歌单展示详情没有再走一趟网络
    expect(mocks.callPlugin).toHaveBeenCalledTimes(1)
    expect(mocks.callPlugin).toHaveBeenCalledWith('demo', 'getPlaylistTracksPage', ['p1', 0, 500])
  })

  it('列表里没有的歌单 id 落成 null，不残留上一个', async () => {
    const provider = createPluginProvider(summary({ playlist: true }))
    provider.playlists = []
    mocks.callPlugin.mockResolvedValue({ tracks: [], total: 0, nextOffset: null })

    await provider.selectPlaylist!('missing')

    expect(provider.currentPlaylist).toBeNull()
    expect(provider.currentPlaylistId).toBe('missing')
  })

  // 轮播指向歌单时只给 id：手上没有这个歌单的头部，7 级插件按 id 问一次，问到的记进"见过的"
  it('手上没有头部时按 id 问 7 级插件，问到的写进当前歌单', async () => {
    const notify = vi.fn<NotifyFailure>()
    const provider = createPluginProvider(summary({ playlist: true }, true, 7), () => {}, notify)
    mocks.callPlugin.mockImplementation((_id: string, method: string) =>
      method === 'getPlaylistDetail'
        ? Promise.resolve({ id: 'b1', name: '轮播歌单', trackCount: 12 })
        : Promise.resolve({ tracks: [], total: 0, nextOffset: null }))

    await provider.selectPlaylist!('b1')
    await vi.waitFor(() => expect(provider.currentPlaylist?.name).toBe('轮播歌单'))

    expect(mocks.callPlugin).toHaveBeenCalledWith('demo', 'getPlaylistDetail', ['b1'])
    expect(provider.playlistLoadError).toBeNull()
    expect(notify).not.toHaveBeenCalled()
  })

  it('按 id 问头部失败：写失败文案并通知；下一次选择开始时清掉', async () => {
    const notify = vi.fn<NotifyFailure>()
    const provider = createPluginProvider(summary({ playlist: true }, true, 7), () => {}, notify)
    mocks.callPlugin.mockImplementation((_id: string, method: string) =>
      method === 'getPlaylistDetail'
        ? Promise.reject(new Error('detail down'))
        : Promise.resolve({ tracks: [], total: 0, nextOffset: null }))

    await provider.selectPlaylist!('b1')
    await vi.waitFor(() => expect(provider.playlistLoadError).toBe('歌单加载失败'))
    expect(notify).toHaveBeenCalledWith('歌单加载失败')

    mocks.callPlugin.mockImplementation(() => new Promise(() => {}))
    void provider.selectPlaylist!('b1')
    expect(provider.playlistLoadError).toBeNull()
  })

  it('低于 7 级的插件没有按 id 取详情的方法：不去调，直接按失败处理并提示更新插件', async () => {
    const notify = vi.fn<NotifyFailure>()
    const provider = createPluginProvider(summary({ playlist: true }, true, 6), () => {}, notify)
    mocks.callPlugin.mockResolvedValue({ tracks: [], total: 0, nextOffset: null })

    await provider.selectPlaylist!('b1')

    expect(mocks.callPlugin).not.toHaveBeenCalledWith('demo', 'getPlaylistDetail', expect.anything())
    expect(provider.playlistLoadError).toBe('歌单加载失败')
    expect(notify).toHaveBeenCalledWith('当前插件版本打不开这个歌单，请更新插件')
  })

  it('第一页返回后立即显示，后续页按 offset 追加', async () => {
    const provider = createPluginProvider(summary({ playlist: true }))
    const second = deferred<unknown>()
    mocks.callPlugin
      .mockResolvedValueOnce({ tracks: [track('1'), track('2')], total: 3, nextOffset: 2 })
      .mockReturnValueOnce(second.promise)

    const pending = provider.selectPlaylist!('p1')
    await vi.waitFor(() => expect(provider.currentTracks?.map(t => t.id)).toEqual(['1', '2']))
    expect(provider.loadingTracks).toBe(false)
    expect(provider.loadingMoreTracks).toBe(true)
    expect(mocks.callPlugin).toHaveBeenNthCalledWith(2, 'demo', 'getPlaylistTracksPage', ['p1', 2, 500])

    second.resolve({ tracks: [track('3')], total: 3, nextOffset: null })
    await pending
    expect(provider.currentTracks?.map(t => t.id)).toEqual(['1', '2', '3'])
    expect(provider.loadingMoreTracks).toBe(false)
    expect(provider.trackLoadError).toBeNull()
    expect(mocks.publishQueueSourceUpdate).toHaveBeenCalledWith(expect.objectContaining({
      source: { kind: 'cloud', pluginId: 'demo', list: 'playlist', id: 'p1' },
      tracks: [expect.objectContaining({ id: '1' }), expect.objectContaining({ id: '2' }), expect.objectContaining({ id: '3' })],
    }))
  })

  it('后续页失败时保留已经显示的曲目并标明部分失败', async () => {
    const provider = createPluginProvider(summary({ playlist: true }))
    mocks.callPlugin
      .mockResolvedValueOnce({ tracks: [track('1')], total: 2, nextOffset: 1 })
      .mockRejectedValueOnce({ kind: 'timeout' })

    await provider.selectPlaylist!('p1')

    expect(provider.currentTracks?.map(t => t.id)).toEqual(['1'])
    expect(provider.trackLoadError).toContain('已加载 1 首')
    expect(mocks.errorFileLog).toHaveBeenCalledWith(
      'plugin',
      'playlist-page-failed',
      expect.objectContaining({ offset: 1, cumulative: 1 }),
    )
    expect(mocks.publishQueueSourceUpdate).not.toHaveBeenCalled()
  })

  it('终页累计数量与 total 不一致时不把部分列表发布成完整来源', async () => {
    const provider = createPluginProvider(summary({ playlist: true }))
    mocks.callPlugin.mockResolvedValue({ tracks: [track('1')], total: 2, nextOffset: null })

    await provider.selectPlaylist!('p1')

    expect(provider.trackLoadError).toBe('曲目加载失败')
    expect(mocks.publishQueueSourceUpdate).not.toHaveBeenCalled()
  })

  it('单页条数超过请求的 limit 时显式失败', async () => {
    const provider = createPluginProvider(summary({ playlist: true }))
    mocks.callPlugin.mockResolvedValue({
      tracks: Array.from({ length: 501 }, (_, i) => track(String(i))),
      total: 501,
      nextOffset: null,
    })

    await provider.selectPlaylist!('p1')

    expect(provider.currentTracks).toEqual([])
    expect(provider.trackLoadError).toBe('曲目加载失败')
  })

  // 宿主替插件一页页自动往下翻并攒着结果，total 报成十亿、或者每次只把 nextOffset 往前挪一格，都能让它一直翻下去
  it('歌单 total 超过累计上限时不往下翻', async () => {
    const provider = createPluginProvider(summary({ playlist: true }))
    mocks.callPlugin.mockResolvedValue({ tracks: [track('1')], total: 1_000_000_000, nextOffset: 1 })

    await provider.selectPlaylist!('p1')

    expect(mocks.callPlugin).toHaveBeenCalledTimes(1)
    expect(provider.trackLoadError).toBe('曲目加载失败')
    expect(mocks.publishQueueSourceUpdate).not.toHaveBeenCalled()
  })

  // 要真翻到上限才算数，页大小取契约允许的最大值，少翻几页
  it('每页只往前挪一格时累计到上限就停', async () => {
    const provider = createPluginProvider(summary({ playlist: true }, true, 4, 1000))
    const page = Array.from({ length: 1000 }, (_, i) => track(String(i)))
    mocks.callPlugin.mockImplementation(async (_id: string, _method: string, args: unknown[]) => ({
      tracks: page,
      total: MAX_SOURCE_TRACKS,
      nextOffset: (args[1] as number) + 1,
    }))

    await provider.selectPlaylist!('p1')

    expect(mocks.callPlugin.mock.calls.length).toBe(MAX_SOURCE_TRACKS / 1000 + 1)
    expect(provider.currentTracks?.length).toBe(MAX_SOURCE_TRACKS)
    expect(provider.trackLoadError).toContain('后续曲目加载失败')
    expect(mocks.publishQueueSourceUpdate).not.toHaveBeenCalled()
  }, 30_000)

  it('分页返回形状不完整时显式失败，不把坏数据当加载完成', async () => {
    const provider = createPluginProvider(summary({ playlist: true }))
    mocks.callPlugin.mockResolvedValue({ tracks: [track('1')], total: 1 })

    await provider.selectPlaylist!('p1')

    expect(provider.currentTracks).toEqual([])
    expect(provider.trackLoadError).toBe('曲目加载失败')
    expect(mocks.errorFileLog).toHaveBeenCalledWith(
      'plugin',
      'playlist-page-failed',
      expect.objectContaining({ offset: 0, cumulative: 0 }),
    )
  })
})

describe('搜索生命周期', () => {
  it('发起搜索即进入搜索态，空结果也保持；clearSearch 才退出', async () => {
    const provider = createPluginProvider(summary({ search: true }))
    expect(provider.searchActive).toBe(false)

    const pending = deferred<unknown>()
    mocks.callPlugin.mockReturnValueOnce(pending.promise)
    const searching = provider.search!('空结果')
    expect(provider.searchActive).toBe(true)
    expect(provider.searching).toBe(true)

    pending.resolve({ tracks: [], total: 0 })
    await searching
    expect(provider.searchActive).toBe(true)
    expect(provider.searchResults).toEqual([])
    expect(provider.searchError).toBeNull()
    expect(provider.searching).toBe(false)

    provider.clearSearch!()
    expect(provider.searchActive).toBe(false)
  })

  it('搜索失败时保持搜索态以便结果区显示错误，clearSearch 后退出', async () => {
    const notify = vi.fn<NotifyFailure>()
    const provider = createPluginProvider(summary({ search: true }), () => {}, notify)
    mocks.callPlugin.mockRejectedValueOnce(new Error('network down'))
    await provider.search!('失败')
    expect(provider.searchActive).toBe(true)
    expect(provider.searchError).toBe('搜索失败')
    expect(notify).toHaveBeenCalledWith('搜索失败')
    provider.clearSearch!()
    expect(provider.searchActive).toBe(false)
  })

  it('clearSearch 作废在途响应，不复活结果也不发布错误来源', async () => {
    const provider = createPluginProvider(summary({ search: true }))
    const pending = deferred<unknown>()
    mocks.callPlugin.mockReturnValue(pending.promise)

    const searching = provider.search!('旧关键词')
    provider.clearSearch!()
    pending.resolve({ tracks: [track('late')], total: 1 })
    await searching

    expect(provider.searchActive).toBe(false)
    expect(provider.searchResults).toEqual([])
    expect(provider.searchKeyword).toBe('')
    expect(mocks.publishQueueSourceUpdate).not.toHaveBeenCalled()
  })
})

describe('子代次与会话代次正交叠加', () => {
  it('连续选两个歌单，先发起的那个响应不覆盖后发起的', async () => {
    const provider = createPluginProvider(summary({ playlist: true }))
    const first = deferred<unknown>()
    const second = deferred<unknown>()
    let call = 0
    mocks.callPlugin.mockImplementation(() => (call++ === 0 ? first.promise : second.promise))

    const p1 = provider.selectPlaylist!('p1')
    const p2 = provider.selectPlaylist!('p2')
    // 后发起的先落地，先发起的后落地
    second.resolve({ tracks: [track('new')], total: 1, nextOffset: null })
    first.resolve({ tracks: [track('old')], total: 1, nextOffset: null })
    await Promise.all([p1, p2])

    expect(provider.currentTracks?.map(t => t.id)).toEqual(['new'])
  })

  it('provider dispose 后旧请求迟到不得发布来源更新', async () => {
    const provider = createPluginProvider(summary({ playlist: true }))
    const pending = deferred<unknown>()
    mocks.callPlugin.mockReturnValue(pending.promise)

    const loading = provider.selectPlaylist!('p1')
    provider.dispose()
    pending.resolve({ tracks: [track('late')], total: 1, nextOffset: null })
    await loading

    expect(provider.currentTracks).toEqual([])
    expect(mocks.publishQueueSourceUpdate).not.toHaveBeenCalled()
  })

  it('provider dispose 后迟到的流地址不得返回给播放器', async () => {
    const provider = createPluginProvider(summary())
    const pending = deferred<unknown>()
    mocks.callPlugin.mockReturnValue(pending.promise)

    const resolving = provider.getStreamUrl('1', 'standard')
    provider.dispose()
    pending.resolve({ url: 'https://example.com/late.mp3', br: 320000, type: 'mp3', size: null })

    await expect(resolving).resolves.toBeUndefined()
  })

  // 取消组必须由调用方说了算。provider 自己写死一个组的话，后台预载、BPM 取样、下载任务全被卷进同一场竞争：预载后发一步就把用户真正要播那首的解析顶掉，于是歌不出声、要手动点一下；下载任务被顶掉则直接失败
  it('不报取消组的解析不参与作废，调用形态与没有这套机制时一致', async () => {
    const provider = createPluginProvider(summary())
    mocks.callPlugin.mockResolvedValue({
      url: 'https://example.com/a.mp3',
      br: 320000,
      type: 'mp3',
      size: null,
    })

    await provider.getStreamUrl('1', 'standard')

    expect(mocks.callPlugin).toHaveBeenCalledWith('demo', 'getStreamUrl', ['1', 'standard'])
  })

  // 权限不够时平台会静默降级：要 exhigh 给 standard。实际档位必须能带回来，否则界面只能显示"你要的那个"，等于在说一件没发生的事
  it('取流带回实际档位，插件不给时为 null', async () => {
    const provider = createPluginProvider(summary())
    mocks.callPlugin.mockResolvedValue({
      url: 'https://example.com/a.mp3',
      br: 128000,
      type: 'mp3',
      size: null,
      level: 'standard',
    })
    expect(await provider.getStreamUrl('1', 'exhigh')).toMatchObject({ level: 'standard' })

    mocks.callPlugin.mockResolvedValue({
      url: 'https://example.com/a.mp3',
      br: 320000,
      type: 'mp3',
      size: null,
    })
    expect(await provider.getStreamUrl('1', 'exhigh')).toMatchObject({ level: null })
  })

  it('取流透传 expiresAt，非法值忽略成 null 并留丢弃记录', async () => {
    const provider = createPluginProvider(summary())
    mocks.callPlugin.mockResolvedValueOnce({
      url: 'https://example.com/a.mp3',
      br: 320000,
      type: 'mp3',
      size: null,
      level: 'standard',
      expiresAt: 1700000000000,
    })
    expect(await provider.getStreamUrl('1', 'standard')).toMatchObject({ expiresAt: 1700000000000 })

    mocks.callPlugin.mockResolvedValueOnce({
      url: 'https://example.com/a.mp3',
      br: 320000,
      type: 'mp3',
      size: null,
      level: 'standard',
      expiresAt: -1,
    })
    expect(await provider.getStreamUrl('1', 'standard')).toMatchObject({ expiresAt: null })
    expect(mocks.errorFileLog).toHaveBeenCalledWith(
      'plugin',
      'invalid-entries',
      expect.objectContaining({ dropped: 1 }),
    )

    const provider6 = createPluginProvider(summary({}, true, 6))
    mocks.errorFileLog.mockClear()
    mocks.callPlugin.mockResolvedValueOnce({
      kind: 'stream',
      url: 'https://example.com/b.mp3',
      br: 128000,
      type: 'mp3',
      size: null,
      level: 'standard',
      expiresAt: 1700000000001,
    })
    expect(await provider6.getStreamUrl('1', 'standard')).toMatchObject({ expiresAt: 1700000000001 })

    mocks.callPlugin.mockResolvedValueOnce({
      kind: 'stream',
      url: 'https://example.com/b.mp3',
      br: 128000,
      type: 'mp3',
      size: null,
      level: 'standard',
      expiresAt: 'soon',
    })
    expect(await provider6.getStreamUrl('1', 'standard')).toMatchObject({ expiresAt: null })
    expect(mocks.errorFileLog).toHaveBeenCalledWith(
      'plugin',
      'invalid-entries',
      expect.objectContaining({ dropped: 1 }),
    )
  })

  // 6 级起取流走 resolveStream：放不了时插件给原因，宿主原样带出去，不再只剩一句"无法播放"
  it('6 级插件取流走 resolveStream，放不了的原因带回来', async () => {
    const provider = createPluginProvider(summary({}, true, 6))
    mocks.callPlugin.mockResolvedValueOnce({ kind: 'unavailable', reason: '需购买数字专辑' })
    expect(await provider.getStreamUrl('1', 'standard')).toEqual({ unavailableReason: '需购买数字专辑' })
    expect(mocks.callPlugin).toHaveBeenLastCalledWith('demo', 'resolveStream', ['1', 'standard'])

    mocks.callPlugin.mockResolvedValueOnce({ kind: 'stream', url: 'https://example.com/a.mp3', br: 128000, type: 'mp3', size: null, level: 'standard' })
    expect(await provider.getStreamUrl('1', 'standard')).toMatchObject({ url: 'https://example.com/a.mp3', level: 'standard' })

    // 形状不对按说不清处理
    mocks.callPlugin.mockResolvedValueOnce({ kind: 'weird' })
    expect(await provider.getStreamUrl('1', 'standard')).toBeNull()
    mocks.callPlugin.mockResolvedValueOnce(null)
    expect(await provider.getStreamUrl('1', 'standard')).toBeNull()
  })

  it('6 级以下照旧调 getStreamUrl', async () => {
    const provider = createPluginProvider(summary({}, true, 5))
    mocks.callPlugin.mockResolvedValueOnce({ url: 'https://example.com/a.mp3', br: null, type: null, size: null, level: null })
    await provider.getStreamUrl('1', 'standard')
    expect(mocks.callPlugin).toHaveBeenLastCalledWith('demo', 'getStreamUrl', ['1', 'standard'])
  })

  it('报了取消组才透传下去', async () => {
    const provider = createPluginProvider(summary())
    mocks.callPlugin.mockResolvedValue({
      url: 'https://example.com/a.mp3',
      br: 320000,
      type: 'mp3',
      size: null,
    })

    await provider.getStreamUrl('1', 'standard', 'stream')

    expect(mocks.callPlugin).toHaveBeenCalledWith('demo', 'getStreamUrl', ['1', 'standard'], 'stream')
  })

  // 推荐首页点进来的歌单不在用户歌单列表里。查不到详情对象会让 currentPlaylist 为 null，歌单详情的渲染条件恒假，表现成整栏点了都没反应
  it('推荐里出现过的歌单，选中时仍能拿到详情头部', async () => {
    const provider = createPluginProvider(summary({ search: true, playlist: true, recommendPublic: true }))

    mocks.callPlugin.mockResolvedValueOnce([
      {
        id: 'p',
        kind: 'playlists',
        title: '推荐歌单',
        playlists: [{ id: 'rec-1', name: '被推荐的歌单', trackCount: 7 }],
      },
    ])
    await provider.getPublicRecommend!()

    mocks.callPlugin.mockResolvedValueOnce({ tracks: [track('1')], total: 1, nextOffset: null })
    await provider.selectPlaylist!('rec-1')

    expect(provider.currentPlaylist?.name).toBe('被推荐的歌单')
  })

  it('登出会清掉推荐里记下的歌单，换账号翻不出上一份', async () => {
    const provider = createPluginProvider(summary({ search: true, playlist: true, recommendPublic: true }))

    mocks.callPlugin.mockResolvedValueOnce([
      {
        id: 'p',
        kind: 'playlists',
        title: '推荐歌单',
        playlists: [{ id: 'rec-1', name: '被推荐的歌单', trackCount: 7 }],
      },
    ])
    await provider.getPublicRecommend!()

    mocks.logoutPlugin.mockResolvedValueOnce(undefined)
    await provider.logout()

    mocks.callPlugin.mockResolvedValueOnce({ tracks: [], total: 0, nextOffset: null })
    await provider.selectPlaylist!('rec-1')

    expect(provider.currentPlaylist).toBeNull()
  })

  it('被同组更新的调用取代时返回 undefined，不能当成解析失败', async () => {
    const provider = createPluginProvider(summary())
    mocks.callPlugin.mockRejectedValue({ kind: 'canceled' })

    // null 会被播放器当成真实解析失败：累加熔断计数、跳到下一首。
    // 连点一次切歌就能把整个队列判成放不出来
    await expect(provider.getStreamUrl('1', 'standard', 'stream')).resolves.toBeUndefined()
  })
})

// 登录能力由 manifest 的 auth.modes 决定，空数组即免登录插件。
// 判据是数组长度，不是 requiresAuth 布尔位，两个方向都要钉住，只测一边的话把判断写反了照样全绿
// 登出立起的标记必须在重新认证后放下，否则重新扫码也被它挡在门外，登录态永远升不上去，界面卡在成功动画里切不走
describe('登出之后还能重新登录', () => {
  async function loginOnce(provider: ReturnType<typeof createPluginProvider>) {
    mocks.callPlugin.mockImplementation((_id: string, method: string) => {
      if (method === 'authCheck') {
        return Promise.resolve({ loggedIn: true, user: { id: 'u1', nickname: '测试用户' } })
      }
      return Promise.resolve([])
    })
    await provider.checkLoginStatus(true)
  }

  it('主动认证过就放下登出留下的拦截标记', async () => {
    const provider = createPluginProvider(summary(ALL_CAPS))
    mocks.logoutPlugin.mockResolvedValue(undefined)

    await loginOnce(provider)
    expect(provider.loggedIn).toBe(true)

    await provider.logout()
    expect(provider.loggedIn).toBe(false)

    // 重新走一次认证：这次必须能登上去
    await loginOnce(provider)
    expect(provider.loggedIn).toBe(true)
  })

  // 登录态真源是 provider；回调只负责同步凭证存在位与插件摘要的其他展示字段
  it('登录成功与登出各通知一次调用方刷新插件摘要', async () => {
    const changed = vi.fn()
    const provider = createPluginProvider(summary(ALL_CAPS), changed)
    mocks.logoutPlugin.mockResolvedValue(undefined)

    await loginOnce(provider)
    expect(changed).toHaveBeenCalledTimes(1)

    // 登录面板每次挂载都会调 checkLoginStatus，已经是登录态时不该再通知
    await provider.checkLoginStatus()
    expect(changed).toHaveBeenCalledTimes(1)

    await provider.logout()
    expect(changed).toHaveBeenCalledTimes(2)
  })

  it('上游明确返回未登录时清状态并作废在途账号请求', async () => {
    const changed = vi.fn()
    const provider = createPluginProvider(summary(ALL_CAPS), changed)
    await loginOnce(provider)
    expect(provider.loggedIn).toBe(true)

    const latePage = deferred<unknown>()
    mocks.callPlugin.mockImplementation((_id: string, method: string) => {
      if (method === 'getPlaylistTracksPage') return latePage.promise
      if (method === 'authCheck') return Promise.resolve({ loggedIn: false })
      return Promise.resolve([])
    })
    const pendingPlaylist = provider.selectPlaylist!('p1')
    await provider.checkLoginStatus()

    expect(provider.loggedIn).toBe(false)
    expect(provider.userProfile).toBeNull()
    expect(provider.playlists).toEqual([])
    expect(changed).toHaveBeenCalledTimes(2)

    latePage.resolve({ tracks: [track('late')], total: 1, nextOffset: null })
    await pendingPlaylist
    expect(provider.currentTracks).toEqual([])
    expect(provider.currentPlaylist).toBeNull()
  })

  it('没认证过的自动恢复仍然被挡住，残留凭证不复活登录态', async () => {
    const provider = createPluginProvider(summary(ALL_CAPS))
    mocks.logoutPlugin.mockResolvedValue(undefined)

    await loginOnce(provider)
    await provider.logout()

    // 页面重进时的自动恢复不带 afterAuth，应当原地返回
    await provider.checkLoginStatus()

    expect(provider.loggedIn).toBe(false)
  })
})

describe('免登录插件不走认证路径', () => {
  it('不需要登录的插件 checkLoginStatus 不发任何请求', async () => {
    const provider = createPluginProvider(summary(ALL_CAPS, false))

    await provider.checkLoginStatus()

    expect(mocks.callPlugin).not.toHaveBeenCalled()
    expect(provider.loggedIn).toBe(false)
  })

  it('声明了登录方式时照常查登录态', async () => {
    const provider = createPluginProvider(summary(ALL_CAPS, true))
    mocks.callPlugin.mockImplementation((_id: string, method: string) => {
      if (method === 'authCheck') {
        return Promise.resolve({ loggedIn: true, user: { id: 'u1', nickname: '测试用户' } })
      }
      return Promise.resolve([])
    })

    await provider.checkLoginStatus()

    expect(mocks.callPlugin).toHaveBeenCalledWith('demo', 'authCheck', [])
    expect(provider.loggedIn).toBe(true)
  })

  // 会员等级是纯展示字段，插件给什么显示什么；给不出就不显示，不能因此判成坏数据
  it('会员等级原样带出，插件不给时为 null', async () => {
    async function loginWith(user: Record<string, unknown>) {
      const provider = createPluginProvider(summary(ALL_CAPS, true))
      mocks.callPlugin.mockImplementation((_id: string, method: string) =>
        method === 'authCheck' ? Promise.resolve({ loggedIn: true, user }) : Promise.resolve([]))
      await provider.checkLoginStatus()
      return provider
    }

    const withTier = await loginWith({ id: 'u1', nickname: '测试用户', membership: '高级会员' })
    expect(withTier.userProfile?.membership).toBe('高级会员')

    const without = await loginWith({ id: 'u1', nickname: '测试用户' })
    expect(without.loggedIn).toBe(true)
    expect(without.userProfile?.membership).toBeNull()
    expect(without.userProfile?.nickname).toBe('测试用户')
  })

  // 用户发来日志时按身份组归类：插件给了等级就记原文，没判定出来统一归未知身份组
  it('日志身份组：等级原文 / 未知身份组 / 未登录 / 插件不可用', async () => {
    mocks.callPlugin.mockImplementation((_id: string, method: string) =>
      method === 'authCheck'
        ? Promise.resolve({ loggedIn: true, user: { id: 'u1', nickname: '测试用户', membership: '超级会员' } })
        : Promise.resolve([]))
    const withTier = createPluginProvider(summary(ALL_CAPS, true))
    await withTier.checkLoginStatus()
    expect(tierForLog(withTier)).toBe('超级会员')

    mocks.callPlugin.mockImplementation((_id: string, method: string) =>
      method === 'authCheck'
        ? Promise.resolve({ loggedIn: true, user: { id: 'u1', nickname: '测试用户' } })
        : Promise.resolve([]))
    const undetermined = createPluginProvider(summary(ALL_CAPS, true))
    await undetermined.checkLoginStatus()
    expect(tierForLog(undetermined)).toBe(UNKNOWN_TIER)

    expect(tierForLog(createPluginProvider(summary(ALL_CAPS, true)))).toBe('未登录')
    expect(tierForLog(null)).toBe('插件不可用')
  })
})

// 失败一律不许折成"空"：搜不到和没搜成、没有歌单和没拉成、没有歌词和没读成，界面都要分得清，并且通知用户
describe('失败与空分得清', () => {
  function rejectable<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
    let resolve!: (value: T) => void
    let reject!: (error: unknown) => void
    const promise = new Promise<T>((res, rej) => {
      resolve = res
      reject = rej
    })
    return { promise, resolve, reject }
  }

  function withNotify(caps: Partial<PluginCapabilities>, requiresAuth = true, schemaVersion = 1): ProviderWithNotify {
    const notify = vi.fn<NotifyFailure>()
    const provider = createPluginProvider(summary(caps, requiresAuth, schemaVersion), () => {}, notify)
    return { provider, notify }
  }

  it('首屏搜索失败：结果清空、写失败文案并通知；下一次搜索开始时清掉', async () => {
    const { provider, notify } = withNotify({ search: true })
    mocks.callPlugin.mockResolvedValueOnce({ tracks: [track('old')], total: 9 })
    await provider.search!('旧词')
    mocks.callPlugin.mockRejectedValueOnce(new Error('network down'))
    await provider.search!('新词')

    expect(provider.searchResults).toEqual([])
    expect(provider.searchActive).toBe(true)
    expect(provider.searchTotal).toBe(0)
    expect(provider.searchHasMore).toBe(false)
    expect(provider.searchError).toBe('搜索失败')
    expect(notify).toHaveBeenCalledWith('搜索失败')

    const pending = deferred<unknown>()
    mocks.callPlugin.mockReturnValueOnce(pending.promise)
    const again = provider.search!('再搜')
    expect(provider.searchError).toBeNull()
    pending.resolve({ tracks: [], total: 0 })
    await again
    expect(provider.searchError).toBeNull()
  })

  it('追加页失败保留已有结果，只写追加页的失败文案', async () => {
    const { provider, notify } = withNotify({ search: true })
    mocks.callPlugin.mockResolvedValueOnce({ tracks: [track('1')], total: 5 })
    await provider.search!('词')
    mocks.callPlugin.mockRejectedValueOnce(new Error('network down'))
    await provider.searchMore!()

    expect(provider.searchResults?.map(t => t.id)).toEqual(['1'])
    expect(provider.searchHasMore).toBe(true)
    expect(provider.searchError).toBe('后续结果加载失败')
    expect(notify).toHaveBeenCalledWith('后续搜索结果加载失败')
  })

  it('被新搜索取代的旧请求失败不写错误也不通知', async () => {
    const { provider, notify } = withNotify({ search: true })
    const stale = rejectable<unknown>()
    mocks.callPlugin.mockReturnValueOnce(stale.promise)
    const first = provider.search!('旧')
    mocks.callPlugin.mockResolvedValueOnce({ tracks: [track('new')], total: 1 })
    await provider.search!('新')
    stale.reject(new Error('late failure'))
    await first

    expect(provider.searchError).toBeNull()
    expect(provider.searchResults?.map(t => t.id)).toEqual(['new'])
    expect(notify).not.toHaveBeenCalled()
  })

  it('专辑与歌手详情失败写各自的失败文案并通知，下一次选择开始时清掉', async () => {
    const { provider, notify } = withNotify({ albumArtistDetail: true })
    mocks.callPlugin.mockRejectedValueOnce(new Error('album down'))
    await provider.selectAlbum!('al1')
    expect(provider.currentAlbum).toBeNull()
    expect(provider.albumLoadError).toBe('专辑加载失败')
    expect(notify).toHaveBeenCalledWith('专辑加载失败')

    mocks.callPlugin.mockRejectedValueOnce(new Error('artist down'))
    await provider.selectArtist!('ar1')
    expect(provider.currentArtist).toBeNull()
    expect(provider.artistLoadError).toBe('歌手加载失败')
    expect(notify).toHaveBeenCalledWith('歌手加载失败')

    const pending = deferred<unknown>()
    mocks.callPlugin.mockReturnValueOnce(pending.promise)
    const retry = provider.selectAlbum!('al1')
    expect(provider.albumLoadError).toBeNull()
    pending.resolve({ album: null, tracks: [] })
    await retry
  })

  it('用户歌单拉取失败写失败文案并通知，重拉成功后清掉', async () => {
    const { provider, notify } = withNotify({ playlist: true })
    mocks.callPlugin.mockImplementation((_id: string, method: string) =>
      method === 'authCheck'
        ? Promise.resolve({ loggedIn: true, user: { id: 'u1', nickname: '测试用户' } })
        : Promise.reject(new Error('playlists down')))
    await provider.checkLoginStatus()
    expect(provider.playlists).toEqual([])
    expect(provider.playlistsLoadError).toBe('歌单加载失败')
    expect(notify).toHaveBeenCalledWith('歌单加载失败')

    mocks.callPlugin.mockImplementation(() => Promise.resolve([]))
    await provider.reloadPlaylists!()
    expect(provider.playlistsLoadError).toBeNull()
  })

  it('收藏列表拉取失败写失败文案并通知', async () => {
    const { provider, notify } = withNotify({ collect: true })
    mocks.callPlugin.mockRejectedValueOnce(new Error('collect down'))
    await provider.fetchSubAlbums!()
    expect(provider.collectLoadError).toBe('收藏加载失败')
    expect(notify).toHaveBeenCalledWith('收藏加载失败')
  })

  // 三种收藏共用一个加载位和错误位：切到歌手栏之后专辑那次迟到的失败不能写到歌手栏上（歌手栏真没收藏时会显示成加载失败），也不能提前撤掉歌手栏的加载提示
  it('收藏切栏：前一栏迟到的失败不串到后一栏上', async () => {
    const { provider, notify } = withNotify({ collect: true })
    const albums = rejectable<unknown>()
    const artists = rejectable<unknown>()
    mocks.callPlugin.mockReturnValueOnce(albums.promise).mockReturnValueOnce(artists.promise)
    const loadingAlbums = provider.fetchSubAlbums!()
    const loadingArtists = provider.fetchSubArtists!()

    albums.reject(new Error('albums down'))
    await loadingAlbums
    expect(provider.loadingCollect).toBe(true)
    expect(provider.collectLoadError).toBeNull()

    artists.resolve([])
    await loadingArtists
    expect(provider.loadingCollect).toBe(false)
    expect(provider.collectLoadError).toBeNull()
    expect(notify).not.toHaveBeenCalled()
  })

  it('歌手分页第一页就失败时总数保持未知（null），不是 0', async () => {
    const { provider } = withNotify({ albumArtistDetail: true }, true, 4)
    mocks.callPlugin.mockRejectedValueOnce(new Error('page down'))
    await expect(provider.getArtistTracksPage!('ar1', 0, 100)).rejects.toThrow('page down')
    expect(provider.artistTrackTotal).toBeNull()
    expect(provider.artistTrackLoadError).toBe('歌手曲目加载失败')
  })

  it('歌词：插件真失败往上抛；被切歌取代的取消仍是 null', async () => {
    const { provider } = withNotify({ lyric: true })
    mocks.callPlugin.mockRejectedValueOnce(new Error('lyric down'))
    await expect(provider.getLyric!('t1')).rejects.toThrow('lyric down')

    mocks.callPlugin.mockRejectedValueOnce({ kind: 'canceled', message: 'canceled' })
    await expect(provider.getLyric!('t1')).resolves.toBeNull()
  })

  it('推荐：插件真失败往上抛；会话作废返回空', async () => {
    const { provider } = withNotify({ recommendPublic: true })
    mocks.callPlugin.mockRejectedValueOnce(new Error('recommend down'))
    await expect(provider.getPublicRecommend!()).rejects.toThrow('recommend down')

    const late = rejectable<unknown>()
    mocks.callPlugin.mockReturnValueOnce(late.promise)
    const voided = provider.getPublicRecommend!()
    provider.invalidateRequests()
    late.reject(new Error('late'))
    await expect(voided).resolves.toEqual([])
  })

  it('在线 MV：真失败往上抛；会话作废是 undefined，不算失败', async () => {
    const { provider } = withNotify({ onlineMv: true })
    mocks.callPlugin.mockRejectedValueOnce(new Error('mv down'))
    await expect(provider.getOnlineMvPlayback!('mv1')).rejects.toThrow('mv down')

    const late = rejectable<unknown>()
    mocks.callPlugin.mockReturnValueOnce(late.promise)
    const voided = provider.getOnlineMvPlayback!('mv1')
    provider.invalidateRequests()
    late.reject(new Error('late'))
    await expect(voided).resolves.toBeUndefined()
  })
})

// 标题栏搜索不看登录态本身，只看插件此刻能不能进主视图：纯匿名插件 loggedIn 永远是 false，拿它当条件会让这类插件永远搜不了
describe('标题栏搜索的放行条件', () => {
  it('不支持搜索 / 要登录还没登录 / 纯匿名插件 / 已登录', async () => {
    expect(searchAvailability(createPluginProvider(summary({ search: false })), true)).toBe('unsupported')
    expect(searchAvailability(createPluginProvider(summary({ search: true }, true)), true)).toBe('login-required')
    expect(searchAvailability(createPluginProvider(summary({ search: true }, false)), false)).toBe('ok')

    const loggedIn = createPluginProvider(summary({ search: true }, true))
    mocks.callPlugin.mockResolvedValueOnce({ loggedIn: true, user: { id: 'u1', nickname: '测试用户' } })
    await loggedIn.checkLoginStatus()
    expect(searchAvailability(loggedIn, true)).toBe('ok')
  })
})

describe('登录验证异常通知', () => {
  function loginProvider(): ProviderWithNotify {
    const notify = vi.fn<NotifyFailure>()
    const provider = createPluginProvider(summary({ playlist: true }, true), () => {}, notify)
    return { provider, notify }
  }

  function loggedInResponses() {
    mocks.callPlugin.mockImplementation((_id: string, method: string) =>
      method === 'authCheck'
        ? Promise.resolve({ loggedIn: true, user: { id: 'u1', nickname: '测试用户' } })
        : Promise.resolve([]))
  }

  it('检查本身失败：界面照旧未登录，通知「插件名：登录验证异常」', async () => {
    const { provider, notify } = loginProvider()
    mocks.callPlugin.mockRejectedValueOnce(new Error('network down'))
    await provider.checkLoginStatus()
    expect(provider.loggedIn).toBe(false)
    expect(notify).toHaveBeenCalledWith('测试插件：登录验证异常')
  })

  // 已登录时断一下网不该把人踢回登录面板：登录态与账号数据保留现场，只通知
  it('已登录后再次检查失败：保留登录态与歌单，只通知', async () => {
    const { provider, notify } = loginProvider()
    mocks.callPlugin.mockImplementation((_id: string, method: string) =>
      method === 'authCheck'
        ? Promise.resolve({ loggedIn: true, user: { id: 'u1', nickname: '测试用户' } })
        : Promise.resolve([{ id: 'p1', name: '我的歌单' }]))
    await provider.checkLoginStatus()
    expect(provider.playlists?.map(p => p.id)).toEqual(['p1'])

    mocks.callPlugin.mockImplementation(() => Promise.reject(new Error('network down')))
    await provider.checkLoginStatus()
    expect(provider.loggedIn).toBe(true)
    expect(provider.userProfile?.nickname).toBe('测试用户')
    expect(provider.playlists?.map(p => p.id)).toEqual(['p1'])
    expect(notify).toHaveBeenCalledWith('测试插件：登录验证异常')
  })

  it('检查期间用户登出了：旧检查迟到的失败不通知、不记错误日志', async () => {
    const { provider, notify } = loginProvider()
    const pending = deferred<unknown>()
    mocks.callPlugin.mockReturnValueOnce(pending.promise.then(() => { throw new Error('late failure') }))
    const checking = provider.checkLoginStatus()
    provider.invalidateRequests()
    pending.resolve(null)
    await checking
    expect(notify).not.toHaveBeenCalled()
    expect(mocks.errorFileLog).not.toHaveBeenCalledWith('plugin', 'check-login', expect.anything())
  })

  // 上游说没登录之后要等登录态变化回调，这期间插件被停用的话，提醒已经不属于眼前的状态
  it('运行中被登出、等回调期间插件被停用：不再通知', async () => {
    let releaseAuthChanged!: () => void
    const notify = vi.fn<NotifyFailure>()
    const authChanged = vi.fn(() => new Promise<void>(resolve => { releaseAuthChanged = resolve }))
    const provider = createPluginProvider(summary({ playlist: true }, true), authChanged, notify)
    mocks.callPlugin.mockImplementation((_id: string, method: string) =>
      method === 'authCheck'
        ? Promise.resolve({ loggedIn: true, user: { id: 'u1', nickname: '测试用户' } })
        : Promise.resolve([]))
    const login = provider.checkLoginStatus()
    await vi.waitFor(() => expect(authChanged).toHaveBeenCalledTimes(1))
    releaseAuthChanged()
    await login

    mocks.callPlugin.mockImplementation(() => Promise.resolve({ loggedIn: false }))
    const lost = provider.checkLoginStatus()
    await vi.waitFor(() => expect(authChanged).toHaveBeenCalledTimes(2))
    provider.dispose()
    releaseAuthChanged()
    await lost
    expect(notify).not.toHaveBeenCalled()
  })

  it('运行中被上游登出：清掉账号状态并通知，另记一条错误日志', async () => {
    const { provider, notify } = loginProvider()
    loggedInResponses()
    await provider.checkLoginStatus()
    expect(provider.loggedIn).toBe(true)
    expect(notify).not.toHaveBeenCalled()

    mocks.callPlugin.mockImplementation(() => Promise.resolve({ loggedIn: false }))
    await provider.checkLoginStatus()
    expect(provider.loggedIn).toBe(false)
    expect(notify).toHaveBeenCalledWith('测试插件：登录验证异常')
    expect(mocks.errorFileLog).toHaveBeenCalledWith('plugin', 'auth-lost', expect.objectContaining({ plugin: 'demo' }))
  })

  it('用户自己点登出不通知', async () => {
    const { provider, notify } = loginProvider()
    loggedInResponses()
    await provider.checkLoginStatus()
    mocks.logoutPlugin.mockResolvedValueOnce(undefined)
    await provider.logout()
    expect(provider.loggedIn).toBe(false)
    expect(notify).not.toHaveBeenCalled()
  })

  it('上游明确说没登录、本来也没登录：不算异常', async () => {
    const { provider, notify } = loginProvider()
    mocks.callPlugin.mockResolvedValueOnce({ loggedIn: false })
    await provider.checkLoginStatus()
    expect(notify).not.toHaveBeenCalled()
  })
})
