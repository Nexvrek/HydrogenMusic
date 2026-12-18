<script setup lang="ts">
// 侧边栏收藏列表（专辑/歌手/MV，subTab 切换按钮在协调层）
import ScrollArea from '@/components/shared/ScrollArea.vue'
import type { AlbumSummaryVM, ArtistSummaryVM, OnlineMvSummaryVM } from '@/types/cloudVM'

import { computed } from 'vue'

const props = defineProps<{
  /** 0=专辑 1=歌手 2=MV */
  subTab: 0 | 1 | 2
  albums: AlbumSummaryVM[]
  artists: ArtistSummaryVM[]
  onlineMvs: OnlineMvSummaryVM[]
  loading: boolean
  /** 最近一次拉取失败的文案。当前这一栏有东西就照常显示，空着才把失败画出来 */
  loadError: string | null
  activeOnlineMvId: string | null
}>()

const emit = defineEmits<{
  (e: 'select-album', id: string): void
  (e: 'select-artist', id: string): void
  (e: 'play-online-mv', onlineMv: OnlineMvSummaryVM): void
  (e: 'retry'): void
}>()

const currentEmpty = computed(() => {
  if (props.subTab === 0) return props.albums.length === 0
  if (props.subTab === 1) return props.artists.length === 0
  return props.onlineMvs.length === 0
})
</script>

<template>
  <ScrollArea class="playlist-scroll">
    <div class="loading-hint" v-if="loading">加载中...</div>
    <button class="load-error-hint" v-else-if="loadError && currentEmpty" @click="emit('retry')">{{ loadError }}，点击重试</button>
    <template v-else>
      <!-- 专辑 -->
      <template v-if="subTab === 0">
        <div v-for="album in albums" :key="album.id" class="playlist-item" @click="emit('select-album', album.id)">
          <img v-if="album.coverSmall" :src="album.coverSmall" class="playlist-cover" />
          <div class="playlist-cover placeholder-cover" v-else></div>
          <div class="playlist-meta">
            <p class="playlist-name">{{ album.name }}</p>
            <p class="playlist-info">{{ album.size }}首</p>
          </div>
        </div>
      </template>
      <!-- 歌手 -->
      <template v-if="subTab === 1">
        <div v-for="artist in artists" :key="artist.id" class="playlist-item" @click="emit('select-artist', artist.id)">
          <img v-if="artist.coverSmall" :src="artist.coverSmall" class="playlist-cover" />
          <div class="playlist-cover placeholder-cover" v-else></div>
          <div class="playlist-meta">
            <p class="playlist-name">{{ artist.name }}</p>
          </div>
        </div>
      </template>
      <!-- 收藏 MV：双击进入独立播放器，与歌手页 MV 共用同一播放链。 -->
      <template v-if="subTab === 2">
        <div
          v-for="onlineMv in onlineMvs"
          :key="onlineMv.id"
          class="playlist-item"
          :class="{ active: onlineMv.id === activeOnlineMvId }"
          @dblclick="emit('play-online-mv', onlineMv)"
        >
          <img v-if="onlineMv.coverSmall" :src="onlineMv.coverSmall" class="playlist-cover" />
          <div class="playlist-cover placeholder-cover" v-else></div>
          <div class="playlist-meta">
            <p class="playlist-name">{{ onlineMv.name }}</p>
            <p class="playlist-info" v-if="onlineMv.byline">{{ onlineMv.byline }}</p>
          </div>
        </div>
      </template>
    </template>
  </ScrollArea>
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

// 与加载提示同一个位置，红字可点
.load-error-hint {
  width: 100%;
  font: 13px $font-cn-bold;
  color: #c42b1c;
  padding: 24px 0;
  text-align: center;
  cursor: pointer;
}

// 侧边栏列表条目（与协调层歌单列表同款样式）
.playlist-item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 6px;
  cursor: pointer;
  transition: background 0.15s;

  &:hover,
  &:focus-visible,
  &.active { background: rgba(0, 0, 0, 0.03); }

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
</style>
