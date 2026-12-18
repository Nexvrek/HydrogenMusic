<script setup lang="ts">
// 通用详情头部布局组件：用于歌单/专辑/歌手等详情页的顶部区域，三栏结构：封面 | 信息区 | 右侧操作区

defineProps<{
  coverUrl: string | null | undefined
  coverShape?: 'square' | 'circle'
}>()

defineEmits<{
  (e: 'detail'): void
}>()
</script>

<template>
  <div class="detail-header-layout">
    <!-- 封面 -->
    <img
      v-if="coverUrl"
      :src="coverUrl"
      class="header-cover"
      :class="{ 'cover-circle': coverShape === 'circle' }"
    />
    <div
      v-else
      class="header-cover placeholder-cover"
      :class="{ 'cover-circle': coverShape === 'circle' }"
    ></div>

    <!-- 中间信息区 -->
    <div class="header-info">
      <slot></slot>
    </div>

    <!-- 右侧操作区 -->
    <div class="header-aside">
      <slot name="aside"></slot>
      <div class="introduce-detail-btn" @click="$emit('detail')">查看详情</div>
    </div>
  </div>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

.detail-header-layout {
  display: flex;
  gap: 20px;
  padding-bottom: 16px;
  flex-shrink: 0;
}

.header-cover {
  width: 120px;
  height: 120px;
  flex-shrink: 0;
  object-fit: cover;
  border: 1px solid rgba(0, 0, 0, 0.04);

  &.cover-circle {
    border-radius: 50%;
  }
}

.placeholder-cover {
  width: 120px;
  height: 120px;
  flex-shrink: 0;
  background: rgba(0, 0, 0, 0.06);

  &.cover-circle {
    border-radius: 50%;
  }
}

.header-info {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  justify-content: center;

  :deep(.detail-name) {
    font: 20px $font-cn-heavy;
    margin-bottom: 6px;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }

  :deep(.detail-creator) {
    font: 12px $font-cn-bold;
    opacity: 0.5;
    margin-bottom: 4px;

    &.artist-link {
      cursor: pointer;
      transition: opacity 0.15s;

      &:hover {
        opacity: 0.85;
      }
    }
  }

  :deep(.detail-count) {
    font: 12px $font-cn-bold;
    opacity: 0.4;
    margin-bottom: 6px;
  }

  :deep(.detail-desc) {
    font: 12px $font-cn-bold;
    opacity: 0.35;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
}

.header-aside {
  width: 130px;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  align-self: center;

  :deep(.introduce-date) {
    width: 100%;
    height: 16px;
    border: 1px solid black;
    font: 10px $font-cn-bold;
    color: black;
    display: flex;
    align-items: center;
    justify-content: center;
    white-space: nowrap;
  }

  .introduce-detail-btn {
    width: 100%;
    height: 16px;
    margin-top: 6px;
    background: black;
    font: 10px $font-cn-bold;
    color: white;
    display: flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    transition: background 0.15s;

    &:hover { background: rgb(61, 61, 61); }
  }
}
</style>
