<script setup lang="ts">
import { ref, watch, computed } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { usePlayerStore } from '@/stores/playerStore'
import { useUiStore } from '@/stores/uiStore'
import { useOnlineMvStore } from '@/stores/onlineMvStore'
import { getProvider, listPlatforms } from '@/services/cloudProviders'
import { useNoticeStore } from '@/stores/noticeStore'
import { usePluginRegistryStore } from '@/stores/pluginRegistryStore'
import { trackKey } from '@/utils/trackKey'
import ScrollArea from '@/components/shared/ScrollArea.vue'
import TrackContextMenu, { type TrackContextMenuTarget } from '@/components/shared/TrackContextMenu.vue'
import BatchCollectionPanel, { type BatchCollectionTarget } from '@/components/shared/BatchCollectionPanel.vue'
import PluginLoginPanel from '@/components/cloud/PluginLoginPanel.vue'
import SearchView from '@/components/cloud/SearchView.vue'
import PlaylistView from '@/components/cloud/PlaylistView.vue'
import AlbumView from '@/components/cloud/AlbumView.vue'
import ArtistView from '@/components/cloud/ArtistView.vue'
import CollectView from '@/components/cloud/CollectView.vue'
import DownloadList from '@/components/cloud/DownloadList.vue'
import RecommendHome from '@/components/cloud/RecommendHome.vue'
import type { CloudTrackVM } from '@/types/cloudTrack'
import type { CloudCapabilities, RecommendSectionVM } from '@/types/cloudProvider'
import type { CloudImportSourceSnapshot } from '@/services/batchImportUi'
import {
  albumSource,
  artistSource,
  enqueueCloudCollectionImport,
  enqueueCloudPlaylistClone,
  playlistSource,
} from '@/services/cloudBatchImportCoordinator'
import type { OnlineMvSummaryVM } from '@/types/cloudVM'
import type { NavEntry } from '@/utils/navStack'
import type { QueueSource } from '@/types/queue'

const route = useRoute()
const router = useRouter()
const player = usePlayerStore()
const onlineMv = useOnlineMvStore()
const registry = usePluginRegistryStore()
const notice = useNoticeStore()
const batchPanelOpen = ref(false)
const batchSource = ref<CloudImportSourceSnapshot | null>(null)
// 当前播放曲目的 trackKey，供列表高亮比较（裸 id 会跨平台碰撞）
const playingKey = computed(() => player.currentTrack ? trackKey(player.currentTrack) : null)

// 平台的业务真源 = 路由 query，立即生效（视觉过渡完全交给模板的 Transition out-in，不能用 200ms setTimeout 延迟业务状态，否则会造成 cloud 为 null 的竞态窗口）
const platform = computed(() => (route.query.platform as string | undefined) ?? null)

// 当前路由指向的插件。没装、被停用或包坏了都是 null
const pluginSummary = computed(() =>
  platform.value ? registry.usable.find(p => p.id === platform.value) ?? null : null
)

// 平台选择卡。装了什么插件就有什么卡，本体不认识任何具体平台
const platformCards = computed(() => listPlatforms())

// 平台卡片点击：跳转到对应平台（路由 query 变化触发登录检查和视图切换）
function selectPlatform(id: string) {
  router.push({ path: '/cloud', query: { platform: id } })
}

// ── 登录动画状态 ──
// loginAnimating 为 true 时阻止登录面板消失，等动画播完再切到 main-view。登录 UI 与流程状态由 PluginLoginPanel 管（animating 由面板 emit 上报）；登录态检查（checkLoginStatus）在面板 onMounted 执行，面板恰在未登录时挂载
const loginAnimating = ref(false)

// ── 活跃平台数据抽象（已登录后的展示层，走 CloudProvider 契约） ──

// 当前平台的 provider（不判断登录态；未知平台为 null → 模板显示占位登录页）
const provider = computed(() => platform.value ? getProvider(platform.value) : null)

// manifest 没有 auth 段即纯匿名插件：它压根没有"登录"这一步，loggedIn 永远是 false，拿登录态当准入条件会让它永远卡在登录面板进不去
const requiresAuth = computed(() => pluginSummary.value?.requiresAuth === true)

// 活跃插件（展示层统一走 cloud，不认识任何具体平台）。要登录的插件得先登录，纯匿名插件 provider 就绪即可用。标题栏搜索的放行条件跟这里是同一条（cloudProviders 的 searchAvailability），改一处要改两处
const cloud = computed(() => {
  const active = provider.value
  if (!active) return null
  return active.loggedIn || !requiresAuth.value ? active : null
})

// 侧边栏对能进主视图的插件一律显示，纯匿名插件也有（下载管理不依赖账号）。账号相关的那几块（用户信息、歌单、收藏）按有没有账号判，没账号就不画，不按列表是不是空判：登录了没歌单、歌单没拉成，Tab 都得在，失败红字才有地方显示
const hasAccount = computed(() => !!cloud.value?.loggedIn)

const cloudPlaylists = computed(() => cloud.value?.playlists ?? [])
const cloudCurrentPlaylistId = computed(() => cloud.value?.currentPlaylistId ?? null)

// ── 侧边栏 Tab ──
type LibraryTab = 0 | 1 | 2
const libraryTab = ref<LibraryTab>(0)     // 0=歌单 1=收藏 2=下载管理
const playlistSubTab = ref<0 | 1>(0)      // 0=我创建的 1=我收藏的
const collectSubTab = ref<0 | 1 | 2>(0)   // 0=专辑 1=歌手 2=MV
const downloadSubTab = ref<0 | 1>(0)      // 0=正在下载 1=下载完成

// 平台能力（按 provider 声明动态显示 Tab）。兜底对象的字段必须与契约同步，漏一个就会在 provider 缺席时把那个 Tab 的判断变成 undefined
const cloudCapabilities = computed<CloudCapabilities>(() =>
  cloud.value?.capabilities ?? {
    playlist: false,
    collect: false,
    lyric: false,
    albumArtistDetail: false,
    onlineMv: false,
    recommendPublic: false,
    recommendPersonal: false,
    likeImport: false,
  }
)

// 当前显示哪几个 Tab，按从左到右的顺序。下载管理恒在，所以至少有一个
const visibleLibraryTabs = computed<LibraryTab[]>(() => {
  const tabs: LibraryTab[] = []
  if (hasAccount.value && cloudCapabilities.value.playlist) tabs.push(0)
  if (hasAccount.value && cloudCapabilities.value.collect) tabs.push(1)
  tabs.push(2)
  return tabs
})
// 实际显示的 Tab。libraryTab 记的是用户点的那个，被藏掉了（匿名插件、插件没声明这项能力）就显示第一个看得见的，不然下面是一个没有入口的空列表。派生不回写：登录态是异步恢复的，回写的话恢复之前那一下会把"歌单"改成"下载管理"，登录完也回不去
const activeLibraryTab = computed<LibraryTab>(() =>
  visibleLibraryTabs.value.includes(libraryTab.value) ? libraryTab.value : visibleLibraryTabs.value[0]
)
// 下划线按"排在第几个"定位：前面的 Tab 都是两个字，每格间距一样，只有下载管理是四个字要宽一些
const trackerClass = computed(() => [
  `tracker-slot${visibleLibraryTabs.value.indexOf(activeLibraryTab.value)}`,
  activeLibraryTab.value === 2 ? 'tracker-wide' : 'tracker-narrow',
])

// 歌单分组（isOwn 由 mapper 判定，模板不比较 creator.userId）
const createdPlaylists = computed(() => cloudPlaylists.value.filter(p => p.isOwn))
const subscribedPlaylists = computed(() => cloudPlaylists.value.filter(p => !p.isOwn))
const activePlaylistList = computed(() =>
  playlistSubTab.value === 0 ? createdPlaylists.value : subscribedPlaylists.value
)

// 侧边栏 ScrollArea ref（滚动重置用）
const sidebarScrollRef = ref<InstanceType<typeof ScrollArea> | null>(null)

function resetSidebarScroll() {
  if (sidebarScrollRef.value?.el) sidebarScrollRef.value.el.scrollTop = 0
}

watch(activeLibraryTab, () => resetSidebarScroll())

// 收藏是显示出来才拉的（通过 cloud 抽象层，不直接引用平台 store）。条件是"收藏此刻显示着，而且对着的是这个插件"，不是"Tab 刚变成收藏"：插件声明了收藏没声明歌单时一开始派生出来就是收藏，停在收藏时切到另一个插件，Tab 都没变，只盯变化的话这两种都不拉，点同一个 Tab 也救不回来
watch([cloud, activeLibraryTab], ([c, tab]) => {
  if (c && tab === 1) cloudFetchCollect(collectSubTab.value)
}, { immediate: true })

watch(playlistSubTab, () => resetSidebarScroll())

watch(collectSubTab, (sub) => {
  resetSidebarScroll()
  cloudFetchCollect(sub)
})

watch(downloadSubTab, () => resetSidebarScroll())

const cloudCurrentPlaylist = computed(() => cloud.value?.currentPlaylist ?? null)
const cloudPlaylistLoadError = computed(() => cloud.value?.playlistLoadError ?? null)
const cloudCurrentTracks = computed(() => cloud.value?.currentTracks ?? [])
const cloudCurrentTrackTotal = computed(() => cloud.value?.currentTrackTotal ?? 0)
const cloudLoadingTracks = computed(() => cloud.value?.loadingTracks ?? false)
const cloudLoadingMoreTracks = computed(() => cloud.value?.loadingMoreTracks ?? false)
const cloudTrackLoadError = computed(() => cloud.value?.trackLoadError ?? null)
const cloudSearchResults = computed(() => cloud.value?.searchResults ?? [])
const cloudSearchTotal = computed(() => cloud.value?.searchTotal ?? 0)
const cloudSearching = computed(() => cloud.value?.searching ?? false)
const cloudSearchLoadingMore = computed(() => cloud.value?.searchLoadingMore ?? false)
const cloudSearchHasMore = computed(() => cloud.value?.searchHasMore ?? false)
const cloudSearchError = computed(() => cloud.value?.searchError ?? null)
const cloudUserProfile = computed(() => cloud.value?.userProfile ?? null)
const cloudPlaylistsLoadError = computed(() => cloud.value?.playlistsLoadError ?? null)
// 收藏（走 cloud 抽象，各平台共用接口）
const cloudSubAlbums = computed(() => cloud.value?.subAlbums ?? [])
const cloudSubArtists = computed(() => cloud.value?.subArtists ?? [])
const cloudSubscribedOnlineMvs = computed(() => cloud.value?.subscribedOnlineMvs ?? [])
const cloudLoadingCollect = computed(() => cloud.value?.loadingCollect ?? false)
const cloudCollectLoadError = computed(() => cloud.value?.collectLoadError ?? null)
// 专辑/歌手详情（走 cloud 抽象）
const cloudCurrentAlbum = computed(() => cloud.value?.currentAlbum ?? null)
const cloudCurrentAlbumTracks = computed(() => cloud.value?.currentAlbumTracks ?? [])
const cloudLoadingAlbumTracks = computed(() => cloud.value?.loadingAlbumTracks ?? false)
const cloudAlbumLoadError = computed(() => cloud.value?.albumLoadError ?? null)
const cloudCurrentArtist = computed(() => cloud.value?.currentArtist ?? null)
const cloudArtistLoadError = computed(() => cloud.value?.artistLoadError ?? null)
const cloudArtistTopSongs = computed(() => cloud.value?.artistTracks ?? cloud.value?.artistTopSongs ?? [])
const cloudArtistTrackTotal = computed(() => cloud.value?.artistTrackTotal ?? cloud.value?.currentArtist?.musicSize ?? 0)
const cloudArtistLoadingMore = computed(() => cloud.value?.loadingArtistTracks ?? false)
const cloudArtistTrackError = computed(() => cloud.value?.artistTrackLoadError ?? null)
const artistRetryHint = ref<string | null>(null)
let artistPageGen = 0
const cloudArtistAlbums = computed(() => cloud.value?.artistAlbums ?? [])
const cloudArtistOnlineMvs = computed(() => cloud.value?.artistOnlineMvs ?? [])
const cloudLoadingArtist = computed(() => cloud.value?.loadingArtist ?? false)
const activeOnlineMvId = computed(() =>
  onlineMv.currentPlatform === cloud.value?.platformId ? onlineMv.currentId : null
)

function cloudFetchCollect(sub: number) {
  if (!cloud.value) return
  if (sub === 0) cloud.value.fetchSubAlbums?.()
  else if (sub === 1) cloud.value.fetchSubArtists?.()
  else cloud.value.fetchSubscribedOnlineMvs?.()
}

function playOnlineMv(summary: OnlineMvSummaryVM) {
  const currentCloud = cloud.value
  const loadOnlineMvPlayback = currentCloud?.getOnlineMvPlayback
  if (!currentCloud || !loadOnlineMvPlayback) return
  // 平台只负责解析统一播放数据；渲染和控制始终交给 HydrogenMusic 根级播放器。
  void onlineMv.play(currentCloud.platformId, summary, loadOnlineMvPlayback)
}

// ── 右侧内容视图状态 ──
// 当前视图 = 平台二级导航栈的栈顶（派生，不是组件本地 ref），切平台自动切上下文，避免"切平台后 contentView 残留指向另一平台数据"的错位
const contentView = computed<'playlist' | 'album' | 'artist' | 'empty'>(
  () => cloud.value?.nav.current?.view ?? 'empty'
)
const contentKey = computed(() => {
  if (contentView.value === 'playlist') return `pl-${cloudCurrentPlaylistId.value}`
  if (contentView.value === 'album') return `al-${cloudCurrentAlbum.value?.id}`
  if (contentView.value === 'artist') return `ar-${cloudCurrentArtist.value?.id}`
  return 'empty'
})

// 推荐首页占据"未选中任何东西"这个位置，插件没有公共推荐能力时显示 NONE。它常驻（v-show）而不是随视图切换销毁：拉回来的推荐会话内不再变，每次回首页都重建组件等于每次重拉一遍
const hasRecommendHome = computed(() => !!cloud.value?.getPublicRecommend)

// 搜索层是否显示由 provider 的 searchActive 决定：发起搜索即进入，空结果与失败也要停在搜索结果页，不能靠结果条数或错误态反推
const isSearchLayerShown = computed(() => cloud.value?.searchActive === true)

const showRecommendHome = computed(() =>
  hasRecommendHome.value
  && contentView.value === 'empty'
  && !isSearchLayerShown.value,
)

// 加载与入栈分离：cloudSelectXxx（用户点击）= 加载 + push；navBack/navForward（< > 按钮）= 移动栈指针 + 只加载不 push，避免 back 时重复入栈
function loadEntry(entry: NavEntry) {
  const c = cloud.value
  if (!c) return
  c.clearSearch?.()
  if (entry.view === 'playlist') {
    c.selectPlaylist?.(entry.id)
  } else if (entry.view === 'album') {
    c.selectAlbum?.(entry.id)
  } else {
    c.selectArtist?.(entry.id)
  }
}

function cloudSelectPlaylist(id: string) {
  loadEntry({ view: 'playlist', id })
  cloud.value?.nav.push({ view: 'playlist', id })
}

function cloudSelectAlbum(id: string) {
  loadEntry({ view: 'album', id })
  cloud.value?.nav.push({ view: 'album', id })
}

function cloudSelectArtist(id: string) {
  loadEntry({ view: 'artist', id })
  cloud.value?.nav.push({ view: 'artist', id })
}

// 搜索那层盖着的时候后退键也亮：在首页直接搜，指针本来就在 -1，不这样的话搜索失败就困在错误页里出不去
const canNavBack = computed(() => isSearchLayerShown.value || !!cloud.value?.nav.canBack)

// 后退先揭掉搜索那一层，露出搜之前那一页，指针不动；没有搜索层才移指针。退到 -1 就是回到未选中态（推荐首页 / NONE 空状态），栈本身认这一步，所以这里不用为"回首页"另做文章。entry 为 null 即已退到那一格，没有要加载的东西
function navBack() {
  const c = cloud.value
  if (!c) return
  if (isSearchLayerShown.value) {
    c.clearSearch?.()
    return
  }
  const entry = c.nav.back()
  if (entry) loadEntry(entry)
}

function navForward() {
  const entry = cloud.value?.nav.forward()
  if (entry) loadEntry(entry)
}

/** 详情加载失败后的"点击重试"：重载导航指针当前这一格，不入栈 */
function reloadCurrentEntry() {
  const entry = cloud.value?.nav.current
  if (entry) loadEntry(entry)
}

// ── 响应全局跳转请求（从 player/widget 等外部组件发起）──
const uiStore = useUiStore()

// 平台校验：请求带目标平台，只有活跃平台匹配时才消费，否则挂起等待（cloud watcher 会在平台就绪后再消费），绝不把 A 平台的 id 喂给 B 平台
function consumePendingNavigation() {
  const nav = uiStore.pendingNavigation
  if (!nav || !cloud.value) return
  if (nav.platform !== platform.value) return
  if (nav.type === 'artist') {
    cloudSelectArtist(nav.id)
  } else if (nav.type === 'album') {
    cloudSelectAlbum(nav.id)
  }
  uiStore.pendingNavigation = null
}

watch(() => uiStore.pendingNavigation, consumePendingNavigation, { immediate: true })
// 路由是当前平台真源；直接 URL、播放器跨平台跳转和浏览器历史都同步最近选择，导航标题与下次从别页进入插件区不会再停在旧平台
watch(platform, id => {
  if (id !== null) uiStore.selectedCloudPlatform = id
}, { immediate: true })
// cloud 就绪（登录完成/平台切换到位）后消费仍在挂起的请求
watch(cloud, consumePendingNavigation)

// ── 查看详情弹窗 ──
const detailModalShow = ref(false)
const detailModalActive = ref(false)
// 弹窗描述文字（歌单/专辑/歌手共用）
const detailModalText = computed(() => {
  if (contentView.value === 'playlist') return cloudCurrentPlaylist.value?.description || '暂无描述'
  if (contentView.value === 'album') return cloudCurrentAlbum.value?.description || '暂无描述'
  if (contentView.value === 'artist') return cloudCurrentArtist.value?.description || '暂无描述'
  return ''
})

function openDetailModal() { detailModalShow.value = true }
function closeDetailModal() { detailModalShow.value = false }
function onDetailAfterEnter() { detailModalActive.value = true }
function onDetailAfterLeave() { detailModalActive.value = false }

function cloudSearchMore() {
  cloud.value?.searchMore?.()
}

// 播放（通用）
function playTrackAt(tracks: CloudTrackVM[], index: number, source: QueueSource) {
  const c = cloud.value
  if (!c) return
  // 插件说了放不了就别入队：让它进去只会走到解析失败那条路，用户看到的是播放键红震，还得自己猜为什么。原因插件已经给了，直接说出来
  const target = tracks[index]
  if (target && !target.playable) {
    notice.push(
      target.unplayableReason === null
        ? `${target.title} 无法播放`
        : `${target.title}：${target.unplayableReason}`,
    )
    return
  }
  const playerTracks = tracks.map(t => c.toPlayerTrack(t))
  player.setQueue(playerTracks, index, source)
}

const trackMenuTarget = ref<TrackContextMenuTarget | null>(null)
const trackMenuKey = computed(() => trackMenuTarget.value ? trackKey(trackMenuTarget.value.track) : null)

function openCloudTrackMenu(
  payload: { track: CloudTrackVM; index: number; event: MouseEvent },
  play: () => void,
) {
  const c = cloud.value
  if (!c || !payload.track.playable) return
  trackMenuTarget.value = {
    track: c.toPlayerTrack(payload.track),
    x: payload.event.clientX,
    y: payload.event.clientY,
    play,
  }
}

function playSearchTrack(index: number) {
  const c = cloud.value
  if (!c) return
  playTrackAt(cloudSearchResults.value, index, {
    kind: 'cloud',
    pluginId: c.platformId,
    list: 'search',
    id: c.searchKeyword ?? '',
  })
}

/** 轮播位指向某一首歌：只播这一首，队列里就它一个。轮播是一张张互不相干的图，不像列表那样有"下一首"的自然顺序，把同批轮播的歌凑成队列等于替用户编了个他没选过的播放上下文 */
function playBannerTrack(payload: { section: RecommendSectionVM; track: CloudTrackVM }) {
  const c = cloud.value
  if (!c) return
  playTrackAt([payload.track], 0, {
    kind: 'cloud',
    pluginId: c.platformId,
    list: 'recommend',
    id: payload.section.id,
  })
}

/** 推荐分区里点一首：整栏进队列，从点的那首开始，与歌单列表同一语义 */
function playRecommendTrack(payload: { section: RecommendSectionVM; index: number }) {
  const c = cloud.value
  if (!c || !payload.section.tracks) return
  playTrackAt(payload.section.tracks, payload.index, {
    kind: 'cloud',
    pluginId: c.platformId,
    list: 'recommend',
    id: payload.section.id,
  })
}

function playPlaylistTrack(index: number) {
  const c = cloud.value
  const id = cloudCurrentPlaylistId.value
  if (!c || !id) return
  playTrackAt(cloudCurrentTracks.value, index, { kind: 'cloud', pluginId: c.platformId, list: 'playlist', id })
}

// 整歌单导入的前提是列表完整：selectPlaylist 会自动分页拉全，加载中或部分失败（trackLoadError）都不算完整。loading 标志的否定不是完整性证明（插件管理操作作废在途请求时会留下"部分曲目+无标志+无错误"的状态），必须同时核验已拉数量等于总数
const playlistImportable = computed(() =>
  !cloudLoadingTracks.value
  && !cloudLoadingMoreTracks.value
  && cloudTrackLoadError.value === null
  && cloudCurrentTracks.value.length > 0
  && cloudCurrentTracks.value.length === cloudCurrentTrackTotal.value,
)

function currentPlaylistSource(): CloudImportSourceSnapshot | null {
  const c = cloud.value
  const item = cloudCurrentPlaylist.value
  if (!c || !item) return null
  return playlistSource(c, item.id, item.name, cloudCurrentTracks.value, cloudCurrentTrackTotal.value, playlistImportable.value)
}

function currentAlbumSource(): CloudImportSourceSnapshot | null {
  const c = cloud.value
  const item = cloudCurrentAlbum.value
  if (!c || !item) return null
  return albumSource(c, item.id, item.name, cloudCurrentAlbumTracks.value)
}

function currentArtistSource(): CloudImportSourceSnapshot | null {
  const c = cloud.value
  const item = cloudCurrentArtist.value
  if (!c || !item) return null
  const tracks = c.artistTracks ?? c.artistTopSongs ?? []
  const total = c.artistTrackTotal ?? item.musicSize
  return artistSource(c, item.id, item.name, tracks, total, c.schemaVersion >= 4 && tracks.length === total)
}

function openBatchPanel(source: CloudImportSourceSnapshot | null) {
  if (!source) return
  if (source.kind === 'artist' && (cloud.value?.schemaVersion ?? 0) < 4) {
    notice.push('当前插件版本不支持完整歌手歌曲导入，请更新插件', { type: 'error' })
    return
  }
  batchSource.value = source
  batchPanelOpen.value = true
}

function importNewPlaylist(source: CloudImportSourceSnapshot | null) {
  const c = cloud.value
  if (!c || !source) return
  if (source.kind === 'artist' && c.schemaVersion < 4) {
    notice.push('当前插件版本不支持完整歌手歌曲导入，请更新插件', { type: 'error' })
    return
  }
  enqueueCloudPlaylistClone(c, source)
}

function applyBatchTargets(targets: BatchCollectionTarget[]) {
  const c = cloud.value
  const source = batchSource.value
  if (!c || !source) return
  enqueueCloudCollectionImport(c, source, targets)
  batchSource.value = null
}

function playAlbumTrack(index: number) {
  const c = cloud.value
  const id = cloudCurrentAlbum.value?.id
  if (!c || !id) return
  playTrackAt(cloudCurrentAlbumTracks.value, index, { kind: 'cloud', pluginId: c.platformId, list: 'album', id })
}

function playArtistTrack(index: number) {
  const c = cloud.value
  const id = cloudCurrentArtist.value?.id
  if (!c || !id) return
  playTrackAt(cloudArtistTopSongs.value, index, { kind: 'cloud', pluginId: c.platformId, list: 'artist', id })
}

const ARTIST_RETRY_DELAYS = [5_000, 10_000, 30_000, 60_000, 120_000]
async function loadMoreArtistTracks() {
  const c = cloud.value
  const artist = cloudCurrentArtist.value
  if (!c?.getArtistTracksPage || !artist || c.loadingArtistTracks) return
  // "已经加载完"只能拿插件报过的总数判。还没有任何一页落地时总数未知（null），这时不能拿展示用的兜底值来比：第一页就失败、兜底又恰好是 0 的话会被判成已加载完，重试按钮点了没反应
  const knownTotal = c.artistTrackTotal ?? null
  if (knownTotal !== null && cloudArtistTopSongs.value.length >= knownTotal) return
  const gen = ++artistPageGen
  const offset = cloudArtistTopSongs.value.length
  for (let attempt = 0; attempt <= ARTIST_RETRY_DELAYS.length; attempt++) {
    if (gen !== artistPageGen || cloudCurrentArtist.value?.id !== artist.id) return
    try {
      const page = await c.getArtistTracksPage(artist.id, offset, c.pageSize)
      if (page) artistRetryHint.value = null
      return
    } catch (error) {
      if (attempt === ARTIST_RETRY_DELAYS.length) {
        artistRetryHint.value = `后续歌曲加载失败，已加载 ${cloudArtistTopSongs.value.length} / ${cloudArtistTrackTotal.value} 首，点击重试`
        notice.push('歌手后续歌曲加载失败', { type: 'error' })
        return
      }
      const delay = ARTIST_RETRY_DELAYS[attempt]
      artistRetryHint.value = `加载失败，${delay / 1000} 秒后重试（${attempt + 1}/5）`
      await new Promise(resolve => setTimeout(resolve, delay))
    }
  }
}

function retryArtistTracks() {
  artistRetryHint.value = null
  void loadMoreArtistTracks()
}

watch(() => cloudCurrentArtist.value?.id, async id => {
  artistPageGen++
  artistRetryHint.value = null
  const c = cloud.value
  if (!id || !c?.getArtistTracksPage) return
  try { await c.getArtistTracksPage(id, 0, c.pageSize) } catch { void loadMoreArtistTracks() }
})
</script>

<template>
  <div class="cloud-music">
    <Transition name="cloud-fade" mode="out-in">
      <!-- 未选择平台：一张卡对应一个已启用插件 -->
      <div class="platform-select" v-if="!platform" key="empty">
        <div
          class="platform-card"
          v-for="card in platformCards"
          :key="card.id"
          @click="selectPlatform(card.id)"
        >
          <div class="platform-icon">
            <img v-if="card.icon" :src="card.icon" alt="" />
            <!-- 插件包里没放图标时用名称首字占位。图标只能走 img（SVG 在 img 里不跑脚本、不拉外部资源），不能改成内联 -->
            <span class="platform-initial" v-else>{{ card.title.slice(0, 1) }}</span>
          </div>
          <div class="platform-info">
            <span class="platform-title">{{ card.title }}</span>
            <span class="platform-subtitle">{{ card.subtitle }}</span>
          </div>
        </div>
        <p class="platform-empty" v-if="platformCards.length === 0">
          还没有安装插件，去设置里添加
        </p>
      </div>

      <!-- 插件可用（已安装且启用）：登录 + 主界面 -->
      <div class="cloud-view" v-else-if="provider && pluginSummary" :key="platform!">

        <!-- 未登录：登录面板（登录成功动画期间由面板 emit 的 animating 阻止切走）。登录方式由插件 manifest 声明，面板本身不认识任何平台。纯匿名插件没有 auth 段，跳过这一步直接进主界面 -->
        <PluginLoginPanel
          v-if="requiresAuth && (!cloud || loginAnimating)"
          :summary="pluginSummary"
          :provider="provider"
          @animating="loginAnimating = $event"
        />

        <!-- 已登录：主界面（通过 cloud computed 抽象，后续平台复用同一模板） -->
        <div class="main-view" v-else>
          <!-- 内容区：左右分栏 -->
          <div class="content-area">
            <!-- 左侧歌单列表。能进主视图就显示，账号相关的块没账号时各自不画（见 hasAccount） -->
            <div class="playlist-sidebar">
              <!-- 用户信息栏（放在侧边栏顶部） -->
              <div class="user-bar">
                <div class="user-info" v-if="hasAccount">
                  <img :src="cloudUserProfile?.avatarUrl" class="user-avatar" />
                  <span class="user-name">{{ cloudUserProfile?.nickname }}</span>
                  <!-- 会员等级由插件给字符串，本体只负责显示；给不出就不占位 -->
                  <span class="user-tier" v-if="cloudUserProfile?.membership">
                    {{ cloudUserProfile.membership }}
                  </span>
                </div>
                <!-- 内容导航 < >：驱动平台内二级历史栈（歌单→歌手→专辑），边界置灰；搜索那层盖着时后退先揭掉它 -->
                <div class="user-controls">
                  <button class="user-ctrl-btn" :disabled="!canNavBack" @click="navBack">
                    <svg viewBox="-4 -4 100 120" preserveAspectRatio="none" xmlns="http://www.w3.org/2000/svg">
                      <line x1="8" y1="56" x2="84" y2="4" stroke="currentColor" stroke-width="6" stroke-linecap="round"/>
                      <line x1="8" y1="56" x2="84" y2="108" stroke="currentColor" stroke-width="6" stroke-linecap="round"/>
                    </svg>
                  </button>
                  <button class="user-ctrl-btn" :disabled="!cloud?.nav.canForward" @click="navForward">
                    <svg viewBox="-4 -4 100 120" preserveAspectRatio="none" xmlns="http://www.w3.org/2000/svg">
                      <line x1="84" y1="56" x2="8" y2="4" stroke="currentColor" stroke-width="6" stroke-linecap="round"/>
                      <line x1="84" y1="56" x2="8" y2="108" stroke="currentColor" stroke-width="6" stroke-linecap="round"/>
                    </svg>
                  </button>
                </div>
              </div>
              <!-- 复刻原版 LibraryType Tab 栏（去掉"本地管理"） -->
              <div class="library-type">
                <div class="type-one">
                  <div class="type-option">
                    <span v-if="visibleLibraryTabs.includes(0)" :class="{ 'option-selected': activeLibraryTab === 0 }" @click="libraryTab = 0">歌单</span>
                    <span v-if="visibleLibraryTabs.includes(1)" :class="{ 'option-selected': activeLibraryTab === 1 }" @click="libraryTab = 1">收藏</span>
                    <span :class="{ 'option-selected': activeLibraryTab === 2 }" @click="libraryTab = 2">下载管理</span>
                  </div>
                  <div class="option-tracker">
                    <div class="tracker-line"></div>
                    <div class="tracker" :class="trackerClass"></div>
                  </div>
                </div>
                <div class="type-two">
                  <div class="type-option">
                    <span v-show="activeLibraryTab === 0" :class="{ 'option-selected': playlistSubTab === 0 }" @click="playlistSubTab = 0">我创建的</span>
                    <span v-show="activeLibraryTab === 0" :class="{ 'option-selected': playlistSubTab === 1 }" @click="playlistSubTab = 1">我收藏的</span>
                    <span v-show="activeLibraryTab === 1" :class="{ 'option-selected': collectSubTab === 0 }" @click="collectSubTab = 0">专辑</span>
                    <span v-show="activeLibraryTab === 1" :class="{ 'option-selected': collectSubTab === 1 }" @click="collectSubTab = 1">歌手</span>
                    <span v-show="activeLibraryTab === 1" :class="{ 'option-selected': collectSubTab === 2 }" @click="collectSubTab = 2">MV</span>
                    <span v-show="activeLibraryTab === 2" :class="{ 'option-selected': downloadSubTab === 0 }" @click="downloadSubTab = 0">正在下载</span>
                    <span v-show="activeLibraryTab === 2" :class="{ 'option-selected': downloadSubTab === 1 }" @click="downloadSubTab = 1">下载完成</span>
                  </div>
                </div>
              </div>

              <!-- 歌单列表 -->
              <ScrollArea class="playlist-scroll" v-show="activeLibraryTab === 0" ref="sidebarScrollRef">
                <div
                  v-for="pl in activePlaylistList"
                  :key="pl.id"
                  class="playlist-item"
                  :class="{ active: pl.id === cloudCurrentPlaylistId }"
                  @click="cloudSelectPlaylist(pl.id)"
                >
                  <img
                    v-if="pl.coverSmall"
                    :src="pl.coverSmall"
                    class="playlist-cover"
                  />
                  <div class="playlist-cover placeholder-cover" v-else></div>
                  <div class="playlist-meta">
                    <p class="playlist-name">{{ pl.name }}</p>
                    <p class="playlist-info">{{ pl.trackCount }} 首</p>
                  </div>
                </div>
                <!-- 一个歌单都没拿到时失败要画出来，不然和"账号没有歌单"一样是空白；已有列表时的刷新失败只发通知（provider 那边） -->
                <button
                  v-if="cloudPlaylistsLoadError && (cloud?.playlists?.length ?? 0) === 0"
                  class="load-error-retry"
                  @click="cloud?.reloadPlaylists?.()"
                >{{ cloudPlaylistsLoadError }}，点击重试</button>
              </ScrollArea>

              <!-- 收藏列表 -->
              <CollectView
                v-show="activeLibraryTab === 1"
                :subTab="collectSubTab"
                :albums="cloudSubAlbums"
                :artists="cloudSubArtists"
                :onlineMvs="cloudSubscribedOnlineMvs"
                :loading="cloudLoadingCollect"
                :loadError="cloudCollectLoadError"
                :activeOnlineMvId="activeOnlineMvId"
                @select-album="cloudSelectAlbum"
                @select-artist="cloudSelectArtist"
                @play-online-mv="playOnlineMv"
                @retry="cloudFetchCollect(collectSubTab)"
              />

              <DownloadList v-show="activeLibraryTab === 2" :subTab="downloadSubTab" />
            </div>

            <!-- 右侧内容 -->
            <div class="content-main">
              <!-- 推荐首页放在过渡链之外常驻：进插件拉一次就缓存在组件里，跟着 v-if 销毁重建的话每次回首页都要重拉一遍。显隐交给它自己的 visible：栏目进出场是一条可打断的过渡，v-show 那种 display 开关会让退场一瞬间就没了 -->
              <RecommendHome
                v-if="hasRecommendHome"
                :visible="showRecommendHome"
                :provider="cloud!"
                :loggedIn="!!cloud?.loggedIn"
                :contextKey="trackMenuKey"
                @select-playlist="cloudSelectPlaylist"
                @context-track="payload => openCloudTrackMenu(payload, () => payload.kind === 'latest' ? playRecommendTrack({ section: payload.section, index: payload.index }) : playBannerTrack({ section: payload.section, track: payload.track }))"
                @select-artist="cloudSelectArtist"
                @select-album="cloudSelectAlbum"
                @play-tracks="playRecommendTrack"
                @play-banner-track="playBannerTrack"
                @play-banner-mv="playOnlineMv"
              />
              <Transition name="detail-fade" mode="out-in">
                <!-- 搜索结果（优先级最高） -->
                <SearchView
                  v-if="isSearchLayerShown"
                  key="search"
                  :results="cloudSearchResults"
                  :total="cloudSearchTotal"
                  :searching="cloudSearching"
                  :loadingMore="cloudSearchLoadingMore"
                  :hasMore="cloudSearchHasMore"
                  :error="cloudSearchError"
                  :activeKey="playingKey"
                  :contextKey="trackMenuKey"
                  @play="playSearchTrack"
                  @context-track="payload => openCloudTrackMenu(payload, () => playSearchTrack(payload.index))"
                  @load-more="cloudSearchMore"
                  @select-artist="cloudSelectArtist"
                  @select-album="cloudSelectAlbum"
                />

                <!-- 歌单详情 -->
                <PlaylistView
                  v-else-if="contentView === 'playlist' && cloudCurrentPlaylist"
                  :key="contentKey"
                  :playlist="cloudCurrentPlaylist"
                  :tracks="cloudCurrentTracks"
                  :total="cloudCurrentTrackTotal"
                  :loading="cloudLoadingTracks"
                  :loadingMore="cloudLoadingMoreTracks"
                  :loadError="cloudTrackLoadError"
                  :activeKey="playingKey"
                  :importable="playlistImportable"
                  :contextKey="trackMenuKey"
                  @play="playPlaylistTrack"
                  @context-track="payload => openCloudTrackMenu(payload, () => playPlaylistTrack(payload.index))"
                  @select-artist="cloudSelectArtist"
                  @select-album="cloudSelectAlbum"
                  @show-detail="openDetailModal"
                  @import-select="openBatchPanel(currentPlaylistSource())"
                  @import-new="importNewPlaylist(currentPlaylistSource())"
                />
                <!-- 歌单头部手上没有、正在按 id 问插件（轮播点进来的那种），或者没问到 -->
                <div v-else-if="contentView === 'playlist'" :key="`${contentKey}-pending`" class="playlist-pending">
                  <button v-if="cloudPlaylistLoadError" class="load-error-hint" @click="reloadCurrentEntry">{{ cloudPlaylistLoadError }}，点击重试</button>
                  <div v-else class="loading-hint">加载中...</div>
                </div>

                <!-- 专辑详情 -->
                <AlbumView
                  v-else-if="contentView === 'album'"
                  :key="contentKey"
                  :album="cloudCurrentAlbum"
                  :tracks="cloudCurrentAlbumTracks"
                  :loading="cloudLoadingAlbumTracks"
                  :loadError="cloudAlbumLoadError"
                  :activeKey="playingKey"
                  :contextKey="trackMenuKey"
                  @play="playAlbumTrack"
                  @context-track="payload => openCloudTrackMenu(payload, () => playAlbumTrack(payload.index))"
                  @select-artist="cloudSelectArtist"
                  @select-album="cloudSelectAlbum"
                  @show-detail="openDetailModal"
                  @import-select="openBatchPanel(currentAlbumSource())"
                  @import-new="importNewPlaylist(currentAlbumSource())"
                  @retry="reloadCurrentEntry"
                />

                <!-- 歌手详情 -->
                <ArtistView
                  v-else-if="contentView === 'artist'"
                  :key="contentKey"
                  :artist="cloudCurrentArtist"
                  :topSongs="cloudArtistTopSongs"
                  :trackTotal="cloudArtistTrackTotal"
                  :loadingMoreTracks="cloudArtistLoadingMore"
                  :trackLoadError="cloudArtistTrackError"
                  :trackRetryHint="artistRetryHint"
                  :canImportTracks="!!cloudCurrentArtist && cloudArtistTopSongs.length > 0"
                  :albums="cloudArtistAlbums"
                  :onlineMvs="cloudArtistOnlineMvs"
                  :loading="cloudLoadingArtist"
                  :loadError="cloudArtistLoadError"
                  :activeKey="playingKey"
                  :activeOnlineMvId="activeOnlineMvId"
                  :contextKey="trackMenuKey"
                  @play="playArtistTrack"
                  @context-track="payload => openCloudTrackMenu(payload, () => playArtistTrack(payload.index))"
                  @select-artist="cloudSelectArtist"
                  @select-album="cloudSelectAlbum"
                  @play-online-mv="playOnlineMv"
                  @show-detail="openDetailModal"
                  @import-select="openBatchPanel(currentArtistSource())"
                  @import-new="importNewPlaylist(currentArtistSource())"
                  @load-more-tracks="loadMoreArtistTracks"
                  @retry-tracks="retryArtistTracks"
                  @retry="reloadCurrentEntry"
                />

                <!-- 空状态（原版风格：对角线 + NONE 闪烁 + 四角方块）。插件有公共推荐时这块让位给推荐首页，没有才是它兜底 -->
                <div v-else-if="!hasRecommendHome" class="empty-content" key="empty">
                  <div class="empty-line line-1"></div>
                  <div class="empty-line line-2"></div>
                  <span class="empty-none">NONE</span>
                  <div class="empty-corner corner-tl"></div>
                  <div class="empty-corner corner-tr"></div>
                  <div class="empty-corner corner-bl"></div>
                  <div class="empty-corner corner-br"></div>
                </div>
              </Transition>

              <!-- 查看详情弹窗（metro 动画）。Teleport 到 body：它是盖住整个界面的模态，留在视图里会被主窗口的层叠上下文封住。Teleport 在外、Transition 在内，过渡才挂得到真正被移动的那个节点上 -->
              <Teleport to="body">
                <Transition name="metro" @after-enter="onDetailAfterEnter" @after-leave="onDetailAfterLeave">
                  <div class="detail-modal" :class="{ 'detail-modal-active': detailModalActive }" v-if="detailModalShow">
                    <div class="detail-modal-text">
                      <p class="modal-text">{{ detailModalText }}</p>
                    </div>
                    <div class="modal-close" @click="closeDetailModal">
                      <svg viewBox="0 0 24 24" width="16" height="16"><path d="M18 6L6 18M6 6l12 12" stroke="currentColor" stroke-width="2" fill="none"/></svg>
                    </div>
                    <span class="modal-corner modal-corner-1"></span>
                    <span class="modal-corner modal-corner-2"></span>
                    <span class="modal-corner modal-corner-3"></span>
                    <span class="modal-corner modal-corner-4"></span>
                  </div>
                </Transition>
              </Teleport>
            </div>
          </div>
        </div>
      </div>

      <!-- 路由指向的平台没有对应实现：插件没装、被停用，或包坏了 -->
      <div class="login-view" v-else-if="platform" :key="platform!">
        <p class="platform-name">{{ platform }}</p>
        <p class="login-hint">这个插件当前不可用，去设置里检查它是否已安装并启用</p>
      </div>
    </Transition>
    <TrackContextMenu :target="trackMenuTarget" @close="trackMenuTarget = null" />
    <BatchCollectionPanel
      :open="batchPanelOpen"
      :sourceName="batchSource?.name ?? ''"
      @close="batchPanelOpen = false"
      @confirm="applyBatchTargets"
    />
  </div>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

.cloud-music {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
}

// ── 占位 & 登录 ──

// 平台选择卡片（复刻原版 LoginPage 风格）
.platform-select {
  height: 100%;
  display: flex;
  flex-direction: column;
  justify-content: center;
  align-items: center;
  gap: 16px;
}

.platform-empty {
  font: 13px $font-cn-bold;
  opacity: 0.4;
}

.platform-card {
  width: 250px;
  height: 100px;
  background-color: rgba(255, 255, 255, 0.35);
  display: flex;
  flex-direction: row;
  justify-content: center;
  align-items: center;
  position: relative;
  cursor: pointer;
  transition: width 0.3s;

  // hover 时左右边框从两侧合拢
  &::before, &::after {
    content: '';
    width: 0;
    height: 100px;
    position: absolute;
    opacity: 0;
    transition: 0.3s ease;
    pointer-events: none;
  }

  &::before {
    left: 0;
    border-top: 1px solid black;
    border-left: 1px solid black;
    border-bottom: 1px solid black;
  }

  &::after {
    right: 0;
    border-top: 1px solid black;
    border-right: 1px solid black;
    border-bottom: 1px solid black;
  }

  &:hover {
    width: 280px;

    &::before, &::after {
      opacity: 1;
      width: 140px;
    }
  }

  .platform-icon {
    margin-right: 15px;
    width: 50px;
    height: 50px;

    img {
      width: 100%;
      height: 100%;
    }

    // 无图标插件的占位：名称首字撑满同样的 50px 方格，卡片排布不因有无图标而错位
    .platform-initial {
      width: 100%;
      height: 100%;
      display: flex;
      align-items: center;
      justify-content: center;
      font: 26px $font-cn-heavy;
      color: black;
      border: 1px solid rgba(0, 0, 0, 0.3);
    }
  }

  .platform-info {
    display: flex;
    flex-direction: column;
    align-items: flex-start;

    .platform-title {
      font: 20px $font-cn-bold;
      color: black;
    }

    .platform-subtitle {
      font: 10px $font-cn-bold;
      color: black;
    }
  }
}

.login-view {
  text-align: center;

  .platform-name {
    font: 24px $font-cn-heavy;
    margin-bottom: 8px;
  }

  .login-hint {
    font: 14px $font-cn-bold;
    opacity: 0.4;
    margin-bottom: 32px;
  }
}

.login-actions {
  display: flex;
  gap: 16px;
  justify-content: center;
}

.login-btn {
  font: 14px $font-cn-bold;
  width: 140px;
  padding: 10px 0;
  text-align: center;
  background: transparent;
  border: 1px solid rgba(0, 0, 0, 0.3);
  color: black;
  transition: all 0.3s cubic-bezier(0.3, 0, 0.12, 1);

  &:hover {
    background: black;
    border-color: black;
    color: white;
  }
}

// QR/账号面板及登录动画样式随登录 UI 一起在 PluginLoginPanel.vue

// ── 主界面 ──

.cloud-view {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;

  .main-view {
    width: 100%;
    height: 100%;
    display: flex;
    flex-direction: column;
  }
}

// ── 用户信息栏 ──

$user-avatar-size: 28px;

.user-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 0 8px;
  flex-shrink: 0;

  .user-info {
    display: flex;
    align-items: center;
    gap: 10px;

    .user-avatar {
      width: $user-avatar-size;
      height: $user-avatar-size;
      border: 1px solid rgba(0, 0, 0, 0.1);
      object-fit: cover;
    }

    .user-name {
      font: 13px $font-cn-bold;
    }

    // 等级挂在昵称后面，压暗一档：它是身份注解不是标题，别跟昵称抢
    .user-tier {
      font: 11px $font-cn-bold;
      opacity: 0.4;
      // 昵称长的时候先挤这一段，但留住整块不换行
      flex-shrink: 0;
      margin-left: -4px;
    }
  }

  .user-controls {
    display: flex;
    align-items: center;
    gap: 30px;
    // 用户信息不在时也靠右，space-between 只剩一个子元素会把它放到左边
    margin-left: auto;
    // 没账号时用户信息不画，这一列至少有头像那么高，下面的 Tab 不跟着往上跳。别挪回 .user-bar 上：全局是 border-box，那边的 min-height 会把底部 8px 内边距也算进去，整行矮 8px（实测过）
    min-height: $user-avatar-size;
  }
}

.user-ctrl-btn {
  width: 12px;
  height: 18px;
  display: flex;
  align-items: center;
  justify-content: center;
  background: none;
  border: none;
  padding: 0;
  margin: 0;
  cursor: pointer;
  color: rgba(0, 0, 0, 0.8);
  transition: color 0.15s;

  &:hover { color: rgba(0, 0, 0, 0.4); }

  // 历史栈边界（无可后退/前进）：置灰且无 hover 反馈
  &:disabled {
    color: rgba(0, 0, 0, 0.15);
    cursor: default;
  }

  svg {
    width: 100%;
    height: 100%;
  }
}

// ── 内容区 ──

.content-area {
  flex: 1;
  display: flex;
  overflow: hidden;
  padding: 0 40px;
  gap: 32px;
}

// ── 左侧歌单列表 ──

.playlist-sidebar {
  width: 262px;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  padding-top: 10px;

  // 用户歌单一个都没拿到时的失败提示，点了重拉
  .load-error-retry {
    width: 100%;
    padding: 14px 8px;
    color: #c42b1c;
    font: 12px $font-cn-bold;
    text-align: center;
    cursor: pointer;
  }

  // CollectView 与 DownloadList 根节点也是 .playlist-scroll（父作用域样式可达子组件根），侧边栏三个 Tab 的滚动区在这里一处定义
  .playlist-scroll {
    flex: 1;

    // 底部悬浮的横条播放器会盖住最后几项，滚动内容留出它的高度
    :deep(.scroll-content) {
      padding-bottom: 135px;
    }
  }

  .playlist-item {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 6px;
    cursor: pointer;
    transition: background 0.15s;

    &:hover { background: rgba(0, 0, 0, 0.03); }
    &.active { background: rgba(0, 0, 0, 0.06); }

    .playlist-cover {
      width: 44px;
      height: 44px;
      flex-shrink: 0;
      object-fit: cover;
      border: 1px solid rgba(0, 0, 0, 0.04);
    }

    .placeholder-cover {
      width: 44px;
      height: 44px;
      flex-shrink: 0;
      background: rgba(0, 0, 0, 0.06);
    }

    .playlist-meta {
      flex: 1;
      min-width: 0;

      .playlist-name {
        font: 13px $font-cn-bold;
        overflow: hidden;
        white-space: nowrap;
        text-overflow: ellipsis;
      }

      .playlist-info {
        font: 11px $font-cn-bold;
        opacity: 0.4;
        margin-top: 2px;
      }
    }
  }
}

// ── LibraryType Tab 栏（复刻原版） ──

.library-type {
  height: 50px;
  flex-shrink: 0;

  .type-one {
    .type-option {
      padding-left: 5px;
      display: flex;

      span {
        margin-right: 20px;
        font: 16px $font-cn-bold;
        color: rgb(78, 78, 78);
        white-space: nowrap;
        transition: 0.2s;
        cursor: pointer;
      }

      .option-selected { color: black; }
    }

    .option-tracker {
      width: 100%;
      height: 3px;
      position: relative;

      .tracker-line {
        width: 100%;
        height: 0.1px;
        background-color: rgb(111, 111, 111);
        position: absolute;
        top: 50%;
        transform: translateY(-50%);
      }

      .tracker {
        height: 3px;
        background-color: black;
        position: absolute;
        top: 50%;
        transform: translateY(-50%);
        transition: 0.3s;
      }

      // 按可见 Tab 里排第几个定位（trackerClass），不按 Tab 是哪个：少一个 Tab 时后面的会往左挪。前面的都是两个字，格距一样
      .tracker-slot0 { left: 4px; }
      .tracker-slot1 { left: 57px; }
      .tracker-slot2 { left: 110px; }
      .tracker-narrow { width: 32px; }
      .tracker-wide { width: 64px; }
    }
  }

  .type-two {
    margin-top: 4px;
    padding-left: 5px;
    display: flex;
    justify-content: space-between;
    align-items: center;

    .type-option {
      display: flex;
      flex-direction: row;
    }

    span {
      margin-right: 10px;
      font: 12px $font-cn-bold;
      font-weight: bold;
      color: rgb(78, 78, 78);
      white-space: nowrap;
      cursor: pointer;
    }

    .option-selected { color: black; }
  }
}

// ── 右侧内容 ──

.content-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  position: relative;
}

// ── 查看详情弹窗（metro 两阶段展开） ──

.detail-modal {
  position: fixed;
  z-index: $z-float-panel;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  width: 0;
  height: 0;
  background: rgba(0, 0, 0, 0.9);
  padding: 0;

  &.detail-modal-active {
    width: 700px;
    height: 400px;
    padding: 30px 60px;
  }

  .detail-modal-text {
    width: 100%;
    height: calc(100% - 25px);
    overflow: auto;

    &::-webkit-scrollbar { display: none; }

    .modal-text {
      font: 14px $font-cn-bold;
      font-weight: 600;
      color: rgba(255, 255, 255, 0.9);
      text-indent: 2em;
      line-height: 1.8;
      white-space: pre-wrap;
    }
  }

  .modal-close {
    position: absolute;
    top: 10px;
    right: 10px;
    width: 25px;
    height: 25px;
    display: flex;
    align-items: center;
    justify-content: center;
    color: rgba(255, 255, 255, 0.6);
    cursor: pointer;
    opacity: 0;
    animation: modal-close-fade 0.1s 0.6s forwards;
    transition: color 0.15s;

    &:hover { color: white; }
  }

  // 收起时 × 当场藏掉（展开时它等框铺开才淡入）。这条必须写在 scoped 里：放在下面那段全局样式里的话，选择器不带 [data-v]，特异性比上面的 display: flex 低，写了等于没写
  &.metro-leave-active .modal-close { display: none; }

  .modal-corner {
    position: absolute;
    width: 9px;
    height: 9px;
    background: rgb(247, 247, 247);
    animation: modal-corner-flicker 0.4s forwards;
  }
  .modal-corner-1 { top: -4px; left: -4px; }
  .modal-corner-2 { top: -4px; right: -4px; }
  .modal-corner-3 { bottom: -4px; right: -4px; }
  .modal-corner-4 { bottom: -4px; left: -4px; }
}

@keyframes modal-close-fade {
  from { opacity: 0; }
  to { opacity: 1; }
}

@keyframes modal-corner-flicker {
  0% { opacity: 0; }
  10% { opacity: 1; }
  20% { opacity: 0; }
  30% { opacity: 1; }
  40% { opacity: 0; }
  50% { opacity: 1; }
  60% { opacity: 0; }
  70% { opacity: 1; }
  80% { opacity: 0; }
  90% { opacity: 1; }
  100% { opacity: 1; }
}

// 加载提示（下载管理占位）
.loading-hint {
  font: 13px $font-cn-bold;
  opacity: 0.4;
  padding: 24px 0;
  text-align: center;
}

// ── 切换过渡动画（作用于子视图组件根节点） ──

.detail-fade-enter-active,
.detail-fade-leave-active { transition: all 0.3s cubic-bezier(.3, .79, .55, .99); }
.detail-fade-enter-from,
.detail-fade-leave-to { transform: scale(0.95); opacity: 0; }

// ── 歌单头部还没到或没拿到时的占位，提示与专辑/歌手详情同一个样子 ──
.playlist-pending {
  flex: 1;

  .loading-hint {
    font: 13px $font-cn-bold;
    opacity: 0.4;
    padding: 24px 0;
    text-align: center;
  }

  .load-error-hint {
    width: 100%;
    font: 13px $font-cn-bold;
    color: #c42b1c;
    padding: 24px 0;
    text-align: center;
    cursor: pointer;
  }
}

// ── 空状态（原版风格：对角线 + NONE + 四角方块） ──
// 绝对定位撑满父容器，与 player-right 同一定位模式

.empty-content {
  position: absolute;
  top: 0;
  bottom: 35px;
  left: 0;
  right: 0;
  display: flex;
  align-items: center;
  justify-content: center;

  // 两条同向斜线（左下、右上），0.5px 渐变线
  .empty-line {
    position: absolute;
    width: 0;
    height: 0;
    background: linear-gradient(
      to bottom right,
      rgba(0, 0, 0, 0) 0%,
      rgba(0, 0, 0, 0) calc(50% - 0.5px),
      rgba(0, 0, 0, 0.8) 50%,
      rgba(0, 0, 0, 0) calc(50% + 0.5px),
      rgba(0, 0, 0, 0) 100%
    );
    animation: nodata-line-grow 0.6s cubic-bezier(.32, .81, .56, .98) forwards;
  }

  .line-1 { left: 4%; bottom: 4%; }
  .line-2 { top: 6%; right: 4%; }

  .empty-none {
    font: 16px $font-en-title;
    color: black;
    white-space: nowrap;
    opacity: 0;
    animation: nodata-text-flicker 0.1s 0.4s forwards;
    z-index: 1;
  }

  // 四角方块贴容器边缘
  .empty-corner {
    position: absolute;
    width: 20px;
    height: 20px;
    border: 1px solid black;
  }

  .corner-tl { top: 15px; left: 0; }
  .corner-tr { top: 15px; right: 0; }
  .corner-bl { bottom: 4px; left: 0; }
  .corner-br { bottom: 4px; right: 0; }
}

@keyframes nodata-line-grow {
  0% { width: 0; height: 0; }
  100% { width: 38%; height: 38%; }
}

@keyframes nodata-text-flicker {
  10% { opacity: 0; }
  20% { opacity: 1; }
  30% { opacity: 1; }
  40% { opacity: 0; }
  50% { opacity: 0; }
  60% { opacity: 1; }
  70% { opacity: 1; }
  80% { opacity: 0; }
  90% { opacity: 0; }
  100% { opacity: 1; }
}

// ── 过渡 ──

.cloud-fade-enter-active { transition: opacity 0.2s ease; }
.cloud-fade-leave-active { transition: opacity 0.2s ease; }
.cloud-fade-enter-from,
.cloud-fade-leave-to { opacity: 0; }
</style>

<!-- metro 弹窗过渡动画（非 scoped，Transition class 需要全局） -->
<style lang="scss">
.metro-enter-active {
  animation: metro-detail-in 0.6s 0.3s forwards;
}
.metro-leave-active {
  animation: metro-detail-in 0.6s 0.1s reverse;
}

@keyframes metro-detail-in {
  0%   { width: 0;     height: 0;     padding: 0; }
  50%  { width: 700px; height: 0;     padding: 0 60px; }
  100% { width: 700px; height: 400px; padding: 30px 60px; }
}
</style>
