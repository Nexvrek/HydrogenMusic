<script setup lang="ts">
import { ref } from 'vue'
import type { PlayMode } from '@/stores/playerStore'

defineProps<{
  playing: boolean
  playMode?: PlayMode
  showMode?: boolean
  /** 播放熔断触发（整队列失败/单曲失败）：播放键红震提示 */
  playError?: boolean
}>()

defineEmits<{
  prev: []
  next: []
  togglePlay: []
  changeMode: []
}>()

const prevAnimating = ref(false)
const nextAnimating = ref(false)

function triggerPrev() {
  prevAnimating.value = false
  void document.body.offsetWidth
  prevAnimating.value = true
}

function triggerNext() {
  nextAnimating.value = false
  void document.body.offsetWidth
  nextAnimating.value = true
}
</script>

<template>
  <div class="player-controls">
    <button v-if="showMode" class="ctrl-btn mode" @click="$emit('changeMode')">
      <svg v-if="playMode === 'sequential'" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
        <path d="M1 5h15 M16 2l4 3-4 3 M1 12h15 M16 9l4 3-4 3 M1 19h15 M16 16l4 3-4 3" fill="none" stroke="currentColor" stroke-width="1" stroke-linecap="round" stroke-linejoin="round"/>
      </svg>
      <svg v-else-if="playMode === 'loop'" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
        <path d="M7 7h10v3l4-4-4-4v3H5v6h2V7zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2v4z" fill="currentColor"/>
      </svg>
      <svg v-else-if="playMode === 'single'" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
        <path d="M7 7h10v3l4-4-4-4v3H5v6h2V7zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2v4z" fill="currentColor"/>
        <text x="12" y="14.5" text-anchor="middle" font-size="7" font-weight="bold" fill="currentColor">1</text>
      </svg>
      <svg v-else viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
        <path d="M10.59 9.17L5.41 4 4 5.41l5.17 5.17 1.42-1.41zM14.5 4l2.04 2.04L4 18.59 5.41 20 17.96 7.46 20 9.5V4h-5.5zm-.33 9.41l-1.41 1.41 3.13 3.13L14.5 20H20v-5.5l-2.04 2.04-3.79-3.13z" fill="currentColor"/>
      </svg>
    </button>

    <!-- 上一首：拆成两条线，点击时绕左顶点旋转合拢再展开 -->
    <button class="ctrl-btn" @click="triggerPrev(); $emit('prev')">
      <svg viewBox="-4 -4 100 120" xmlns="http://www.w3.org/2000/svg">
        <line class="chevron-prev-top" :class="{ 'anim-active': prevAnimating }"
          @animationend="prevAnimating = false"
          x1="8" y1="56" x2="84" y2="4"
          stroke="currentColor" stroke-width="6" stroke-linecap="round"/>
        <line class="chevron-prev-bottom" :class="{ 'anim-active': prevAnimating }"
          x1="8" y1="56" x2="84" y2="108"
          stroke="currentColor" stroke-width="6" stroke-linecap="round"/>
      </svg>
    </button>

    <!-- 播放/暂停（复刻原版 stroke 风格） -->
    <button class="ctrl-btn play" :class="{ 'play-error': playError }" @click="$emit('togglePlay')">
      <svg v-if="playing" viewBox="0 0 200 200" xmlns="http://www.w3.org/2000/svg">
        <line x1="48" y1="24" x2="48" y2="176" stroke="currentColor" stroke-width="8"/>
        <line x1="152" y1="24" x2="152" y2="176" stroke="currentColor" stroke-width="8"/>
      </svg>
      <svg v-else viewBox="0 0 200 200" xmlns="http://www.w3.org/2000/svg">
        <path d="M12 132L164 132L88 0Z" fill="none" stroke="currentColor" stroke-width="8" stroke-linejoin="round" transform="translate(0 12) rotate(90 88 88)"/>
      </svg>
    </button>

    <!-- 下一首：拆成两条线，点击时绕右顶点旋转合拢再展开 -->
    <button class="ctrl-btn" @click="triggerNext(); $emit('next')">
      <svg viewBox="-4 -4 100 120" xmlns="http://www.w3.org/2000/svg">
        <line class="chevron-next-top" :class="{ 'anim-active': nextAnimating }"
          @animationend="nextAnimating = false"
          x1="84" y1="56" x2="8" y2="4"
          stroke="currentColor" stroke-width="6" stroke-linecap="round"/>
        <line class="chevron-next-bottom" :class="{ 'anim-active': nextAnimating }"
          x1="84" y1="56" x2="8" y2="108"
          stroke="currentColor" stroke-width="6" stroke-linecap="round"/>
      </svg>
    </button>
  </div>
</template>

<style scoped lang="scss">
// 上一首 < 的两臂，绕左顶点 (8, 56) 旋转；上臂与水平线夹角 atan(52/76) ≈ 34.4°
.chevron-prev-top, .chevron-prev-bottom {
  transform-origin: 8px 56px;
}
.chevron-prev-top.anim-active {
  animation: chevron-collapse-cw 0.5s cubic-bezier(0.16, 1, 0.3, 1);
}
.chevron-prev-bottom.anim-active {
  animation: chevron-collapse-ccw 0.5s cubic-bezier(0.16, 1, 0.3, 1);
}

// 下一首 > 的两臂，绕右顶点 (84, 56) 旋转
.chevron-next-top, .chevron-next-bottom {
  transform-origin: 84px 56px;
}
.chevron-next-top.anim-active {
  animation: chevron-collapse-ccw 0.5s cubic-bezier(0.16, 1, 0.3, 1);
}
.chevron-next-bottom.anim-active {
  animation: chevron-collapse-cw 0.5s cubic-bezier(0.16, 1, 0.3, 1);
}

// 顺时针合拢（上臂向下）再展开
@keyframes chevron-collapse-cw {
  0% { transform: rotate(0deg); }
  35% { transform: rotate(34.4deg); }
  100% { transform: rotate(0deg); }
}
// 逆时针合拢（下臂向上）再展开
@keyframes chevron-collapse-ccw {
  0% { transform: rotate(0deg); }
  35% { transform: rotate(-34.4deg); }
  100% { transform: rotate(0deg); }
}

@keyframes play-error-shake {
  0%, 100% { transform: translateX(0); }
  20% { transform: translateX(-4px); }
  40% { transform: translateX(4px); }
  60% { transform: translateX(-3px); }
  80% { transform: translateX(3px); }
}

.player-controls {
  display: flex;
  align-items: center;
  justify-content: space-evenly;
  width: 100%;

  .ctrl-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 6px;
    opacity: 0.5;
    transition: 0.2s;

    &:hover { opacity: 1; }
    &:active { transform: scale(0.9); }

    svg {
      width: 5vh;
      height: 5vh;
    }

    &.play svg {
      width: 6vh;
      height: 6vh;
    }

    // 播放失败熔断：变红 + 震动（通用红震反馈模式）
    &.play-error {
      color: #c42b1c;
      opacity: 1;
      animation: play-error-shake 0.5s;
    }

    &.mode svg {
      width: 2.5vh;
      height: 2.5vh;
    }
  }
}
</style>
