<script setup lang="ts">
import { ref, watch, computed, onUnmounted } from 'vue'
import { usePlayerStore } from '@/stores/playerStore'
import { useOfflineMvStore } from '@/stores/offlineMvStore'
import { trackKey } from '@/utils/trackKey'
import {
  clampOfflineMvSeekTime,
  decideOfflineMvSeekSettlement,
  offlineMvSeekLockBlocks,
  shouldSuppressEndedOfflineMvSegment,
  offlineMvSegmentKey,
  type OfflineMvSeekFailureLock,
} from '@/utils/offlineMvPlayback'
import { debugFileLog, errorFileLog } from '@/utils/debug'
import { useNoticeStore } from '@/stores/noticeStore'
import type { OfflineMvTimingSegment } from '@/types/offlineMv'

const player = usePlayerStore()
const offlineMv = useOfflineMvStore()
const notice = useNoticeStore()

interface VideoTarget {
  generation: number
  time: number
  previewing: boolean
  segment: OfflineMvTimingSegment
  settleRetries: number
}

const offlineMvVideoRef = ref<HTMLVideoElement>()
let syncInterval: ReturnType<typeof setInterval> | null = null
let previewSyncTimer: ReturnType<typeof setTimeout> | null = null
let pendingPreviewTime: number | null = null
let lastPreviewSyncAt = 0
let mediaGeneration = 0
let pendingVideoSeek: VideoTarget | null = null
let revealTarget: VideoTarget | null = null
let startupPending = false
let playPromise: Promise<void> | null = null
let playAttemptGeneration = 0
let playConfirmed = false
let activePlaybackGeneration = -1
let loggedPlayAttemptGeneration = -1
let lastPlayFailureLogAt = 0
let waitingLogged = false
const PREVIEW_SYNC_INTERVAL_MS = 50
const MAX_SETTLE_RETRIES = 3
// seek 收敛失败不停整条媒体会话：只对失败的（代次, 段）进入冷却，窗口内跳过该段的 seek/显示尝试，200ms 轮询保持运行，后续覆盖段与漂移校准不受单段失败连坐；冷却到期、目标段变化、用户显式 seek 或媒体会话重建时解除
const FAILED_SEEK_COOLDOWN_MS = 3000
let failedSeekLock: OfflineMvSeekFailureLock | null = null
// 视频文件可能早于时间轴覆盖段结束。自然结束后锁住该段，避免 200ms 同步循环反复 seek 到文件尾并重新显示末帧；离开该段或明显回退后才允许重播。
let endedMediaIdentity: string | null = null
let endedSegmentKey: string | null = null
let endedVideoTime = 0

const offlineMvVideoSource = computed(() => {
  const track = player.currentTrack
  return track ? (offlineMv.getVideoSourceForTrack(track) || '') : ''
})

// 没配 MV 的歌不能把空串写进 video 的 src 属性：浏览器对 src="" 会走资源选择流程并报 Empty src attribute 的 error 事件，被下面的 error 处理当成真实播放失败弹通知；undefined 让 Vue 直接移除属性，元素闲置不发起任何加载
const offlineMvVideoSrcAttr = computed(() =>
  offlineMvVideoSource.value === '' ? undefined : offlineMvVideoSource.value,
)

const mediaIdentity = computed(() => {
  const track = player.currentTrack
  const key = track ? trackKey(track) : ''
  return `${offlineMv.enabled ? '1' : '0'}|${key}|${offlineMvVideoSource.value}`
})

const hasOfflineMv = computed(() =>
  offlineMv.enabled && !!player.currentTrack && offlineMvVideoSource.value !== '',
)

// 已经 reveal 出画面的媒体身份。mediaIdentity 一变（切歌、换视频、开关 MV）它立刻对不上，于是重建出来的 video 元素不会带着上一轮的画面先可见一帧。不能指望 resetMediaSession 去关掉 segmentActive：那个 watch 是 flush post，DOM 更新完它才跑，旧画面那一帧早画出去了，判定写在渲染条件里才赶得上
const revealedIdentity = ref('')
const offlineMvVisible = computed(
  () => offlineMv.segmentActive
    && offlineMvVideoSource.value !== ''
    && revealedIdentity.value === mediaIdentity.value,
)

function clearEndedSegment() {
  endedMediaIdentity = null
  endedSegmentKey = null
  endedVideoTime = 0
}

function clearPendingMediaWork() {
  playAttemptGeneration++
  pendingVideoSeek = null
  revealTarget = null
  startupPending = false
  playPromise = null
  playConfirmed = false
  activePlaybackGeneration = -1
  waitingLogged = false
}

function cancelPlayAttempt(video: HTMLVideoElement) {
  playAttemptGeneration++
  playPromise = null
  playConfirmed = false
  activePlaybackGeneration = -1
  video.pause()
}

function targetTolerance(target: VideoTarget) {
  return target.previewing ? 0.08 : 0.5
}

function isSegmentSeekLocked(segment: OfflineMvTimingSegment): boolean {
  return offlineMvSeekLockBlocks(
    failedSeekLock,
    mediaGeneration,
    offlineMvSegmentKey(segment),
    performance.now(),
  )
}

function clearFailedSeekLock() {
  failedSeekLock = null
}

function requestOfflineMvSeek(video: HTMLVideoElement, target: VideoTarget): boolean {
  if (target.generation !== mediaGeneration) return false
  let seekTarget = video.readyState >= HTMLMediaElement.HAVE_METADATA
    ? { ...target, time: clampOfflineMvSeekTime(target.time, video.duration) }
    : target
  // 轮询可能在慢 seek 期间再次提交同一目标，不得借此刷新 settle 重试上限。
  if (revealTarget
    && revealTarget.generation === seekTarget.generation
    && revealTarget.previewing === seekTarget.previewing
    && revealTarget.time === seekTarget.time
    && offlineMvSegmentKey(revealTarget.segment) === offlineMvSegmentKey(seekTarget.segment)) {
    seekTarget = {
      ...seekTarget,
      settleRetries: Math.max(seekTarget.settleRetries, revealTarget.settleRetries),
    }
  }
  revealTarget = seekTarget
  if (video.readyState < HTMLMediaElement.HAVE_METADATA) return false

  const tolerance = targetTolerance(seekTarget)
  if (!video.seeking
    && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA
    && Math.abs(video.currentTime - seekTarget.time) <= tolerance) {
    return true
  }

  // Chromium 解码上一目标帧期间只保留最新位置，避免连续 currentTime 赋值形成 seek 堆积。
  if (video.seeking) {
    pendingVideoSeek = seekTarget
    return false
  }
  pendingVideoSeek = null
  video.currentTime = seekTarget.time
  return false
}

function revealOfflineMvTarget(video: HTMLVideoElement, target: VideoTarget) {
  if (target.generation !== mediaGeneration) return
  revealTarget = null
  offlineMv.activeSegment = target.segment
  offlineMv.segmentActive = true
  // 位置已经落到目标帧，这一份画面才允许露出来
  revealedIdentity.value = mediaIdentity.value
  if (target.previewing || !player.audio.playing || player.audio.buffering) {
    startupPending = false
    cancelPlayAttempt(video)
    return
  }
  ensureOfflineMvPlaying()
}

function settlePendingTarget() {
  const video = offlineMvVideoRef.value
  if (!video) return

  const pending = pendingVideoSeek
  pendingVideoSeek = null
  if (pending && !requestOfflineMvSeek(video, pending)) return

  const unresolvedTarget = revealTarget
  if (!unresolvedTarget || unresolvedTarget.generation !== mediaGeneration) return
  if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || video.seeking) return
  const target = {
    ...unresolvedTarget,
    time: clampOfflineMvSeekTime(unresolvedTarget.time, video.duration),
  }
  revealTarget = target
  const decision = decideOfflineMvSeekSettlement(
    video.currentTime,
    target.time,
    video.duration,
    targetTolerance(target),
    target.settleRetries,
    MAX_SETTLE_RETRIES,
  )
  if (decision === 'retry') {
    const retryTarget = { ...target, settleRetries: target.settleRetries + 1 }
    if (requestOfflineMvSeek(video, retryTarget)) revealOfflineMvTarget(video, retryTarget)
    return
  }
  if (decision === 'accept-available') {
    revealOfflineMvTarget(video, {
      ...target,
      time: clampOfflineMvSeekTime(video.currentTime, video.duration),
    })
    return
  }
  if (decision === 'stop') {
    void debugFileLog('offline-mv', 'seek-settle-stopped', {
      generation: mediaGeneration,
      source: player.currentTrack?.source,
      targetTime: target.time,
      currentTime: video.currentTime,
      duration: video.duration,
      retries: target.settleRetries,
    })
    // 失败局部化：只冷却当前段，轮询继续跑；冷却结束或目标变化后自动重试
    failedSeekLock = {
      generation: mediaGeneration,
      segmentKey: offlineMvSegmentKey(target.segment),
      until: performance.now() + FAILED_SEEK_COOLDOWN_MS,
    }
    offlineMv.playbackError = 'MV 画面同步失败，正在自动重试'
    clearPendingMediaWork()
    video.pause()
    offlineMv.stopActiveSegment()
    return
  }
  revealOfflineMvTarget(video, target)
}

function ensureOfflineMvPlaying() {
  const video = offlineMvVideoRef.value
  const generation = mediaGeneration
  if (!video || !offlineMv.segmentActive || player.seekPreviewTime !== null) return
  if (!player.audio.playing || player.audio.buffering) {
    cancelPlayAttempt(video)
    return
  }
  if (video.seeking || video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) return
  if (playPromise) return
  if (playConfirmed && !video.paused) {
    startupPending = false
    return
  }

  // ended 事件在部分机器上会丢（MV 导入扫描的同款实测事实），而对已结束的元素调 play() 按规范是从头重播，正是结尾锁要防的末帧闪跳。起播前按 ended 属性做状态兜底：引擎已到结尾就走和 ended 事件相同的锁段收尾（处理函数自带条件复查），绝不重启
  if (video.ended) {
    onOfflineMvEnded()
    return
  }

  if (loggedPlayAttemptGeneration !== generation) {
    loggedPlayAttemptGeneration = generation
    void debugFileLog('offline-mv', 'play-attempt', {
      generation,
      source: player.currentTrack?.source,
      readyState: video.readyState,
    })
  }
  const attempt = video.play()
  const attemptGeneration = ++playAttemptGeneration
  playPromise = attempt
  attempt.then(() => {
    if (generation !== mediaGeneration || attemptGeneration !== playAttemptGeneration) return
    playConfirmed = true
    activePlaybackGeneration = generation
    startupPending = false
    void debugFileLog('offline-mv', 'play-confirmed', {
      generation,
      source: player.currentTrack?.source,
    })
  }).catch((error: unknown) => {
    if (generation !== mediaGeneration || attemptGeneration !== playAttemptGeneration) return
    playConfirmed = false
    startupPending = false
    const now = Date.now()
    if (now - lastPlayFailureLogAt >= 5_000) {
      lastPlayFailureLogAt = now
      void debugFileLog('offline-mv', 'play-rejected', {
        generation,
        source: player.currentTrack?.source,
        error: error instanceof DOMException ? error.name : typeof error,
        readyState: video.readyState,
      })
    }
    // 切源 AbortError 由新代次作废；当前代次等待 canplay/seeked/下一轮校准重试。
  }).finally(() => {
    if (generation === mediaGeneration && attemptGeneration === playAttemptGeneration) playPromise = null
  })
}

function syncOfflineMvAt(songTime: number, previewing = false) {
  const track = player.currentTrack
  const video = offlineMvVideoRef.value
  if (!track || !video || !hasOfflineMv.value) return

  const result = offlineMv.resolveAtTime(songTime, track)
  if (result.play && result.segment) {
    // 该段处于失败冷却中：保持隐藏，不发起新 seek；冷却到期后本函数自然恢复尝试
    if (isSegmentSeekLocked(result.segment)) return
    const segmentKey = offlineMvSegmentKey(result.segment)
    if (endedMediaIdentity && endedMediaIdentity !== mediaIdentity.value) clearEndedSegment()
    if (endedSegmentKey && endedSegmentKey !== segmentKey) clearEndedSegment()
    if (endedMediaIdentity === mediaIdentity.value
      && shouldSuppressEndedOfflineMvSegment(endedSegmentKey, endedVideoTime, result.segment, result.videoTime)) {
      clearPendingMediaWork()
      video.pause()
      offlineMv.stopActiveSegment()
      return
    }
    if (endedSegmentKey === segmentKey) clearEndedSegment()

    if (previewing && !video.paused) video.pause()
    const target: VideoTarget = {
      generation: mediaGeneration,
      time: result.videoTime,
      previewing,
      segment: result.segment,
      settleRetries: 0,
    }
    const wasVisible = offlineMv.segmentActive
    const frameReady = requestOfflineMvSeek(video, target)
    offlineMv.activeSegment = result.segment
    if (wasVisible || frameReady) {
      revealOfflineMvTarget(video, target)
    } else {
      // 首次进入覆盖段时冻结目标，等该帧解码后再显示；启动期间轮询不追赶移动中的音频。
      startupPending = true
    }
    return
  }

  clearEndedSegment()
  clearPendingMediaWork()
  video.pause()
  offlineMv.stopActiveSegment()
}

function schedulePreviewSync(time: number) {
  pendingPreviewTime = time
  if (previewSyncTimer) return

  const elapsed = performance.now() - lastPreviewSyncAt
  const generation = mediaGeneration
  previewSyncTimer = setTimeout(() => {
    previewSyncTimer = null
    if (generation !== mediaGeneration) return
    lastPreviewSyncAt = performance.now()
    const latest = pendingPreviewTime
    pendingPreviewTime = null
    if (latest !== null) syncOfflineMvAt(latest, true)
  }, Math.max(0, PREVIEW_SYNC_INTERVAL_MS - elapsed))
}

function cancelPreviewSync() {
  pendingPreviewTime = null
  if (previewSyncTimer) {
    clearTimeout(previewSyncTimer)
    previewSyncTimer = null
  }
}

function stopSyncInterval() {
  if (syncInterval) {
    clearInterval(syncInterval)
    syncInterval = null
  }
}

function startSyncInterval() {
  stopSyncInterval()
  syncInterval = setInterval(() => {
    if (startupPending || playPromise) return
    syncOfflineMvAt(player.seekPreviewTime ?? player.audio.progress, player.seekPreviewTime !== null)
  }, 200)
}

function teardownMediaSession() {
  mediaGeneration++
  cancelPreviewSync()
  stopSyncInterval()
  clearPendingMediaWork()
  const video = offlineMvVideoRef.value
  video?.pause()
  offlineMv.stopActiveSegment()
  revealedIdentity.value = ''
}

function resetMediaSession() {
  teardownMediaSession()
  loggedPlayAttemptGeneration = -1
  lastPlayFailureLogAt = 0
  clearEndedSegment()
  clearFailedSeekLock()
  offlineMv.playbackError = null
  const video = offlineMvVideoRef.value
  void debugFileLog('offline-mv', 'session-reset', {
    generation: mediaGeneration,
    source: player.currentTrack?.source,
    enabled: offlineMv.enabled,
    hasVideo: hasOfflineMv.value,
  })
  if (!video || !hasOfflineMv.value) return

  // 同路径的两首歌也必须开启新媒体会话，清除旧曲目的 seek/play/ended 状态。
  video.load()
  syncOfflineMvAt(player.seekPreviewTime ?? player.audio.progress, player.seekPreviewTime !== null)
  startSyncInterval()
}

watch([mediaIdentity, offlineMvVideoRef], resetMediaSession, { immediate: true, flush: 'post' })

watch([() => player.audio.playing, () => player.audio.buffering], ([playing, buffering]) => {
  const video = offlineMvVideoRef.value
  if (!video) return
  if (!playing || buffering) {
    cancelPlayAttempt(video)
    return
  }
  if (!offlineMv.segmentActive && !startupPending) {
    syncOfflineMvAt(player.audio.progress)
  }
  ensureOfflineMvPlaying()
})

// 拖动时合并高频 mousemove，只解码最新目标帧，避免连续 currentTime 赋值堆积。
watch(() => player.seekPreviewTime, (time) => {
  if (time === null) {
    cancelPreviewSync()
    return
  }
  schedulePreviewSync(time)
}, { flush: 'sync' })

// 释放或点击进度条后立即同步一次，不再等待最多 200ms 的轮询。
watch(() => player.seekVersion, () => {
  cancelPreviewSync()
  startupPending = false
  // 用户显式 seek 是新的播放意图：解除段级失败冷却，允许立即重试
  clearFailedSeekLock()
  if (!syncInterval && hasOfflineMv.value && offlineMvVideoRef.value) {
    // 媒体 error 后轮询已停：把用户 seek 当作恢复入口，重建媒体会话（reload + 重启轮询）
    resetMediaSession()
    return
  }
  syncOfflineMvAt(player.audio.progress)
}, { flush: 'post' })

function onOfflineMvMetadataReady() {
  settlePendingTarget()
}

function onOfflineMvCanPlay() {
  settlePendingTarget()
  ensureOfflineMvPlaying()
}

function onOfflineMvSeeked() {
  settlePendingTarget()
  ensureOfflineMvPlaying()
}

function onOfflineMvPlaying() {
  playConfirmed = true
  activePlaybackGeneration = mediaGeneration
  startupPending = false
  waitingLogged = false
  // 真实开始播放 = 故障已解除，清掉编辑面板的播放错误提示
  offlineMv.playbackError = null
}

function onOfflineMvWaiting() {
  playConfirmed = false
  if (waitingLogged) return
  waitingLogged = true
  const video = offlineMvVideoRef.value
  void debugFileLog('offline-mv', 'waiting', {
    generation: mediaGeneration,
    source: player.currentTrack?.source,
    readyState: video?.readyState,
    networkState: video?.networkState,
  })
}

function onOfflineMvError() {
  const video = offlineMvVideoRef.value
  if (!video) return
  // UI 提醒（全局通知）与 err 日志配对：普通播放中视频消失必须有可见告知
  void errorFileLog('offline-mv', 'video-error', {
    generation: mediaGeneration,
    source: player.currentTrack?.source,
    code: video.error?.code,
    readyState: video.readyState,
    networkState: video.networkState,
  })
  notice.push('MV 视频加载失败，拖动进度条或切歌后重试', { type: 'error' })
  // 元素级解码错误：继续 seek 无意义，停轮询等待恢复入口，切歌/换源走 resetMediaSession，用户显式 seek 走 seekVersion watch 的会话重建
  offlineMv.playbackError = 'MV 视频加载失败，拖动进度条或切歌后重试'
  clearPendingMediaWork()
  stopSyncInterval()
  offlineMv.stopActiveSegment()
}

// 仅当前媒体代次真正开始播放后产生的 ended 才能锁段，旧视频延迟事件不得影响新歌。
function onOfflineMvEnded() {
  const video = offlineMvVideoRef.value
  if (!video?.ended || !offlineMv.segmentActive || activePlaybackGeneration !== mediaGeneration) return
  endedMediaIdentity = mediaIdentity.value
  endedSegmentKey = offlineMv.activeSegment ? offlineMvSegmentKey(offlineMv.activeSegment) : null
  endedVideoTime = video.currentTime
  void debugFileLog('offline-mv', 'ended', {
    generation: mediaGeneration,
    source: player.currentTrack?.source,
    videoTime: endedVideoTime.toFixed(2),
  })
  clearPendingMediaWork()
  offlineMv.stopActiveSegment()
}

function stopOfflineMvSync() {
  teardownMediaSession()
}

onUnmounted(stopOfflineMvSync)
</script>

<template>
  <Transition name="fade">
    <div class="offline-mv-player" v-show="offlineMvVisible">
      <video
        :key="mediaIdentity"
        ref="offlineMvVideoRef"
        :src="offlineMvVideoSrcAttr"
        preload="auto"
        playsinline
        muted
        @loadedmetadata="onOfflineMvMetadataReady"
        @loadeddata="onOfflineMvMetadataReady"
        @canplay="onOfflineMvCanPlay"
        @playing="onOfflineMvPlaying"
        @waiting="onOfflineMvWaiting"
        @error="onOfflineMvError"
        @ended="onOfflineMvEnded"
        @seeked="onOfflineMvSeeked"
      />
    </div>
  </Transition>
</template>

<style scoped lang="scss">
.offline-mv-player {
  position: absolute;
  inset: 0;
  z-index: 0;
  overflow: hidden;
  pointer-events: none;

  video {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
}

.fade-enter-active { transition: opacity 0.3s; }
.fade-leave-active { transition: opacity 0.2s; }
.fade-enter-from,
.fade-leave-to { opacity: 0; }
</style>
