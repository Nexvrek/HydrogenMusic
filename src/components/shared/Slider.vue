<script setup lang="ts">
import { ref, computed, watch, onBeforeUnmount } from 'vue'
import type { BufferedRange } from '@/composables/useAudioPlayer'

const props = withDefaults(defineProps<{
  modelValue: number
  min?: number
  max?: number
  step?: number
  bufferedRanges?: BufferedRange[]
  buffering?: boolean
  error?: boolean
  /** 不可定位来源：保留进度/缓冲显示，但禁止拖动与点击跳转 */
  disabled?: boolean
}>(), {
  min: 0,
  max: 100,
  step: 1,
  bufferedRanges: () => [],
  buffering: false,
  error: false,
  disabled: false,
})

const emit = defineEmits<{
  'update:modelValue': [value: number]
  'change': [value: number]
  'preview': [value: number]
}>()

const dragging = ref(false)
const sliderRef = ref<HTMLDivElement>()
const previewValue = ref<number | null>(null)
// 非拖动跳转时的动画状态，动画结束前指示器保持可见
const animating = ref(false)
let animTimer: ReturnType<typeof setTimeout> | null = null

const displayValue = computed(() => previewValue.value ?? props.modelValue)

const percentage = computed(() => {
  if (props.max <= props.min) return 0
  return ((displayValue.value - props.min) / (props.max - props.min)) * 100
})

const trackBackground = computed(() => {
  const base = 'rgba(0, 0, 0, 0.1)'
  if (props.error) return 'rgba(196, 43, 28, 0.22)'
  const range = props.max - props.min
  if (range <= 0 || props.bufferedRanges.length === 0) return base
  const buffered = 'rgba(0, 0, 0, 0.28)'
  const stops = [`${base} 0%`]
  for (const item of props.bufferedRanges) {
    const start = Math.max(0, Math.min(100, ((item.start - props.min) / range) * 100))
    const end = Math.max(start, Math.min(100, ((item.end - props.min) / range) * 100))
    stops.push(`${base} ${start}%`, `${buffered} ${start}%`, `${buffered} ${end}%`, `${base} ${end}%`)
  }
  stops.push(`${base} 100%`)
  return `linear-gradient(to right, ${stops.join(', ')})`
})

// 检测非拖动状态下的值跳变（seek 操作）
watch(() => props.modelValue, (newVal, oldVal) => {
  if (dragging.value) return
  const range = props.max - props.min
  if (range <= 0) return
  const diff = Math.abs(newVal - oldVal) / range
  // 跳变超过 1% 视为 seek 操作，触发动画
  if (diff > 0.01) {
    animating.value = true
    if (animTimer) clearTimeout(animTimer)
    // 动画持续 0.35s，结束后允许指示器缩回
    animTimer = setTimeout(() => {
      animating.value = false
      animTimer = null
    }, 350)
  }
})

function getValueFromEvent(e: MouseEvent) {
  if (!sliderRef.value) return props.modelValue
  const rect = sliderRef.value.getBoundingClientRect()
  const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width))
  const raw = props.min + ratio * (props.max - props.min)
  return Math.round(raw / props.step) * props.step
}

// 一次按下期间挂在 document 上的监听与长按计时，收尾只有这一个入口：松手走它，按住期间组件被卸载（HMR、播放器收起）也走它
let endDrag: (() => void) | null = null

onBeforeUnmount(() => {
  endDrag?.()
  if (animTimer) { clearTimeout(animTimer); animTimer = null }
})

function onMouseDown(e: MouseEvent) {
  if (props.disabled) return
  endDrag?.()
  const val = getValueFromEvent(e)
  let isDrag = false
  let holdTimer: ReturnType<typeof setTimeout> | null = null

  holdTimer = setTimeout(() => {
    isDrag = true
    dragging.value = true
    animating.value = false
    if (animTimer) { clearTimeout(animTimer); animTimer = null }
    previewValue.value = val
    emit('preview', val)
    holdTimer = null
  }, 80)

  const onMove = (ev: MouseEvent) => {
    if (!isDrag) return
    const v = getValueFromEvent(ev)
    previewValue.value = v
    emit('preview', v)
  }

  const onUp = (ev: MouseEvent) => {
    endDrag?.()

    const v = getValueFromEvent(ev)

    if (isDrag) {
      const range = props.max - props.min
      if (range > 0 && Math.abs(v - props.modelValue) / range > 0.01) {
        animating.value = true
        if (animTimer) clearTimeout(animTimer)
        animTimer = setTimeout(() => { animating.value = false; animTimer = null }, 350)
      }
    } else {
      const range = props.max - props.min
      if (range > 0 && Math.abs(v - props.modelValue) / range > 0.01) {
        animating.value = true
        if (animTimer) clearTimeout(animTimer)
        animTimer = setTimeout(() => { animating.value = false; animTimer = null }, 350)
      }
    }

    emit('change', v)
  }

  // 收尾连拖动状态一起复位：拖动中又按下另一个键时旧那次拖动在这里被放弃，它的 mouseup 已经摘掉了，不在这里复位的话预览值会一直盖着真实进度
  endDrag = () => {
    if (holdTimer) { clearTimeout(holdTimer); holdTimer = null }
    if (isDrag) {
      dragging.value = false
      previewValue.value = null
    }
    document.removeEventListener('mousemove', onMove)
    document.removeEventListener('mouseup', onUp)
    endDrag = null
  }
  document.addEventListener('mousemove', onMove)
  document.addEventListener('mouseup', onUp)
}
</script>

<template>
  <div
    ref="sliderRef"
    class="slider"
    :class="{ dragging, animating, buffering: props.buffering, error: props.error, disabled: props.disabled }"
    :style="{ '--played-percentage': percentage + '%', '--track-mask': trackBackground }"
    :aria-busy="props.buffering || undefined"
    :aria-disabled="props.disabled || undefined"
    @mousedown.prevent="onMouseDown"
  >
    <div class="slider-track">
      <div class="slider-fill" :style="{ width: percentage + '%' }"></div>
    </div>
  </div>
</template>

<style scoped lang="scss">
.slider {
  --thumb-size: 1.6vh;
  --thumb-color: rgb(80, 80, 80);

  width: 100%;
  height: 16px;
  display: flex;
  align-items: center;
  cursor: pointer;
  position: relative;

  .slider-track {
    width: 100%;
    height: 3px;
    // 底轨本身透明，轨道区域由前景灰色遮罩 ::before 透出，避免写死背景色盖住宿主背景
    background: transparent;
    position: relative;
    // 左右裁切到 track 范围（防止 ::after 在进度极低时溢出），上下不限（::after 可以比 track 高）
    clip-path: inset(-100vh 0);

    &::before {
      content: '';
      position: absolute;
      inset: 0;
      z-index: 0;
      pointer-events: none;
      background: var(--track-mask, rgba(0, 0, 0, 0.1));
    }

    &::after {
      content: '';
      position: absolute;
      z-index: 0;
      top: 0;
      right: 0;
      bottom: 0;
      left: var(--played-percentage);
      pointer-events: none;
      opacity: 0;
    }

    .slider-fill {
      height: 100%;
      background: rgb(0, 0, 0);
      position: relative;
      z-index: 1;
      // 默认：非线性动画（先快后慢），用于 seek 跳转
      transition: width 0.35s cubic-bezier(0.16, 1, 0.3, 1);

      // fill 末端指示器：右端 --thumb-size 宽的深灰色块，hover 时增高；作为 fill 自身的伪元素，不存在子像素对齐问题
      &::after {
        content: '';
        position: absolute;
        right: 0;
        top: 0;
        bottom: 0;
        margin: auto 0;
        width: var(--thumb-size);
        height: 100%;
        background: var(--thumb-color);
        transition: height 0.25s cubic-bezier(0.16, 1, 0.3, 1);
      }
    }
  }

  // hover / 拖动 / seek 动画时指示器增高
  &:hover .slider-fill::after,
  &.dragging .slider-fill::after,
  &.animating .slider-fill::after {
    height: var(--thumb-size);
  }

  &:hover .slider-track {
    height: 4px;
  }

  // 拖动时去掉 fill 宽度动画，实时跟随
  &.dragging .slider-fill {
    transition: none;
  }

  &.buffering .slider-track::after {
    opacity: 1;
    background: repeating-linear-gradient(
      115deg,
      rgba(240, 216, 73, 0.12) 0 5px,
      rgba(240, 216, 73, 0.68) 5px 9px,
      rgba(240, 216, 73, 0.12) 9px 14px
    );
    background-size: 28px 100%;
    animation: slider-buffer-scan 0.75s linear infinite;
  }

  &.error .slider-track::after {
    opacity: 1;
    background: rgba(196, 43, 28, 0.45);
    animation: none;
  }

  // 不可定位来源：保留进度与缓冲表现，只去掉可拖拽/可点击的视觉暗示
  &.disabled {
    cursor: default;

    &:hover .slider-track {
      height: 3px;
    }

    &:hover .slider-fill::after {
      height: 100%;
    }
  }
}

@keyframes slider-buffer-scan {
  from { background-position-x: 0; }
  to { background-position-x: 28px; }
}
</style>
