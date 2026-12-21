<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { writeText } from '@tauri-apps/plugin-clipboard-manager'
import { listenTauri, type UnlistenFn } from '@/services/tauriEvents'
import { THUMBBAR_EVENTS } from '@/platform/useThumbbarEvents'
import TrackCollectionPanel from '@/components/shared/TrackCollectionPanel.vue'
import { useDownloadStore } from '@/stores/downloadStore'
import { useNoticeStore } from '@/stores/noticeStore'
import { usePlayerStore } from '@/stores/playerStore'
import { errorFileLog } from '@/utils/debug'
import type { Track } from '@/types/track'

export interface TrackContextMenuTarget {
  track: Track
  x: number
  y: number
  play: () => void | Promise<void>
  remove?: () => void
  unavailableLocal?: boolean
}

const props = defineProps<{
  target: TrackContextMenuTarget | null
}>()

const emit = defineEmits<{
  close: []
  collectionApplied: []
}>()

const player = usePlayerStore()
const downloads = useDownloadStore()
const notice = useNoticeStore()
const panelRef = ref<HTMLElement | null>(null)
const left = ref(0)
const top = ref(0)
const opensUpward = ref(false)
const alignsRight = ref(false)
const positioned = ref(false)
const collectionOpen = ref(false)
const collectionTrack = ref<Track | null>(null)

async function position() {
  positioned.value = false
  await nextTick()
  const panel = panelRef.value
  const target = props.target
  if (!panel || !target) return
  const margin = 12
  const shadow = 10
  const rect = panel.getBoundingClientRect()
  alignsRight.value = target.x + rect.width + shadow + margin > window.innerWidth
  opensUpward.value = target.y + rect.height + shadow + margin > window.innerHeight
  const maxLeft = window.innerWidth - rect.width - shadow - margin
  const maxTop = window.innerHeight - rect.height - shadow - margin
  left.value = Math.min(
    Math.max(margin, alignsRight.value ? target.x - rect.width : target.x),
    maxLeft,
  )
  top.value = Math.min(
    Math.max(margin, opensUpward.value ? target.y - rect.height : target.y),
    maxTop,
  )
  positioned.value = true
}

watch(() => props.target, target => {
  if (target) void position()
  else positioned.value = false
})

function close() {
  emit('close')
}

function play() {
  const action = props.target?.play
  close()
  if (action) void action()
}

async function queueNext() {
  const track = props.target?.track
  close()
  if (!track) return
  await player.queueNext(track)
  notice.push('已添加到下一首播放')
}

function openCollection() {
  const track = props.target?.track
  if (!track) return
  // 全屏收藏面板接管曲目快照后，右键菜单立即按弱存活规则退场；两层 UI 不叠着活
  collectionTrack.value = track
  collectionOpen.value = true
  close()
}

function closeCollection() {
  collectionOpen.value = false
  collectionTrack.value = null
}

async function download() {
  const track = props.target?.track
  close()
  if (!track || track.source === 'local') return
  const result = await downloads.enqueue(track)
  if (result === 'queued') notice.push('已加入下载队列')
  else if (result === 'busy') notice.push('这首歌正在下载')
  else if (result === 'completed') notice.push('这首歌已经下载完成')
  else notice.push('当前来源无法下载这首歌', { type: 'error' })
}

async function copyInfo() {
  const track = props.target?.track
  close()
  if (!track) return
  const text = `${track.title} - ${track.artist}`
  try {
    await writeText(text)
    notice.push('已复制歌曲信息')
  } catch (error) {
    notice.push('复制歌曲信息失败', { type: 'error' })
    void errorFileLog('track-menu', 'copy-failed', { error: String(error) })
  }
}

function removeLocal() {
  const action = props.target?.remove
  close()
  action?.()
}

function onPointerDown(event: PointerEvent) {
  if (!props.target || collectionOpen.value) return
  const target = event.target as Element | null
  if (!target?.closest('.track-context-menu')) close()
}

function closeWeakMenu() {
  if (props.target && !collectionOpen.value) close()
}

// 单曲菜单是弱存活：除了菜单自己的点击，任何新的操作意图都让它立即让位。pointerdown 覆盖鼠标/触控，keydown 覆盖快捷键，播放器状态 watch 覆盖媒体键、thumbbar 与托盘这类不经过 DOM 的命令；收藏全屏面板是强交互，打开期间不受影响
watch(
  () => [
    player.currentIndex,
    player.audio.playing,
    player.audio.volume,
    player.playMode,
    player.widgetState,
    player.queue.length,
    player.seekVersion,
  ],
  closeWeakMenu,
)

let commandUnlistens: UnlistenFn[] = []
let commandListenerActive = false

onMounted(() => {
  commandListenerActive = true
  document.addEventListener('pointerdown', onPointerDown, true)
  document.addEventListener('scroll', closeWeakMenu, true)
  window.addEventListener('keydown', closeWeakMenu, true)
  window.addEventListener('resize', closeWeakMenu)
  window.addEventListener('blur', closeWeakMenu)
  for (const event of THUMBBAR_EVENTS) {
    void listenTauri(event, closeWeakMenu).then(unlisten => {
      if (commandListenerActive) commandUnlistens.push(unlisten)
      else unlisten()
    })
  }
})

onBeforeUnmount(() => {
  commandListenerActive = false
  document.removeEventListener('pointerdown', onPointerDown, true)
  document.removeEventListener('scroll', closeWeakMenu, true)
  window.removeEventListener('keydown', closeWeakMenu, true)
  window.removeEventListener('resize', closeWeakMenu)
  window.removeEventListener('blur', closeWeakMenu)
  for (const unlisten of commandUnlistens) unlisten()
  commandUnlistens = []
})
</script>

<template>
  <Teleport to="body">
    <Transition name="track-menu">
      <div
        v-if="target"
        class="track-menu-stage"
        :class="{ positioned, upward: opensUpward, rightward: alignsRight }"
        :style="{ left: `${left}px`, top: `${top}px` }"
      >
        <div class="track-menu-shadow"></div>
        <div
          ref="panelRef"
          class="track-context-menu context-panel"
          @contextmenu.prevent
        >
          <template v-if="target.unavailableLocal">
            <button class="menu-item" @click="copyInfo">
              <svg class="menu-icon copy" viewBox="0 0 24 24"><rect x="8" y="4" width="11" height="14"/><path d="M16 18v2H5V7h3"/></svg>
              <span>复制歌曲信息</span>
            </button>
            <button class="menu-item danger" @click="removeLocal">
              <svg class="menu-icon remove" viewBox="0 0 24 24"><path d="M5 12h14"/></svg>
              <span>从列表移除</span>
            </button>
          </template>
          <template v-else>
            <button class="menu-item" @click="play">
              <svg class="menu-icon play" viewBox="0 0 24 24"><path d="M8 5l11 7-11 7z"/></svg>
              <span>播放</span>
            </button>
            <button class="menu-item" @click="queueNext">
              <svg class="menu-icon next" viewBox="0 0 24 24"><path d="M7 5l9 7-9 7M18 5v14"/></svg>
              <span>下一首播放</span>
            </button>
            <button class="menu-item" @click="openCollection">
              <svg class="menu-icon add" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>
              <span>添加到收藏夹</span>
            </button>
            <button class="menu-item" :disabled="target.track.source === 'local'" @click="download">
              <svg class="menu-icon download" viewBox="0 0 24 24"><path d="M12 4v11M7.5 11l4.5 4.5 4.5-4.5M5 20h14"/></svg>
              <span>下载</span>
            </button>
            <button class="menu-item" @click="copyInfo">
              <svg class="menu-icon copy" viewBox="0 0 24 24"><rect x="8" y="4" width="11" height="14"/><path d="M16 18v2H5V7h3"/></svg>
              <span>复制完整歌名</span>
            </button>
          </template>
        </div>
      </div>
    </Transition>
  </Teleport>

  <TrackCollectionPanel
    :open="collectionOpen"
    :track="collectionTrack"
    @close="closeCollection"
    @applied="emit('collectionApplied')"
  />
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

.track-menu-stage {
  position: fixed;
  z-index: $z-float-menu;
  width: 196px;
  visibility: hidden;
  pointer-events: none;
  transform-origin: top left;

  &.positioned {
    visibility: visible;
    pointer-events: auto;
  }

  &.upward {
    transform-origin: bottom left;
  }

  &.rightward {
    transform-origin: top right;
  }

  &.upward.rightward {
    transform-origin: bottom right;
  }
}

.track-menu-shadow {
  position: absolute;
  top: 0;
  left: 0;
  width: 100%;
  height: 100%;
  background: rgba(18, 20, 20, 0.97);
  box-shadow: 10px 10px 0 rgba(0, 0, 0, 0.32);
  transform-origin: inherit;
  pointer-events: none;
}

.track-context-menu {
  position: relative;
  z-index: 1;
  width: 100%;
  padding: 5px 0;
  overflow: hidden;
  background: rgba(18, 20, 20, 0.97);
  border-left: 4px solid #eedb4d;
  color: white;
  transform-origin: inherit;
}

.menu-item {
  width: 100%;
  height: 38px;
  padding: 0 14px 0 11px;
  display: flex;
  align-items: center;
  gap: 12px;
  color: rgba(255, 255, 255, 0.76);
  text-align: left;
  font: 12px $font-cn-bold;
  transition: background 0.18s, color 0.18s, padding-left 0.22s cubic-bezier(0.16, 1, 0.3, 1);

  &:hover:not(:disabled) {
    padding-left: 16px;
    background: white;
    color: black;
  }

  &:disabled {
    opacity: 0.24;
    cursor: default;
  }

  &.danger { color: #ff5a48; }
  &.danger:hover { background: #c42b1c; color: white; }
}

.menu-icon {
  width: 20px;
  height: 20px;
  flex-shrink: 0;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.65;
  stroke-linecap: square;
  stroke-linejoin: miter;

  &.play { fill: currentColor; stroke: none; }
}

.track-menu-enter-active,
.track-menu-leave-active {
  transition: opacity 0.18s linear, transform 0.28s cubic-bezier(0.16, 1, 0.3, 1);

  .track-context-menu {
    transition: clip-path 0.28s cubic-bezier(0.16, 1, 0.3, 1);
  }

  .track-menu-shadow {
    transition: transform 0.28s cubic-bezier(0.16, 1, 0.3, 1);
  }
}

.track-menu-enter-from,
.track-menu-leave-to {
  opacity: 0;
  transform: translateY(-8px);

  &.upward { transform: translateY(8px); }

  .track-context-menu { clip-path: inset(0 0 100% 0); }
  .track-menu-shadow { transform: scaleY(0); }

  &.upward .track-context-menu { clip-path: inset(100% 0 0 0); }
}

.track-menu-enter-to,
.track-menu-leave-from {
  opacity: 1;
  transform: none;

  .track-context-menu { clip-path: inset(0); }
  .track-menu-shadow { transform: scaleY(1); }
}
</style>
