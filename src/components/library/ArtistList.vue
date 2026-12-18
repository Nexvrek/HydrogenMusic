<script setup lang="ts">
// 歌手聚合列表：纯展示，点行把选择抛回协调层（落成过滤条件是 LocalLibrary 的事）
import type { ArtistGroup } from '@/utils/librarySearch'

defineProps<{
  artists: ArtistGroup[]
}>()

defineEmits<{
  select: [name: string]
}>()
</script>

<template>
  <div class="artist-list">
    <div
      v-for="artist in artists"
      :key="artist.name"
      class="artist-row"
      @click="$emit('select', artist.name)"
    >
      <span class="artist-name">{{ artist.name }}</span>
      <span class="artist-count">{{ artist.trackCount }} 首</span>
    </div>
  </div>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

.artist-list {
  padding: 0 24px;
  overflow-y: auto;
  height: 100%;

  .artist-row {
    display: flex;
    justify-content: space-between;
    padding: 12px 0;
    border-bottom: 1px solid rgba(0, 0, 0, 0.04);
    cursor: pointer;

    &:hover { background: rgba(0, 0, 0, 0.02); }

    .artist-name { font: 14px $font-cn-bold; }
    .artist-count { font: 12px $font-en-title; opacity: 0.4; }
  }
}
</style>
