<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'
import { frontendErrorLog, setPlayerWindowMode } from '@/overlay/commands'
import { emitToWindow, listenWindow } from '@/services/tauriEvents'
import MusicWidgetSurface, { type MusicWidgetPlayMode } from '@/components/player/MusicWidgetSurface.vue'
import { acceptsAuxEnvelope, AUX_EVENTS, type AuxActionMessage, type AuxEnvelope, type MiniPlayerProjection } from '@/overlay/protocol'
import AppBackground from '@/components/layout/AppBackground.vue'
import { DEFAULT_BACKGROUND_SPEC } from '@/utils/appBackground'

const appWindow = getCurrentWebviewWindow()
const projection = ref<MiniPlayerProjection | null>(null)
const seekPreview = ref<number | null>(null)
const syncFailed = ref(false)
const restorePending = ref(false)
const restoreFailed = ref(false)
const lastSeqBySource = new Map<string, number>()
const unlistens: Array<() => void> = []
let disposed = false
let actionSeq = 0
let volumeTimer: ReturnType<typeof setTimeout> | null = null
let pendingVolume: number | null = null

const track = computed(() => projection.value?.track)
// 背景跟主窗口同一套设置，经投影过来；没收到投影前按默认档，露出自己的浅青底色
const background = computed(() => projection.value?.background ?? DEFAULT_BACKGROUND_SPEC)
const position = computed(() => seekPreview.value ?? projection.value?.position ?? 0)

function logError(message: string) {
  void frontendErrorLog(`[mini-player] ${message}`)
}
function applyEnvelope(message: AuxEnvelope<MiniPlayerProjection>) {
  if (!acceptsAuxEnvelope(lastSeqBySource, message)) return
  lastSeqBySource.set(message.source, message.seq)
  projection.value = message.payload
  syncFailed.value = false
}
function sendAction(message: AuxActionMessage) {
  actionSeq = Math.max(actionSeq + 1, Date.now() * 1000)
  void emitToWindow('main', AUX_EVENTS.action, { source: appWindow.label, seq: actionSeq, payload: message } satisfies AuxEnvelope<AuxActionMessage>).catch((error: unknown) => {
    syncFailed.value = true
    logError(`action-failed action=${message.action} error=${String(error)}`)
  })
}
function setVolume(volume: number) {
  pendingVolume = volume
  if (volumeTimer) return
  volumeTimer = setTimeout(() => {
    volumeTimer = null
    if (pendingVolume === null) return
    sendAction({ role: 'miniPlayer', action: 'setVolume', volume: pendingVolume })
    pendingVolume = null
  }, 40)
}
function previewSeek(value: number) {
  seekPreview.value = value
}
function seek(value: number) {
  seekPreview.value = null
  sendAction({ role: 'miniPlayer', action: 'seek', position: value })
}
async function restoreMain() {
  if (restorePending.value) return
  restorePending.value = true
  restoreFailed.value = false
  try {
    await setPlayerWindowMode('main')
  } catch (error) {
    restoreFailed.value = true
    logError(`restore-failed error=${String(error)}`)
    setTimeout(() => { restoreFailed.value = false }, 500)
  } finally {
    restorePending.value = false
  }
}
function startDrag(event: MouseEvent) {
  const target = event.target as Element
  if (target.closest('button, .slider, .edge-resize')) return
  void appWindow.startDragging()
}
function resize(direction: 'West' | 'East', event: PointerEvent) {
  event.preventDefault()
  void appWindow.startResizeDragging(direction)
}

onMounted(async () => {
  const results = await Promise.allSettled([
    listenWindow<AuxEnvelope<MiniPlayerProjection>>(AUX_EVENTS.bootstrap, event => applyEnvelope(event.payload)),
    listenWindow<AuxEnvelope<MiniPlayerProjection>>(AUX_EVENTS.state, event => applyEnvelope(event.payload)),
    listenWindow(AUX_EVENTS.shown, () => { void emitToWindow('main', AUX_EVENTS.ready, { role: 'miniPlayer' }) }),
  ])
  const granted = results.filter((result): result is PromiseFulfilledResult<() => void> => result.status === 'fulfilled').map(result => result.value)
  if (disposed || results.some(result => result.status === 'rejected')) {
    for (const unlisten of granted) unlisten()
    syncFailed.value = true
    logError('listener-install-failed')
    return
  }
  unlistens.push(...granted)
  let attempts = 0
  const sendReady = () => {
    if (disposed || projection.value !== null || attempts >= 10) {
      if (!disposed && projection.value === null) {
        syncFailed.value = true
        logError('projection-timeout')
      }
      return
    }
    attempts += 1
    void emitToWindow('main', AUX_EVENTS.ready, { role: 'miniPlayer' }).catch((error: unknown) => {
      syncFailed.value = true
      logError(`ready-failed attempt=${attempts} error=${String(error)}`)
    })
    setTimeout(sendReady, 1000)
  }
  sendReady()
})

onBeforeUnmount(() => {
  disposed = true
  if (volumeTimer) clearTimeout(volumeTimer)
  for (const unlisten of unlistens) unlisten()
})
</script>

<template>
  <div class="mini-player" @mousedown.left="startDrag">
    <AppBackground :spec="background" :cover="track?.cover ?? null" style="inset: -1px" />
    <MusicWidgetSurface
      :title="track?.title ?? '暂无曲目'"
      :artist="track?.artist ?? 'NO TRACK DATA'"
      :cover="track?.cover ?? null"
      :position="position"
      :duration="projection?.duration ?? 0"
      :playing="projection?.desiredPlaying ?? false"
      :volume="projection?.volume ?? 1"
      :playMode="projection?.playMode ?? 'sequential'"
      :liked="projection?.liked ?? false"
      :buffering="projection?.buffering ?? false"
      :bufferedRanges="projection?.bufferedRanges ?? []"
      :seekable="projection?.seekable ?? true"
      :playError="projection?.playError ?? false"
      :canControl="track !== null && projection !== null"
      :coverInteractive="false"
      :syncFailed="syncFailed"
      @previewSeek="previewSeek"
      @seek="seek"
      @setVolume="setVolume"
      @setPlaying="sendAction({ role: 'miniPlayer', action: 'setPlaying', playing: $event })"
      @setLiked="sendAction({ role: 'miniPlayer', action: 'setLiked', liked: $event })"
      @setPlayMode="sendAction({ role: 'miniPlayer', action: 'setPlayMode', mode: $event as MusicWidgetPlayMode })"
      @playPrev="sendAction({ role: 'miniPlayer', action: 'playPrev' })"
      @playNext="sendAction({ role: 'miniPlayer', action: 'playNext' })"
    >
      <template #tail>
        <button class="surface-tail-btn restore-btn" :class="{ pending: restorePending, failed: restoreFailed }" aria-label="还原主窗口" @click.stop="restoreMain">
          <svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path d="M4 8V4h4M4.5 4.5l5 5M20 16v4h-4m3.5-.5-5-5M16 4h4v4m-.5-3.5-5 5M8 20H4v-4m.5 3.5 5-5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="square"/></svg>
        </button>
      </template>
    </MusicWidgetSurface>
    <div class="edge-resize edge-left" @pointerdown="resize('West', $event)" @mousedown.stop></div>
    <div class="edge-resize edge-right" @pointerdown="resize('East', $event)" @mousedown.stop></div>
  </div>
</template>

<style scoped lang="scss">
// 默认档的浅青底色经 --app-background-base 交给 AppBackground，窗口根保持透明；AppBackground 外扩 1px 由根裁切，缩放/DPI 下不露底色缝
.mini-player { width: 100%; height: 100%; position: relative; overflow: hidden; --app-background-base: rgba(225, 240, 240, 1); }
.mini-player :deep(.music-widget) { z-index: 1; }
// mini 的曲绘没有点击动作，让按下事件直接落到窗口拖动层；同时也覆盖无曲目时 disabled button 不冒泡的情况。
.mini-player :deep(.cover:not(.interactive)) { pointer-events: none; }
.edge-resize { position: absolute; top: 0; bottom: 0; width: 7px; z-index: 30; cursor: ew-resize; }
.edge-left { left: 0; }
.edge-right { right: 0; }
.restore-btn { padding: 0; border: 0; }
// 图形本身四向伸展，放大到 22px 后仍以 grid 中心为锚，不靠外框制造视觉边界。
.restore-btn svg { width: 22px; height: 22px; margin: auto; transform: translateY(-1px); }
.restore-btn.pending { opacity: .45; pointer-events: none; }
.restore-btn.failed { color: #c42b1c; animation: restore-shake .5s; }
@keyframes restore-shake { 0%,100% { transform: translateX(0); } 20% { transform: translateX(-3px); } 40% { transform: translateX(3px); } 60% { transform: translateX(-2px); } 80% { transform: translateX(2px); } }
</style>
