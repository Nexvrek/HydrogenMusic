<script setup lang="ts">
import { ref, watch, computed, nextTick, onMounted, onBeforeUnmount } from 'vue'
import { storeToRefs } from 'pinia'
import { open } from '@tauri-apps/plugin-dialog'
import { convertFileSrc } from '@tauri-apps/api/core'
import { usePlayerStore } from '@/stores/playerStore'
import { useOfflineMvStore } from '@/stores/offlineMvStore'
import { useOnlineMvStore } from '@/stores/onlineMvStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useDownloadStore } from '@/stores/downloadStore'
import { useLikeStore } from '@/stores/likeStore'
import { usePlaylistStore } from '@/stores/playlistStore'
import { useLyricStore } from '@/stores/lyricStore'
import { getCoverArt } from '@/services/tauriCommands'
import { dialogExtensions } from '@/services/mediaExtensions'
import { isInAnyCollection, toggleLikeMembership } from '@/services/collections'
import {
  deleteManagedLyricForTrack,
  getManagedLyricStatus,
} from '@/services/lyricService'
import { getProvider, selectedQuality, setSelectedQuality } from '@/services/cloudProviders'
import { DEBUG, errorFileLog } from '@/utils/debug'
import { trackKey, sameTrack } from '@/utils/trackKey'
import type { Track } from '@/types/track'
import LyricDisplay from '@/components/player/LyricDisplay.vue'
import OfflineMvPlayer from '@/components/offlineMv/OfflineMvPlayer.vue'
import PlayerControls from '@/components/player/PlayerControls.vue'
import ProgressBar from '@/components/player/ProgressBar.vue'
import VolumeSlider from '@/components/player/VolumeSlider.vue'
import PlayModeIcon from '@/components/player/PlayModeIcon.vue'
import AnimatedContextPanel from '@/components/player/AnimatedContextPanel.vue'
import LyricOptionsPanel from '@/components/player/LyricOptionsPanel.vue'
import LikeCollectionPanel from '@/components/player/LikeCollectionPanel.vue'
import ManagedLyricPanel from '@/components/player/ManagedLyricPanel.vue'
import CornerBrackets from '@/components/shared/CornerBrackets.vue'
import OfflineMvEditorPanel from '@/components/offlineMv/OfflineMvEditorPanel.vue'
import MvSourcePanel from '@/components/offlineMv/MvSourcePanel.vue'
import { importOfflineMvVideo } from '@/services/offlineMvImport'
import { importOfflineMvFromUrl } from '@/services/externalVideo'
import type { VideoCandidate } from '@/services/tauriCommands'
import { useBpmDetector } from '@/composables/useBpmDetector'
import { useCoverCrossfade } from '@/composables/useCoverCrossfade'
import CoverBlurBackdrop from '@/components/shared/CoverBlurBackdrop.vue'
import AppBackground from '@/components/layout/AppBackground.vue'
import { useAppBackgroundSpec } from '@/services/appBackgroundSpec'
import { getArtists, getAlbumInfo } from '@/utils/trackInfo'
import { navigateToArtist, navigateToAlbum } from '@/utils/navigation'
import { shouldCollapsePlayerFrame } from '@/utils/playerLayout'
import type { ManagedLyricBundle } from '@/types/lyrics'

const player = usePlayerStore()
const offlineMv = useOfflineMvStore()
const onlineMv = useOnlineMvStore()
const settings = useSettingsStore()
const downloads = useDownloadStore()
const like = useLikeStore()
const playlistStore = usePlaylistStore()
const lyric = useLyricStore()
const backgroundSpec = useAppBackgroundSpec()
const bpmDetector = useBpmDetector()
const {
  lyricData,
  showOriginal,
  showTranslation,
  showRomanization,
  lyricsVisible,
  networkSaveBusy,
  networkSaveError,
  isCurrentBlacklisted,
  networkLyricAvailable,
  networkLyricDescription,
  displayLines,
  lyricOffset,
  savedLyricOffset,
  loadFailed: lyricLoadFailed,
} = storeToRefs(lyric)
const { reloadCurrentLyric } = lyric

// 进度条保留高刷新率；歌词沿用原版 200ms 采样，避免每帧更新整份歌词 DOM。
const lyricProgress = ref(player.audio.progress)
let lastLyricProgressSampleAt = performance.now()

function syncLyricProgress(progress: number, force = false) {
  const now = performance.now()
  const jumped = Math.abs(progress - lyricProgress.value) >= 0.5
  if (!force && !jumped && now - lastLyricProgressSampleAt < 200) return
  lyricProgress.value = progress
  lastLyricProgressSampleAt = now
}

watch(() => player.audio.progress, progress => syncLyricProgress(progress), { flush: 'sync' })
watch([() => player.audio.playing, () => player.seekVersion], () => {
  syncLyricProgress(player.audio.progress, true)
}, { flush: 'sync' })

// 模糊背景与曲绘框共用一份叠层状态：显示的是同一张图，换图时序也该一致，顺带只预载一次。切歌期间的模糊表达由 settled 驱动（见 cover-art 样式）
const {
  layers: coverLayers,
  hasContent: coverHasContent,
  settled: coverSettled,
} = useCoverCrossfade(() => player.currentCover)

// 大播放器跟随主窗口背景：开着「跟随」且主窗口背景非默认档时铺那一套、曲绘模糊让位；否则大播放器独立，由「背景封面模糊」决定曲绘模糊还是自己的渐变。两层不同时出现
const followsMainBackground = computed(() =>
  settings.playerFollowsBackground && backgroundSpec.value.mode !== 'default')
const backdropVisible = computed(() =>
  settings.coverBlur && !followsMainBackground.value
    && !offlineMv.segmentActive && coverHasContent.value,
)


// 当前曲目所属云平台的 provider（本地曲目/未知平台为 null）
const currentProvider = computed(() => {
  const t = player.currentTrack
  return t && t.source !== 'local' ? getProvider(t.source) : null
})

// ── 喜欢（收藏模型）──
// 三态只表达本地收藏归属：liked=在内置喜欢中，collection-only=只在用户歌单中，none=不在任何收藏集合。左键按"在不在喜欢里"分流（见 toggleLikeMembership），collection-only 因此是个能继续前进的中间态；右键编辑具体集合。
type CollectionVisualState = 'none' | 'liked' | 'collection-only'
const currentCollectionState = computed<CollectionVisualState>(() => {
  const track = player.currentTrack
  if (!track) return 'none'
  if (like.isLiked(track)) return 'liked'
  return isInAnyCollection(track) ? 'collection-only' : 'none'
})
const isCurrentCollected = computed(() => currentCollectionState.value !== 'none')

function toggleCurrentLike() {
  const track = player.currentTrack
  if (!track) return
  toggleLikeMembership(track)
  // 落盘失败时提示一次：收藏是用户数据，存不下必须让用户知道
  if (like.saveFailed || playlistStore.saveFailed) triggerShake('like', '收藏状态未能保存')
}

function openLikePanel(e: MouseEvent) {
  e.preventDefault()
  if (!player.currentTrack) return
  toggleContextPanel('like', e)
}

function onCollectionApplied() {
  if (like.saveFailed || playlistStore.saveFailed) triggerShake('like', '收藏状态未能保存')
}

// ── 音质 ──
// 按曲目所属插件记音质，档位名与数量全由插件声明，这里照着列、显示时只做大写。选定后从下一次取流开始生效，不重载正在播的这首（界面上实际档位看 songQualityLabel）
const qualityOptions = computed(() => currentProvider.value?.qualities ?? [])
const currentQuality = computed(() => {
  const provider = currentProvider.value
  return provider ? selectedQuality(provider) : null
})

async function applyQuality(quality: string) {
  const provider = currentProvider.value
  if (!provider) return
  try {
    await setSelectedQuality(provider, quality)
  } catch (error) {
    void errorFileLog('player', 'quality-save-failed', {
      plugin: provider.platformId,
      quality,
      error: String(error instanceof Error ? error.message : error),
    })
    triggerShake('quality', '音质设置未能保存')
  }
}

function cycleQuality() {
  const options = qualityOptions.value
  const current = currentQuality.value
  if (current === null) return
  if (options.length < 2) {
    triggerShake('quality', '只有这一档音质')
    return
  }
  void applyQuality(options[(options.indexOf(current) + 1) % options.length])
}

function openQualityPanel(e: MouseEvent) {
  e.preventDefault()
  if (!currentProvider.value) return
  toggleContextPanel('quality', e)
}

function pickQuality(quality: string) {
  closeAllContextPanels()
  void applyQuality(quality)
}

// ── 下载 ──
const currentDownload = computed(() => downloads.taskFor(player.currentTrack))
const downloadBusy = computed(() => {
  const status = currentDownload.value?.status
  return status === 'queued' || status === 'resolving' || status === 'running'
    || status === 'paused' || status === 'canceling'
})
const downloadCompleted = computed(() => currentDownload.value?.status === 'completed')
type ContextPanel = 'offlineMv' | 'lyric' | 'download' | 'like' | 'quality'
const activeContextPanel = ref<ContextPanel | null>(null)

async function downloadCurrentSong() {
  const t = player.currentTrack
  if (!t || t.source === 'local') {
    triggerShake('download', '本地歌曲无需下载')
    return
  }
  // 云端但来源当前不可用（插件被停用或卸载）：同样震动提示
  const p = currentProvider.value
  if (!p) {
    triggerShake('download', '该来源当前不可用')
    return
  }
  if (downloadBusy.value) {
    triggerShake('download', '歌曲已在下载队列中')
    return
  }
  if (downloadCompleted.value) {
    triggerShake('download', '歌曲已下载，右键可删除本地文件')
    return
  }
  const result = await downloads.enqueue(t)
  if (result === 'unsupported') {
    triggerShake('download', '该平台不支持下载')
  }
}

function openDownloadPanel(e: MouseEvent) {
  e.preventDefault()
  if (!downloadCompleted.value) {
    triggerShake('download', '歌曲尚未下载完成')
    return
  }
  toggleContextPanel('download', e)
}

async function deleteCurrentDownload() {
  const task = currentDownload.value
  if (!task) return
  closeAllContextPanels()
  if (!await downloads.deleteCompletedTask(task.taskId)) {
    triggerShake('download', '本地文件删除失败')
  }
}

// 播放器展开动画
const panelOpen = ref(false)
const playerFrameCollapsed = ref(shouldCollapsePlayerFrame(
  document.body.clientWidth,
  document.body.clientHeight,
))
let panelTimer: ReturnType<typeof setTimeout> | null = null

function updatePlayerFrameCollapse() {
  playerFrameCollapsed.value = shouldCollapsePlayerFrame(
    document.body.clientWidth,
    document.body.clientHeight,
  )
}

function triggerPanelAnimation() {
  panelOpen.value = false
  nextTick(() => {
    panelOpen.value = true
    if (panelTimer) clearTimeout(panelTimer)
    panelTimer = setTimeout(() => { panelOpen.value = false }, 1100)
  })
}

// 从 widget 切到大面板时触发；收起方向歌词管理面板跟着走退场关闭（Esc/返回收起大播放器时管理面板不能敞着留到下次展开）
watch(() => player.widgetState, (isWidget) => {
  if (!isWidget) triggerPanelAnimation()
  else if (lyricPanelOpen.value) lyricPanelOpen.value = false
  if (isWidget) mvSourcePanelOpen.value = false
})

// MV 全屏恢复面板时也触发
watch(() => offlineMv.playerPanelVisible, (show) => {
  if (show && offlineMv.segmentActive) triggerPanelAnimation()
})

// 有效 BPM：元数据优先，否则用实时检测结果
const effectiveBpm = computed(() => player.currentTrack?.bpm ?? bpmDetector.detectedBpm.value ?? undefined)

const songQualityLabel = computed(() => {
  const t = player.currentTrack
  if (!t) return ''
  if (t.source === 'local') {
    const parts: string[] = []
    if (t.sampleRate) parts.push((t.sampleRate / 1000) + 'KHz')
    if (t.bitDepth) parts.push(t.bitDepth + 'Bits')
    if (t.bitrate) parts.push(Math.round(t.bitrate) + 'Kbps')
    return parts.join('/') || ''
  }
  // 非本地即云端，段序与本地一致：采样率/码率/档位。平台标识由插件 manifest 决定，不枚举具体平台字面量。
  //
  // 档位显示的是实际拿到的那个而不是设置里要的那个：账号权限不够时平台会静默降级（要 exhigh 给 standard），显示请求值等于界面在说一件没发生的事。采样率同理跟着实际档位查，不然会报出这首歌在更高档位下才有的采样率。插件给不出 level 时退回这个插件当前选定的档位，保持老插件的原有表现
  const provider = currentProvider.value
  const level = player.cloudLevel || (provider ? selectedQuality(provider) : '')
  const parts: string[] = []
  const sr = t.qualitySr?.[level]
  if (sr) parts.push((sr / 1000) + 'KHz')
  if (player.cloudBitrate) parts.push(Math.round(player.cloudBitrate / 1000) + 'Kbps')
  parts.push(level?.toUpperCase() || '')
  return parts.filter(Boolean).join('/')
})

const toolbarOpen = ref(false)
const managedBundle = ref<ManagedLyricBundle | null>(null)
const managedStatusError = ref('')
const managedDeleteBusy = ref(false)
const lyricPanelOpen = ref(false)
const mvSourcePanelOpen = ref(false)
const mvSourceError = ref('')

let managedStatusGen = 0

async function refreshManagedStatus(track: Track) {
  const gen = ++managedStatusGen
  managedStatusError.value = ''
  networkSaveError.value = ''
  try {
    const bundle = await getManagedLyricStatus(track)
    if (gen !== managedStatusGen || !sameTrack(player.currentTrack, track)) return
    managedBundle.value = bundle
  } catch (error) {
    if (gen !== managedStatusGen || !sameTrack(player.currentTrack, track)) return
    managedStatusError.value = error instanceof Error ? error.message : String(error)
  }
}

function openLyricPanel(e: MouseEvent) {
  e.preventDefault()
  const track = player.currentTrack
  if (!track) return
  toggleContextPanel('lyric', e)
  if (activeContextPanel.value === 'lyric') void refreshManagedStatus(track)
}

function openManagedLyricPanel() {
  closeAllContextPanels()
  managedStatusError.value = ''
  networkSaveError.value = ''
  lyricPanelOpen.value = true
}

// 与歌词管理面板同形：先关右键小面板再开中央面板，两者不能同时在场
function openMvSourcePanel() {
  closeAllContextPanels()
  mvSourceError.value = ''
  mvSourcePanelOpen.value = true
}

// 面板只负责产出一个来源，导入仍然收口在 services/offlineMvImport
function onMvUseLocalFile(path: string) {
  const track = player.currentTrack
  if (!track) return
  mvSourcePanelOpen.value = false
  void importOfflineMvVideo({ id: track.id, source: track.source, title: track.title }, path)
}

function onMvUseCandidate(candidate: VideoCandidate) {
  const track = player.currentTrack
  if (!track) return
  if (candidate.kind === 'hls') {
    mvSourceError.value = '分片流要先合成单个文件，这一步还没接通'
    return
  }
  mvSourcePanelOpen.value = false
  void importOfflineMvFromUrl(
    { id: track.id, source: track.source, title: track.title },
    candidate,
  )
}

function onManagedLyricsChanged(bundle: ManagedLyricBundle) {
  managedBundle.value = bundle
  managedStatusError.value = ''
  networkSaveError.value = ''
  reloadCurrentLyric()
}

async function deleteAllManagedLyrics() {
  const track = player.currentTrack
  if (!track || managedDeleteBusy.value) return
  managedDeleteBusy.value = true
  managedStatusError.value = ''
  networkSaveError.value = ''
  let changed = false
  try {
    let bundle = managedBundle.value
    for (const kind of ['romanization', 'translation', 'original'] as const) {
      if (!bundle?.[kind].exists) continue
      bundle = await deleteManagedLyricForTrack(track, kind)
      if (sameTrack(player.currentTrack, track)) managedBundle.value = bundle
      changed = true
    }
    if (sameTrack(player.currentTrack, track)) reloadCurrentLyric()
  } catch (error) {
    if (sameTrack(player.currentTrack, track)) {
      managedStatusError.value = error instanceof Error ? error.message : String(error)
      if (changed) reloadCurrentLyric()
    }
  } finally {
    managedDeleteBusy.value = false
  }
}

// ── 右键菜单统一管理：任一时刻只允许一个面板，按下位置越界立即关闭 ──
// 右键面板水平居中在触发按钮正上方，垂直高度固定（面板自身 bottom 定死）。记的是按钮中线相对工具栏区域左边的距离，面板用它定 left，贴窗口边时由面板自己往里收。每个面板各记各的，只在打开它时更新：共用一个的话，右键别的按钮时正在收起的旧面板会先瞬移到新按钮上方再播收起动画
const panelAnchors = ref<Partial<Record<ContextPanel, number>>>({})

function panelAnchorStyle(panel: ContextPanel) {
  const x = panelAnchors.value[panel]
  return x === undefined ? undefined : { '--panel-anchor-x': `${x}px` }
}

function toggleContextPanel(panel: ContextPanel, e: MouseEvent) {
  const opening = activeContextPanel.value !== panel
  const trigger = e.currentTarget instanceof Element ? e.currentTarget : null
  const area = trigger?.closest('.toolbar-area')
  if (opening && trigger && area) {
    const triggerRect = trigger.getBoundingClientRect()
    panelAnchors.value = {
      ...panelAnchors.value,
      [panel]: triggerRect.left + triggerRect.width / 2 - area.getBoundingClientRect().left,
    }
  }
  activeContextPanel.value = opening ? panel : null
}
function closeAllContextPanels() {
  activeContextPanel.value = null
}
function onDocumentPointerDownForPanels(e: PointerEvent) {
  if (!activeContextPanel.value) return
  const target = e.target
  if (target instanceof Element && target.closest('.panel-mask')) return
  if (target instanceof Element && target.closest('.context-panel')) return
  // 右键触发器随后还会收到 contextmenu；此处提前关闭会让一次操作变成关闭后重开。
  if (e.button === 2 && target instanceof Element && target.closest('.context-panel-trigger')) return
  closeAllContextPanels()
}
onMounted(() => {
  updatePlayerFrameCollapse()
  window.addEventListener('resize', updatePlayerFrameCollapse, { passive: true })
  document.addEventListener('pointerdown', onDocumentPointerDownForPanels, true)
})
onBeforeUnmount(() => {
  window.removeEventListener('resize', updatePlayerFrameCollapse)
  document.removeEventListener('pointerdown', onDocumentPointerDownForPanels, true)
  // 面板随播放器一起卸掉时关闭侦听收不到，歌词偏移的试听值在这里撤
  lyric.previewLyricOffset(null)
})
// 条件不满足时的震动反馈（按钮变红+震动 0.5s）
const shakeTarget = ref<string | null>(null)
let shakeTimer: ReturnType<typeof setTimeout> | null = null

const shakeHint = ref('')

function triggerShake(id: string, hint: string = '') {
  shakeTarget.value = id
  shakeHint.value = hint
  if (shakeTimer) clearTimeout(shakeTimer)
  shakeTimer = setTimeout(() => { shakeTarget.value = null; shakeHint.value = '' }, 1500)
}

function toggleOfflineMv() {
  if (!player.currentTrack) return
  // 总开关可跨歌曲保持；即使当前歌曲没有 MV，也必须允许用户主动关闭。
  if (offlineMv.enabled) {
    offlineMv.disable()
    return
  }
  const offlineMvData = offlineMv.getForTrack(player.currentTrack)
  if (!offlineMvData) {
    triggerShake('offlineMv', '需右键设置视频选项')
    return
  }
  // 离线 MV 抢占全局在线 MV；close 会按打开前状态恢复音乐供离线 MV继续使用。
  if (onlineMv.open) onlineMv.close()
  offlineMv.enabled = true
}

function openOfflineMvEditorPanel(e: MouseEvent) {
  e.preventDefault()
  toggleContextPanel('offlineMv', e)
}

function toggleOriginal() {
  showOriginal.value = !showOriginal.value
}

function toggleTranslation() {
  if (!lyricData.value?.hasTranslation) return
  showTranslation.value = !showTranslation.value
}

function toggleLyrics() {
  lyricsVisible.value = !lyricsVisible.value
}

function toggleRomanization() {
  if (!lyricData.value?.hasRomanization) return
  showRomanization.value = !showRomanization.value
}

async function toggleCurrentNetworkLyric() {
  managedStatusError.value = ''
  await lyric.toggleCurrentNetworkLyric()
}

function seekFromLyric(time: number) {
  // 点击歌词只改变播放位置；用户已经暂停时不擅自恢复播放。time 是歌词行时间，换回播放进度要加上偏移（歌词延后多少，这一行就在音频里晚多少）。提前的偏移会让开头几行算出负进度，那几行在音频里还没开始，落到 0
  player.seekPreservingPlayback(Math.max(0, time + lyricOffset.value))
}

// 歌词偏移只作用于当前这首歌。面板里没保存的试听值随面板关闭撤掉，不让它在面板外悄悄生效
const lyricOffsetTrackKey = computed(() => (player.currentTrack ? trackKey(player.currentTrack) : null))
watch(() => activeContextPanel.value === 'lyric', (open) => {
  if (!open) lyric.previewLyricOffset(null)
})

// ── BPM 分析启动 ──
// 元数据有就用，没有就 stratum-dsp 分析：先按开头给初值，再按整首纠正（见 useBpmDetector）
function startBpmForTrack(track: Track, streamUrl: string | null) {
  if (track.bpm) {
    bpmDetector.stopDetection()
    if (DEBUG) console.log(`[BPM] ${track.title}: 元数据 ${track.bpm}`)
    return
  }
  if (track.source !== 'local') {
    // 云端歌：读引擎里正在放的这首的下载缓存，不另取地址、不另下载（另下一份在弱网下会跟播放抢带宽）。cacheKey 用 trackKey（<来源 id>:<曲目 id>）
    if (streamUrl === null) return
    if (DEBUG) console.log(`[BPM] ${track.title}: 启动云端分析`)
    void bpmDetector.analyze({ kind: 'stream', cacheKey: trackKey(track), url: streamUrl })
  } else if (track.filePath) {
    if (DEBUG) console.log(`[BPM] ${track.title}: 启动本地分析`)
    void bpmDetector.analyze({ kind: 'file', path: track.filePath })
  }
}

let bpmStartedKey: string | null = null
function maybeStartBpm(track: Track | null) {
  // 来源自动恢复只建立暂停展示，没加载音频时不分析。用户明确播放后 audio.hasTrack / preparingPlayback 变化会由下面的 readiness watcher 再触发。用 preparingPlayback 而不是 resolvingStream：等 Rust 删文件不算"在为播放做准备"，拿它当准入信号会让一首只是摆在那儿的本地曲在删除等待期被读去做分析
  if (!track || (!player.audio.hasTrack && !player.preparingPlayback)) return
  // 云端歌要等引擎真把这首放上（格式探出来了）、地址也到手，Rust 那边才借得到它的下载缓存
  const streamUrl = player.currentStreamUrl
  if (track.source !== 'local' && !track.bpm && (player.audio.loading || streamUrl === null)) return
  const key = trackKey(track)
  if (bpmStartedKey === key) return
  bpmStartedKey = key
  startBpmForTrack(track, streamUrl)
}

// 切歌：这里只重置播放器界面状态并启动 BPM/编辑状态查询，歌词加载由常驻 lyricStore 负责。
watch(() => player.currentTrack, (track) => {
  toolbarOpen.value = false
  closeAllContextPanels()
  lyricPanelOpen.value = false
  // 来源面板绑的是"导入给哪首歌"，换了歌就不能留着
  mvSourcePanelOpen.value = false
  managedStatusGen++
  managedBundle.value = null
  managedStatusError.value = ''
  // MV 是跨歌曲总开关；切歌只清掉上一首的视频运行态，新歌有映射时会继续同步。
  if (offlineMv.segmentActive || offlineMv.activeSegment) offlineMv.stopActiveSegment()

  // 切歌瞬间作废并清空上一首 BPM；云端新 URL 尚未返回时不能继续显示旧 BPM
  bpmDetector.stopDetection()
  bpmStartedKey = null

  if (!track) {
    return
  }

  maybeStartBpm(track)
  void refreshManagedStatus(track)
}, { immediate: true })

watch(
  () => [player.audio.hasTrack || player.preparingPlayback, player.audio.loading, player.currentStreamUrl] as const,
  () => maybeStartBpm(player.currentTrack),
)

// 尝试从文件内嵌封面加载（派生数据，走 autoCover 不持久化）
watch(() => player.currentTrack, async (track) => {
  if (!track || player.currentCover) return
  const art = await getCoverArt(track.filePath)
  if (art) player.setAutoCover(track, art)
}, { immediate: true })

async function pickCover() {
  if (!player.currentTrack) return
  const extensions = await dialogExtensions('image')
  if (!extensions) return
  const selected = await open({
    multiple: false,
    title: '选择曲绘',
    filters: [{ name: '图片', extensions }],
  })
  if (!selected) return
  // 存原始路径（持久化后跨会话有效），显示时由 currentCover 转 asset URL
  player.setCustomCover(player.currentTrack, selected as string)
}

function backToWidget() {
  closeAllContextPanels()
  toolbarOpen.value = false
  player.widgetState = true
}

// MV 播放时点封面切换全屏模式
function toggleOfflineMvPlayerPanel() {
  if (offlineMv.segmentActive) {
    offlineMv.playerPanelVisible = !offlineMv.playerPanelVisible
  }
}

// 点击视频区域恢复面板
function onOfflineMvAreaClick() {
  if (!offlineMv.playerPanelVisible) {
    offlineMv.playerPanelVisible = true
  }
}
</script>

<template>
  <div
    class="music-player"
    :class="{
      'player-frame-collapsed': playerFrameCollapsed,
      'cover-blur-active': backdropVisible,
    }"
    v-if="player.currentTrack"
    @click.self="onOfflineMvAreaClick"
  >
    <!-- 跟随主窗口背景时铺那一套，「背景封面模糊」让位不画；不跟随（或主窗口是默认档）时大播放器独立，由那个开关决定曲绘模糊还是根元素自己的渐变。两层不同时出现，免得一层把另一层整块盖住 -->
    <AppBackground
      v-if="followsMainBackground"
      class="player-app-background"
      :spec="backgroundSpec"
      :cover="player.currentCover"
    />

    <Transition name="cover-backdrop">
      <CoverBlurBackdrop
        v-if="backdropVisible"
        class="player-cover-backdrop"
        :layers="coverLayers"
        :veil="0.3"
      />
    </Transition>

    <OfflineMvPlayer @click.stop="onOfflineMvAreaClick" />

    <!-- 播放器面板（MV 全屏时隐藏） -->
    <div
      class="player-layout"
      :class="{
        'offline-mv-active': offlineMv.segmentActive,
        'panel-hidden': !offlineMv.playerPanelVisible && offlineMv.segmentActive,
      }"
    >
      <!-- 左侧面板框架：四角在外部驱动边界，player-left 在内部被蒙版 -->
      <div class="player-frame" :class="{ 'frame-entering': panelOpen && !playerFrameCollapsed }">
        <!-- 内容裁切层：贴合 frame 边界，裁切 player-left 的 padding 溢出 -->
        <div class="player-left-clip">
        <div class="player-left">
          <CornerBrackets :size="14" :thickness="2" class="cover-frame">
            <div
              class="cover-art"
              :class="{
                'cover-clickable': offlineMv.segmentActive,
                'cover-switching': !coverSettled,
              }"
              @click="toggleOfflineMvPlayerPanel"
            >
              <!-- 换图期间整块上模糊，把叠层交替糊掉；旧图各自淡出，最新的那张永远在最底且不透明 -->
              <div class="cover-stack" v-if="coverHasContent">
                <img
                  v-for="(layer, i) in coverLayers"
                  :key="layer.id"
                  :src="layer.cover"
                  class="cover-img"
                  :class="{ 'cover-layer-fading': layer.fading }"
                  :style="{ zIndex: i }"
                />
              </div>
              <div v-else class="cover-placeholder" @click.stop="pickCover">点击此处添加曲绘</div>
            </div>
          </CornerBrackets>
          <div class="track-info">
            <h2 class="track-title">{{ player.currentTrack.title }}</h2>
            <p class="track-artist">
              <span class="info-marker"><span class="marker-dot"></span></span>
              <template v-if="getArtists(player.currentTrack).length">
                <template v-for="(ar, i) in getArtists(player.currentTrack)" :key="ar.id">
                  <span class="artist-link" @click="navigateToArtist(ar.id, player.currentTrack.source)">{{ ar.name }}</span>
                  <span v-if="i < getArtists(player.currentTrack).length - 1"> / </span>
                </template>
              </template>
              <template v-else>{{ player.currentTrack.artist }}</template>
            </p>
            <p class="track-album"><span v-if="getAlbumInfo(player.currentTrack)" class="album-link" @click="navigateToAlbum(getAlbumInfo(player.currentTrack)!.id, player.currentTrack.source)">{{ player.currentTrack.album }}</span><template v-else>{{ player.currentTrack.album }}</template></p>
          </div>
          <div class="player-bottom-controls">
            <ProgressBar
              :progress="player.audio.progress"
              :duration="player.audio.duration"
              :bufferedRanges="player.networkBufferedRanges"
              :buffering="player.networkBuffering"
              :error="player.playError"
              :seekable="player.seekable"
              @preview="player.previewSeek($event)"
              @seek="player.seekPreservingPlayback($event)"
            />
            <PlayerControls
              :playing="player.desiredPlaying"
              :playError="player.playError"
              @togglePlay="player.togglePlay('main-player')"
              @prev="player.playPrev({ kind: 'user-transport', surface: 'main-player' })"
              @next="player.playNext({ kind: 'user-transport', surface: 'main-player' })"
            />
            <VolumeSlider
              :volume="player.audio.volume"
              @update:volume="player.audio.setVolume($event)"
            />
          </div>
        </div>
        </div>

        <!-- 四角元素（在 player-left-clip 外部，z-index 在曲绘上方） -->
        <!-- 左上：收起按钮 -->
        <button v-show="offlineMv.playerPanelVisible" class="corner-el corner-tl back-btn" :class="{ 'corner-entering': panelOpen }" @click="backToWidget">
          <svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
            <path d="M7.41 8.59L12 13.17l4.59-4.58L18 10l-6 6-6-6z" fill="currentColor"/>
          </svg>
        </button>
        <!-- 右上：装饰矩形 -->
        <span class="corner-el corner-tr deco-rect" :class="{ 'corner-entering': panelOpen }"></span>
        <!-- 左下：播放模式 -->
        <button class="corner-el corner-bl mode-btn" :class="{ 'corner-entering': panelOpen }" @click="player.changePlayMode()">
          <PlayModeIcon :mode="player.playMode" />
        </button>
        <!-- 右下：工具栏 -->
        <div
          class="corner-el corner-br toolbar-area"
          :class="{ 'corner-entering': panelOpen }"
        >
          <Transition name="toolbar-slide">
            <div class="toolbar-items" v-if="toolbarOpen">
              <div class="tool-btn-wrap">
                <span class="tool-hint" v-if="shakeTarget === 'lyric'">{{ shakeHint }}</span>
                <button class="tool-btn context-panel-trigger" :class="{ active: lyricsVisible, shake: shakeTarget === 'lyric' }" :aria-pressed="lyricsVisible" @click="toggleLyrics" @contextmenu="openLyricPanel">词</button>
              </div>
              <!-- 音质：只在云端曲目上出现。单击按插件声明的顺序轮换，右键选具体档位 -->
              <div class="tool-btn-wrap" v-if="currentQuality !== null">
                <span class="tool-hint" v-if="shakeTarget === 'quality'">{{ shakeHint }}</span>
                <button
                  class="tool-btn quality-btn context-panel-trigger"
                  :class="{ shake: shakeTarget === 'quality' }"
                  :aria-label="`音质 ${currentQuality}`"
                  @click="cycleQuality"
                  @contextmenu="openQualityPanel"
                >质</button>
              </div>
              <div class="tool-btn-wrap">
                <span class="tool-hint" v-if="shakeTarget === 'offlineMv'">{{ shakeHint }}</span>
                <button class="tool-btn context-panel-trigger" :class="{ active: offlineMv.enabled, shake: shakeTarget === 'offlineMv' }" @click="toggleOfflineMv" @contextmenu="openOfflineMvEditorPanel">MV</button>
              </div>
              <div class="tool-btn-wrap">
                <span class="tool-hint" v-if="shakeTarget === 'like'">{{ shakeHint }}</span>
                <button
                  class="tool-btn icon-btn context-panel-trigger"
                  :class="{
                    active: currentCollectionState === 'liked',
                    'collection-only': currentCollectionState === 'collection-only',
                    shake: shakeTarget === 'like',
                  }"
                  @click="toggleCurrentLike"
                  @contextmenu="openLikePanel"
                >
                  <svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
                    <path v-if="isCurrentCollected" d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z" fill="currentColor"/>
                    <path v-else d="M16.5 3c-1.74 0-3.41.81-4.5 2.09C10.91 3.81 9.24 3 7.5 3 4.42 3 2 5.42 2 8.5c0 3.78 3.4 6.86 8.55 11.54L12 21.35l1.45-1.32C18.6 15.36 22 12.28 22 8.5 22 5.42 19.58 3 16.5 3zm-4.4 15.55l-.1.1-.1-.1C7.14 14.24 4 11.39 4 8.5 4 6.5 5.5 5 7.5 5c1.54 0 3.04.99 3.57 2.36h1.87C13.46 5.99 14.96 5 16.5 5c2 0 3.5 1.5 3.5 3.5 0 2.89-3.14 5.74-7.9 10.05z" fill="currentColor"/>
                  </svg>
                </button>
              </div>
              <div class="tool-btn-wrap" v-if="player.currentTrack?.source !== 'local'">
                <span class="tool-hint" v-if="shakeTarget === 'download'">{{ shakeHint }}</span>
                <button
                  class="tool-btn icon-btn download-btn context-panel-trigger"
                  :class="{ active: downloadCompleted, pending: downloadBusy, shake: shakeTarget === 'download' }"
                  @click="downloadCurrentSong"
                  @contextmenu="openDownloadPanel"
                >
                  <svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
                    <path d="M12 2v13m0 0l-4-4m4 4l4-4M4 19h16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
                  </svg>
                </button>
              </div>
            </div>
          </Transition>
          <button class="toolbar-toggle" @click="toolbarOpen = !toolbarOpen; if (!toolbarOpen) closeAllContextPanels()" :class="{ open: toolbarOpen }">
            <svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
              <path d="M15.41 16.59L10.83 12l4.58-4.59L14 6l-6 6 6 6z" fill="currentColor"/>
            </svg>
          </button>
          <OfflineMvEditorPanel
            :open="activeContextPanel === 'offlineMv'"
            :style="panelAnchorStyle('offlineMv')"
            @close="closeAllContextPanels"
            @pickSource="openMvSourcePanel"
          />
          <LikeCollectionPanel
            :open="activeContextPanel === 'like'"
            :style="panelAnchorStyle('like')"
            :track="player.currentTrack"
            @close="closeAllContextPanels"
            @applied="onCollectionApplied"
          />
          <!-- 设置全走 settingsStore 镜像，歌词窗控制条的修改经 settings-changed 广播实时回填面板 -->
          <LyricOptionsPanel
            :open="activeContextPanel === 'lyric'"
            :style="panelAnchorStyle('lyric')"
            :showOriginal="showOriginal"
            :showTranslation="showTranslation"
            :showRomanization="showRomanization"
            :lyricsVisible="lyricsVisible"
            :networkEnabled="!isCurrentBlacklisted"
            :networkDescription="networkLyricDescription"
            :translationAvailable="!!lyricData?.hasTranslation"
            :romanizationAvailable="!!lyricData?.hasRomanization"
            :networkAvailable="networkLyricAvailable"
            :networkBusy="networkSaveBusy"
            :managedBundle="managedBundle"
            :managedBusy="managedDeleteBusy"
            :errorMessage="networkSaveError || managedStatusError"
            :desktopEnabled="settings.desktopLyricEnabled"
            :desktopLocked="settings.desktopLyricLocked"
            :lyricOffset="lyricOffset"
            :savedOffset="savedLyricOffset"
            :offsetTrackKey="lyricOffsetTrackKey"
            @close="closeAllContextPanels"
            @previewOffset="lyric.previewLyricOffset"
            @saveOffset="lyric.saveLyricOffset"
            @manage="openManagedLyricPanel"
            @deleteAll="deleteAllManagedLyrics"
            @toggleOriginal="toggleOriginal"
            @toggleTranslation="toggleTranslation"
            @toggleRomanization="toggleRomanization"
            @toggleNetwork="toggleCurrentNetworkLyric"
            @toggleDesktopEnabled="settings.update({ desktopLyricEnabled: !settings.desktopLyricEnabled })"
            @toggleDesktopLocked="settings.update({ desktopLyricLocked: !settings.desktopLyricLocked })"
          />
          <AnimatedContextPanel
            :open="activeContextPanel === 'download'"
            :style="panelAnchorStyle('download')"
            code="DOWNLOAD / FILE"
            title="下载管理"
            status="已完成"
            ariaLabel="下载管理"
            :width="240"
            @close="closeAllContextPanels"
          >
            <div class="download-panel">
              <span>{{ currentDownload?.filename || '已下载文件' }}</span>
              <button @click="deleteCurrentDownload">本地删除</button>
            </div>
          </AnimatedContextPanel>
          <AnimatedContextPanel
            :open="activeContextPanel === 'quality'"
            :style="panelAnchorStyle('quality')"
            code="QUALITY / STREAM"
            title="音质"
            status="下一首生效"
            ariaLabel="音质"
            :width="200"
            @close="closeAllContextPanels"
          >
            <div class="quality-panel">
              <button
                v-for="quality in qualityOptions"
                :key="quality"
                :class="{ active: quality === currentQuality }"
                :aria-pressed="quality === currentQuality"
                @click="pickQuality(quality)"
              >{{ quality.toUpperCase() }}</button>
            </div>
          </AnimatedContextPanel>
        </div>
      </div>

      <!-- 右侧：歌词 -->
      <div class="player-right" :class="{ 'lyric-hidden': !offlineMv.playerPanelVisible && offlineMv.segmentActive, 'lyric-entering': panelOpen && !playerFrameCollapsed }">
        <LyricDisplay
          :visible="lyricsVisible"
          :lines="displayLines"
          :progress="lyricProgress - lyricOffset"
          :playing="player.audio.playing"
          :blur="settings.lyricBlur"
          :bpm="effectiveBpm"
          :loadFailed="lyricLoadFailed"
          @seek="seekFromLyric"
          @retry="reloadCurrentLyric"
        />
        <span class="song-quality" v-if="songQualityLabel">{{ songQualityLabel }}</span>
      </div>
    </div>

    <!-- Teleport 必须在 Transition 外面：它的 vnode.el 是个注释占位符，反过来包的话过渡类会加到注释上、动画整个失效。组件自己不带 Teleport 也是因为这个。v-if 留在组件上，内部状态（busy/error/bundle）依赖卸载来重置 -->
    <Teleport to="body">
      <Transition name="managed-panel" :duration="460">
        <ManagedLyricPanel
          v-if="lyricPanelOpen && player.currentTrack"
          :track="player.currentTrack"
          :initialBundle="managedBundle"
          @close="lyricPanelOpen = false"
          @changed="onManagedLyricsChanged"
        />
      </Transition>
    </Teleport>

    <!-- 受控常驻：Teleport 与 Transition 都在 CenterPanel 壳内，这里不用再包一层 -->
    <MvSourcePanel
      :open="mvSourcePanelOpen"
      :trackTitle="player.currentTrack?.title ?? ''"
      :externalError="mvSourceError"
      @close="mvSourcePanelOpen = false"
      @clearError="mvSourceError = ''"
      @useLocalFile="onMvUseLocalFile"
      @useCandidate="onMvUseCandidate"
    />
  </div>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

.music-player {
  width: 100%;
  height: 100%;
  background: linear-gradient(
    $color-primary-light -20%,
    $color-primary-dim 50%,
    $color-primary-light 120%
  );
  position: relative;
  overflow: hidden;

  // 叠层淡出，曲绘框用（模糊背景那份在 CoverBlurBackdrop 里）。时长必须与 useCoverCrossfade 的 COVER_FADE_MS 一致，层是按那个时间移除的。过渡挂在淡出态自己身上，新进栈的层不带这个 class，所以它一出现就是不透明的，不会跟着淡入
  .cover-layer-fading {
    opacity: 0;
    transition: opacity 0.8s cubic-bezier(0.4, 0, 0.2, 1);
  }

  // 两层背景都是 z-index 0（同一时刻只会有一层），画在播放器内容之下。层内结构与换图淡出在 CoverBlurBackdrop / AppBackground 里
  .player-app-background,
  .player-cover-backdrop {
    z-index: 0;
  }

  .cover-backdrop-enter-active { transition: opacity 0.6s; }
  .cover-backdrop-leave-active { transition: opacity 1.5s; }
  .cover-backdrop-enter-from,
  .cover-backdrop-leave-to { opacity: 0; }

  .player-layout {
    width: 100%;
    height: 100%;
    display: flex;
    padding: 56px 40px 24px;
    gap: 40px;
    position: relative;
    z-index: 1;
    transition: all 0.5s cubic-bezier(0.3, 0.79, 0.55, 0.99);

    &.offline-mv-active {
      background: rgba(0, 0, 0, 0.4);
    }

    // MV 全屏时面板隐藏
    &.panel-hidden {
      transform: scale(0.85);
      opacity: 0;
      pointer-events: none;
    }
  }

  // ── player-frame：包裹层，定义边界 ──
  .player-frame {
    position: absolute;
    top: 86px;
    bottom: 52px;
    left: 40px;
    width: 42vh;
    z-index: 2;

    &.frame-entering {
      animation: frame-expand 0.7s 0.2s cubic-bezier(0.4, 0, 0.12, 1) both;
    }
  }

  @keyframes frame-expand {
    0%   { width: 0; top: calc(50% - 16px); bottom: calc(50% - 16px); left: calc(40px + 21vh); }
    35%  { width: 42vh; top: calc(50% - 16px); bottom: calc(50% - 16px); left: 40px; }
    100% { width: 42vh; top: 86px; bottom: 52px; left: 40px; }
  }

  // ── player-left-clip：贴合 frame 边界裁切，防止 player-left padding 溢出 ──
  .player-left-clip {
    position: absolute;
    inset: 0;
    overflow: hidden;
    z-index: 1;
  }

  // ── player-left：内容区 ──
  .player-left {
    width: 100%;
    height: 100%;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: flex-start;
    gap: clamp(0px, calc((100vh - 720px) / 18), 20px);
    background: rgba(255, 255, 255, 0.35);
    padding: clamp(35px, calc(35px + (100vh - 720px) * 17 / 360), 52px) 12px 16px;
    position: relative;
    overflow: hidden;

    .cover-blur-active & {
      background: rgba(255, 255, 255, 0.2);
      transform: translateZ(0);
    }

    .offline-mv-active & {
      background: rgba(255, 255, 255, 0.2);
      backdrop-filter: blur(4px);
    }

    .cover-frame {
      width: 39.8148vh;
      height: 39.8148vh;
      padding: 1.5vh;

      .cover-art {
        width: 100%;
        height: 100%;
        position: relative;
        // 兜底裁剪：模糊是渲染结果上的效果，层栈自己的 overflow 挡不住它往外扩散，糊到四角标记上就难看了。正常情况下羽化 mask 已经把边收干净，这条只在 mask 失效时起作用
        overflow: hidden;

        &.cover-clickable {
          cursor: pointer;
          transition: transform 0.2s;
          &:hover { transform: scale(1.03); }
        }

        // 层栈自成层叠上下文，z-index 关在里面。换图期间上模糊、稳下来再化开：加模糊要快（切歌当下就得糊住，交替才藏得进去），化开要慢。连着切歌时 cover-switching 一直挂着，模糊不落地，看到的就是一张缓慢变化的图而不是快速闪图
        .cover-stack {
          position: absolute;
          inset: 0;
          isolation: isolate;
          filter: blur(0);
          // 四边各一道渐变取交集，得到一圈可调宽度的羽化。mask 在 filter 之后应用，糊出去的边正好被它收干净，不必再靠外层裁
          --cover-feather: 0px;
          mask-image:
            linear-gradient(to right, transparent 0, black var(--cover-feather), black calc(100% - var(--cover-feather)), transparent 100%),
            linear-gradient(to bottom, transparent 0, black var(--cover-feather), black calc(100% - var(--cover-feather)), transparent 100%);
          mask-composite: intersect;
          transition: filter 0.7s ease-out, --cover-feather 0.7s ease-out;
        }

        &.cover-switching .cover-stack {
          filter: blur(10px);
          --cover-feather: 16px;
          transition: filter 0.18s ease-out, --cover-feather 0.18s ease-out;
        }

        .cover-img {
          position: absolute;
          inset: 0;
          width: 100%;
          height: 100%;
          object-fit: cover;
          will-change: opacity;
        }

        .cover-placeholder {
          width: 100%;
          height: 100%;
          background: rgba(0, 0, 0, 0.06);
          cursor: pointer;
          display: flex;
          align-items: center;
          justify-content: center;
          font: 24px $font-cn-bold;
          color: black;
          opacity: 0.25;
          transition: opacity 0.2s;

          &:hover { opacity: 0.5; }
        }
      }
    }

    .track-info {
      text-align: left;
      width: 100%;
      padding: 0 1.5vh;
      margin-top: 1vh;

      .track-title {
        font: 2.4vh $font-cn-heavy;
        padding: 0.3vh 0 0.3vh 1.5vh;
        margin-bottom: 1.2vh;
        overflow: hidden;
        white-space: nowrap;
        text-overflow: ellipsis;
        border-left: 6px solid black;
      }

      .info-marker {
        width: 10px;
        height: 10px;
        margin-right: 6px;
        flex-shrink: 0;
        border: 1px solid black;
        position: relative;

        .marker-dot {
          width: 4px;
          height: 4px;
          background: black;
          position: absolute;
          top: 50%;
          left: 50%;
          transform: translate(-50%, -50%);
        }
      }

      .track-artist {
        font: 10px $font-cn-bold;
        color: rgb(105, 105, 105);
        margin-bottom: 2px;
        display: flex;
        align-items: center;

        .cover-blur-active & {
          color: black;
        }

        .artist-link {
          cursor: pointer;
          transition: color 0.15s;

          &:hover {
            color: black;
          }
        }
      }

      .track-album {
        font: 10px $font-cn-bold;
        color: rgb(105, 105, 105);
        margin-left: 17px;
        transition: color 0.2s;
        &:hover { color: black; }

        .album-link {
          cursor: pointer;
        }
      }
    }

    .player-bottom-controls {
      width: 100%;
      max-width: 29.6vh;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 0.74vh;

      // 播放大界面的进度条和音量条加粗
      :deep(.slider) {
        height: 1.85vh;

        .slider-track {
          height: 1.3vh;
        }

        &:hover .slider-track {
          height: 1.3vh;
        }
      }
    }
  }

  .player-right {
    position: absolute;
    top: 56px;
    bottom: 24px;
    left: calc(42vh + 90px);
    right: 40px;
    transition: all 0.5s cubic-bezier(0.3, 0.79, 0.55, 0.99);

    &.lyric-hidden {
      transform: scale(0.85);
      opacity: 0;
    }

    &.lyric-entering {
      animation: lyric-push 0.7s 0.2s cubic-bezier(0.4, 0, 0.12, 1) both;
    }

    // 固定在 player-right 底边下方，不随窗口高度偏移
    .song-quality {
      font: 2.25vh $font-en-title;
      color: black;
      position: absolute;
      bottom: -10px;
      right: 24px;
    }
  }

  @keyframes lyric-push {
    0%   { left: 40px; opacity: 0; }
    35%  { left: calc(42vh + 90px); opacity: 0.5; }
    100% { left: calc(42vh + 90px); opacity: 1; }
  }

  // ── 四角元素（在 player-frame 内但 player-left 外） ──
  .corner-el {
    position: absolute;
    width: 38px;
    height: 30px;
    border: 1px solid rgba(0, 0, 0, 0.3);
    z-index: 10;

    &.corner-entering {
      svg { opacity: 0; animation: corner-icon-flicker 0.1s 0.85s forwards; }
    }
  }

  .corner-tl {
    top: 0; left: 0;
    &.corner-entering { animation: corner-reveal-left 0.7s 0.2s cubic-bezier(0.4, 0, 0.12, 1) both; }
  }
  .corner-tr {
    top: 0; right: 0;
    &.corner-entering { animation: corner-reveal-right 0.7s 0.2s cubic-bezier(0.4, 0, 0.12, 1) both; }
  }
  .corner-bl {
    bottom: 0; left: 0;
    &.corner-entering { animation: corner-reveal-left 0.7s 0.2s cubic-bezier(0.4, 0, 0.12, 1) both; }
  }
  .corner-br {
    bottom: 0; right: 0;
    &.corner-entering { animation: corner-reveal-right 0.7s 0.2s cubic-bezier(0.4, 0, 0.12, 1) both; }
  }

  // 左侧角：从内侧(left)向外(right)揭示，隐藏内侧1px border避免中缝
  @keyframes corner-reveal-left {
    0%   { clip-path: inset(0 100% 0 1px); }
    34%  { clip-path: inset(0 0 0 1px); }
    35%  { clip-path: inset(0 0 0 0); }
    100% { clip-path: none; }
  }
  // 右侧角：从内侧(right)向外(left)揭示
  @keyframes corner-reveal-right {
    0%   { clip-path: inset(0 1px 0 100%); }
    34%  { clip-path: inset(0 1px 0 0); }
    35%  { clip-path: inset(0 0 0 0); }
    100% { clip-path: none; }
  }
  @keyframes corner-icon-flicker {
    10%, 50%, 90% { opacity: 0; }
    20%, 70%, 100% { opacity: 1; }
  }

  // 收起按钮（左上角）
  .back-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    background: transparent;
    color: black;
    cursor: pointer;
    transition: all 0.3s cubic-bezier(0.3, 0, 0.12, 1);

    &:hover {
      background: black;
      border-color: black;
      color: white;
    }

    svg {
      width: 18px;
      height: 18px;
      display: block;
    }
  }

  // 装饰矩形（右上角）
  .deco-rect {
    background: transparent;
  }

  // 播放模式按钮（左下角）
  .mode-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    background: transparent;
    color: black;
    cursor: pointer;
    transition: all 0.3s cubic-bezier(0.3, 0, 0.12, 1);

    svg { width: 16px; height: 16px; }

    &:hover {
      background: black;
      border-color: black;
      color: white;
    }

  }

  // 右下角工具栏
  .toolbar-area {
    z-index: 10;

    .toolbar-toggle {
      position: absolute;
      bottom: 0;
      right: 0;
      width: 38px;
      height: 30px;
      display: flex;
      align-items: center;
      justify-content: center;
      background: transparent;
      color: black;
      transition: all 0.3s cubic-bezier(0.3, 0, 0.12, 1);

      &:hover {
        background: black;
        border-color: black;
        color: white;
      }

      svg {
        width: 18px;
        height: 18px;
        display: block;
        transform: rotate(180deg);
        transition: transform 0.3s;
      }

      &.open svg {
        transform: rotate(0deg);
      }
    }

    .toolbar-items {
      position: absolute;
      bottom: -1px;
      right: 44px;
      display: flex;
      gap: 4px;
    }

    .tool-btn-wrap {
      position: relative;

      .tool-hint {
        position: absolute;
        bottom: 100%;
        left: 50%;
        transform: translateX(-50%);
        font-size: 12px;
        font-weight: normal;
        color: #c42b1c;
        white-space: nowrap;
        margin-bottom: 4px;
        animation: hint-fade 0.5s forwards;
      }

      @keyframes hint-fade {
        0% { opacity: 0; transform: translateX(-50%) translateY(4px); }
        20% { opacity: 1; transform: translateX(-50%) translateY(0); }
        100% { opacity: 1; transform: translateX(-50%) translateY(0); }
      }
    }

    .tool-btn {
      font: 12px $font-cn-bold;
      width: 38px;
      height: 30px;
      padding: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      border: 1px solid rgba(0, 0, 0, 0.3);
      background: transparent;
      color: black;
      transition: all 0.3s cubic-bezier(0.3, 0, 0.12, 1);
      white-space: nowrap;

      &:hover {
        background: black;
        border-color: black;
        color: white;
      }

      &.active {
        background: black;
        border-color: black;
        color: white;
      }

      // 下载中的临时灰态仍保留点击事件，用红震反馈重复操作
      &.download-btn.pending {
        opacity: 0.28;
        cursor: default;
        &:hover { background: transparent; color: black; border-color: rgba(0, 0, 0, 0.3); }
      }

      &.download-btn.pending.shake {
        opacity: 1;
        color: #c42b1c;
        border-color: #c42b1c;
      }

      // SVG 图标按钮
      &.icon-btn svg {
        width: 16px;
        height: 16px;
      }

      // 喜欢三态：内置喜欢用原红色；只在用户歌单时用黑底白色硬描边。
      &.active svg path[fill="currentColor"] {
        fill: #E5404F;
      }

      &.collection-only {
        background: black;
        color: white;
        border-color: black;

        svg path[fill="currentColor"] {
          fill: black;
          stroke: white;
          stroke-width: 1.5;
          stroke-linejoin: miter;
        }

        &:hover {
          background: black;
          color: white;
          border-color: black;
        }
      }

      &:disabled {
        opacity: 0.25;
        cursor: default;
        &:hover { background: transparent; color: black; border-color: rgba(0, 0, 0, 0.25); }
      }

      // 条件不满足时的震动反馈：变红+震动 0.5s 后逐渐还原
      &.shake {
        color: #c42b1c;
        border-color: #c42b1c;
        background: transparent;
        animation: btn-shake 0.5s cubic-bezier(0.36, 0.07, 0.19, 0.97);
      }
    }

    .download-panel {
      padding: 12px;
      display: flex;
      flex-direction: column;
      gap: 7px;

      span {
        font: 11px $font-cn-bold;
        opacity: 0.45;
        overflow: hidden;
        white-space: nowrap;
        text-overflow: ellipsis;
      }

      button {
        height: 28px;
        border: 1px solid rgba(196, 43, 28, 0.5);
        color: #c42b1c;
        font: 12px $font-cn-bold;
        transition: all 0.3s cubic-bezier(0.3, 0, 0.12, 1);
        &:hover { background: #c42b1c; border-color: #c42b1c; color: white; }
      }
    }

    .quality-panel {
      padding: 12px;
      display: flex;
      flex-direction: column;
      gap: 6px;

      button {
        height: 28px;
        border: 1px solid rgba(0, 0, 0, 0.3);
        color: black;
        font: 12px $font-cn-bold;
        transition: all 0.3s cubic-bezier(0.3, 0, 0.12, 1);
        &:hover,
        &.active { background: black; border-color: black; color: white; }
      }
    }

  }
}

// 工具栏展开动画（从右向左）
.toolbar-slide-enter-active { transition: all 0.3s cubic-bezier(0.16, 1, 0.3, 1); }
.toolbar-slide-leave-active { transition: all 0.2s; }
.toolbar-slide-enter-from,
.toolbar-slide-leave-to {
  opacity: 0;
  transform: translateX(10px);
}

// 条件不满足时的按钮震动动画
@keyframes btn-shake {
  0%, 100% { transform: translateX(0); }
  10%, 50%, 90% { transform: translateX(-3px); }
  30%, 70% { transform: translateX(3px); }
}

// 展开布局下歌词区不足窗口宽度一半时，收起左侧框架并释放歌词空间。
.music-player.player-frame-collapsed {
  .player-frame {
    opacity: 0;
    width: 0;
    overflow: hidden;
    pointer-events: none;
    transition: opacity 0.4s cubic-bezier(0.3, 0, 0.12, 1),
                width 0.4s cubic-bezier(0.3, 0, 0.12, 1);
  }

  .player-right {
    left: 40px;
    transition: left 0.4s cubic-bezier(0.3, 0, 0.12, 1);
  }
}

.music-player:not(.player-frame-collapsed) {
  .player-frame {
    opacity: 1;
    transition: opacity 0.4s 0.1s cubic-bezier(0.3, 0, 0.12, 1);
  }

  .player-right {
    transition: left 0.4s cubic-bezier(0.3, 0, 0.12, 1);
  }
}
</style>
