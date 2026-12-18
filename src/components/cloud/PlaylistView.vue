<script setup lang="ts">
// 歌单详情视图（DetailHeader + 曲目表）
import { computed } from 'vue'
import DetailHeader from '@/components/shared/DetailHeader.vue'
import CloudTrackTable from '@/components/cloud/CloudTrackTable.vue'
import { formatDate, formatPlayCount } from '@/utils/format'
import type { PlaylistVM } from '@/types/cloudVM'
import type { CloudTrackVM } from '@/types/cloudTrack'

const props = defineProps<{
  playlist: PlaylistVM
  tracks: CloudTrackVM[]
  total: number
  loading: boolean
  loadingMore: boolean
  loadError: string | null
  activeKey: string | null
  /** 完整加载完成才可导入：缺页的列表拿去整歌单导入等于静默少歌 */
  importable: boolean
  contextKey: string | null
}>()

const emit = defineEmits<{
  (e: 'play', index: number): void
  (e: 'select-artist', id: string): void
  (e: 'select-album', id: string): void
  (e: 'show-detail'): void
  (e: 'import-select'): void
  (e: 'import-new'): void
  (e: 'context-track', payload: { track: CloudTrackVM; index: number; event: MouseEvent }): void
}>()

// 不是每个歌单都有创建时间：平台的推荐列表接口只回精简对象，里面没有这个字段；取不到就整行不显示，别留一个只有标签没有值的空条；判据用格式化结果而不是原值，"什么算有值"只由 formatDate 说了算
const createdAt = computed(() => formatDate(props.playlist.createTime))
</script>

<template>
  <div class="playlist-detail">
    <DetailHeader :coverUrl="playlist.coverLarge" @detail="emit('show-detail')">
      <p class="detail-name">{{ playlist.name }}</p>
      <p class="detail-creator" v-if="playlist.creatorName">{{ playlist.creatorName }}</p>
      <p class="detail-count">
        {{ playlist.trackCount }} 首
        <span v-if="playlist.playCount"> · {{ formatPlayCount(playlist.playCount) }} 次播放</span>
      </p>
      <p class="detail-desc" v-if="playlist.description">{{ playlist.description }}</p>
      <template #aside>
        <div class="introduce-date" v-if="createdAt">创建时间 {{ createdAt }}</div>
        <!-- 导入成本地用户歌单（一次性快照，之后本地说了算）。加载中或有缺页时禁用：整歌单导入必须完整，缺一页都不给导 -->
        <div
          class="import-btn"
          :class="{ disabled: !importable }"
          @click="importable && emit('import-select')"
          @contextmenu.prevent="importable && emit('import-new')"
        >导入到本地歌单</div>
      </template>
    </DetailHeader>
    <CloudTrackTable
      :tracks="tracks"
      :total="total"
      :loading="loading"
      :loadingMore="loadingMore"
      :loadError="loadError"
      :activeKey="activeKey"
      :contextKey="contextKey"
      @play="emit('play', $event)"
      @context-track="emit('context-track', $event)"
      @select-artist="emit('select-artist', $event)"
      @select-album="emit('select-album', $event)"
    />
  </div>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

.playlist-detail {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

// 与 DetailHeader 的查看详情按钮同款语言：黑底白字小条
.import-btn {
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
  transition: background 0.15s, opacity 0.15s;

  &:hover:not(.disabled) { background: rgb(61, 61, 61); }

  &.disabled {
    opacity: 0.35;
    cursor: default;
  }
}
</style>
