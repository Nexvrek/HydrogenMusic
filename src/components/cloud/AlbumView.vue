<script setup lang="ts">
// 专辑详情视图（DetailHeader + 曲目表）
import { computed } from 'vue'
import DetailHeader from '@/components/shared/DetailHeader.vue'
import CloudTrackTable from '@/components/cloud/CloudTrackTable.vue'
import { formatDate } from '@/utils/format'
import type { AlbumDetailVM } from '@/types/cloudVM'
import type { AlbumTrackVM } from '@/types/cloudTrack'

const props = defineProps<{
  album: AlbumDetailVM | null
  tracks: AlbumTrackVM[]
  loading: boolean
  /** 专辑详情这次没加载成，与"还在加载"分开画：失败是可点击重试的红字 */
  loadError: string | null
  activeKey: string | null
  contextKey: string | null
}>()

const emit = defineEmits<{
  (e: 'play', index: number): void
  (e: 'retry'): void
  (e: 'select-artist', id: string): void
  (e: 'select-album', id: string): void
  (e: 'show-detail'): void
  (e: 'import-select'): void
  (e: 'import-new'): void
  (e: 'context-track', payload: { track: Exclude<AlbumTrackVM, { missing: true }>; index: number; event: MouseEvent }): void
}>()

// 同 PlaylistView：插件没给发行时间（null）就整行不显示
const publishedAt = computed(() => (props.album ? formatDate(props.album.publishTime) : ''))
</script>

<template>
  <div class="album-detail">
    <!-- 首次进入还没有专辑数据时整体显示加载 -->
    <div class="loading-hint" v-if="loading && !album">加载中...</div>
    <button class="load-error-hint" v-else-if="loadError" @click="emit('retry')">{{ loadError }}，点击重试</button>
    <template v-else-if="album">
      <DetailHeader :coverUrl="album.coverLarge" @detail="emit('show-detail')">
        <p class="detail-name">{{ album.name }}</p>
        <p class="detail-creator artist-link" v-if="album.artist" @click="emit('select-artist', album.artist.id)">{{ album.artist.name }}</p>
        <p class="detail-count">{{ album.size }} 首</p>
        <p class="detail-desc" v-if="album.description">{{ album.description }}</p>
        <template #aside>
          <div class="introduce-date" v-if="publishedAt">发行时间 {{ publishedAt }}</div>
          <div class="import-btn" :class="{ disabled: loading || tracks.length === 0 }" @click="!loading && tracks.length > 0 && emit('import-select')" @contextmenu.prevent="!loading && tracks.length > 0 && emit('import-new')">导入到本地歌单</div>
        </template>
      </DetailHeader>
      <CloudTrackTable
        :tracks="tracks"
        :loading="loading"
        :activeKey="activeKey"
        :contextKey="contextKey"
        @play="emit('play', $event)"
        @context-track="emit('context-track', $event)"
        @select-artist="emit('select-artist', $event)"
        @select-album="emit('select-album', $event)"
      />
    </template>
  </div>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

// ── 专辑详情（内部复用 DetailHeader / CloudTrackTable 样式） ──

.album-detail {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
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

.import-btn { width: 100%; height: 16px; margin-top: 6px; display: flex; align-items: center; justify-content: center; background: black; color: white; font: 10px $font-cn-bold; cursor: pointer; transition: background .15s, opacity .15s; }
.import-btn:hover:not(.disabled) { background: rgb(61,61,61); }
.import-btn.disabled { opacity: .35; cursor: default; }
</style>
