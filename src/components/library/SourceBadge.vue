<script setup lang="ts">
// 歌曲列表"来源"列的图标：本地歌曲用"本地歌曲"歌单同一个文件夹图标（PlaylistStrip 的 library-chip），别另画一个；云端曲目（含下载到本地、记着出处 originSource 的）用插件包里的图标；插件没放图标或已不在就写来源名的首字
import { computed } from 'vue'

import { usePluginRegistryStore } from '@/stores/pluginRegistryStore'
import type { Track } from '@/types/track'
import { getSourceLabel } from '@/utils/trackInfo'

const props = defineProps<{ track: Track }>()
const registry = usePluginRegistryStore()

const platform = computed(() => {
  const source = props.track.source !== 'local' ? props.track.source : props.track.originSource
  return source && source !== 'local' ? source : null
})
const iconUrl = computed(() => (platform.value === null ? null : registry.icons[platform.value] ?? null))
</script>

<template>
  <svg v-if="platform === null" class="source-icon" viewBox="0 0 1024 1024" aria-hidden="true"><path d="M418.133333 298.666667l-42.666666-42.666667H213.333333v512h640V298.666667H418.133333zM896 298.666667v512H170.666667V213.333333h226.133333l42.666667 42.666667H896v42.666667z m-298.666667 341.333333h170.666667v42.666667h-170.666667v-42.666667z" fill="currentColor"></path></svg>
  <img v-else-if="iconUrl" class="source-icon" :src="iconUrl" alt="" />
  <span v-else class="source-initial">{{ getSourceLabel(track).slice(0, 1) }}</span>
</template>

<style scoped lang="scss">
.source-icon {
  width: 16px;
  height: 16px;
  flex-shrink: 0;
  object-fit: contain;
}

.source-initial {
  width: 16px;
  text-align: center;
}
</style>
