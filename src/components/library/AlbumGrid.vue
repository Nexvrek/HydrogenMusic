<script setup lang="ts">
// 专辑聚合网格：纯展示，点卡片把选择抛回协调层（落成过滤条件是 LocalLibrary 的事）；封面由协调层解析好传入（coverFor 门面），本组件不碰 store
import type { AlbumGroup } from '@/utils/librarySearch'

defineProps<{
  albums: Array<AlbumGroup & { cover: string | null }>
}>()

defineEmits<{
  select: [album: AlbumGroup]
}>()
</script>

<template>
  <div class="album-grid">
    <div
      v-for="album in albums"
      :key="JSON.stringify([album.name, album.artist])"
      class="album-card"
      @click="$emit('select', album)"
    >
      <div class="album-cover">
        <!-- 全量网格几百张图，惰性加载滚到才取；无封面保持占位色块。加载完成才淡入，不让图在占位块上突然闪现 -->
        <img
          v-if="album.cover"
          :src="album.cover"
          alt=""
          loading="lazy"
          @load="($event.target as HTMLImageElement).classList.add('loaded')"
        />
      </div>
      <p class="album-name">{{ album.name }}</p>
      <p class="album-artist">{{ album.artist }} · {{ album.tracks.length }} 首</p>
    </div>
  </div>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

.album-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(140px, 1fr));
  gap: 16px;
  padding: 0 24px 24px;
  overflow-y: auto;
  height: 100%;

  .album-card {
    cursor: pointer;

    .album-cover {
      width: 100%;
      aspect-ratio: 1;
      background: rgba(0, 0, 0, 0.06);
      overflow: hidden;

      img {
        width: 100%;
        height: 100%;
        object-fit: cover;
        display: block;
        opacity: 0;
        transition: opacity 0.4s ease;

        &.loaded {
          opacity: 1;
        }
      }
    }

    .album-name {
      font: 13px $font-cn-bold;
      margin-top: 8px;
      overflow: hidden;
      white-space: nowrap;
      text-overflow: ellipsis;
    }

    .album-artist {
      font: 11px $font-cn-bold;
      opacity: 0.4;
      overflow: hidden;
      white-space: nowrap;
      text-overflow: ellipsis;
    }
  }
}
</style>
