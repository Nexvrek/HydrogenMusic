<script setup lang="ts">
import { ref, computed } from 'vue'
import Slider from '@/components/shared/Slider.vue'
import { formatTime } from '@/utils/formatTime'

const props = withDefaults(defineProps<{
  progress: number
  duration: number
  bufferedRanges?: Array<{ start: number; end: number }>
  buffering?: boolean
  error?: boolean
  /** 来源是否支持随机定位；false 时禁用拖动并显示持久提示 */
  seekable?: boolean
}>(), {
  seekable: true,
})

const emit = defineEmits<{
  seek: [time: number]
  preview: [time: number]
}>()

// 拖动时的预览时间
const previewTime = ref<number | null>(null)

const isDragging = computed(() => previewTime.value !== null)

// 拖动时的时间差（秒级）
const timeDiff = computed(() => {
  if (previewTime.value === null) return ''
  const diff = Math.round(previewTime.value - props.progress)
  if (diff >= 0) return `(+${formatTime(diff)})`
  return `(-${formatTime(Math.abs(diff))})`
})

function onPreview(value: number) {
  if (!props.seekable) return
  previewTime.value = value
  emit('preview', value)
}

function onSeek(value: number) {
  if (!props.seekable) return
  previewTime.value = null
  emit('seek', value)
}
</script>

<template>
  <div class="progress-bar">
    <div class="time-row">
      <span class="time current">
        {{ formatTime(progress) }}
        <span v-if="isDragging" class="time-diff">{{ timeDiff }}</span>
      </span>
      <span class="time total">{{ formatTime(duration) }}</span>
    </div>
    <Slider
      class="progress-slider"
      :modelValue="progress"
      :min="0"
      :max="duration || 1"
      :step="0.5"
      :bufferedRanges="bufferedRanges"
      :buffering="buffering"
      :error="error"
      :disabled="!seekable"
      @preview="onPreview"
      @change="onSeek"
    />
    <span v-if="!seekable" class="seek-hint">该来源不支持拖动进度</span>
  </div>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

.progress-bar {
  display: flex;
  flex-direction: column;
  width: 100%;

  .time-row {
    display: flex;
    justify-content: space-between;
    margin-bottom: 2px;

    .time {
      font: 1.5vh $font-en-title;
      opacity: 0.5;

      .time-diff {
        margin-left: 4px;
        opacity: 0.7;
      }
    }
  }

  .progress-slider {
    width: 100%;
  }

  .seek-hint {
    font: 1.2vh $font-cn-bold;
    opacity: 0.5;
    margin-top: 2px;
    color: rgb(196, 43, 28);
  }
}
</style>
