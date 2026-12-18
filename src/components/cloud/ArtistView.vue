<script setup lang="ts">
// 歌手详情视图（DetailHeader + 热门单曲/专辑/MV 子 Tab）
import { onBeforeUnmount, ref, watch } from 'vue'
import DetailHeader from '@/components/shared/DetailHeader.vue'
import CloudTrackTable from '@/components/cloud/CloudTrackTable.vue'
import ScrollArea from '@/components/shared/ScrollArea.vue'
import type { ArtistDetailVM, AlbumSummaryVM, OnlineMvSummaryVM } from '@/types/cloudVM'
import type { CloudTrackVM } from '@/types/cloudTrack'

const props = defineProps<{
  artist: ArtistDetailVM | null
  topSongs: CloudTrackVM[]
  albums: AlbumSummaryVM[]
  onlineMvs: OnlineMvSummaryVM[]
  loading: boolean
  /** 歌手详情这次没加载成，与"还在加载"分开画：失败是可点击重试的红字 */
  loadError: string | null
  activeKey: string | null
  activeOnlineMvId: string | null
  contextKey: string | null
  trackTotal?: number
  loadingMoreTracks?: boolean
  trackLoadError?: string | null
  trackRetryHint?: string | null
  canImportTracks?: boolean
}>()


const emit = defineEmits<{
  (e: 'play', index: number): void
  (e: 'select-artist', id: string): void
  (e: 'select-album', id: string): void
  (e: 'play-online-mv', onlineMv: OnlineMvSummaryVM): void
  (e: 'show-detail'): void
  (e: 'import-select'): void
  (e: 'import-new'): void
  (e: 'load-more-tracks'): void
  (e: 'retry-tracks'): void
  (e: 'retry'): void
  (e: 'context-track', payload: { track: CloudTrackVM; index: number; event: MouseEvent }): void
}>()

// 歌手详情子 Tab（组件内状态，切换歌手时重置回热门单曲）
const subTab = ref<0 | 1 | 2>(0)
watch(() => props.artist?.id, () => { subTab.value = 0 })

// 换页方向随切换目标：向右的 Tab 内容向左滑走，与本地库歌单换页同语言
const tabDirection = ref<'left' | 'right'>('left')
watch(subTab, (now, before) => {
  tabDirection.value = now > before ? 'left' : 'right'
})

// 卡片竹简级联的每行延迟。封顶：长列表尾部不陪着等几秒，超过封顶的与最后一档同时入场
function cardDelay(index: number) {
  return { '--card-enter-delay': `${Math.min(index, 15) * 0.06}s` }
}

function markLoaded(event: Event) {
  (event.target as HTMLImageElement).classList.add('loaded')
}

const trackTableRef = ref<InstanceType<typeof CloudTrackTable> | null>(null)
function onTrackScroll(event: Event) {
  const el = event.target as HTMLElement
  if (!el || props.loadingMoreTracks || props.trackLoadError || props.topSongs.length >= (props.trackTotal ?? 0)) return
  if (el.scrollHeight - el.scrollTop - el.clientHeight < 200) emit('load-more-tracks')
}
watch(() => trackTableRef.value?.scrollEl ?? null, (el, oldEl) => {
  oldEl?.removeEventListener('scroll', onTrackScroll)
  el?.addEventListener('scroll', onTrackScroll, { passive: true })
})
onBeforeUnmount(() => trackTableRef.value?.scrollEl?.removeEventListener('scroll', onTrackScroll))
</script>

<template>
  <div class="artist-detail">
    <!-- 首次进入还没有歌手数据时整体显示加载 -->
    <div class="loading-hint" v-if="loading && !artist">加载中...</div>
    <button class="load-error-hint" v-else-if="loadError" @click="emit('retry')">{{ loadError }}，点击重试</button>
    <template v-else-if="artist">
      <DetailHeader :coverUrl="artist.coverLarge" coverShape="circle" @detail="emit('show-detail')">
        <p class="detail-name">{{ artist.name }}</p>
        <p class="detail-count">{{ artist.musicSize }}首歌 · {{ artist.albumSize }}张专辑 · {{ artist.onlineMvCount }}个MV</p>
        <template #aside>
          <div class="introduce-date" v-if="artist.fansCount !== null">{{ artist.fansCount }} 已关注</div>
          <div class="import-btn" :class="{ disabled: !canImportTracks }" @click="canImportTracks && emit('import-select')" @contextmenu.prevent="canImportTracks && emit('import-new')">导入到本地歌单</div>
        </template>
      </DetailHeader>
      <!-- 歌手子 Tab -->
      <div class="artist-tabs">
        <span :class="{ active: subTab === 0 }" @click="subTab = 0">歌曲</span>
        <span :class="{ active: subTab === 1 }" @click="subTab = 1">专辑</span>
        <span :class="{ active: subTab === 2 }" @click="subTab = 2">MV</span>
      </div>
      <div class="loading-hint" v-if="loading">加载中...</div>
      <!-- 子 Tab 切换是换页：内容区以 subTab 为 key 走 out-in，方向随切换目标 -->
      <Transition v-else :name="`tab-slide-${tabDirection}`" mode="out-in">
        <div class="tab-page" :key="subTab">
          <!-- 热门单曲 -->
          <div v-if="subTab === 0" class="artist-tracks-page">
            <CloudTrackTable
              ref="trackTableRef"
              :tracks="topSongs"
              :total="trackTotal"
              :loadingMore="loadingMoreTracks"
              :loadError="trackLoadError"
              :activeKey="activeKey"
              :contextKey="contextKey"
              @play="emit('play', $event)"
              @context-track="emit('context-track', $event)"
              @select-artist="emit('select-artist', $event)"
              @select-album="emit('select-album', $event)"
            />
            <button v-if="trackLoadError" class="track-retry" @click="emit('retry-tracks')">{{ trackRetryHint || '后续歌曲加载失败，点击重试' }}</button>
            <div v-else-if="trackRetryHint" class="track-retry-hint">{{ trackRetryHint }}</div>
          </div>
          <!-- 歌手专辑列表 -->
          <ScrollArea class="track-scroll" v-else-if="subTab === 1">
            <div
              v-for="(album, index) in albums"
              :key="album.id"
              class="album-card card-slide-in"
              :style="cardDelay(index)"
              @click="emit('select-album', album.id)"
            >
              <img v-if="album.coverSmall" :src="album.coverSmall" class="album-card-cover" @load="markLoaded" />
              <div class="album-card-cover placeholder-cover" v-else></div>
              <div class="album-card-info">
                <p class="album-card-name">{{ album.name }}</p>
                <p class="album-card-meta">{{ album.size }}首</p>
              </div>
            </div>
          </ScrollArea>
          <!-- 歌手 MV 列表 -->
          <ScrollArea class="track-scroll" v-else-if="subTab === 2">
            <div
              v-for="(onlineMv, index) in onlineMvs"
              :key="onlineMv.id"
              class="online-mv-card card-slide-in"
              :class="{ active: onlineMv.id === activeOnlineMvId }"
              :style="cardDelay(index)"
              @dblclick="emit('play-online-mv', onlineMv)"
            >
              <img v-if="onlineMv.coverSmall" :src="onlineMv.coverSmall" class="online-mv-card-cover" @load="markLoaded" />
              <div class="online-mv-card-cover placeholder-cover" v-else></div>
              <div class="online-mv-card-info">
                <p class="online-mv-card-name">{{ onlineMv.name }}</p>
                <p class="online-mv-card-meta">{{ onlineMv.publishTime || onlineMv.byline || 'MV' }}</p>
              </div>
            </div>
          </ScrollArea>
        </div>
      </Transition>
    </template>
  </div>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

// ── 歌手详情 ──

.artist-detail {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

// 歌手子 Tab
.artist-tabs {
  display: flex;
  gap: 16px;
  padding-bottom: 8px;
  border-bottom: 1px solid rgba(0, 0, 0, 0.06);
  flex-shrink: 0;

  span {
    font: 15px $font-cn-bold;
    color: rgb(78, 78, 78);
    cursor: pointer;
    transition: color 0.2s;

    &.active { color: black; }
  }
}

// 子 Tab 换页容器：接住三个分支的 flex 布局
.tab-page {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.artist-tracks-page { flex: 1; min-height: 0; display: flex; flex-direction: column; position: relative; }
.track-retry, .track-retry-hint { flex-shrink: 0; min-height: 28px; padding: 4px 10px; text-align: center; font: 11px $font-cn-bold; }
.track-retry { color: #c42b1c; cursor: pointer; }
.track-retry-hint { color: rgba(0,0,0,.4); }
.import-btn { width: 100%; height: 16px; margin-top: 6px; display: flex; align-items: center; justify-content: center; background: black; color: white; font: 10px $font-cn-bold; cursor: pointer; transition: background .15s, opacity .15s; }
.import-btn:hover:not(.disabled) { background: rgb(61,61,61); }
.import-btn.disabled { opacity: .35; cursor: default; }

// 子 Tab 换页：退场快进场缓，方向随切换目标（与本地库歌单换页同参数）
.tab-slide-left-enter-active,
.tab-slide-right-enter-active {
  transition: opacity 0.28s, transform 0.32s cubic-bezier(0.3, 0, 0.12, 1);
}
.tab-slide-left-leave-active,
.tab-slide-right-leave-active {
  transition: opacity 0.14s, transform 0.16s cubic-bezier(0.4, 0, 1, 1);
}
.tab-slide-left-enter-from { opacity: 0; transform: translateX(26px); }
.tab-slide-left-leave-to { opacity: 0; transform: translateX(-18px); }
.tab-slide-right-enter-from { opacity: 0; transform: translateX(-26px); }
.tab-slide-right-leave-to { opacity: 0; transform: translateX(18px); }

// 专辑/MV 列表滚动区占满剩余空间
.track-scroll {
  flex: 1;
}

.track-scroll :deep(.scroll-content) {
  // 底部悬浮的横条播放器会盖住最后几张卡，滚动内容留出它的高度
  padding-bottom: 135px;
}

// 卡片竹简入场：与曲目列表同语言（scale 展开 + 顶部压痕随进度淡去），级联延迟由行内 --card-enter-delay 给。Tab 切换整树重建，挂载即播不需要重播副本
.card-slide-in {
  position: relative;
  animation: card-unfurl 0.6s cubic-bezier(0.16, 1, 0.3, 1) both;
  animation-delay: var(--card-enter-delay, 0s);
  transform-origin: center top;

  &::before {
    content: '';
    position: absolute;
    inset: 0;
    pointer-events: none;
    background: linear-gradient(to bottom, rgba(0, 0, 0, 0.30), rgba(0, 0, 0, 0) 55%);
    // 压痕浓度由主动画 keyframes 的 --row-shade 驱动（@property 注册在 global.scss）
    opacity: var(--row-shade, 0);
    z-index: 1;
  }
}

@keyframes card-unfurl {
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

// 加载提示
.loading-hint {
  font: 13px $font-cn-bold;
  opacity: 0.4;
  padding: 24px 0;
  text-align: center;
}

// 与加载提示同一个位置，红字可点
.load-error-hint {
  width: 100%;
  font: 13px $font-cn-bold;
  color: #c42b1c;
  padding: 24px 0;
  text-align: center;
  cursor: pointer;
}

// ── 歌手 > 专辑卡片 ──

.album-card {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 8px;
  cursor: pointer;
  outline: none;
  transition: background 0.2s;

  &:hover,
  &:focus-visible,
  &.active { background: rgba(0, 0, 0, 0.047); }

  .album-card-cover {
    width: 56px;
    height: 56px;
    flex-shrink: 0;
    object-fit: cover;
    border: 1px solid rgba(0, 0, 0, 0.04);
    // 加载完成才淡入，不在占位色上闪现
    opacity: 0;
    transition: opacity 0.4s ease;

    &.loaded { opacity: 1; }

    &.placeholder-cover {
      background: rgba(0, 0, 0, 0.06);
      opacity: 1;
    }
  }

  .album-card-info {
    flex: 1;
    min-width: 0;

    .album-card-name {
      font: 14px $font-cn-bold;
      overflow: hidden;
      white-space: nowrap;
      text-overflow: ellipsis;
    }

    .album-card-meta {
      font: 11px $font-cn-bold;
      opacity: 0.4;
      margin-top: 2px;
    }
  }
}

// ── 歌手 > MV 卡片 ──

.online-mv-card {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 8px;

  .online-mv-card-cover {
    width: 100px;
    height: 56px;
    flex-shrink: 0;
    object-fit: cover;
    border: 1px solid rgba(0, 0, 0, 0.04);
    // 同专辑卡：加载完成才淡入
    opacity: 0;
    transition: opacity 0.4s ease;

    &.loaded { opacity: 1; }

    &.placeholder-cover {
      background: rgba(0, 0, 0, 0.06);
      opacity: 1;
    }
  }

  .online-mv-card-info {
    flex: 1;
    min-width: 0;

    .online-mv-card-name {
      font: 14px $font-cn-bold;
      overflow: hidden;
      white-space: nowrap;
      text-overflow: ellipsis;
    }

    .online-mv-card-meta {
      font: 11px $font-cn-bold;
      opacity: 0.4;
      margin-top: 2px;
    }
  }
}
</style>
