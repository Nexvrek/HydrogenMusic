<script setup lang="ts">
import { computed } from 'vue'
import Slider from '@/components/shared/Slider.vue'

const props = defineProps<{
  volume: number
}>()

const emit = defineEmits<{
  'update:volume': [value: number]
}>()

const volumePercent = computed(() => Math.round(props.volume * 100))

function onVolumeChange(v: number) {
  emit('update:volume', v)
}
</script>

<template>
  <div class="volume-slider">
    <Slider
      class="vol-slider"
      :modelValue="volume"
      :min="0"
      :max="1"
      :step="0.01"
      @preview="onVolumeChange"
      @change="onVolumeChange"
    />
    <div class="volume-info">
      <div class="volume-left">
        <span class="volume-label">VOLUME</span>
        <svg class="volume-icon" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
        <path v-if="volume > 0.5" d="M3 9v6h4l5 5V4L7 9H3zm13.5 3A4.5 4.5 0 0014 8.5v7a4.47 4.47 0 002.5-3.5zM14 3.23v2.06a7.007 7.007 0 010 13.42v2.06A9.003 9.003 0 0014 3.23z" fill="currentColor"/>
        <path v-else-if="volume > 0" d="M3 9v6h4l5 5V4L7 9H3zm13.5 3A4.5 4.5 0 0014 8.5v7a4.47 4.47 0 002.5-3.5z" fill="currentColor"/>
        <path v-else d="M3 9v6h4l5 5V4L7 9H3z" fill="currentColor"/>
      </svg>
      </div>
      <span class="volume-value">{{ volumePercent }}%</span>
    </div>
  </div>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

.volume-slider {
  width: 100%;
  display: flex;
  flex-direction: column;

  .vol-slider {
    width: 100%;
  }

  .volume-info {
    display: flex;
    justify-content: space-between;
    align-items: center;
    margin-top: 2px;
    transition: opacity 0.3s cubic-bezier(0.3, 0, 0.12, 1);

    @media (max-height: 689px) {
      opacity: 0;
      pointer-events: none;
    }

    .volume-left {
      display: flex;
      align-items: center;
      gap: 4px;

      .volume-label {
        font: 1.5vh $font-en-title;
        opacity: 0.4;
      }

      .volume-icon {
        width: 1.3vh;
        height: 1.3vh;
        opacity: 0.4;
      }
    }

    .volume-value {
      font: 1.5vh $font-en-title;
      opacity: 0.5;
    }
  }
}
</style>
