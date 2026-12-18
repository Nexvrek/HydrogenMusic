<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { usePlayerStore } from '@/stores/playerStore'
import { useLibraryStore } from '@/stores/libraryStore'
import { useLikeStore } from '@/stores/likeStore'
import { usePluginRegistryStore } from '@/stores/pluginRegistryStore'
import { trackKey } from '@/utils/trackKey'
import { getArtists } from '@/utils/trackInfo'
import { navigateToArtist } from '@/utils/navigation'
import ScrollArea from '@/components/shared/ScrollArea.vue'
import { useSweepCursor } from '@/composables/useSweepCursor'
import MusicWidgetSurface from '@/components/player/MusicWidgetSurface.vue'
import AppBackground from '@/components/layout/AppBackground.vue'
import { useAppBackgroundSpec } from '@/services/appBackgroundSpec'
import type { Track } from '@/types/track'

// 当前曲目与曲绘走 props，父级摘下子树后内容会冻结到离场过渡播完。
const props = defineProps<{ currentTrack: Track; cover: string | null }>()
const backgroundSpec = useAppBackgroundSpec()
const player = usePlayerStore()
const library = useLibraryStore()
const like = useLikeStore()
const registry = usePluginRegistryStore()
const isLiked = computed(() => like.isLiked(props.currentTrack))

function setLiked(liked: boolean) {
  if (liked) like.like(props.currentTrack)
  else like.unlike(props.currentTrack)
}

const localAvailability = computed(() => new Map(library.tracks.map(t => [trackKey(t), !!t.unavailable])))
const usablePlugins = computed(() => new Set(registry.usable.map(p => p.id)))
function isUnavailable(track: { id: string; source: string; playable?: boolean; unavailable?: unknown }): boolean {
  if (track.playable === false) return true
  if (track.source === 'local') return localAvailability.value.get(trackKey(track)) ?? !!track.unavailable
  return !usablePlugins.value.has(track.source)
}
function playQueueTrack(index: number, track: { id: string; source: string; playable?: boolean }) {
  if (!isUnavailable(track)) void player.playFromQueue(index, 'queue-panel')
}

const playlistOpen = ref(false)
const playlistScrollRef = ref<InstanceType<typeof ScrollArea> | null>(null)
// hover 黑条的宿主。用自己的一层而不是 ScrollArea 内部的 .scroll-content：那个在组件里面，scoped 样式选不中它，只能靠 :deep 把 mixin 的四条规则拆开抄一遍。这一层随内容一起滚，坐标换算要的就是这个；面板是组件挂载之后才挂上的（v-if 只翻一次），挂载那一刻组件早就 mounted 过了，所以 useSweepCursor 跟着 ref 走而不是等 onMounted
const playlistItemsRef = ref<HTMLElement | null>(null)
useSweepCursor(playlistItemsRef, '.playlist-item')
const playlistMounted = ref(false)

// 面板在空闲时静默挂上，藏在高度为 0 的裁切层里，不等用户第一次点开。点开时才挂的话，面板里的背景层也是那一刻才建：图片要先预载、再从透明淡入 0.6s，这段时间露出的是面板自己的浅青底色，第一次打开看到的就是一块白底慢慢褪掉。不直接在 setup 里挂：启动那一刻主窗口在忙着 hydrate 与首屏，让它排在空闲时
let idleMountHandle = 0
onMounted(() => {
  idleMountHandle = requestIdleCallback(() => { playlistMounted.value = true }, { timeout: 2000 })
})
onBeforeUnmount(() => cancelIdleCallback(idleMountHandle))

// 虚拟滚动：只把看得见的那一屏铺出来，总高度靠上下两块 padding 撑。滚动条长度、滚动距离、scrollTop 全都照旧准确，外面感知不到区别。
// 为什么非做不可：队列几百首时每行 11 个节点、两个绝对定位层、一个 clip-path，近四千个节点全都参与滚动渲染。性能面板实测渲染占掉一半而脚本只占 5%，在 hover 那条路上怎么优化都没用，得把真正参与渲染的行数降下来。
const ROW_HEIGHT_FALLBACK = 40
// 视口上下各多铺几行，快速滚动时不至于先露白再补上
const OVERSCAN = 8

const scrollTop = ref(0)
const viewportHeight = ref(450)
// 行高量出来不写死：歌名歌手都是 nowrap 加省略号、不换行，所以它确实固定，但具体多少由字体和 padding 决定，写死会跟着样式漂
const rowHeight = ref(ROW_HEIGHT_FALLBACK)

const visibleRange = computed(() => {
  const total = player.activeQueue.length
  const height = rowHeight.value
  const start = Math.max(0, Math.floor(scrollTop.value / height) - OVERSCAN)
  const span = Math.ceil(viewportHeight.value / height) + OVERSCAN * 2
  return { start, end: Math.min(total, start + span) }
})

// 带上原始下标：播放和删除都按它定位，不能用切片后的位置
const visibleEntries = computed(() => {
  const { start, end } = visibleRange.value
  return player.activeQueue.slice(start, end).map((track, offset) => ({ track, index: start + offset }))
})

const padTop = computed(() => visibleRange.value.start * rowHeight.value)
const padBottom = computed(() =>
  Math.max(0, (player.activeQueue.length - visibleRange.value.end) * rowHeight.value),
)

let scrollFrame = 0
function onPlaylistScroll() {
  if (scrollFrame) return
  scrollFrame = requestAnimationFrame(() => {
    scrollFrame = 0
    const el = playlistScrollRef.value?.el
    if (el) scrollTop.value = el.scrollTop
  })
}

// 面板是按需挂载的，滚动元素要等它出现才绑得上
watch(playlistScrollRef, (area, previous) => {
  previous?.el?.removeEventListener('scroll', onPlaylistScroll)
  area?.el?.addEventListener('scroll', onPlaylistScroll, { passive: true })
})

// 视口高度与行高都从真实 DOM 取一次，取不到就沿用上次的值。行高必须带小数：offsetHeight 是四舍五入的整数，而上方留白是按"行号乘行高"撑出来的，每行差半像素，滚过几十行之后留白就和真实内容对不上了。黑条的位置是实测每行真实位置得来的，两套数一错位，同一首歌在滚动前后算出来的位置就不一样，黑条记着旧值，换算到新坐标里落在偏下的地方，一动鼠标就从下面追上来
function syncViewport() {
  const el = playlistScrollRef.value?.el
  if (el && el.clientHeight > 0) viewportHeight.value = el.clientHeight
  const first = playlistItemsRef.value?.querySelector('.playlist-item') as HTMLElement | null
  const height = first?.getBoundingClientRect().height ?? 0
  if (height > 0) rowHeight.value = height
}

function togglePlaylist() {
  playlistOpen.value = !playlistOpen.value
  if (!playlistOpen.value) return
  playlistMounted.value = true
  void nextTick(() => {
    syncViewport()
    scrollToActive()
    // 量完行高可能改了可见区间，等它重新铺一遍再定位一次，不然差几行
    void nextTick(scrollToActive)
  })
}
async function removeQueueTrack(index: number) {
  if (player.activeQueue.length === 1) {
    playlistOpen.value = false
    await nextTick()
  }
  player.removeFromQueue(index)
}
// 面板常驻，而且始终是完整高度，所以随时就能把位置摆好：不用等展开动画跑完再滚过去，拉开的那一刻已经停在当前这首上。高度动画交给外面那层裁，面板自己的高度保持不变：让面板本身塌成 0 的话，clientHeight 归零，浏览器会把 scrollTop 一并丢掉。位置按下标算而不去找那一行：虚拟滚动下当前这首很可能压根没铺出来
function scrollToActive() {
  const el = playlistScrollRef.value?.el
  if (!el) return
  const index = player.activeQueue.findIndex(
    track => track.queueEntryId === props.currentTrack.queueEntryId,
  )
  const centered = index * rowHeight.value - el.clientHeight / 2 + rowHeight.value / 2
  el.scrollTop = index < 0 ? 0 : Math.max(0, centered)
  // 立刻同步，别等 scroll 事件：那要到下一帧才来，中间会有一帧铺的还是旧区间
  scrollTop.value = el.scrollTop
}
function onDocumentClick(e: MouseEvent) {
  if (!playlistOpen.value) return
  const target = e.target as Node
  if (document.querySelector('.playlist-panel')?.contains(target) || document.querySelector('.playlist-btn')?.contains(target)) return
  playlistOpen.value = false
}
onMounted(() => document.addEventListener('click', onDocumentClick, true))
onBeforeUnmount(() => {
  document.removeEventListener('click', onDocumentClick, true)
  playlistScrollRef.value?.el?.removeEventListener('scroll', onPlaylistScroll)
  if (scrollFrame) cancelAnimationFrame(scrollFrame)
})
</script>

<template>
  <div class="music-widget-host">
    <!-- 小组件条与悬浮播放器同样套用主窗口那套背景，默认档的浅青底色经 --app-background-base 交给 AppBackground 自己铺 -->
    <div class="music-widget-frame">
      <!-- 外扩 1px 给缩放动画的合成层留余量，由 frame 的 overflow hidden 裁掉，避免主窗口启动缩放时层边界取整露底 -->
      <AppBackground :spec="backgroundSpec" :cover="cover" style="inset: -1px" />
      <MusicWidgetSurface
        :title="currentTrack.title"
        :artist="currentTrack.artist"
        :cover="cover"
        :position="player.audio.progress"
        :duration="player.audio.duration"
        :playing="player.desiredPlaying"
        :volume="player.audio.volume"
        :playMode="player.playMode"
        :liked="isLiked"
        :bufferedRanges="player.networkBufferedRanges"
        :buffering="player.networkBuffering"
        :playError="player.playError"
        :seekable="player.seekable"
        @cover="player.widgetState = false"
        @previewSeek="player.previewSeek"
        @seek="player.seekPreservingPlayback"
        @setVolume="player.audio.setVolume"
        @setPlaying="$event ? player.resumePlayback('widget') : player.pausePlayback()"
        @setLiked="setLiked"
        @setPlayMode="player.setPlayMode($event)"
        @playPrev="player.playPrev({ kind: 'user-transport', surface: 'widget' })"
        @playNext="player.playNext({ kind: 'user-transport', surface: 'widget' })"
      >
        <template #artist>
          <template v-if="getArtists(currentTrack).length">
            <template v-for="(ar, i) in getArtists(currentTrack)" :key="ar.id">
              <span class="artist-link" @click.stop="navigateToArtist(ar.id, currentTrack.source)">{{ ar.name }}</span><span v-if="i < getArtists(currentTrack).length - 1"> / </span>
            </template>
          </template>
          <template v-else>{{ currentTrack.artist }}</template>
        </template>
        <template #tail>
          <button class="surface-tail-btn playlist-btn" @click.stop="togglePlaylist">
            <svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg"><path d="M3 6h18M3 12h18M3 18h18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>
          </button>
        </template>
      </MusicWidgetSurface>
    </div>

    <div class="playlist-wrap" :class="{ open: playlistOpen }">
      <div v-if="playlistMounted" class="playlist-panel" @click.stop>
        <AppBackground class="playlist-bg" :spec="backgroundSpec" :cover="cover" />
        <div class="playlist-header"><span class="playlist-title">当前播放</span><span class="playlist-count">{{ player.activeQueue.length }} 首</span></div>
        <div class="playlist-scroll-wrap">
          <ScrollArea ref="playlistScrollRef" class="playlist-scroll-inner">
            <div class="playlist-items" ref="playlistItemsRef" :style="{ paddingTop: `${padTop}px`, paddingBottom: `${padBottom}px` }">
              <div v-for="{ track, index } in visibleEntries" :key="track.queueEntryId ?? `${track.source}:${track.id}`" class="playlist-item" :class="{ active: track.queueEntryId === currentTrack.queueEntryId, unavailable: isUnavailable(track) }" :aria-disabled="isUnavailable(track)" @click="playQueueTrack(index, track)">
                <div class="layer layer-base"><div class="item-info"><span class="item-name">{{ track.title }}</span><span class="item-artist">{{ track.artist }}</span></div><button class="item-remove" @click.stop="removeQueueTrack(index)">×</button></div>
                <div class="layer layer-mask"><div class="item-info"><span class="item-name">{{ track.title }}</span><span class="item-artist">{{ track.artist }}</span></div><button class="item-remove" @click.stop="removeQueueTrack(index)">×</button></div>
              </div>
            </div>
          </ScrollArea>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;
@use '@/assets/styles/arknights' as *;
// 浅青底色交给 AppBackground 的底基（--app-background-base），宿主本身透明；背景层和底色在同一层里裁切，缩放动画不会从宿主底色露缝
.music-widget-host { width: 100%; height: 100%; position: relative; --app-background-base: rgba(225, 240, 240, 1); }
.music-widget-frame { position: absolute; inset: 0; overflow: hidden; }
// 展开收起由这一层裁出来，面板自己的高度一直是满的。让面板本身塌成 0 的话 clientHeight 归零，浏览器会把 scrollTop 一起丢掉，下次打开还得重算位置重新滚一遍；曲线写在各自的目标状态上，展开慢收起快，两条 transition 各管一个方向
.playlist-wrap { position: absolute; bottom: 100%; right: 0; width: 310px; height: 0; overflow: hidden; z-index: 20; transition: height .2s ease; }
.playlist-wrap.open { height: 450px; transition: height .3s cubic-bezier(.16,1,.3,1); }
// 面板同样铺用户设置的背景。面板自成层叠上下文，背景层放到 -1：它是绝对定位的，不压下去的话会画在标题与列表这些普通流内容上面；顶上那条分隔线不用 border 画，绝对定位的背景层只铺到内边距框，border 那 1px 露出的是面板自己的浅青底色，铺了背景之后就会露出一条白线，所以用伪元素画在背景之上
.playlist-panel { width: 100%; height: 450px; background: rgba(225,240,240,1); display: flex; flex-direction: column; overflow: hidden; position: relative; isolation: isolate; }
.playlist-panel::after { content: ''; position: absolute; top: 0; left: 0; right: 0; height: 1px; background: rgba(0,0,0,.06); pointer-events: none; }
.playlist-bg { z-index: -1; }
.playlist-header { display: flex; align-items: center; justify-content: space-between; padding: 10px 14px 8px; flex-shrink: 0; }
.playlist-title { font: 14px $font-cn-bold; }
.playlist-count { font: 11px $font-cn-bold; opacity: .4; }
.playlist-scroll-wrap { flex: 1; min-height: 0; overflow: hidden; }
.playlist-scroll-inner { height: 100%; }
// 黑条在行之间平移，与设置页同一套（换算和曲线都在 sweep-cursor-* 里）；每行各扫各的话，换行时上一行收回、下一行重扫，是两次互不相干的动画。铺满整个可交互区域：鼠标蹭到右边那条滚动条让道、或者队列短时的下方空白，都不该算作离开列表，算作离开的话黑条会先收回、再按入场重新扫一遍，快速上下划时看着就是一截一截断开的；负 margin 把自己撑到 scroll-content 的 padding 之外，再用等量 padding 让行本身照旧让开那条道，行宽一点没变
.playlist-items {
  min-height: 100%;
  margin-right: -$scroll-track-width;
  padding-right: $scroll-track-width;
  @include sweep-cursor-host;
}
.playlist-item { position: relative; cursor: pointer; @include sweep-cursor-item; }
.playlist-item .layer { display: flex; align-items: center; justify-content: space-between; padding: 6px 14px; }
.playlist-item .layer-mask .item-name { color: white; }
.playlist-item .layer-mask .item-artist { color: rgba(255,255,255,.6); }
.playlist-item .layer-mask .item-remove { color: white; }
.playlist-item.active .layer-base .item-name, .playlist-item.active .layer-mask .item-name { color: $color-accent; }
.playlist-item.active .layer-base .item-artist, .playlist-item.active .layer-mask .item-artist { color: $color-accent; opacity: .7; }
.item-info { flex: 1; min-width: 0; display: flex; flex-direction: column; }
// 行高钉死不让字体决定：虚拟滚动的上方留白是按"行号乘行高"算的，要求所有行严格等高。line-height 留 normal 的话实际值跟着字体走，中英日混排时某些字符触发字体回退，那一行就比别的高零点几像素，几十行累积下来留白和真实内容就错位，黑条的坐标又是实测真实位置得来的，两套一错位它就落到别的行上去了。6 + 16 + 12 + 6 = 40，与 normal 算出来的行高几乎一致
.item-name { font: 13px $font-cn-bold; line-height: 16px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.item-artist { font: 10px $font-cn-bold; line-height: 12px; color: rgb(131,131,131); overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.item-remove { font-size: 16px; opacity: 0; padding: 2px 6px; flex-shrink: 0; transition: opacity .15s; }
.playlist-item:hover .item-remove { opacity: .4; }
.playlist-item:hover .item-remove:hover { opacity: 1; }
.playlist-item .layer-mask .item-remove { opacity: 0; }
.playlist-item:hover .layer-mask .item-remove { opacity: .6; }
.playlist-item:has(.item-remove:hover) .layer-mask .item-remove { opacity: 1; }
.playlist-item.unavailable { cursor: default; }
.playlist-item.unavailable .layer-base .item-info { color: rgba(0,0,0,.28); opacity: 1; }
// 不可用的行也跟着黑：黑条是连着滑过整列的，中间空一行会断成两截。它本来就还能点（点了给"这首放不了"的通知），压暗的白字在黑底上照样是"不可用"那个意思
.playlist-item.unavailable .layer-mask .item-info { color: rgba(255,255,255,.35); opacity: 1; }
.playlist-item.unavailable .layer .item-name, .playlist-item.unavailable .layer .item-artist { color: inherit; }
</style>
