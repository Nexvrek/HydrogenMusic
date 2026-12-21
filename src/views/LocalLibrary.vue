<script setup lang="ts">
import { ref, computed, onMounted, onBeforeUnmount, watch } from 'vue'
import { onBeforeRouteLeave } from 'vue-router'
import { open } from '@tauri-apps/plugin-dialog'
import { usePlayerStore } from '@/stores/playerStore'
import { useLibraryStore } from '@/stores/libraryStore'
import { useLikeStore } from '@/stores/likeStore'
import { usePlaylistStore } from '@/stores/playlistStore'
import { useNoticeStore } from '@/stores/noticeStore'
import { listProviders } from '@/services/cloudProviders'
import { dialogExtensions } from '@/services/mediaExtensions'
import { getLogsDir } from '@/services/tauriCommands'
import { trackKey } from '@/utils/trackKey'
import { filterLibraryTracks, aggregateAlbums, aggregateArtists } from '@/utils/librarySearch'
import SongList from '@/components/library/SongList.vue'
import PlaylistStrip from '@/components/library/PlaylistStrip.vue'
import TrackContextMenu, { type TrackContextMenuTarget } from '@/components/shared/TrackContextMenu.vue'
import AlbumGrid from '@/components/library/AlbumGrid.vue'
import ArtistList from '@/components/library/ArtistList.vue'
import FolderManagePanel from '@/components/library/FolderManagePanel.vue'
import ActionConfirmDialog from '@/components/shared/ActionConfirmDialog.vue'
import type { Track } from '@/types/track'
import type { QueueSource } from '@/types/queue'
import { LIBRARY_PLAYLIST_ID, LIKED_PLAYLIST_ID } from '@/types/playlist'

const player = usePlayerStore()
const library = useLibraryStore()
const like = useLikeStore()
const playlist = usePlaylistStore()
const notice = useNoticeStore()

// 歌单横条是本地库唯一的一级导航，选中态就是 playlist.activeId（含喜欢/本地歌曲两个内置）。专辑/歌手不是并列 Tab，是选中歌单上的聚合维度视图：点具体条目落成过滤条件回歌曲列表
type LibraryView = 'songs' | 'albums' | 'artists'
const view = ref<LibraryView>('songs')

const likedSelected = computed(() => playlist.activeId === LIKED_PLAYLIST_ID)
const librarySelected = computed(() => playlist.activeId === LIBRARY_PLAYLIST_ID)

// 选中歌单的基础列表：本地歌曲=库序（整库的派生视图），喜欢=最近在顶，用户歌单=插顶序
const baseTracks = computed<Track[]>(() => {
  if (librarySelected.value) return library.tracks
  if (likedSelected.value) return library.likedQueueTracks
  return playlist.activeTracks
})
// 建队列表：专辑/歌手过滤是视图条件保留进建队，搜索剥掉（搜索只定位歌，不缩小播放范围）
const queueTracks = computed(() => filterLibraryTracks(baseTracks.value, '', library.viewFilter))
// 展示列表：搜索词叠加就地过滤，只管展示与动画
const visibleTracks = computed(() =>
  filterLibraryTracks(baseTracks.value, library.searchQuery, library.viewFilter),
)

// 专辑/歌手聚合按选中歌单内容算（计数也是），选中哪个歌单就是哪个歌单里的专辑/歌手。搜索词同样生效：不然搜索无命中时过滤栏写着"0 首"、网格却满屏专辑卡，两边自相矛盾
const dimensionTracks = computed(() => filterLibraryTracks(baseTracks.value, library.searchQuery, null))
const albums = computed(() => aggregateAlbums(dimensionTracks.value))
// 专辑卡封面：组内第一首解析得出封面的歌（coverFor 门面，用户自定义曲绘优先）
const albumCards = computed(() => albums.value.map(group => ({
  ...group,
  cover: player.firstCoverOf(group.tracks),
})))
const artists = computed(() => aggregateArtists(dimensionTracks.value))

// 换页方向跟随横条相对位置：切到右边的歌单页面向左走，切到左边的向右走
const pageDirection = ref<'left' | 'right'>('left')

function stripOrder(id: string): number {
  if (id === LIKED_PLAYLIST_ID) return 0
  if (id === LIBRARY_PLAYLIST_ID) return 1
  const index = playlist.playlists.findIndex(p => p.id === id)
  // 找不到（刚被删除的歌单）按最右算：删除回喜欢会得到向右滑，方向语义正确
  return index >= 0 ? 2 + index : 2 + playlist.playlists.length
}

// 切歌单＝换数据源：专辑/歌手过滤是上一个歌单上下文里的条件，跟着清掉并回到歌曲列表。搜索词不清：搜索在任何歌单里照常就地过滤（几千首的歌单没搜索没法用）
watch(() => playlist.activeId, (next, prev) => {
  pageDirection.value = stripOrder(next) >= stripOrder(prev) ? 'left' : 'right'
  library.clearViewFilter()
  view.value = 'songs'
})

// 导航上下文（选中歌单/过滤条件）任何变化都作废在途灰歌核对：旧双击不能绑到新上下文建队或弹框。代次比 JSON 快照彻底：切走再切回（ABA）快照相等仍会放行，而每次变化都推进代次，旧意图一律 stale
watch(() => [playlist.activeId, library.viewFilter] as const, () => {
  library.invalidatePlayIntent()
}, { deep: true })

function toggleView(target: 'albums' | 'artists') {
  view.value = view.value === target ? 'songs' : target
}

// 专辑/歌手视图点击条目：落成过滤条件回歌曲列表；清除靠过滤标签的 ×
function filterByAlbum(album: { name: string; artist: string }) {
  library.filterByAlbum(album.name, album.artist)
  view.value = 'songs'
}
function filterByArtist(name: string) {
  library.filterByArtist(name)
  view.value = 'songs'
}

const viewFilterLabel = computed(() => {
  const filter = library.viewFilter
  if (!filter) return ''
  return filter.type === 'album' ? `专辑：${filter.album}` : `歌手：${filter.artist}`
})

const songListMotionKey = computed(() => {
  const filter = library.viewFilter
  const filterKey = !filter
    ? ''
    : filter.type === 'artist'
      ? `:artist:${filter.artist}`
      : `:album:${filter.album}:${filter.artist}`
  return `${playlist.activeId}:${library.searchQuery}${filterKey}`
})
const showSongList = ref(false)

watch(
  () => [view.value, visibleTracks.value.length] as const,
  ([currentView, trackCount]) => {
    if (currentView !== 'songs') {
      showSongList.value = false
    } else if (trackCount > 0) {
      showSongList.value = true
    }
    // 变空时等最后一行 after-leave，再把列表交给空状态
  },
  { immediate: true },
)

function onSongRowsSettled() {
  if (visibleTracks.value.length === 0) showSongList.value = false
}

// ── 从插件导入喜欢 ──
// 只读一次，导进来就归本地管，之后本地怎么改都不会同步回去。导入只合并不删：本地取消过的歌会被再次导入带回来，用户按下导入表达的就是这个意思
const importing = ref(false)
const importable = computed(() =>
  listProviders().filter(p => p.loggedIn && p.capabilities.likeImport && p.getLikedTracks),
)

// 路由离开后 importLikes 的异步闭包不得再改全局选中（会改写下次进入本地库的落点）
let viewAlive = true

async function importLikes() {
  if (importing.value) return
  importing.value = true
  // 切选中到喜欢让结果立刻可见（引导页进来的默认选中是本地歌曲，成功通知不能配着一屏空列表），但只在首次到货的时点切一次，且用快照比对保护导航意图：多插件串行导入是秒级窗口，期间用户自己选了别的歌单，导入完成不能再把人拉回来
  const activeAtStart = playlist.activeId
  let switched = false
  try {
    let imported = 0
    let failed = 0
    let voided = 0
    let merged = 0
    // 整个循环包成一次导入会话：多插件是串行 await 的，逐个调用各自记边界的话，用户在前一个插件在途时的取消挡不住后一个插件（那次请求是这次取消之后才发出的）。取消意图该盖住的是"这一次导入"这个用户动作
    await like.withImportSession(async () => {
      for (const provider of importable.value) {
        const result = await like.importFrom(provider)
        if (result.status === 'merged') {
          imported += result.count
          merged += 1
        } else if (result.status === 'voided') voided += 1
        else failed += 1
        // 判据是"喜欢里有东西可看"而不是"这次新增了几首"：导入只合并不删，第二次导入常常一首没新增，但列表本来就不空，切过去照样是有内容的
        if (!switched && result.status === 'merged' && like.likedCount > 0
          && viewAlive && playlist.activeId === activeAtStart) {
          playlist.activeId = LIKED_PLAYLIST_ID
          switched = true
        }
      }
    })
    // 落盘确认后才报成功，口径与批量收藏一致：说了"已导入 N 首"就得真的存下来了，只靠防抖 watcher 的话退出卡在那 600ms 里这批就没了
    const saved = merged > 0 ? await like.flush() : true
    // 异常与成功各报各的，不合并：一个插件被停用而另一个正常返回时，只报后者等于把"那份列表压根没读到"这件事咽掉，用户还以为全导完了
    if (failed > 0) notice.push(`${failed} 个插件的喜欢列表读取失败`, { type: 'error' })
    // 不写死"插件已停用"：作废的成因不止一种（停用、卸载、期间登出、会话失效），本体分辨不出是哪一种，说死了会在登出失败这类场景里与事实矛盾
    if (voided > 0) notice.push(`${voided} 个插件的喜欢列表读取中断`, { type: 'error' })
    if (!saved) {
      notice.push('喜欢数据保存失败，本次导入未能存下', { type: 'error' })
    } else if (merged > 0) {
      // 措辞与批量收藏对齐（batchCollections 那套），两处报的都是真正新增的条数
      notice.push(imported > 0 ? `已导入 ${imported} 首` : '喜欢中均已存在，未新增')
    }
  } finally {
    importing.value = false
  }
}

// 文件夹管理面板：扫描目录与黑名单的统一管理入口
const folderPanelOpen = ref(false)

// 文件夹管理面板是中央面板形态（CenterPanel 壳），遮罩点击关闭由壳自带，不需要视图级外部关闭监听

onMounted(() => {
  // 启动时歌单/喜欢数据被备份重置的告知：本地库是收藏数据的 UI 门面，进到这里=用户触发读取。只弹一次，消费即清
  if (playlist.recoveryNotice) {
    notice.push(playlist.recoveryNotice, { type: 'error' })
    playlist.recoveryNotice = null
  }
  if (like.recoveryNotice) {
    notice.push(like.recoveryNotice, { type: 'error' })
    like.recoveryNotice = null
  }
})
onBeforeUnmount(() => {
  viewAlive = false
  // 路由离开同样作废在途灰歌核对：本组件闭包不能在卸载后建队播放，失败分支的确认框也不能写进已卸载的实例让用户的双击静默消失
  library.invalidatePlayIntent()
})

// 导航一发起就作废，不等卸载：beforeRouteLeave 在异步路由组件解析之前触发，堵住"导航已发起、目标页面代码还在加载、本组件未卸载"的窗口：核对结果在这个窗口返回仍会建队或弹一闪而过的确认框。导航被后续守卫取消时用户留在本页，双击意图已作废只需再点一次，作废是幂等安全方向
onBeforeRouteLeave(() => {
  library.invalidatePlayIntent()
})

// 库读取失败状态的反馈出口：打开日志目录（debug.log 所在）
async function openLogsDir() {
  const { openPath } = await import('@tauri-apps/plugin-opener')
  await openPath(await getLogsDir())
}

// 文件夹添加/移出的唯一入口是文件夹管理面板，本视图不直接选目录

async function addFiles() {
  const extensions = await dialogExtensions('audio')
  if (!extensions) return
  const selected = await open({
    multiple: true,
    title: '选择音乐',
    filters: [{
      name: '音乐',
      extensions,
    }],
  })
  if (!selected || selected.length === 0) return
  await library.addFiles(selected as string[])
}

// 不可用（标灰）曲目的播放拦截：先现场核对，文件修好/盘插回来了就直接播并恢复彩色，确认还是不行才弹框问怎么处理（保留是安全默认，删除只由这里的用户选择触发）
const unavailablePrompt = ref<{ track: Track; reason: 'missing' | 'broken' | 'unknown' } | null>(null)
const unavailableReasonText = computed(() => {
  const reason = unavailablePrompt.value?.reason
  if (reason === 'missing') return '未找到文件'
  if (reason === 'broken') return '文件已损坏或格式不受支持'
  return '文件暂时无法读取，可能被其他程序占用'
})

// 建队上下文由选中歌单决定，三种来源共用同一份建队列表构造（与 playerStore.localSourceTracks 的重算表达式保持一致，来源指纹才对得上）
function queueContext(): { list: Track[]; source: QueueSource } {
  const filter = library.viewFilter ? { ...library.viewFilter } : null
  if (likedSelected.value) {
    return { list: queueTracks.value, source: { kind: 'local-liked', filter } }
  }
  if (librarySelected.value) {
    return { list: queueTracks.value, source: { kind: 'local-library', filter } }
  }
  return { list: queueTracks.value, source: { kind: 'local-playlist', id: playlist.activeId, filter } }
}

// 裁决逻辑（灰歌核对/乱序作废/重定位）在 libraryStore.resolvePlayIntent，这里只接线执行。建队不用 visibleTracks：搜索只帮用户定位歌，播放范围是视图条件下的完整列表。下标不用裁决返回值（那是全量列表的下标），按 trackKey 在建队列表里重定位。核对期间切歌单/换过滤的作废由上面的导航 watch 推进播放意图代次完成，resolvePlayIntent 内部比对代次后按 stale 返回，这里不需要独立守卫
const trackMenuTarget = ref<TrackContextMenuTarget | null>(null)
const trackMenuKey = computed(() => trackMenuTarget.value ? trackKey(trackMenuTarget.value.track) : null)

function openTrackMenu(payload: { track: Track; index: number; event: MouseEvent; remove: () => void; unavailableLocal: boolean }) {
  trackMenuTarget.value = {
    track: payload.track,
    x: payload.event.clientX,
    y: payload.event.clientY,
    play: () => playTrack(payload.track, payload.index),
    remove: payload.remove,
    unavailableLocal: payload.unavailableLocal,
  }
}

async function playTrack(track: Track, index: number) {
  const decision = await library.resolvePlayIntent(track, index)
  if (decision.action === 'play') {
    const context = queueContext()
    const queueIndex = context.list.findIndex(t => trackKey(t) === trackKey(track))
    if (queueIndex >= 0) player.setQueue(context.list, queueIndex, context.source)
  } else if (decision.action === 'prompt') {
    unavailablePrompt.value = { track, reason: decision.reason }
  }
}

// "播放全部"：从第一首起建队，来源关联当前选中歌单（含视图过滤条件）
function playAll() {
  const context = queueContext()
  if (context.list.length === 0) return
  // 点的是整个列表不是某一首，与双击某行来源不同：单列出来，将来要给它单独定失败通知策略才有地方下手
  void player.setQueue(context.list, 0, context.source, 'library-play-all')
}

function removePromptTrack() {
  const target = unavailablePrompt.value?.track
  if (target) {
    // 与歌曲行"从列表移除"同一条提醒规则：波及歌单时在动作发生时告知
    const affected = playlist.countContaining(trackKey(target)) + (like.isLiked(target) ? 1 : 0)
    library.removeTrack(target.id)
    if (affected > 0) {
      notice.push(`已从音乐库移除，它也会从 ${affected} 个歌单中消失（重新添加同一文件可恢复）`)
    }
  }
  unavailablePrompt.value = null
}

function removeAllUnavailableTracks() {
  library.removeAllUnavailable()
  unavailablePrompt.value = null
}
</script>

<template>
  <div class="local-library">
    <!-- 库文件读取失败：明确的错误状态替代音乐列表（不静默展示空库），引导打开日志目录拿 debug.log 反馈 -->
    <div class="empty-state" v-if="library.loadFailed">
      <p class="title">无法读取音乐库文件</p>
      <p class="hint">音乐库数据文件读取失败（可能被占用或权限异常），本次启动无法展示音乐库。可打开日志目录查看详情并反馈</p>
      <div class="empty-actions">
        <button class="add-btn-large" @click="openLogsDir">打开日志目录</button>
      </div>
    </div>

    <!-- 横条常驻：不存在"全空引导页"形态，库全空时也是 [新建|喜欢|本地歌曲] 加空态引导（入库引导在本地歌曲空态里）。独立引导页会遮住保存失败横幅、锁死插件导入入口，不能用这种形态 -->
    <template v-else>
      <!-- 歌单横条：唯一一级导航（喜欢 / 本地歌曲 / 用户歌单 / 新建） -->
      <PlaylistStrip />

      <!-- 过滤标签行：点击过滤与搜索词各占一个标签，× 单独清除；两者叠加时都显示 -->
      <div class="filter-bar" v-if="library.searchQuery || library.viewFilter">
        <button class="filter-chip" v-if="library.viewFilter" @click="library.clearViewFilter()">
          {{ viewFilterLabel }}<span class="chip-x">×</span>
        </button>
        <button class="filter-chip" v-if="library.searchQuery" @click="library.clearSearch()">
          搜索：{{ library.searchQuery }}<span class="chip-x">×</span>
        </button>
        <span class="filter-count">{{ visibleTracks.length }} 首</span>
      </div>

      <!-- 收藏数据落盘失败的常驻提示（含启动读取失败的只读会话）：歌单与喜欢都是用户创作数据，存不下必须看得见，err 日志在各 store 的失败分支配对写入。喜欢的失败不能只靠点按瞬间的红震（防抖写完成前读不到失败态），这里是它的常驻通道。启动读取失败也走这条（loadFailed 必伴随 saveFailed），文案要兜住"列表怎么空了"的疑问 -->
      <div class="playlist-save-error" v-if="playlist.saveFailed || like.saveFailed">
        <span>{{
          playlist.loadFailed || like.loadFailed
            ? '收藏数据读取失败，歌单/喜欢可能显示不全，本次修改不会保存'
            : '收藏数据保存失败，最近的歌单/喜欢修改可能不会保留'
        }}</span>
        <!-- 排查依据在 err 日志里，UI 提醒必须配对给出反馈入口 -->
        <button class="error-logs-btn" @click="openLogsDir">打开日志目录</button>
      </div>

      <div class="library-content">
        <!-- 切歌单是换页不是就地换数据：维度行与内容区整体以 activeId 为 key 走 out-in 过渡，方向跟随横条相对位置（同页内的视图/搜索/过滤切换不换页） -->
        <Transition :name="`page-slide-${pageDirection}`" mode="out-in">
        <div class="song-page" :key="playlist.activeId">
          <!-- 维度行：专辑/歌手聚合入口（对选中歌单算）+ 库操作按钮 -->
          <div class="dimension-bar">
            <div class="dims">
              <button :class="{ active: view === 'albums' }" @click="toggleView('albums')">
                专辑 ({{ albums.length }})
              </button>
              <button :class="{ active: view === 'artists' }" @click="toggleView('artists')">
                歌手 ({{ artists.length }})
              </button>
            </div>
            <div class="actions">
              <!-- 只在选中内置喜欢歌单时出现，且要有已登录、声明了导入能力的插件才给点 -->
              <button
                class="add-btn"
                v-if="likedSelected && importable.length > 0"
                :disabled="importing"
                @click="importLikes"
              >
                {{ importing ? '导入中...' : '从插件导入' }}
              </button>
              <!-- 库操作只属于本地歌曲页：喜欢和用户歌单不是入库入口 -->
              <template v-if="librarySelected">
                <button class="add-btn" @click="addFiles" :disabled="library.scanning">
                  + 添加文件
                </button>
                <!-- 文件夹的添加/移出与黑名单统一收口进管理面板，图标复刻原版"本地管理"文件夹图标 -->
                <button class="add-btn folder-manage-trigger" @click="folderPanelOpen = !folderPanelOpen" :disabled="library.scanning">
                  <svg class="btn-folder-icon" viewBox="0 0 1024 1024"><path d="M418.133333 298.666667l-42.666666-42.666667H213.333333v512h640V298.666667H418.133333zM896 298.666667v512H170.666667V213.333333h226.133333l42.666667 42.666667H896v42.666667z m-298.666667 341.333333h170.666667v42.666667h-170.666667v-42.666667z" fill="currentColor"></path></svg>
                  {{ library.scanning ? '扫描中...' : '文件夹管理' }}
                </button>
              </template>
            </div>
            <FolderManagePanel :open="folderPanelOpen" @close="folderPanelOpen = false" @addFiles="addFiles" />
          </div>

          <template v-if="view === 'songs'">
          <!-- 数量行是歌单资产的全量，不随搜索/过滤变（过滤后的数量在 filter-bar 里）；播放全部按视图条件建队（专辑/歌手过滤保留，搜索剥掉） -->
          <div class="playlist-meta">
            <span class="meta-count">{{ baseTracks.length }} 首</span>
            <button
              class="meta-play"
              :disabled="queueTracks.length === 0"
              @click="playAll"
            >
              <!-- 描边空心三角，与播放键同一视觉语言 -->
              <svg class="play-icon" viewBox="0 0 12 12"><path d="M3.5 2.2 L10 6 L3.5 9.8 Z" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>
              播放全部
            </button>
          </div>
          <SongList
            v-if="showSongList"
            :tracks="visibleTracks"
            :motionKey="songListMotionKey"
            :removeContext="likedSelected ? { mode: 'like' } : librarySelected ? { mode: 'library' } : { mode: 'playlist', playlistId: playlist.activeId }"
            :currentTrackKey="player.currentTrack ? trackKey(player.currentTrack) : undefined"
            :contextKey="trackMenuKey"
            @play="playTrack"
            @contextTrack="openTrackMenu"
            @rowsSettled="onSongRowsSettled"
          />
          <div class="no-match" v-else-if="(library.searchQuery || library.viewFilter) && baseTracks.length > 0">无匹配结果</div>
          <div class="no-match" v-else-if="likedSelected">还没有喜欢的歌曲</div>
          <!-- 本地歌曲空态承担入库引导：横条常驻后这里就是新用户看到的第一屏 -->
          <div class="empty-guide" v-else-if="librarySelected">
            <p class="guide-text">还没有本地歌曲，添加文件或文件夹以开始</p>
            <div class="empty-actions">
              <button class="add-btn-large" @click="addFiles">选择音乐</button>
              <!-- 文件夹的添加/移出唯一入口是管理面板，这里只负责打开面板 -->
              <button class="add-btn-large folder-manage-trigger" @click="folderPanelOpen = true" :disabled="library.scanning">
                {{ library.scanning ? '扫描中...' : '文件夹管理' }}
              </button>
            </div>
            <p class="folders-hint" v-if="library.scanFolders.length > 0">
              已添加 {{ library.scanFolders.length }} 个扫描目录，可在"文件夹管理"中查看与调整
            </p>
          </div>
          <div class="no-match" v-else>此歌单为空</div>
          </template>

          <template v-else-if="view === 'albums'">
            <AlbumGrid v-if="albums.length > 0" :albums="albumCards" @select="filterByAlbum" />
            <div class="no-match" v-else-if="library.searchQuery && baseTracks.length > 0">无匹配结果</div>
            <div class="no-match" v-else>暂无专辑</div>
          </template>

          <template v-else>
            <ArtistList v-if="artists.length > 0" :artists="artists" @select="filterByArtist" />
            <div class="no-match" v-else-if="library.searchQuery && baseTracks.length > 0">无匹配结果</div>
            <div class="no-match" v-else>暂无歌手</div>
          </template>
        </div>
        </Transition>
      </div>
    </template>

    <TrackContextMenu :target="trackMenuTarget" @close="trackMenuTarget = null" />

    <ActionConfirmDialog
      :open="unavailablePrompt !== null"
      title="无法播放"
      code="QRY / TRACK"
      :message="`${unavailablePrompt?.track.title ?? ''}：${unavailableReasonText}`"
      :note="unavailablePrompt?.track.filePath ?? ''"
      confirmLabel="仅移除此条"
      extraLabel="移除所有不可用歌曲"
      cancelLabel="保留"
      @confirm="removePromptTrack"
      @extra="removeAllUnavailableTracks"
      @cancel="unavailablePrompt = null"
    />
  </div>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

.local-library {
  width: 80%;
  height: 100%;
  margin: 0 auto;
  display: flex;
  flex-direction: column;

  // 维度行：左侧专辑/歌手聚合入口，右侧库操作按钮
  .dimension-bar {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 4px 20px 8px;
    flex-shrink: 0;

    .dims {
      display: flex;
      gap: 4px;

      button {
        font: 13px $font-cn-bold;
        padding: 6px 14px;
        opacity: 0.4;
        transition: 0.2s;

        &:hover { opacity: 0.7; }
        &.active { opacity: 1; }
      }
    }

    .actions {
      display: flex;
      gap: 8px;
    }

    .add-btn {
      font: 12px $font-cn-bold;
      width: 110px;
      padding: 6px 0;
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
      &:disabled { opacity: 0.4; cursor: default; }
    }

    .folder-manage-trigger {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 5px;

      .btn-folder-icon {
        width: 14px;
        height: 14px;
      }
    }
  }

  .playlist-save-error {
    margin: 0 24px 8px;
    padding: 5px 7px;
    display: flex;
    align-items: center;
    gap: 10px;
    color: #c42b1c;
    border-left: 2px solid #c42b1c;
    background: rgba(196, 43, 28, 0.06);
    font: 11px $font-cn-bold;
    flex-shrink: 0;

    .error-logs-btn {
      flex-shrink: 0;
      padding: 2px 8px;
      border: 1px solid #c42b1c;
      background: transparent;
      color: #c42b1c;
      font: 11px $font-cn-bold;
      cursor: pointer;
      transition: all 0.3s cubic-bezier(0.3, 0, 0.12, 1);

      &:hover {
        background: #c42b1c;
        color: white;
      }
    }
  }

  .filter-bar {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 0 24px 8px;
    flex-shrink: 0;

    .filter-chip {
      font: 12px $font-cn-bold;
      padding: 3px 10px;
      background: transparent;
      border: 1px solid rgba(0, 0, 0, 0.3);
      color: black;
      transition: all 0.3s cubic-bezier(0.3, 0, 0.12, 1);

      .chip-x {
        margin-left: 6px;
        opacity: 0.5;
      }

      &:hover {
        background: black;
        border-color: black;
        color: white;

        .chip-x { opacity: 1; }
      }
    }

    .filter-count {
      font: 12px $font-en-title;
      opacity: 0.4;
    }
  }

  .no-match {
    padding: 40px 24px;
    text-align: center;
    font: 13px $font-cn-bold;
    opacity: 0.35;
  }

  // 数量行：曲数 + 播放全部
  .playlist-meta {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 2px 20px 8px;

    .meta-count {
      font: 12px $font-cn-bold;
      opacity: 0.45;
    }

    .meta-play {
      margin-left: auto;
      display: flex;
      align-items: center;
      gap: 4px;
      font: 11px $font-cn-bold;
      padding: 3px 10px;

      .play-icon {
        width: 10px;
        height: 10px;
        display: block;
      }
      background: transparent;
      border: 1px solid rgba(0, 0, 0, 0.25);
      color: black;
      cursor: pointer;
      transition: all 0.3s cubic-bezier(0.3, 0, 0.12, 1);

      &:hover:not(:disabled) { background: black; border-color: black; color: white; }
      &:disabled { opacity: 0.35; cursor: default; }
    }
  }

  .library-content {
    flex: 1;
    overflow: hidden;
    display: flex;
    flex-direction: column;
  }

  // 歌曲区换页容器：承载 library-content 里的歌曲区布局
  .song-page {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }

  // 切歌单的换页过渡：轻位移 + 淡入淡出，退场快进场缓（先快后慢曲线）。left=切到横条右边的歌单（内容向左走），right=切到左边（内容向右走）
  .page-slide-left-enter-active,
  .page-slide-right-enter-active {
    transition: opacity 0.28s, transform 0.32s cubic-bezier(0.3, 0, 0.12, 1);
  }
  .page-slide-left-leave-active,
  .page-slide-right-leave-active {
    transition: opacity 0.14s, transform 0.16s cubic-bezier(0.3, 0, 0.12, 1);
  }
  .page-slide-left-enter-from {
    opacity: 0;
    transform: translateX(26px);
  }
  .page-slide-left-leave-to {
    opacity: 0;
    transform: translateX(-18px);
  }
  .page-slide-right-enter-from {
    opacity: 0;
    transform: translateX(-26px);
  }
  .page-slide-right-leave-to {
    opacity: 0;
    transform: translateX(18px);
  }

  .empty-state {
    flex: 1;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    position: relative; // 空库态下文件夹管理面板的定位上下文

    .title {
      font: 24px $font-cn-heavy;
      margin-bottom: 8px;
    }

    .hint {
      font: 14px $font-cn-bold;
      opacity: 0.4;
      margin-bottom: 24px;
    }

  }

  // 本地歌曲空态的入库引导块：横条常驻后新用户第一屏落在这里，按钮与提示样式和读取失败页（.empty-state）共用下方的平级类
  .empty-guide {
    padding: 48px 24px;
    display: flex;
    flex-direction: column;
    align-items: center;

    .guide-text {
      font: 13px $font-cn-bold;
      opacity: 0.35;
      margin-bottom: 20px;
    }
  }

  .empty-actions {
    display: flex;
    gap: 12px;
  }

  .add-btn-large {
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

    &:disabled { opacity: 0.4; cursor: default; }
  }

  .folders-hint {
    margin-top: 24px;
    font: 12px $font-cn-bold;
    opacity: 0.35;
  }
}
</style>
