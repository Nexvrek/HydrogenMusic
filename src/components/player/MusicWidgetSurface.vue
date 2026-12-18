<script setup lang="ts">
import Slider from '@/components/shared/Slider.vue'
import { formatTime } from '@/utils/formatTime'

export type MusicWidgetPlayMode = 'sequential' | 'loop' | 'single' | 'shuffle'

const props = withDefaults(defineProps<{
  title: string
  artist: string
  cover: string | null
  position: number
  duration: number
  playing: boolean
  volume: number
  playMode: MusicWidgetPlayMode
  liked: boolean
  buffering?: boolean
  bufferedRanges?: Array<{ start: number; end: number }>
  playError?: boolean
  canControl?: boolean
  /** 当前来源是否可拖动定位；false 时进度条只展示不可拖 */
  seekable?: boolean
  coverInteractive?: boolean
  syncFailed?: boolean
}>(), {
  buffering: false,
  bufferedRanges: () => [],
  playError: false,
  canControl: true,
  seekable: true,
  coverInteractive: true,
  syncFailed: false,
})

defineEmits<{
  cover: []
  previewSeek: [position: number]
  seek: [position: number]
  setVolume: [volume: number]
  setPlaying: [playing: boolean]
  setLiked: [liked: boolean]
  setPlayMode: [mode: MusicWidgetPlayMode]
  playPrev: []
  playNext: []
}>()

const playModes: MusicWidgetPlayMode[] = ['sequential', 'loop', 'single', 'shuffle']

function nextPlayMode(): MusicWidgetPlayMode {
  const index = playModes.indexOf(props.playMode)
  return playModes[(index + 1) % playModes.length]
}
</script>

<template>
  <div class="music-widget" :class="{ 'sync-failed': syncFailed }">
    <div class="progress-strip" :class="{ disabled: !canControl }" @mousedown.stop>
      <Slider
        class="strip-slider"
        :modelValue="position"
        :min="0"
        :max="duration || 1"
        :step="0.5"
        :bufferedRanges="bufferedRanges"
        :buffering="buffering"
        :error="playError"
        :disabled="!canControl || !seekable"
        @preview="canControl && seekable && $emit('previewSeek', $event)"
        @change="canControl && seekable && $emit('seek', $event)"
      />
      <span class="strip-time">{{ formatTime(position) }} / {{ formatTime(duration) }}</span>
      <span v-if="!seekable" class="strip-seek-hint">不可拖动</span>
    </div>

    <div class="widget-left">
      <button class="cover" :class="{ interactive: coverInteractive }" :disabled="!canControl" @click.stop="coverInteractive && $emit('cover')">
        <img v-if="cover" :src="cover" class="cover-img" />
        <div v-else class="cover-placeholder"></div>
        <div v-if="coverInteractive" class="cover-hover">
          <svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
            <path d="M7.41 8.59L12 13.17l4.59-4.58L18 10l-6 6-6-6z" fill="currentColor" transform="rotate(180 12 12)"/>
          </svg>
        </div>
      </button>
      <div class="track-info">
        <span class="track-name">{{ title }}</span>
        <span class="track-artist"><slot name="artist">{{ artist }}</slot></span>
      </div>
    </div>

    <div class="widget-right">
      <div class="controls">
        <button class="ctrl-btn" :disabled="!canControl" @click.stop="$emit('playPrev')">
          <svg viewBox="-4 -4 100 120" xmlns="http://www.w3.org/2000/svg">
            <line x1="8" y1="56" x2="84" y2="4" stroke="currentColor" stroke-width="6" stroke-linecap="round"/>
            <line x1="8" y1="56" x2="84" y2="108" stroke="currentColor" stroke-width="6" stroke-linecap="round"/>
          </svg>
        </button>
        <button class="ctrl-btn" :disabled="!canControl" @click.stop="$emit('setPlaying', !playing)">
          <svg v-if="playing" viewBox="0 0 200 200" xmlns="http://www.w3.org/2000/svg">
            <line x1="48" y1="24" x2="48" y2="176" stroke="currentColor" stroke-width="8"/>
            <line x1="152" y1="24" x2="152" y2="176" stroke="currentColor" stroke-width="8"/>
          </svg>
          <svg v-else viewBox="0 0 200 200" xmlns="http://www.w3.org/2000/svg">
            <path d="M12 132L164 132L88 0Z" fill="none" stroke="currentColor" stroke-width="8" stroke-linejoin="round" transform="translate(0 12) rotate(90 88 88)"/>
          </svg>
        </button>
        <button class="ctrl-btn" :disabled="!canControl" @click.stop="$emit('playNext')">
          <svg viewBox="-4 -4 100 120" xmlns="http://www.w3.org/2000/svg">
            <line x1="84" y1="56" x2="8" y2="4" stroke="currentColor" stroke-width="6" stroke-linecap="round"/>
            <line x1="84" y1="56" x2="8" y2="108" stroke="currentColor" stroke-width="6" stroke-linecap="round"/>
          </svg>
        </button>
      </div>

      <div class="volume-section" @click.stop @mousedown.stop>
        <Slider
          class="volume-slider"
          :modelValue="volume"
          :min="0"
          :max="1"
          :step="0.01"
          @preview="$emit('setVolume', $event)"
          @change="$emit('setVolume', $event)"
        />
        <div class="volume-info">
          <span class="volume-label">VOLUME</span>
          <span class="volume-num">{{ Math.round(volume * 100) }}</span>
        </div>
      </div>

      <div class="like-section">
        <button class="like-btn" :class="{ active: liked }" :disabled="!canControl" :aria-pressed="liked" @click.stop="$emit('setLiked', !liked)">
          <svg v-if="!liked" viewBox="0 0 1024 1024" xmlns="http://www.w3.org/2000/svg">
            <path d="M736.603 35.674c-87.909 0-169.647 44.1-223.447 116.819C459.387 79.756 377.665 35.674 289.708 35.674c-158.47 0-287.397 140.958-287.397 314.233 0 103.371 46.177 175.887 83.296 234.151 107.88 169.236 379.126 379.846 390.616 388.725 11.068 8.557 24.007 12.837 36.917 12.837 12.939 0 25.861-4.28 36.917-12.837 11.503-8.879 282.765-219.488 390.614-388.725C977.808 525.793 1024 453.277 1024 349.907 1023.999 176.632 895.071 35.674 736.603 35.674zM888.196 544.065C785.507 705.207 513.139 915.679 513.139 915.679S240.802 705.206 138.081 544.065c-37.884-59.491-71.805-116.034-71.805-194.158 0-134.904 100.025-244.309 223.433-244.309 91.199 0 169.491 59.833 204.225 145.493l0-0.427 0.094 0c2.588 8.933 10.132 15.445 19.113 15.445 9.013 0 16.558-6.512 19.128-15.445l0.265 0c34.813-85.404 112.996-145.066 204.07-145.066 123.378 0 223.433 109.405 223.433 244.309C960.035 428.031 926.111 484.574 888.196 544.065z"/>
          </svg>
          <svg v-else viewBox="0 0 1025 1024" xmlns="http://www.w3.org/2000/svg">
            <path d="M1024.549 360.609c0-170.492-133.815-309.265-298.055-309.265-81.129 0-157.91 34.998-213.344 94.701-55.509-59.702-132.367-94.701-213.344-94.701C135.49 51.344 1.751 190.041 1.751 360.609c0 5.719 0.534 10.827 0.991 15.021-0.076 1.373-0.152 2.745-0.152 4.194 0 30.193 7.319 63.361 21.73 98.59 0.458 1.295 0.915 2.516 1.449 3.657 90.812 217.844 440.412 468.474 455.279 479.985 9.227 7.092 20.205 10.6 31.263 10.6 11.209 0 22.266-3.659 31.566-10.903 12.733-9.911 310.941-224.551 429.279-427.603 4.498-6.861 7.854-13.494 10.828-19.215 0.914-1.829 1.753-3.658 2.744-5.413l0.382-0.839c0.382-0.686 0.839-1.449 1.296-2.059 7.091-13.802 12.732-26.611 17.232-39.116 12.274-32.177 18.3-60.847 18.3-87.61 0-2.058-0.077-3.888-0.229-5.414C1024.093 370.979 1024.549 366.251 1024.549 360.609z"/>
          </svg>
        </button>
      </div>

      <div class="mode-section">
        <button class="mode-btn" :disabled="!canControl" @click.stop="$emit('setPlayMode', nextPlayMode())">
          <svg v-if="playMode === 'sequential'" viewBox="0 0 1024 1024"><path d="M342.69 297.61c-22.96 0-41.3-18.63-41.3-41.32 0-22.67 18.34-41.03 41.3-41.03h457.64c61.35 0 117.2 25.32 157.94 65.49 40.76 40.71 65.73 96.88 65.73 158.23v146.07c0 61.65-24.97 117.52-65.73 158.23-40.73 40.17-96.58 65.46-157.94 65.46H342.69c-61.68 0-117.52-25.29-158.23-65.46-36.09-36.62-60.52-85.52-64.6-139.06h-95.4C11.09 604.22 0 592.88 0 579.52c0-6.71 2.93-13.1 7.57-17.16l67.21-67.82 67.8-67.48c9.29-9.59 24.73-9.59 34.32 0h0.56l67.5 67.48 67.21 67.82c9.58 9.29 9.58 25 0 34.91-5.24 4.65-12.22 7.57-19.23 6.95h-91.02c4.05 31.15 18.9 59.66 40.11 80.9h0.3c25.88 25.59 61.41 41.56 100.37 41.56h457.64c38.66 0 74.16-15.98 99.75-41.56C925.97 659.53 942 624.01 942 585.05V438.98c0-38.96-16.03-74.46-41.91-100.05-25.59-25.91-61.09-41.32-99.75-41.32H342.69z" fill="currentColor"/></svg>
          <svg v-else-if="playMode === 'single'" viewBox="0 0 1024 1024"><path d="M928 476.8c-19.2 0-32 12.8-32 32v86.4c0 108.8-86.4 198.4-198.4 198.4H201.6l41.6-38.4c6.4-6.4 12.8-16 12.8-25.6 0-19.2-16-35.2-35.2-35.2-9.6 0-22.4 3.2-28.8 9.6l-108.8 99.2c-16 12.8-12.8 35.2 0 48l108.8 96c6.4 6.4 19.2 12.8 28.8 12.8 19.2 0 35.2-12.8 38.4-32 0-12.8-6.4-22.4-16-28.8l-48-44.8h499.2c147.2 0 265.6-118.4 265.6-259.2v-86.4c0-19.2-12.8-32-32-32zM96 556.8c19.2 0 32-12.8 32-32v-89.6c0-112 89.6-201.6 198.4-204.8h496l-41.6 38.4c-6.4 6.4-12.8 16-12.8 25.6 0 19.2 16 35.2 32 35.2 9.6 0 19.2-3.2 28.8-9.6l105.6-99.2c16-12.8 12.8-35.2 0-48l-108.8-96c-6.4-6.4-19.2-12.8-28.8-12.8-19.2 0-35.2 12.8-38.4 32 0 12.8 6.4 22.4 16 28.8l48 44.8H329.6C182.4 169.6 64 288 64 438.4v86.4c0 19.2 12.8 32 32 32z" fill="currentColor"/><path d="M544 672V352h-48L416 409.6l16 41.6 60.8-41.6V672z" fill="currentColor"/></svg>
          <svg v-else-if="playMode === 'shuffle'" viewBox="0 0 1024 1024"><path d="M844.8 665.6c-6.4-6.4-16-12.8-25.6-9.6-19.2 0-35.2 16-35.2 35.2 0 9.6 6.4 19.2 12.8 25.6l41.6 41.6c-44.8-6.4-86.4-22.4-121.6-51.2L332.8 304C268.8 233.6 192 195.2 99.2 195.2c-19.2 0-35.2 16-35.2 35.2s16 32 35.2 32c73.6 0 134.4 32 182.4 86.4l384 400c48 38.4 108.8 64 172.8 70.4l-48 44.8c-9.6 6.4-16 19.2-16 28.8 0 19.2 19.2 35.2 38.4 32 9.6 0 19.2-6.4 25.6-12.8l99.2-92.8c16-16 16-41.6 0-57.6l-99.2-102.4zM99.2 755.2H96c-19.2 0-35.2 16-35.2 35.2s16 32 35.2 32h3.2c83.2 0 147.2-32 211.2-86.4l121.6-124.8c12.8-12.8 12.8-32 0-44.8-16-12.8-38.4-12.8-54.4 0L259.2 688c-48 44.8-96 67.2-160 67.2zM950.4 208l-108.8-99.2c-12.8-16-32-19.2-48-6.4-16 12.8-16 38.4 3.2 54.4l41.6 41.6c-73.6 9.6-140.8 38.4-192 89.6L531.2 406.4c-12.8 12.8-12.8 32 0 44.8 12.8 12.8 38.4 12.8 51.2 0l112-118.4c41.6-38.4 92.8-64 147.2-70.4l-44.8 44.8c-16 12.8-16 38.4 0 51.2 12.8 12.8 32 12.8 48 0L950.4 256c12.8-12.8 12.8-35.2 0-48z" fill="currentColor"/></svg>
          <svg v-else viewBox="0 0 1024 1024"><path d="M694.4 854.4H195.2l48 44.8c9.6 6.4 16 16 16 28.8-3.2 19.2-19.2 32-38.4 32-9.6 0-22.4-6.4-28.8-12.8l-108.8-96c-12.8-12.8-16-35.2 0-48L192 704c6.4-6.4 19.2-9.6 28.8-9.6 19.2 0 35.2 16 35.2 35.2 0 9.6-6.4 19.2-12.8 25.6l-41.6 38.4h496c112 0 198.4-89.6 198.4-198.4v-86.4c0-19.2 12.8-32 32-32s32 12.8 32 32v86.4c0 140.8-118.4 259.2-265.6 259.2zM329.6 169.6h496l-48-44.8c-9.6-6.4-16-16-16-28.8 3.2-19.2 19.2-32 38.4-32 9.6 0 22.4 6.4 28.8 12.8l108.8 96c12.8 12.8 16 35.2 0 48L832 320c-6.4 6.4-19.2 9.6-28.8 9.6-19.2 0-35.2-16-35.2-35.2 0-9.6 6.4-19.2 12.8-25.6l41.6-38.4H326.4C217.6 233.6 128 323.2 128 435.2v89.6c0 19.2-12.8 32-32 32s-32-12.8-32-32v-86.4C64 288 182.4 169.6 329.6 169.6z" fill="currentColor"/></svg>
        </button>
      </div>

      <div class="tail-section"><slot name="tail"></slot></div>
    </div>

    <span v-if="syncFailed" class="sync-error">同步失败</span>
  </div>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

// 自己不画底色：两个宿主（小组件条、悬浮播放器）在底下铺背景层，默认档的浅青色由宿主给
.music-widget { width: 100%; height: 100%; position: relative; display: flex; align-items: center; gap: 18px; overflow: hidden; }
.progress-strip { position: absolute; top: 0; left: 0; width: 100%; z-index: 10; }
.progress-strip.disabled { pointer-events: none; }
.progress-strip :deep(.strip-slider) { height: 14px; align-items: flex-start; }
.progress-strip :deep(.strip-slider .slider-track) { height: 2.5px; transition: height 0.2s; }
.progress-strip :deep(.strip-slider .slider-fill::after) { display: none; }
.progress-strip:hover :deep(.strip-slider .slider-track) { height: 13px; }
.strip-time { position: absolute; top: 0; left: 2px; font: 9px $font-en-title; color: white; opacity: 0; transition: opacity 0.2s; pointer-events: none; z-index: 1; }
.progress-strip:hover .strip-time { opacity: 1; }
.strip-seek-hint { position: absolute; top: 0; right: 2px; font: 9px $font-cn-bold; color: rgba(0, 0, 0, 0.5); pointer-events: none; z-index: 1; }
.widget-left { flex: 1 1 auto; min-width: 153px; display: flex; align-items: center; margin-left: 17px; overflow: hidden; }
.cover { width: 45px; height: 45px; flex-shrink: 0; position: relative; border: 0.5px solid rgba(0, 0, 0, 0.1); cursor: default; padding: 0; }
.cover.interactive { cursor: pointer; }
.cover:disabled { cursor: default; }
.cover-img { width: 100%; height: 100%; object-fit: cover; display: block; }
.cover-placeholder { width: 100%; height: 100%; background: rgba(0, 0, 0, 0.08); }
.cover-hover { position: absolute; inset: 0; background: rgba(0, 0, 0, 0); display: flex; align-items: center; justify-content: center; transition: background 0.2s; }
.cover-hover svg { width: 40%; height: 40%; color: white; opacity: 0; transform: translateY(50%); transition: all 0.2s cubic-bezier(0, 1.06, 0.77, 0.99); }
.cover:not(:disabled) .cover-hover:hover { background: rgba(0, 0, 0, 0.5); }
.cover:not(:disabled) .cover-hover:hover svg { opacity: 1; transform: translateY(0); }
.track-info { flex: 1 1 175px; min-width: 100px; margin-left: 8px; display: flex; flex-direction: column; justify-content: center; overflow: hidden; }
.track-name { font: 14px $font-cn-bold; font-weight: bold; color: black; text-align: left; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.track-artist { font: 10px $font-cn-bold; color: rgb(131, 131, 131); text-align: left; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.track-artist :deep(.artist-link) { cursor: pointer; transition: color 0.15s; }
.track-artist :deep(.artist-link:hover) { color: rgb(60, 60, 60); }
.widget-right { flex: 0 0 auto; display: flex; align-items: center; margin-left: auto; margin-right: 12px; }
.controls { display: flex; align-items: center; padding: 0 18px; }
.ctrl-btn { transition: 0.2s; }
.ctrl-btn:not(:disabled):hover { cursor: pointer; }
.ctrl-btn:not(:disabled):active { transform: scale(0.9); }
.ctrl-btn svg { width: 20px; height: 20px; }
.ctrl-btn:nth-child(2) { margin: 0 15px; }
button:disabled { opacity: 0.28; }
.volume-section { width: 120px; position: relative; }
.volume-slider { width: 100%; height: 7px; --thumb-size: 12px; }
.volume-slider :deep(.slider-track) { height: 7px; box-shadow: inset 0 0 0 0.5px black; }
.volume-slider:hover :deep(.slider-track) { height: 7px; }
.volume-info { display: flex; align-items: center; position: absolute; top: -10px; left: 0; }
.volume-label { font: 8px $font-en-geo; color: rgb(106, 106, 106); margin-right: 6px; }
.volume-num { font: 8px $font-en-geo; }
.like-section, .mode-section, .tail-section { margin-left: 20px; }
.like-btn, .mode-btn, :deep(.surface-tail-btn) { width: 20px; height: 20px; display: grid; place-items: center; line-height: 0; transition: color 0.2s, transform 0.2s; }
.like-btn:not(:disabled):hover, .mode-btn:not(:disabled):hover, :deep(.surface-tail-btn:hover) { cursor: pointer; }
.like-btn:not(:disabled):active, .mode-btn:not(:disabled):active, :deep(.surface-tail-btn:active) { transform: scale(0.9); }
.like-btn svg, .mode-btn svg, :deep(.surface-tail-btn svg) { display: block; width: 20px; height: 20px; }
.like-btn { color: black; }
.like-btn.active { color: #e5404f; }
.like-btn svg { fill: currentColor; }
.sync-error { position: absolute; right: 8px; bottom: 2px; color: #c42b1c; font: 9px $font-cn-bold; }
</style>
