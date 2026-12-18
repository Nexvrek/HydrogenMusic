<script setup lang="ts">
// 搜索结果视图（区块头 + 曲目表 + 触底加载更多）
import { ref, watch, onBeforeUnmount } from 'vue'
import CloudTrackTable from '@/components/cloud/CloudTrackTable.vue'
import type { CloudTrackVM } from '@/types/cloudTrack'

const props = defineProps<{
  results: CloudTrackVM[]
  total: number
  searching: boolean
  loadingMore: boolean
  hasMore: boolean
  /** 首屏失败时结果为空，红字落在表里；追加页失败时已有结果留着，底下给一个点击重试 */
  error: string | null
  activeKey: string | null
  contextKey: string | null
}>()

const emit = defineEmits<{
  (e: 'play', index: number): void
  (e: 'load-more'): void
  (e: 'select-artist', id: string): void
  (e: 'select-album', id: string): void
  (e: 'context-track', payload: { track: CloudTrackVM; index: number; event: MouseEvent }): void
}>()

// ── 滚动到底部加载更多 ──
// 表格滚动元素随 searching 切换会重建（v-else 分支），watch 暴露的 scrollEl 重新绑定
const tableRef = ref<InstanceType<typeof CloudTrackTable> | null>(null)

function onScroll(e: Event) {
  const el = e.target as HTMLElement
  // 追加页失败后不靠滚动自动重试：断网时每滚一下就是一次失败加一条通知，重试交给底下那个按钮
  if (!el || !props.hasMore || props.loadingMore || props.error) return
  // 距离底部 200px 时触发加载
  if (el.scrollHeight - el.scrollTop - el.clientHeight < 200) {
    emit('load-more')
  }
}

watch(() => tableRef.value?.scrollEl ?? null, (el, oldEl) => {
  oldEl?.removeEventListener('scroll', onScroll)
  el?.addEventListener('scroll', onScroll, { passive: true })
})

onBeforeUnmount(() => {
  tableRef.value?.scrollEl?.removeEventListener('scroll', onScroll)
})
</script>

<template>
  <div class="search-results">
    <div class="section-header">
      <span>搜索结果</span>
      <span class="result-count" v-if="total">{{ total }} 首</span>
    </div>
    <div class="loading-hint" v-if="searching">搜索中...</div>
    <div class="empty-hint" v-else-if="results.length === 0 && !error">没有搜到相关歌曲</div>
    <CloudTrackTable
      v-else
      ref="tableRef"
      :tracks="results"
      :activeKey="activeKey"
      :contextKey="contextKey"
      :loadingMore="loadingMore"
      :loadError="results.length === 0 ? error : null"
      @play="emit('play', $event)"
      @context-track="emit('context-track', $event)"
      @select-artist="emit('select-artist', $event)"
      @select-album="emit('select-album', $event)"
    />
    <button v-if="!searching && error && results.length > 0" class="search-retry" @click="emit('load-more')">{{ error }}，点击重试</button>
  </div>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

.search-results {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

// 区块头
.section-header {
  display: flex;
  align-items: center;
  gap: 12px;
  padding-bottom: 8px;
  border-bottom: 1px solid rgba(0, 0, 0, 0.06);
  flex-shrink: 0;
  font: 13px $font-cn-heavy;

  .result-count {
    font: 12px $font-cn-bold;
    opacity: 0.4;
  }
}

// 追加页失败的重试入口，与歌手页的 track-retry 同一个样子
.search-retry {
  flex-shrink: 0;
  min-height: 28px;
  padding: 4px 10px;
  text-align: center;
  font: 11px $font-cn-bold;
  color: #c42b1c;
  cursor: pointer;
}

// 加载提示
.loading-hint {
  font: 13px $font-cn-bold;
  opacity: 0.4;
  padding: 24px 0;
  text-align: center;
}

// 搜索成功但没有匹配结果：与失败红字分开，空结果也留在搜索结果页
.empty-hint {
  font: 13px $font-cn-bold;
  opacity: 0.4;
  padding: 24px 0;
  text-align: center;
}
</style>
