<script setup lang="ts">
// 共享云端曲目表（表头 + 行 + 歌手/专辑可点击链接 + 播放高亮）；纯展示组件：零 store import，数据/动作全部经 props/emits
import { ref, computed } from 'vue'
import { formatTime } from '@/utils/formatTime'
import { trackKey } from '@/utils/trackKey'
import ScrollArea from '@/components/shared/ScrollArea.vue'
import { useRowListMotion } from '@/composables/useRowListMotion'
import type { AlbumTrackVM, CloudTrackVM } from '@/types/cloudTrack'

const props = withDefaults(defineProps<{
  tracks: AlbumTrackVM[]
  /** 分页总数，0 表示未知或空列表 */
  total?: number
  loading?: boolean
  /** 当前播放曲目的 trackKey（裸 id 会跨平台碰撞），null=无播放 */
  activeKey: string | null
  /** 底部显示"加载更多"动画（搜索分页用） */
  loadingMore?: boolean
  /** 分页中途失败时保留已有内容，并在表尾给出明确状态 */
  loadError?: string | null
  /** 右键菜单当前目标，独立于播放高亮 */
  contextKey?: string | null
}>(), {
  loading: false,
  loadingMore: false,
  loadError: null,
  contextKey: null,
  total: 0,
})

const emit = defineEmits<{
  (e: 'play', index: number): void
  (e: 'select-artist', id: string): void
  (e: 'select-album', id: string): void
  (e: 'context-track', payload: { track: CloudTrackVM; index: number; event: MouseEvent }): void
}>()

function isMissing(track: AlbumTrackVM): track is Extract<AlbumTrackVM, { missing: true }> {
  return track.missing === true
}

function rowKey(track: AlbumTrackVM, index: number) {
  return isMissing(track) ? `missing:${track.id}:${index}` : `${track.source}:${track.id}`
}

function play(index: number, track: AlbumTrackVM) {
  if (!isMissing(track)) emit('play', index)
}

function contextTrack(track: AlbumTrackVM, index: number, event: MouseEvent) {
  if (!isMissing(track) && track.playable) emit('context-track', { track, index, event })
}

const scrollRef = ref<InstanceType<typeof ScrollArea> | null>(null)
// 暴露滚动元素给父组件（SearchView 触底加载监听用）
const scrollEl = computed(() => scrollRef.value?.el ?? null)
defineExpose({ scrollEl })

const {
  entrancePending,
  isEntering,
  isWaiting,
  isAlternateEntrance,
  entranceStyle,
  prepareRemoval,
  clearRemoval,
} = useRowListMotion(
  () => props.tracks.length,
  scrollEl,
  () => props.loading,
)
</script>

<template>
  <div class="loading-hint" v-if="loading">加载中...</div>
  <div class="track-list" v-else>
    <div class="track-header">
      <span class="col-index">#</span>
      <span class="col-title">标题</span>
      <span class="col-artist">歌手</span>
      <span class="col-album">专辑</span>
      <span class="col-duration">时长</span>
    </div>
    <ScrollArea class="track-scroll" ref="scrollRef">
      <TransitionGroup
        name="track-row-remove"
        :duration="{ enter: 0, leave: 500 }"
        @before-leave="prepareRemoval"
        @after-leave="clearRemoval"
        @leave-cancelled="clearRemoval"
      >
        <div
          v-for="(track, index) in tracks"
          :key="rowKey(track, index)"
          :data-row-index="index"
          class="track-row"
          :class="{
            active: !isMissing(track) && trackKey(track) === activeKey,
            'context-target': !isMissing(track) && trackKey(track) === contextKey,
            unplayable: isMissing(track) || !track.playable,
            missing: isMissing(track),
            'entrance-pending': entrancePending,
            'entrance-waiting': isWaiting(index),
            'row-slide-in': isEntering(index),
            'row-slide-in-alt': isAlternateEntrance(index),
          }"
          :style="entranceStyle(index)"
          @dblclick="play(index, track)"
          @contextmenu.prevent="contextTrack(track, index, $event)"
        >
          <span class="col-index">{{ index + 1 }}</span>
          <span class="col-title">
            {{ track.title }}
            <!-- 缺失原因由插件显式给，本体不猜；普通不可播原因仍走同一视觉。 -->
            <span class="reason-badge" v-if="isMissing(track) ? track.reason : track.unplayableReason">{{ isMissing(track) ? track.reason : track.unplayableReason }}</span>
          </span>
          <template v-if="!isMissing(track)">
            <span class="col-artist"><template v-if="track.artists.length"><template v-for="(ar, i) in track.artists" :key="ar.id"><span class="artist-link" @click.stop="emit('select-artist', ar.id)">{{ ar.name }}</span><span class="artist-sep" v-if="i < track.artists.length - 1"> / </span></template></template><template v-else>{{ track.artist }}</template></span>
            <span class="col-album"><span class="album-link" v-if="track.albumInfo" @click.stop="emit('select-album', track.albumInfo.id)">{{ track.album }}</span><template v-else>{{ track.album }}</template></span>
            <span class="col-duration">{{ formatTime(track.duration) }}</span>
          </template>
          <template v-else>
            <span class="col-artist">—</span><span class="col-album">—</span><span class="col-duration">—</span>
          </template>
        </div>
      </TransitionGroup>
      <div class="load-more-hint" v-if="loadingMore">
        <span class="load-progress">已加载 {{ tracks.length }} / {{ total }} 首</span>
        <span class="load-block"></span>
        <span class="load-block"></span>
        <span class="load-block"></span>
      </div>
      <div class="load-error-hint" v-else-if="loadError">{{ loadError }}</div>
    </ScrollArea>
  </div>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

// 加载提示
.loading-hint {
  font: 13px $font-cn-bold;
  opacity: 0.4;
  padding: 24px 0;
  text-align: center;
}

.load-error-hint {
  padding: 14px 8px;
  color: #c42b1c;
  font: 12px $font-cn-bold;
  text-align: center;
}

// ── 曲目列表 ──

.track-list {
  flex: 1;
  display: flex;
  flex-direction: column;
  min-height: 0;
}

.track-header,
.track-row {
  display: flex;
  align-items: center;
  padding: 0 8px;
  gap: 8px;
}

// 首批数据落地后先测量一帧，避免行在动画状态挂上前闪现
.track-row.entrance-pending {
  opacity: 0;
}

.track-row.context-target {
  position: relative;
  background: rgba(0, 0, 0, 0.08);

  &::before {
    content: '';
    position: absolute;
    left: 0;
    top: 8px;
    bottom: 8px;
    width: 3px;
    background: #eedb4d;
  }
}

// 视口以下还没轮到的行保持隐形，滚进视口才开始；整轮结束后统一释放
.track-row.entrance-waiting {
  opacity: 0;
}

// 竹简层叠展开，与本地曲目列表（SongList）同一套动画语言：每行从顶部展开并向两侧展宽，顶部压痕表现被上层压住的堆叠深度
.track-row.row-slide-in {
  position: relative;
  animation: track-row-unfurl-a 0.6s cubic-bezier(0.16, 1, 0.3, 1) both;
  animation-delay: var(--row-enter-delay);
  transform-origin: center top;
  will-change: transform, opacity;

  &::before {
    content: '';
    position: absolute;
    inset: 0;
    pointer-events: none;
    background: linear-gradient(to bottom, rgba(0, 0, 0, 0.30), rgba(0, 0, 0, 0) 55%);
    // 浓淡由主动画 keyframes 里的 --row-shade 直接驱动，与铺平进度物理同源
    opacity: var(--row-shade, 0);
  }
}

.track-row.row-slide-in.row-slide-in-alt {
  animation-name: track-row-unfurl-b;
}

// 压痕浓度变量 --row-shade 的 @property 注册在全局样式（global.scss）

// a/b 是同一动画的两份副本：同一行入场中被重排时切换名字强制重播
@keyframes track-row-unfurl-a {
  from {
    opacity: 0;
    transform: scale(0.72, 0.35);
    --row-shade: 1;
  }
  15% { opacity: 1; }
  to {
    opacity: 1;
    transform: scale(1, 1);
    --row-shade: 0;
  }
}

@keyframes track-row-unfurl-b {
  from {
    opacity: 0;
    transform: scale(0.72, 0.35);
    --row-shade: 1;
  }
  15% { opacity: 1; }
  to {
    opacity: 1;
    transform: scale(1, 1);
    --row-shade: 0;
  }
}

.track-header {
  height: 36px;
  font: 12px $font-cn-bold;
  opacity: 0.4;
  border-bottom: 1px solid rgba(0, 0, 0, 0.06);
  flex-shrink: 0;
}

.track-scroll {
  flex: 1;
}

.track-scroll :deep(.scroll-content) {
  overflow-x: hidden;
  // 底部悬浮的横条播放器会盖住最后几行，滚动内容留出它的高度
  padding-bottom: 135px;
}

.track-row {
  position: relative;
  height: 44px;
  font: 13px $font-cn-bold;
  cursor: default;
  transition: background 0.1s;

  &:hover { background: rgba(0, 0, 0, 0.03); }

  &.active {
    background: rgba(0, 0, 0, 0.06);
    .col-title { color: $color-accent; }
  }

  // 普通不可播行仍可双击获得原因反馈；missing 是插件明确声明的缺失占位，完全不可交互。
  &.unplayable {
    .col-index, .col-title, .col-artist, .col-album, .col-duration { opacity: 0.45; }
  }
  &.missing { cursor: default; }
  &.missing:hover { background: transparent; }
}

// 可视行移除时先由四边向内填黑，再收起高度让后续行自然顶上
.track-row.row-remove-motion.track-row-remove-leave-active {
  overflow: hidden;
  pointer-events: none;
  transition: height 0.3s 0.2s cubic-bezier(0.7, 0, 1, 1);

  &::after {
    content: '';
    position: absolute;
    inset: 0;
    z-index: 2;
    pointer-events: none;
    box-shadow: inset 0 0 0 0 black;
    transition: box-shadow 0.2s cubic-bezier(0.16, 1, 0.3, 1);
  }
}

.track-row.row-remove-motion.track-row-remove-leave-to {
  height: 0;

  &::after {
    box-shadow: inset 0 0 0 22px black;
  }
}

// 原因跟在歌名后面，描边小方框。文案长度由插件决定，不写死宽度
.reason-badge {
  margin-left: 8px;
  padding: 0 3px;
  border: 0.5px solid rgba(0, 0, 0, 0.45);
  font: 9px $font-cn-bold;
  line-height: 14px;
  display: inline-block;
  vertical-align: middle;
  white-space: nowrap;
  opacity: 0.75;
}

.col-index {
  width: 36px;
  flex-shrink: 0;
  text-align: center;
  font-family: $font-en-title;
  font-size: 12px;
  opacity: 0.4;
}

.col-title {
  flex: 3;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.col-artist {
  flex: 2;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  color: rgba(0, 0, 0, 0.6);

  .artist-link {
    cursor: pointer;
    transition: color 0.15s;

    &:hover {
      color: rgba(0, 0, 0, 1);
    }
  }
}

.col-album {
  flex: 2;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  color: rgba(0, 0, 0, 0.6);

  .album-link {
    cursor: pointer;
    transition: color 0.15s;

    &:hover {
      color: rgba(0, 0, 0, 1);
    }
  }
}

.col-duration {
  width: 48px;
  flex-shrink: 0;
  text-align: right;
  font-family: $font-en-title;
  font-size: 12px;
  opacity: 0.4;
}

// 搜索分页"加载更多"动画（三个方块循环填色）
.load-more-hint {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 14px 8px;

  .load-progress {
    margin-right: 4px;
    font: 12px $font-cn-bold;
    opacity: 0.4;
  }

  .load-block {
    width: 10px;
    height: 10px;
    border: 1.5px solid black;
    background: transparent;
    animation: load-cycle 0.9s infinite;

    &:nth-child(1) { animation-delay: 0s; }
    &:nth-child(2) { animation-delay: 0.3s; }
    &:nth-child(3) { animation-delay: 0.6s; }
  }
}

@keyframes load-cycle {
  0%, 100% { background: transparent; }
  33% { background: black; }
}
</style>
