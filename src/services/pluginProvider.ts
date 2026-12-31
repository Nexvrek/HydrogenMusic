// 通用 provider 工厂：一份代码服务所有插件
//
// 平台特定的东西全在插件 JS 里，不需要每接一个平台就单写一个几百行的 store，这里只留平台无关的机制：响应式状态、请求代次、二级导航栈、返回值校验、生命周期。
//
// 两个容易写错的地方，都有测试钉着：
//
// 会话代次必须每次现读，不能在建 provider 时快照一份。
//    快照之后 logout 递增的是另一个变量，"登出作废在途请求"整个失效，而且表面上完全看不出来（多数场景代次根本没变过）
// 能力对应的可选字段要用 if 包住赋值，不能写成三元。
//    三元的两个分支都会赋值，字段变成"存在但是 undefined"，枚举能力时会把"不支持"误判成"支持但暂时没数据"

import { reactive } from 'vue'

import {
  callPlugin,
  describePluginErrorForLog,
  isCanceled,
  logoutPlugin,
  type PluginCallError,
  type PluginSummary,
} from '@/services/pluginHost'
import {
  MAX_SOURCE_TRACKS,
  PluginResponseError,
  toAlbumDetailVM,
  toAlbumTrackVMList,
  toAlbumSummaryVMList,
  toArtistDetailVM,
  toArtistTracksPage,
  toArtistSummaryVMList,
  toCloudTrackVMList,
  toCloudTrackVMListStrict,
  toCloudUserVM,
  toOnlineMvPlaybackVM,
  toOnlineMvSummaryVMList,
  toPlaylistDetailVM,
  toPlaylistVMList,
  toRecommendSectionVMList,
  toStreamInfo,
  toStreamResolution,
} from '@/services/pluginValidation'
import { emptyLyricData, parseLyrics } from '@/services/lrcParser'
import { publishQueueSourceUpdate } from '@/services/queueSourceUpdates'
import type { CloudProvider, RecommendSectionVM, SearchKind } from '@/types/cloudProvider'
import type { CloudTrackVM } from '@/types/cloudTrack'
import type { PlaylistVM } from '@/types/cloudVM'
import type { LyricData } from '@/types/lyrics'
import type { Track } from '@/types/track'
import { createNavStack } from '@/utils/navStack'
import { debugFileLog, errorFileLog } from '@/utils/debug'

/** provider 内部状态，方法闭包持有。与契约字段一一对应但不暴露 */
interface Generations {
  session: number
  playlist: number
  search: number
  album: number
  artist: number
  collect: number
}

/** 插件没判定出会员等级（没给 membership）时，日志里统一记成这一组 */
export const UNKNOWN_TIER = '未知身份组'

/** resolveStream 从这一级契约开始，与 Rust 侧 manifest.rs 的 RESOLVE_STREAM_SCHEMA_VERSION 一致 */
const RESOLVE_STREAM_SCHEMA_VERSION = 6
/** getPlaylistDetail 从这一级契约开始，与 Rust 侧 manifest.rs 的 PLAYLIST_DETAIL_SCHEMA_VERSION 一致 */
const PLAYLIST_DETAIL_SCHEMA_VERSION = 7

/**
 * 日志里的账号身份组：用户发来日志时按它归类问题（会员歌放不了、音质拿不到这类与等级相关的故障）。
 * 取插件在 authCheck 里给出的 membership 原文，宿主不认识任何等级名；插件没给就是未知身份组，没登录、插件不在场单独成组
 */
export function tierForLog(provider: CloudProvider | null): string {
  if (!provider) return '插件不可用'
  if (!provider.loggedIn) return '未登录'
  return provider.userProfile?.membership ?? UNKNOWN_TIER
}

/**
 * onAuthChanged 在登录态真正翻转之后调用（登录成功 / 登出成功各一次）。
 *
 * 由调用方注入而不是在这里 useXxxStore()：这一层是纯服务，内部抓全局单例的话测试就没法注入假依赖了（现在的用法是让它去重拉 Rust 的插件摘要，见 cloudProviders）
 *
 * notifyFailure 是用户看得见的那一半：失败在这一层发现，谁调起的都一样要告诉用户（登录检查可能是设置页、插件管理面板、数据刷新任一处发起的），所以文案在这里定、由调用方接到通知层。排查依据照旧由 report 落 err 日志
 */
export function createPluginProvider(
  summary: PluginSummary,
  onAuthChanged: () => void | Promise<void> = () => {},
  notifyFailure: (text: string) => void = () => {},
): CloudProvider {
  const id = summary.id
  const caps = summary.capabilities
  // 只有包读不出来的插件摘要才没有默认档，而那种插件进不了 usable、到不了这里
  if (summary.defaultQuality === null) {
    throw new Error(`插件 ${id} 的摘要缺少默认音质，不能创建 provider`)
  }
  const defaultQuality = summary.defaultQuality
  // v4 的统一分页建议值由插件保证支持，宿主再硬夹到 1000；老插件沿用已发布的歌单 500。
  const defaultPageSize = summary.schemaVersion >= 4 ? Math.min(summary.pageSize, 1000) : 500

  // 代次放在一个对象里而不是散落的 let：闭包捕获的是这个对象的引用，读的永远是最新值，从形态上就不可能写出"建 provider 时快照一份"那个 bug
  const gen: Generations = { session: 0, playlist: 0, search: 0, album: 0, artist: 0, collect: 0 }
  let explicitlyLoggedOut = false
  let disposed = false
  const authAnomalyText = `${summary.displayName}：登录验证异常`

  // 出现过但不属于当前账号的歌单（推荐首页那些）。选中时要拿它的名字、封面、曲目数来渲染详情头部，而用户歌单列表里没有它们。
  // 不放响应式状态：它只是查表，参与不到任何渲染依赖
  const seenPlaylists = new Map<string, PlaylistVM>()

  const nav = createNavStack()

  // 先不标注类型再交给 reactive：nav 里是 ref，标注在字面量上会让 TS 按未解包的形态去比对契约，而契约写的是解包后的形状
  const base = {
    platformId: id,
    displayName: summary.displayName,
    schemaVersion: summary.schemaVersion,
    pageSize: defaultPageSize,
    loggedIn: false,
    userProfile: null,
    qualities: summary.qualities,
    defaultQuality,
    capabilities: {
      playlist: caps.playlist,
      collect: caps.collect,
      lyric: caps.lyric,
      albumArtistDetail: caps.albumArtistDetail,
      onlineMv: caps.onlineMv,
      recommendPublic: caps.recommendPublic,
      recommendPersonal: caps.recommendPersonal,
      likeImport: caps.likeImport,
    },
    nav,

    /**
     * @param afterAuth 用户刚走完一次认证（扫码确认、账密提交）时传 true。
     *
     * 这个参数不是可有可无的：登出会立起"别拿残留凭证复活登录态"的标记，而它一旦立起来就再也没人放下的话，重新登录也被同一个标记挡在门外，登录态永远升不上去。用户主动认证过，那次登出的意图就已经作废了
     */
    async checkLoginStatus(afterAuth = false) {
      if (afterAuth) explicitlyLoggedOut = false
      // 用户明确登出过就不许用残留凭证复活登录态
      if (explicitlyLoggedOut || !summary.requiresAuth) return
      const sg = gen.session
      try {
        const raw = await call<{ loggedIn?: boolean; user?: unknown }>('authCheck')
        if (sg !== gen.session) return
        if (raw?.loggedIn === true && raw.user) {
          const wasLoggedIn = provider.loggedIn
          provider.loggedIn = true
          provider.userProfile = toCloudUserVM(raw.user, id)
          // 只在真的从未登录翻过来时通知：登录面板每次挂载都会调 checkLoginStatus
          if (!wasLoggedIn) {
            void debugFileLog('plugin', 'logged-in', { plugin: id, tier: tierForLog(provider) })
            await onAuthChanged()
          }
          await loadAccountData(sg)
          return
        }
        // 上游明确裁决未登录时必须清掉旧账号数据；网络异常仍走 catch 保留现场，两者不能都折叠成“什么都不做”
        if (provider.loggedIn) {
          // 运行中被上游登出（凭证过期这类）不是用户自己点的登出，要让用户知道。tier 在清状态之前取，清完就只剩"未登录"了
          void errorFileLog('plugin', 'auth-lost', { plugin: id, tier: tierForLog(provider) })
          // 明确未登录是会话边界变化，先推进代次作废全部账号请求，再清状态；否则先前的歌单/搜索响应会在清空后迟到复活旧账号数据
          gen.session += 1
          const lostSession = gen.session
          resetSessionState()
          await onAuthChanged()
          // 等回调期间插件被停用或会话又换了，这条提醒已经不属于眼前的状态
          if (!disposed && lostSession === gen.session) notifyFailure(authAnomalyText)
        }
      } catch (error) {
        // 检查期间用户登出过、或插件被停用，这次结果没人要了，日志也不记（tier 已经是新状态的了）
        if (disposed || sg !== gen.session) return
        report('check-login', error)
        // 检查本身失败（断网、插件报错）时登录态保持原样：没登录的照旧是未登录，已登录的保留现场，断一下网不至于把人踢回登录面板。只提醒一句，不说原因，原因在日志里
        notifyFailure(authAnomalyText)
      }
    },

    async logout() {
      // 用户意图已经明确，先作废全部在途请求并清掉它们的加载标志，即使后端失败也不许旧响应复活 UI，也不能让 UI 卡在加载态
      provider.invalidateRequests()
      const sg = gen.session
      // 后端清理先行：失败就抛出去让 UI 红震报错，前端状态一个字段都不动。静默吞掉会让下次启动悄悄复活登录态
      await logoutPlugin(id)
      if (sg !== gen.session) return
      resetSessionState()
      explicitlyLoggedOut = true
      await onAuthChanged()
    },

    dispose() {
      disposed = true
      provider.invalidateRequests()
      resetSessionState()
    },

    invalidateRequests() {
      gen.session += 1
      gen.playlist += 1
      gen.search += 1
      gen.album += 1
      gen.artist += 1
      gen.collect += 1
      const state = base as unknown as CloudProvider
      if (state.loadingTracks !== undefined) state.loadingTracks = false
      if (state.loadingMoreTracks !== undefined) state.loadingMoreTracks = false
      if (state.searching !== undefined) state.searching = false
      if (state.searchLoadingMore !== undefined) state.searchLoadingMore = false
      if (state.loadingCollect !== undefined) state.loadingCollect = false
      if (state.loadingAlbumTracks !== undefined) state.loadingAlbumTracks = false
      if (state.loadingArtistTracks !== undefined) state.loadingArtistTracks = false
      if (state.loadingArtist !== undefined) state.loadingArtist = false
    },

    toPlayerTrack(ct: CloudTrackVM): Track {
      return {
        id: ct.id,
        title: ct.title,
        artist: ct.artist,
        album: ct.album,
        duration: ct.duration,
        // 云端曲目没有本地路径，播放时现解析 URL
        filePath: '',
        coverUrl: ct.coverUrl,
        qualitySr: ct.qualitySr,
        source: id,
        artists: ct.artists,
        albumInfo: ct.albumInfo,
        // 判定跟着曲目走：进了队列、存进会话、被喜欢之后，播放器仍然知道这首放不了
        playable: ct.playable,
        unplayableReason: ct.unplayableReason,
      }
    },

    async getStreamUrl(trackId: string, quality: string, cancelGroup?: string) {
      if (disposed) return undefined
      const sg = gen.session
      try {
        // 6 级起插件取流能说清放不了的原因，只调 resolveStream
        if (summary.schemaVersion >= RESOLVE_STREAM_SCHEMA_VERSION) {
          const raw = await call<unknown>('resolveStream', [trackId, quality], cancelGroup)
          if (disposed || sg !== gen.session) return undefined
          return toStreamResolution(raw, id)
        }
        const raw = await call<unknown>('getStreamUrl', [trackId, quality], cancelGroup)
        if (disposed || sg !== gen.session) return undefined
        return toStreamInfo(raw, id)
      } catch (error) {
        if (disposed || sg !== gen.session) return undefined
        // 作废与失败必须分开：undefined 是"这次不算数"，null 会被当成解析失败触发跳歌与熔断计数，连点一次就能把队列判成整条放不出来
        if (isCanceled(error)) return undefined
        report('stream-url', error)
        return null
      }
    },
  }

  const provider: CloudProvider = reactive(base)

  function call<T>(method: string, args: unknown[] = [], cancelGroup?: string): Promise<T> {
    // 没认领取消组的调用连参数都不多传一个：保持不带取消组的调用形态
    return cancelGroup === undefined
      ? callPlugin<T>(id, method, args)
      : callPlugin<T>(id, method, args, cancelGroup)
  }

  /** UI 提示由调用方负责，这里只保证排查依据一定落盘 */
  function report(event: string, error: unknown) {
    void errorFileLog('plugin', event, {
      plugin: id,
      tier: tierForLog(provider),
      error: describePluginErrorForLog(error),
    })
  }

  /** 登出与切账号时把业务数据一起清干净，不能只清登录态留着歌单 */
  function resetSessionState() {
    // 推荐是按账号给的，换账号后上一份的歌单不该还能翻出来
    seenPlaylists.clear()
    provider.loggedIn = false
    provider.userProfile = null
    if (provider.playlists) provider.playlists = []
    if (provider.playlistsLoadError !== undefined) provider.playlistsLoadError = null
    if (provider.currentPlaylistId !== undefined) provider.currentPlaylistId = null
    if (provider.currentPlaylist !== undefined) provider.currentPlaylist = null
    if (provider.playlistLoadError !== undefined) provider.playlistLoadError = null
    if (provider.currentTracks) provider.currentTracks = []
    if (provider.currentTrackTotal !== undefined) provider.currentTrackTotal = 0
    if (provider.loadingTracks !== undefined) provider.loadingTracks = false
    if (provider.loadingMoreTracks !== undefined) provider.loadingMoreTracks = false
    if (provider.trackLoadError !== undefined) provider.trackLoadError = null
    if (provider.searchActive !== undefined) provider.searchActive = false
    if (provider.searchResults) provider.searchResults = []
    if (provider.searchKeyword !== undefined) provider.searchKeyword = ''
    if (provider.searchTotal !== undefined) provider.searchTotal = 0
    if (provider.searching !== undefined) provider.searching = false
    if (provider.searchLoadingMore !== undefined) provider.searchLoadingMore = false
    if (provider.searchHasMore !== undefined) provider.searchHasMore = false
    if (provider.searchError !== undefined) provider.searchError = null
    if (provider.subAlbums) provider.subAlbums = []
    if (provider.subArtists) provider.subArtists = []
    if (provider.subscribedOnlineMvs) provider.subscribedOnlineMvs = []
    if (provider.loadingCollect !== undefined) provider.loadingCollect = false
    if (provider.collectLoadError !== undefined) provider.collectLoadError = null
    if (provider.currentAlbum !== undefined) provider.currentAlbum = null
    if (provider.currentAlbumTracks) provider.currentAlbumTracks = []
    if (provider.loadingAlbumTracks !== undefined) provider.loadingAlbumTracks = false
    if (provider.albumLoadError !== undefined) provider.albumLoadError = null
    if (provider.currentArtist !== undefined) provider.currentArtist = null
    if (provider.artistLoadError !== undefined) provider.artistLoadError = null
    if (provider.artistTopSongs) provider.artistTopSongs = []
    if (provider.artistTracks) provider.artistTracks = []
    if (provider.artistTrackTotal !== undefined) provider.artistTrackTotal = null
    if (provider.loadingArtistTracks !== undefined) provider.loadingArtistTracks = false
    if (provider.artistTrackLoadError !== undefined) provider.artistTrackLoadError = null
    if (provider.artistAlbums) provider.artistAlbums = []
    if (provider.artistOnlineMvs) provider.artistOnlineMvs = []
    if (provider.loadingArtist !== undefined) provider.loadingArtist = false
    nav.reset()
  }

  function resetLoadingState() {
    if (provider.loadingTracks !== undefined) provider.loadingTracks = false
    if (provider.loadingMoreTracks !== undefined) provider.loadingMoreTracks = false
    if (provider.searching !== undefined) provider.searching = false
    if (provider.searchLoadingMore !== undefined) provider.searchLoadingMore = false
    if (provider.loadingCollect !== undefined) provider.loadingCollect = false
    if (provider.loadingAlbumTracks !== undefined) provider.loadingAlbumTracks = false
    if (provider.loadingArtist !== undefined) provider.loadingArtist = false
  }

  async function loadAccountData(sg: number) {
    if (!caps.playlist || !provider.loggedIn) return
    try {
      const raw = await call<unknown>('getUserPlaylists')
      if (sg !== gen.session) return
      provider.playlists = toPlaylistVMList(raw, id)
      provider.playlistsLoadError = null
    } catch (error) {
      // 过期会话的失败整体丢弃，连日志都不记：tier 已经是新状态的了，记下来只会误导归因
      if (sg !== gen.session) return
      report('user-playlists', error)
      // 已经拿到过的列表留着照常用，只提醒这次刷新没成；侧栏只在列表为空时把错误画出来
      provider.playlistsLoadError = '歌单加载失败'
      notifyFailure('歌单加载失败')
    }
  }

  /**
   * 歌单详情头部在手上没有时按 id 问插件（契约级别 7 的 getPlaylistDetail）。轮播指向歌单时只给一个 id，这个歌单既不在用户歌单列表里、也没在推荐里出现过。
   * 拿不到头部歌单详情就画不出来，所以老插件与插件出错都按失败处理：详情区给可重试的红字并通知
   */
  async function loadPlaylistHeader(playlistId: string, sg: number, pg: number) {
    if (summary.schemaVersion < PLAYLIST_DETAIL_SCHEMA_VERSION) {
      void errorFileLog('plugin', 'playlist-detail-unsupported', {
        plugin: id,
        tier: tierForLog(provider),
        schemaVersion: summary.schemaVersion,
      })
      provider.playlistLoadError = '歌单加载失败'
      notifyFailure('当前插件版本打不开这个歌单，请更新插件')
      return
    }
    try {
      const raw = await call<unknown>('getPlaylistDetail', [playlistId])
      if (disposed || sg !== gen.session || pg !== gen.playlist) return
      const detail = toPlaylistDetailVM(raw, id)
      // 按请求的 id 记：插件回来的 id 若做过归一化，下次按原 id 查照样命中
      seenPlaylists.set(playlistId, detail)
      provider.currentPlaylist = detail
    } catch (error) {
      if (disposed || sg !== gen.session || pg !== gen.playlist) return
      report('playlist-detail', error)
      provider.playlistLoadError = '歌单加载失败'
      notifyFailure('歌单加载失败')
    }
  }

  // ── 可选组：用 if 包住赋值，不支持的能力对应字段根本不存在 ──

  if (caps.playlist) {
    const fetchPlaylistTracksPage: NonNullable<CloudProvider['fetchPlaylistTracksPage']> = async (playlistId, offset, requestedLimit) => {
      if (disposed) return null
      const limit = requestedLimit === undefined ? defaultPageSize : requestedLimit
      if (
        !Number.isInteger(offset)
        || offset < 0
        || !Number.isInteger(limit)
        || limit < 1
        || limit > defaultPageSize
      ) {
        throw new Error(`歌单分页参数非法：limit 必须在 1 到 ${defaultPageSize} 之间`)
      }
      const sg = gen.session
      try {
        const raw = await call<{
          tracks?: unknown
          total?: unknown
          nextOffset?: unknown
        }>('getPlaylistTracksPage', [playlistId, offset, limit])
        if (disposed || sg !== gen.session) return null

        // 一页最多交回请求的条数：宿主会自动往下翻，单页超额就是在攒宿主的内存
        if (Array.isArray(raw?.tracks) && raw.tracks.length > limit) {
          throw new PluginResponseError('playlistPage.tracks', `歌单分页超过请求的 ${limit} 条`)
        }
        const tracks = toCloudTrackVMList(raw?.tracks, id)
        const total = typeof raw?.total === 'number' && Number.isInteger(raw.total) && raw.total >= 0
          ? raw.total
          : null
        const nextOffset = raw?.nextOffset === null
          ? null
          : typeof raw?.nextOffset === 'number'
            && Number.isInteger(raw.nextOffset)
            && raw.nextOffset > offset
            && total !== null
            && raw.nextOffset <= total
            ? raw.nextOffset
            : undefined
        if (
          total === null
          || nextOffset === undefined
          || (nextOffset !== null && tracks.length === 0)
          || (nextOffset === null && offset + tracks.length !== total)
        ) {
          throw new PluginResponseError('playlistPage', '歌单分页数据不完整')
        }
        if (total > MAX_SOURCE_TRACKS) {
          throw new PluginResponseError('playlistPage.total', `歌单超过 ${MAX_SOURCE_TRACKS} 首`)
        }
        return { tracks, total, nextOffset }
      } catch (error) {
        if (disposed || sg !== gen.session) return null
        throw error
      }
    }
    provider.fetchPlaylistTracksPage = fetchPlaylistTracksPage
    provider.playlists = []
    provider.playlistsLoadError = null
    // 侧栏"歌单加载失败，点击重试"的入口。重拉只认发起那一刻的会话，期间登出的话结果照样丢弃
    provider.reloadPlaylists = () => loadAccountData(gen.session)
    provider.currentPlaylistId = null
    // 歌单详情头部优先来自已加载的列表与推荐里见过的歌单，分页契约只回曲目；两边都没有时（轮播只给了一个歌单 id），才由 loadPlaylistHeader 按 id 问插件
    provider.currentPlaylist = null
    provider.playlistLoadError = null
    provider.currentTracks = []
    provider.currentTrackTotal = 0
    provider.loadingTracks = false
    provider.loadingMoreTracks = false
    provider.trackLoadError = null
    provider.selectPlaylist = async (playlistId: string) => {
      const sg = gen.session
      const pg = ++gen.playlist
      provider.currentPlaylistId = playlistId
      // 推荐首页点进来的歌单不在用户歌单列表里，得从"见过的"里翻。查不到会让 currentPlaylist 为 null，歌单详情的渲染条件恒假，表现成点了整个没反应
      provider.currentPlaylist =
        provider.playlists?.find(p => p.id === playlistId) ?? seenPlaylists.get(playlistId) ?? null
      provider.playlistLoadError = null
      // 头部与曲目各自发起请求，不等头部落地再给曲目排队；插件仍串行执行，头部失败也不拦住曲目加载
      if (provider.currentPlaylist === null) void loadPlaylistHeader(playlistId, sg, pg)
      provider.currentTracks = []
      provider.currentTrackTotal = provider.currentPlaylist?.trackCount ?? 0
      provider.trackLoadError = null
      provider.loadingTracks = true
      provider.loadingMoreTracks = false
      const pageSize = defaultPageSize
      let offset = 0
      try {
        while (true) {
          const started = performance.now()
          const page = await fetchPlaylistTracksPage(playlistId, offset, pageSize)
          if (page === null || sg !== gen.session || pg !== gen.playlist) return

          const cumulative = (provider.currentTracks?.length ?? 0) + page.tracks.length
          // 每页合规、total 也在上限内，插件仍能每次只把 nextOffset 往前挪一格，让宿主一直翻下去
          if (cumulative > MAX_SOURCE_TRACKS) {
            throw new PluginResponseError('playlistPage', `歌单累计超过 ${MAX_SOURCE_TRACKS} 首`)
          }
          provider.currentTracks = [...(provider.currentTracks ?? []), ...page.tracks]
          provider.currentTrackTotal = page.total
          provider.loadingTracks = false
          provider.loadingMoreTracks = page.nextOffset !== null
          void debugFileLog('plugin', 'playlist-page-loaded', {
            plugin: id,
            playlist: playlistId,
            offset,
            limit: pageSize,
            returned: page.tracks.length,
            total: page.total,
            cumulative,
            elapsedMs: Math.round(performance.now() - started),
          })
          if (page.nextOffset === null) break
          offset = page.nextOffset
        }
        publishQueueSourceUpdate({
          source: { kind: 'cloud', pluginId: id, list: 'playlist', id: playlistId },
          tracks: (provider.currentTracks ?? []).map(track => provider.toPlayerTrack(track)),
        })
      } catch (error) {
        if (sg !== gen.session || pg !== gen.playlist) return
        const loaded = provider.currentTracks?.length ?? 0
        provider.trackLoadError = loaded > 0
          ? `后续曲目加载失败，已加载 ${loaded} 首`
          : '曲目加载失败'
        void errorFileLog('plugin', 'playlist-page-failed', {
          plugin: id,
          playlist: playlistId,
          offset,
          limit: pageSize,
          cumulative: loaded,
          error: describePluginErrorForLog(error),
        })
      } finally {
        if (sg === gen.session && pg === gen.playlist) {
          provider.loadingTracks = false
          provider.loadingMoreTracks = false
        }
      }
    }
  }

  if (caps.search) {
    provider.searchActive = false
    provider.searchResults = []
    provider.searchKeyword = ''
    provider.searchTotal = 0
    provider.searching = false
    provider.searchLoadingMore = false
    provider.searchHasMore = false
    provider.searchError = null
    let keyword = ''
    let page = 0

    const runSearch = async (nextPage: number, append: boolean) => {
      const sg = gen.session
      const sq = ++gen.search
      const requestKeyword = keyword
      provider.searchError = null
      if (append) provider.searchLoadingMore = true
      else provider.searching = true
      try {
        // 第三个参数是搜索类型。宿主目前只搜单曲，歌手/专辑/歌单是给分类搜索页留的位置；插件侧四种都得实现（见 SearchKind），契约一次定齐免得再重签一轮
        const raw = await call<{ tracks?: unknown; total?: unknown }>(
          'search',
          [requestKeyword, nextPage, 'track' satisfies SearchKind],
        )
        if (sg !== gen.session || sq !== gen.search) return
        const tracks = toCloudTrackVMList(raw?.tracks, id)
        const total = typeof raw?.total === 'number' ? raw.total : tracks.length
        provider.searchResults = append ? [...(provider.searchResults ?? []), ...tracks] : tracks
        provider.searchTotal = total
        page = nextPage
        provider.searchHasMore = (provider.searchResults?.length ?? 0) < total && tracks.length > 0
        // 搜索匹配和分页属于服务器/插件语义，播放器只接受服务器当前返回的结果，不拿旧页在本地继续过滤，也不猜当前曲只是“暂时还没加载到”
        publishQueueSourceUpdate({
          source: { kind: 'cloud', pluginId: id, list: 'search', id: requestKeyword },
          tracks: (provider.searchResults ?? []).map(track => provider.toPlayerTrack(track)),
        })
      } catch (error) {
        if (sg !== gen.session || sq !== gen.search) return
        report('search', error)
        // 失败不能折成"没搜到"：结果区要能分清两者。追加页失败保留已经拿到的结果，由结果区的按钮重试，不靠滚动反复请求
        if (append) {
          provider.searchError = '后续结果加载失败'
          notifyFailure('后续搜索结果加载失败')
        } else {
          provider.searchResults = []
          provider.searchTotal = 0
          provider.searchHasMore = false
          provider.searchError = '搜索失败'
          notifyFailure('搜索失败')
        }
      } finally {
        if (sg === gen.session && sq === gen.search) {
          provider.searching = false
          provider.searchLoadingMore = false
        }
      }
    }

    provider.search = async (nextKeyword: string) => {
      // 搜索层从发起这一刻就切过去：空结果/失败也停留在搜索结果页，不能等结果条数或错误态反推
      keyword = nextKeyword
      provider.searchKeyword = nextKeyword
      provider.searchActive = true
      await runSearch(0, false)
    }
    provider.searchMore = async () => {
      if (!provider.searchHasMore || provider.searchLoadingMore) return
      await runSearch(page + 1, true)
    }
    provider.clearSearch = () => {
      gen.search++
      keyword = ''
      provider.searchKeyword = ''
      page = 0
      provider.searchActive = false
      provider.searchResults = []
      provider.searchTotal = 0
      provider.searching = false
      provider.searchLoadingMore = false
      provider.searchHasMore = false
      provider.searchError = null
    }
  }

  if (caps.collect) {
    provider.subAlbums = []
    provider.subArtists = []
    provider.subscribedOnlineMvs = []
    provider.loadingCollect = false
    provider.collectLoadError = null
    provider.fetchSubAlbums = () =>
      loadCollect('getSubAlbums', raw => {
        provider.subAlbums = toAlbumSummaryVMList(raw, id)
      })
    provider.fetchSubArtists = () =>
      loadCollect('getSubArtists', raw => {
        provider.subArtists = toArtistSummaryVMList(raw, id)
      })
    provider.fetchSubscribedOnlineMvs = () =>
      loadCollect('getSubscribedOnlineMvs', raw => {
        provider.subscribedOnlineMvs = toOnlineMvSummaryVMList(raw, id)
      })
  }

  // 三种收藏共用一个加载位和一个错误位，所以按"选中即加载"的子代次只认最后一次：切到歌手栏之后，专辑那次迟到的失败不能把错误写到歌手栏上，也不能提前撤掉歌手栏的加载提示。
  // 被取代的那次连数据也丢掉，切回专辑栏会重新拉
  async function loadCollect(method: string, apply: (raw: unknown) => void) {
    const sg = gen.session
    const cg = ++gen.collect
    provider.loadingCollect = true
    provider.collectLoadError = null
    try {
      const raw = await call<unknown>(method)
      if (sg !== gen.session || cg !== gen.collect) return
      apply(raw)
    } catch (error) {
      if (sg !== gen.session || cg !== gen.collect) return
      report(method, error)
      // 已有的列表留着；列表为空时侧栏把它画成可重试的红字，免得和"没有收藏"一样是空白
      provider.collectLoadError = '收藏加载失败'
      notifyFailure('收藏加载失败')
    } finally {
      if (sg === gen.session && cg === gen.collect) provider.loadingCollect = false
    }
  }

  // 歌手/专辑详情恒挂，不看能力位：manifest 解析期就要求 albumArtistDetail 为 true（每首歌都有创作者和专辑，点进去看不了等于半个界面是死链接），这里再判一次只会留下一条永远走不到的分支
  {
    provider.currentAlbum = null
    provider.currentAlbumTracks = []
    provider.loadingAlbumTracks = false
    provider.albumLoadError = null
    provider.currentArtist = null
    provider.artistLoadError = null
    provider.artistTopSongs = []
    if (summary.schemaVersion >= 4) {
      provider.artistTracks = []
      provider.artistTrackTotal = null
      provider.loadingArtistTracks = false
      provider.artistTrackLoadError = null
      const fetchArtistTracksPage: NonNullable<CloudProvider['fetchArtistTracksPage']> = async (artistId, offset, requestedLimit) => {
        if (disposed) return null
        const limit = requestedLimit === undefined ? defaultPageSize : requestedLimit
        if (
          !Number.isInteger(offset)
          || offset < 0
          || !Number.isInteger(limit)
          || limit < 1
          || limit > defaultPageSize
        ) {
          throw new Error(`歌手分页参数非法：limit 必须在 1 到 ${defaultPageSize} 之间`)
        }
        const sg = gen.session
        try {
          const raw = await call<unknown>('getArtistTracksPage', [artistId, offset, limit])
          if (disposed || sg !== gen.session) return null
          return toArtistTracksPage(raw, id, offset, limit)
        } catch (error) {
          if (disposed || sg !== gen.session) return null
          throw error
        }
      }
      provider.fetchArtistTracksPage = fetchArtistTracksPage
      provider.getArtistTracksPage = async (artistId: string, offset: number, requestedLimit?: number) => {
        const sg = gen.session
        const ag = gen.artist
        provider.loadingArtistTracks = true
        provider.artistTrackLoadError = null
        try {
          const page = await fetchArtistTracksPage(artistId, offset, requestedLimit)
          if (page === null || sg !== gen.session || ag !== gen.artist) return null
          provider.artistTracks = offset === 0 ? page.tracks : [...(provider.artistTracks ?? []), ...page.tracks]
          provider.artistTrackTotal = page.total
          return page
        } catch (error) {
          if (disposed || sg !== gen.session || ag !== gen.artist) return null
          provider.artistTrackLoadError = '歌手曲目加载失败'
          report('artist-tracks-page', error)
          throw error
        } finally {
          if (sg === gen.session && ag === gen.artist) provider.loadingArtistTracks = false
        }
      }
    }
    provider.artistAlbums = []
    provider.artistOnlineMvs = []
    provider.loadingArtist = false

    provider.selectAlbum = async (albumId: string) => {
      const sg = gen.session
      const ag = ++gen.album
      provider.loadingAlbumTracks = true
      provider.albumLoadError = null
      try {
        const raw = await call<{ album?: unknown; tracks?: unknown }>('getAlbum', [albumId])
        if (sg !== gen.session || ag !== gen.album) return
        provider.currentAlbum = toAlbumDetailVM(raw?.album, id)
        provider.currentAlbumTracks = toAlbumTrackVMList(raw?.tracks, id)
        publishQueueSourceUpdate({
          source: { kind: 'cloud', pluginId: id, list: 'album', id: albumId },
          // 缺失行只用于保留专辑原序和导入报告，绝不能送进 toPlayerTrack。
          tracks: provider.currentAlbumTracks
            .filter((track): track is CloudTrackVM => track.missing !== true)
            .map(track => provider.toPlayerTrack(track)),
        })
      } catch (error) {
        if (sg !== gen.session || ag !== gen.album) return
        provider.currentAlbum = null
        provider.currentAlbumTracks = []
        report('album-detail', error)
        // 失败与"什么都没有"必须分得清：详情区靠这个画出可重试的红字，不然整块空白
        provider.albumLoadError = '专辑加载失败'
        notifyFailure('专辑加载失败')
      } finally {
        if (sg === gen.session && ag === gen.album) provider.loadingAlbumTracks = false
      }
    }

    provider.selectArtist = async (artistId: string) => {
      const sg = gen.session
      const ag = ++gen.artist
      provider.loadingArtist = true
      provider.artistLoadError = null
      try {
        const raw = await call<{
          artist?: unknown
          topSongs?: unknown
          albums?: unknown
          onlineMvs?: unknown
        }>('getArtist', [artistId])
        if (sg !== gen.session || ag !== gen.artist) return
        provider.currentArtist = toArtistDetailVM(raw?.artist, id)
        provider.artistTopSongs = toCloudTrackVMList(raw?.topSongs, id)
        if (provider.artistTracks) provider.artistTracks = []
        if (provider.artistTrackTotal !== undefined) provider.artistTrackTotal = null
        provider.artistAlbums = toAlbumSummaryVMList(raw?.albums, id)
        provider.artistOnlineMvs = toOnlineMvSummaryVMList(raw?.onlineMvs, id)
        publishQueueSourceUpdate({
          source: { kind: 'cloud', pluginId: id, list: 'artist', id: artistId },
          tracks: provider.artistTopSongs.map(track => provider.toPlayerTrack(track)),
        })
      } catch (error) {
        if (sg !== gen.session || ag !== gen.artist) return
        provider.currentArtist = null
        report('artist-detail', error)
        provider.artistLoadError = '歌手加载失败'
        notifyFailure('歌手加载失败')
      } finally {
        if (sg === gen.session && ag === gen.artist) provider.loadingArtist = false
      }
    }
  }

  if (caps.onlineMv) {
    // undefined 是这次不算数（登出、插件被停用），null 是返回值里没有可用源或源列表没通过校验；调用抛错继续往上抛，播放器那边才能把原因记进日志，不会把网络错误记成"没有源"
    provider.getOnlineMvPlayback = async (mvId: string) => {
      if (disposed) return undefined
      const sg = gen.session
      try {
        const raw = await call<unknown>('getOnlineMvPlayback', [mvId])
        if (disposed || sg !== gen.session) return undefined
        return toOnlineMvPlaybackVM(raw, id)
      } catch (error) {
        if (disposed || sg !== gen.session) return undefined
        report('online-mv-playback', error)
        throw error
      }
    }
  }

  if (caps.lyric) {
    provider.getLyric = async (trackId: string, cancelGroup?: string) => {
      if (disposed) return null
      const sg = gen.session
      try {
        const raw = await call<unknown>('getLyricRaw', [trackId], cancelGroup)
        if (disposed || sg !== gen.session) return null
        return adaptLyric(raw)
      } catch (error) {
        // 被更新的切歌取代、或者会话已经换了：这次结果没人要，不是这首歌没有歌词，也不是故障
        if (isCanceled(error) || disposed || sg !== gen.session) return null
        report('lyric', error)
        // 真失败往上抛，交给歌词加载那一层亮"加载失败"。折成 null 的话界面与"这首歌没有歌词"一模一样
        throw error
      }
    }
  }

  if (caps.recommendPublic) {
    provider.getPublicRecommend = () => loadRecommend('getPublicRecommend')
  }
  if (caps.recommendPersonal) {
    provider.getPersonalRecommend = () => loadRecommend('getPersonalRecommend')
  }

  // 作废返回空数组，没有像取流那样单独留一态：登出、停用时推荐页整体卸载，这个结果没人看得到；只有插件管理操作恰好撞上首页加载时会显示成"没有推荐"，重进一次就好，不为这个窗口另开一态让调用方多接一种结果
  async function loadRecommend(method: string): Promise<RecommendSectionVM[]> {
    if (disposed) return []
    const sg = gen.session
    try {
      const raw = await call<unknown>(method)
      if (disposed || sg !== gen.session) return []
      // 校验收口在 pluginValidation：这里另写宽松过滤会让坏数据被静默丢弃、日志里什么都没有，插件作者无从查起
      const sections = toRecommendSectionVMList(raw, id)
      // 记下推荐里的歌单：用户点进去时详情头部要用它们，而它们不在用户歌单列表里
      for (const section of sections) {
        if (section.playlists) for (const item of section.playlists) seenPlaylists.set(item.id, item)
      }
      return sections
    } catch (error) {
      if (disposed || sg !== gen.session) return []
      report(method, error)
      // 往上抛，推荐首页才分得清"没拉成"和"插件真没给推荐"
      throw error
    }
  }

  if (caps.likeImport) {
    provider.getLikedTracks = async () => {
      if (disposed) return null
      const sg = gen.session
      let raw: unknown
      try {
        raw = await call<unknown>('getLikedTracks')
      } catch (error) {
        if (disposed || sg !== gen.session) return null
        throw error
      }
      if (disposed || sg !== gen.session) return null
      // 严格版：导入是"把云端那份并进来"的一次性操作，裁短的列表会静默少并几首，而用户无从知道少的是哪几首，任一条非法宁可整次失败让他重试
      return toCloudTrackVMListStrict(raw, id)
    }
  }

  if (caps.trackDetail) {
    provider.getTracksByIds = async (ids: string[]) => {
      if (disposed) return null
      if (ids.length === 0) return []
      const sg = gen.session
      let raw: unknown
      try {
        raw = await call<unknown>('getTracksByIds', [ids])
      } catch (error) {
        if (disposed || sg !== gen.session) return null
        throw error
      }
      if (disposed || sg !== gen.session) return null
      // 宽容版，与 getLikedTracks 的严格版刻意不同口径：那边的结果要落进用户数据，裁短的列表会静默少并几首而用户无从知道少了谁；这边只更新已有曲目的信息、一个成员都不动，为一首歌格式怪就让整次刷新失败不值得。
      // 丢掉的那条会落进"没取到信息"照实汇报
      return toCloudTrackVMList(raw, id)
    }
  }

  return provider
}

/**
 * 插件只返回三轨原始文本与两个状态位，解析交给共享 parser，不把 parser 复制进插件。
 * 平台的结构化状态优先解释（纯音乐、未收录），剩下的交给 parseLyrics 做 LRC 与文本兜底
 */
function adaptLyric(raw: unknown): LyricData | null {
  if (typeof raw !== 'object' || raw === null) return null
  const value = raw as Record<string, unknown>
  if (value.pureMusic === true) return emptyLyricData('instrumental')
  if (value.uncollected === true) return emptyLyricData('uncollected')
  const text = (key: string) => (typeof value[key] === 'string' ? (value[key] as string) : '')
  const original = text('original')
  if (!original) return emptyLyricData('unavailable')
  return parseLyrics(original, text('translation') || undefined, text('romanization') || undefined)
}
