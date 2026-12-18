<script setup lang="ts">
import { ref, watch, onMounted, onUnmounted, computed, nextTick } from 'vue'
import type { LyricLine } from '@/types/lyrics'
import { findActiveLineIndex, lyricLineBlurPx, lyricTrackRoles, resolveLyricDisplayMode } from '@/utils/lyricDisplay'

const props = defineProps<{
  lines: LyricLine[]
  visible?: boolean
  progress: number
  playing: boolean
  blur?: boolean
  interludeThreshold?: number
  bpm?: number
  /** 当前曲歌词没读成（不是没有歌词）。空歌词态里那行标记换成可点的 LOAD FAILED，点了重载 */
  loadFailed?: boolean
}>()

// diamond 旋转：JS 调度 + CSS transition，暂停时让当前旋转自然完成
const diamondSpeed = ref(1)
const diamondSpeedLabel = ref('')
const diamondAngle = ref(45)
let rotationTimer: ReturnType<typeof setInterval> | null = null

const cycleDurationMs = computed(() => {
  const base = (props.bpm && props.bpm > 0) ? 120 / props.bpm : 1.6
  return (base / diamondSpeed.value) * 1000
})

const rotationTransition = computed(() => {
  return (cycleDurationMs.value / 2 / 1000).toFixed(2) + 's'
})

function doRotationStep() {
  diamondAngle.value += 90
}

function startRotation() {
  if (rotationTimer) return
  rotationTimer = setInterval(doRotationStep, cycleDurationMs.value)
}

function stopRotation() {
  if (rotationTimer) {
    clearInterval(rotationTimer)
    rotationTimer = null
  }
}

// diamond 暂停脉冲：播放时让当前周期完成后消失，不截断
const pulseVisible = ref(!props.playing)
const pulseInfinite = ref(!props.playing)

watch(() => props.playing, (playing) => {
  if (playing) {
    startRotation()
    pulseInfinite.value = false
  } else {
    stopRotation()
    pulseVisible.value = true
    pulseInfinite.value = true
  }
})

function onPulseEnd() {
  if (!pulseInfinite.value) {
    pulseVisible.value = false
  }
}

watch(cycleDurationMs, () => {
  if (props.playing && rotationTimer) {
    clearInterval(rotationTimer)
    rotationTimer = setInterval(doRotationStep, cycleDurationMs.value)
  }
})

let speedLabelTimer: ReturnType<typeof setTimeout> | null = null
function cycleDiamondSpeed() {
  const next = diamondSpeed.value === 1 ? 2 : diamondSpeed.value === 2 ? 4 : 1
  diamondSpeed.value = next
  diamondSpeedLabel.value = next > 1 ? `X${next}` : 'X1'
  if (speedLabelTimer) clearTimeout(speedLabelTimer)
  speedLabelTimer = setTimeout(() => { diamondSpeedLabel.value = '' }, 600)
}

const emit = defineEmits<{
  seek: [time: number]
  retry: []
}>()

const containerRef = ref<HTMLDivElement>()
const activeIndex = ref(-1)
const followOffset = ref(0)
const manualScrollDelta = ref(0)
const isUserScrolling = ref(false)
// 每次换歌递增，避免 Vue 在不同歌曲间复用恰好同 index 的歌词节点
const lineGeneration = ref(0)
// null 表示本次位移不级联；正常相邻切行从活跃行开始每行递增 0.05s
const cascadeStartIndex = ref<number | null>(null)
// 间奏：interludeIndex 标记哪一行有间奏，interludeActive 控制动画显示
const interludeIndex = ref<number | null>(null)
const interludeActive = ref(false)
const interludeRemaining = ref(0)
let interludeInTimer: ReturnType<typeof setTimeout> | null = null
let interludeOutTimer: ReturnType<typeof setTimeout> | null = null
let scrollTimer: ReturnType<typeof setTimeout> | null = null
let resizeObserver: ResizeObserver | null = null
let previousProgress = props.progress
let previousProgressAt = performance.now()

const threshold = computed(() => props.interludeThreshold ?? 10)
const displayMode = computed(() => resolveLyricDisplayMode(props.lines.length, props.visible !== false))
// 字号角色映射（主要/次级/末级），跟随当前轨组合变化
const trackRoles = computed(() => lyricTrackRoles(props.lines))
// progress 可以按屏幕刷新率变化；行样式只依赖换行/滚动/开关状态，保持对象稳定可跳过 DOM style patch。
const lineStyles = computed(() => props.lines.map((_line, index) => {
  const start = cascadeStartIndex.value
  const transitionDelay = start === null || index < start
    ? '0s'
    : `${(index - start) * 0.05}s`
  const blur = lyricLineBlurPx(index, activeIndex.value, props.blur === true, isUserScrolling.value)

  return {
    line: {
      transform: `translateY(${followOffset.value}px)`,
      transitionDelay,
    },
    content: {
      '--lyric-blur': `${blur}px`,
    },
  }
}))

// 用实际 DOM 位置计算偏移，文字 transform 不参与布局，因此切行不会改变行高
function calcActiveOffset(index = activeIndex.value): number {
  const container = containerRef.value
  if (!container) return 0

  const containerHeight = container.clientHeight
  // 容器不可见时（播放大界面收起）不更新偏移，保留上一次的值
  if (containerHeight === 0) return followOffset.value

  const lineEls = container.querySelectorAll<HTMLElement>('.lyric-line')

  if (index < 0 || lineEls.length === 0) {
    return containerHeight / 2
  }

  const activeEl = lineEls[index]
  const contentEl = activeEl?.querySelector<HTMLElement>('.line-content')
  if (!activeEl || !contentEl) return followOffset.value

  return containerHeight / 2 - (activeEl.offsetTop + contentEl.offsetTop + contentEl.offsetHeight / 2)
}

function clearInterludeTimers() {
  if (interludeInTimer) {
    clearTimeout(interludeInTimer)
    interludeInTimer = null
  }
  if (interludeOutTimer) {
    clearTimeout(interludeOutTimer)
    interludeOutTimer = null
  }
}

function hideInterlude() {
  interludeActive.value = false
  if (interludeInTimer) {
    clearTimeout(interludeInTimer)
    interludeInTimer = null
  }
  if (interludeOutTimer) clearTimeout(interludeOutTimer)
  interludeOutTimer = setTimeout(() => {
    interludeIndex.value = null
    interludeOutTimer = null
  }, 900)
}

function updateInterludeForLine(index: number, currentTime: number) {
  if (index < 0 || index >= props.lines.length - 1) {
    hideInterlude()
    return
  }

  const gap = props.lines[index + 1].time - currentTime
  if (gap >= threshold.value) {
    clearInterludeTimers()
    interludeIndex.value = index
    interludeActive.value = false
    interludeRemaining.value = Math.max(0, Math.floor(gap - 1))
    interludeInTimer = setTimeout(() => {
      interludeActive.value = true
      interludeInTimer = null
    }, 1000)
  } else {
    hideInterlude()
  }
}

function stopManualScroll() {
  isUserScrolling.value = false
  if (scrollTimer) {
    clearTimeout(scrollTimer)
    scrollTimer = null
  }
}

function restoreToActive() {
  stopManualScroll()
  // 手动恢复只取消这一次级联 delay，所有行仍移动到同一个真实偏移
  cascadeStartIndex.value = null
  followOffset.value = calcActiveOffset()
  manualScrollDelta.value = 0
}

// 根据播放进度找到当前行；只有连续播放到相邻下一行时启用级联 delay
watch(() => props.progress, (currentTime) => {
  const now = performance.now()
  const elapsed = (now - previousProgressAt) / 1000
  const progressDelta = currentTime - previousProgress
  previousProgress = currentTime
  previousProgressAt = now
  if (props.lines.length === 0) return

  const index = findActiveLineIndex(props.lines, currentTime)
  const previousIndex = activeIndex.value
  if (index !== previousIndex) {
    const normalAdjacentChange = props.playing
      && previousIndex >= 0
      && index === previousIndex + 1
      && progressDelta >= 0
      && Math.abs(progressDelta - elapsed) <= 0.3

    // 进度突变是外部 seek；若正在手动浏览，seek 应立即接管并回到目标行
    if (isUserScrolling.value && !normalAdjacentChange) {
      stopManualScroll()
      manualScrollDelta.value = 0
    }

    activeIndex.value = index
    if (!isUserScrolling.value) {
      cascadeStartIndex.value = normalAdjacentChange ? index : null
      followOffset.value = calcActiveOffset(index)
    }
    updateInterludeForLine(index, currentTime)
  }

  // 每 tick 更新间奏倒计时，并在下一行前 1 秒退出
  if (interludeActive.value && index >= 0 && index < props.lines.length - 1) {
    const remaining = props.lines[index + 1].time - currentTime
    if (remaining < 1) {
      hideInterlude()
    } else {
      interludeRemaining.value = Math.floor(remaining - 1)
    }
  }
})

// 歌词数据变化视为切歌：换 key、清状态，并在新 DOM 完成后无级联地实测居中
watch(() => props.lines, (newLines) => {
  lineGeneration.value += 1
  const generation = lineGeneration.value
  previousProgress = props.progress
  previousProgressAt = performance.now()
  activeIndex.value = -1
  cascadeStartIndex.value = null
  manualScrollDelta.value = 0
  stopManualScroll()
  clearInterludeTimers()
  interludeIndex.value = null
  interludeActive.value = false
  interludeRemaining.value = 0
  if (speedLabelTimer) {
    clearTimeout(speedLabelTimer)
    speedLabelTimer = null
  }
  diamondSpeed.value = 1
  diamondSpeedLabel.value = ''
  diamondAngle.value = 45
  pulseVisible.value = !props.playing
  pulseInfinite.value = !props.playing
  stopRotation()
  if (props.playing) startRotation()

  const container = containerRef.value
  followOffset.value = container ? container.clientHeight / 2 : 0
  if (newLines.length === 0) return

  nextTick(() => nextTick(() => {
    if (generation !== lineGeneration.value) return
    const index = findActiveLineIndex(props.lines, props.progress)
    activeIndex.value = index
    cascadeStartIndex.value = null
    followOffset.value = calcActiveOffset(index)
    updateInterludeForLine(index, props.progress)
  }))
}, { immediate: true })

// 计算滚动边界：容器中央位置始终有歌词行
function clampOffset(offset: number): number {
  const container = containerRef.value
  if (!container) return offset

  const lineEls = container.querySelectorAll<HTMLElement>('.lyric-line')
  if (lineEls.length === 0) return offset

  const containerHeight = container.clientHeight

  // 第一行中心在容器中央时的最大 offset
  const firstEl = lineEls[0]
  const maxOffset = containerHeight / 2 - firstEl.offsetHeight / 2

  // 最后一行中心在容器中央时的最小 offset
  const lastEl = lineEls[lineEls.length - 1]
  const distToLast = lastEl.offsetTop + lastEl.offsetHeight / 2
  const minOffset = containerHeight / 2 - distToLast

  return Math.max(minOffset, Math.min(maxOffset, offset))
}

// 滚轮手动预览歌词，10秒无操作后自动回到当前播放进度
function onWheel(e: WheelEvent) {
  e.preventDefault()

  if (e.deltaY === 0) return

  const combinedOffset = followOffset.value + manualScrollDelta.value
  const raw = combinedOffset + (e.deltaY > 0 ? -200 : 200)
  manualScrollDelta.value = clampOffset(raw) - followOffset.value

  isUserScrolling.value = true
  if (scrollTimer) clearTimeout(scrollTimer)
  scrollTimer = setTimeout(restoreToActive, 10000)
}

// 点击歌词跳转到对应时间，立即取消手动滚动状态
function onLineClick(time: number, index: number) {
  stopManualScroll()
  activeIndex.value = index
  cascadeStartIndex.value = null
  followOffset.value = calcActiveOffset(index)
  manualScrollDelta.value = 0
  updateInterludeForLine(index, time)
  emit('seek', time)
}

// 监听 containerRef 出现/消失来绑定滚轮事件（v-if 控制的 DOM 在 onMounted 时可能还不存在）
watch(containerRef, (el, oldEl) => {
  oldEl?.removeEventListener('wheel', onWheel)
  resizeObserver?.disconnect()
  resizeObserver = null
  el?.addEventListener('wheel', onWheel, { passive: false })
  if (el) {
    resizeObserver = new ResizeObserver(() => {
      if (isUserScrolling.value) return
      cascadeStartIndex.value = null
      followOffset.value = calcActiveOffset()
    })
    resizeObserver.observe(el)
    nextTick(() => {
      cascadeStartIndex.value = null
      followOffset.value = calcActiveOffset()
    })
  }
})

watch(() => props.visible, visible => {
  if (visible === false || props.lines.length === 0) return
  nextTick(() => {
    cascadeStartIndex.value = null
    followOffset.value = calcActiveOffset(findActiveLineIndex(props.lines, props.progress))
  })
})

onMounted(() => {
  if (props.playing) startRotation()
})

onUnmounted(() => {
  containerRef.value?.removeEventListener('wheel', onWheel)
  resizeObserver?.disconnect()
  resizeObserver = null
  stopManualScroll()
  clearInterludeTimers()
  if (speedLabelTimer) {
    clearTimeout(speedLabelTimer)
    speedLabelTimer = null
  }
  stopRotation()
})
</script>

<template>
  <div class="lyric-display">
    <Transition name="lyric-fade">
      <div v-if="displayMode === 'lyrics'" ref="containerRef" class="lyric-area">
        <div class="lyric-track" :style="{ transform: 'translateY(' + manualScrollDelta + 'px)' }">
          <div
            v-for="(line, index) in lines"
            :key="`${lineGeneration}:${line.time}:${index}`"
            class="lyric-line"
            :class="{ active: index === activeIndex }"
            :style="lineStyles[index].line"
          >
            <div
              class="line-content"
              :class="{ 'lyric-blur-enabled': props.blur === true && !isUserScrolling }"
              :style="lineStyles[index].content"
              @click="onLineClick(line.time, index)"
            >
              <!-- 底层负责真实布局；上层黑底白字用同一 clip-path 同步揭示。三轨按有无内容渲染；字号不绑死轨，走 trackRoles 的角色 class：存在的轨按 原文>译文>罗马音 依次领主要/次级/末级字号 -->
              <div class="line-text line-text-base">
                <span v-if="line.romanization" class="roma" :class="trackRoles.romanization">{{ line.romanization }}</span>
                <span v-if="line.text" class="original" :class="trackRoles.original">{{ line.text }}</span>
                <span v-if="line.translation" class="trans" :class="trackRoles.translation">{{ line.translation }}</span>
              </div>
              <div class="line-mask" aria-hidden="true">
                <div class="line-text line-text-mask">
                  <span v-if="line.romanization" class="roma" :class="trackRoles.romanization">{{ line.romanization }}</span>
                  <span v-if="line.text" class="original" :class="trackRoles.original">{{ line.text }}</span>
                  <span v-if="line.translation" class="trans" :class="trackRoles.translation">{{ line.translation }}</span>
                </div>
              </div>
            </div>

            <div
              v-if="interludeIndex === index"
              :class="{ 'music-interlude-in': interludeActive }"
              class="music-interlude"
            >
              <div class="interlude-left">
                <div class="diamond-wrap" @click.stop="cycleDiamondSpeed">
                  <div class="diamond-pulse" v-if="pulseVisible" :class="{ 'pulse-finite': !pulseInfinite }" :style="{ transform: `rotate(${diamondAngle}deg)` }" @animationend="onPulseEnd"></div>
                  <div class="diamond" :style="{ transform: `rotate(${diamondAngle}deg)`, transition: `transform ${rotationTransition} cubic-bezier(0.3, 0, 0.12, 1)` }">
                    <div class="diamond-inner"></div>
                  </div>
                  <span class="speed-label" v-if="diamondSpeedLabel" :key="diamondSpeedLabel">{{ diamondSpeedLabel }}</span>
                </div>
              </div>
              <div class="interlude-right">
                <div class="triangle"></div>
                <span class="remaining">THE REMAINING TIME: {{ interludeRemaining }}</span>
                <div class="interlude-title">
                  <span class="title">MUSIC INTERLUDE</span>
                </div>
                <div class="interlude-progress"></div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </Transition>

    <Transition name="lyric-fade">
      <div v-if="displayMode === 'empty'" class="lyric-nodata">
        <div class="diag-line line1"></div>
        <!-- 歌词总开关关着时用户本来就不要歌词，失败也不用提，照旧显示 Lyric-Area -->
        <span v-if="loadFailed && visible !== false" class="tip tip-failed" @click.stop="emit('retry')">
          <span class="tip-idle">LOAD FAILED</span>
          <span class="tip-hover">重新加载</span>
        </span>
        <span v-else class="tip">Lyric-Area</span>
        <div class="nodata-interlude">
          <div class="diamond-wrap" @click.stop="cycleDiamondSpeed">
            <div class="diamond-pulse" v-if="!playing" :style="{ transform: `rotate(${diamondAngle}deg)` }"></div>
            <div class="diamond" :style="{ transform: `rotate(${diamondAngle}deg)`, transition: `transform ${rotationTransition} cubic-bezier(0.3, 0, 0.12, 1)` }">
              <div class="diamond-inner"></div>
            </div>
            <Transition name="speed-pop">
              <span class="speed-label" v-if="diamondSpeedLabel" :key="diamondSpeedLabel">{{ diamondSpeedLabel }}</span>
            </Transition>
          </div>
        </div>
        <div class="diag-line line2"></div>
      </div>
    </Transition>

    <div class="corner c-tl"></div>
    <div class="corner c-tr"></div>
    <div class="corner c-bl"></div>
    <div class="corner c-br"><div class="corner-dot"></div></div>
  </div>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

.lyric-display {
  width: 100%;
  height: 100%;
  position: relative;
  display: flex;
  justify-content: center;
  align-items: center;
}

.lyric-area,
.lyric-nodata {
  // 两种状态绝对覆盖同一个内框，Transition 重叠时不会作为 flex 子项互相挤压。
  position: absolute;
  inset: 8px;
}

.lyric-area {
  overflow: hidden;
  // 上下边缘渐隐：行滑出视口时先淡到透明再消失。不加的话被 overflow 硬切，模糊的字在容器边缘断成半截，割裂感很强
  mask-image: linear-gradient(to bottom, transparent 0, black 60px, black calc(100% - 60px), transparent 100%);
  -webkit-mask-image: linear-gradient(to bottom, transparent 0, black 60px, black calc(100% - 60px), transparent 100%);
}

// 轨道只承担用户滚轮产生的 delta；播放跟随由每个歌词行移动到同一实测偏移
.lyric-track {
  width: 100%;
  transition: transform 0.5s cubic-bezier(0.16, 1, 0.3, 1);
}

.lyric-line {
  margin-bottom: 10px;
  width: 100%;
  text-align: left;
  transition: transform 0.58s cubic-bezier(0.4, 0, 0.12, 1);

  .line-content {
    // 右侧预留给 active 的 1.15 倍缩放和 26px 位移，避免视觉盒越过歌词容器。
    --lyric-line-padding: 10px 130px 10px 25px;
    padding: var(--lyric-line-padding);
    width: 100%;
    position: relative;
    overflow: hidden;
    filter: blur(var(--lyric-blur, 0px));
    transition: transform 0.4s cubic-bezier(0.3, 0, 0.12, 1), background 0.4s cubic-bezier(0.3, 0, 0.12, 1);
    cursor: pointer;

    &.lyric-blur-enabled {
      transition: transform 0.4s cubic-bezier(0.3, 0, 0.12, 1), background 0.4s cubic-bezier(0.3, 0, 0.12, 1), filter 0.4s cubic-bezier(0.3, 0, 0.12, 1);
    }

    &:hover {
      background: rgba(0, 0, 0, 0.045);
    }

    &:active {
      transform: scale(0.95);
      filter: blur(0);
    }
  }

  // 底层文字承担布局；蒙版层绝对覆盖，不改变行高。
  .line-text {
    position: relative;
    z-index: 1;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
  }

  // 黑底白字作为一整层从左向右揭示，观感跟设置页 hover-sweep 一样，但刻意不用 clip-path：歌词行切行时同时在做 translateY 位移，而 clip-path 在合成器里是独立的 mask 层，跟随快速位移的内容层会慢半帧，那一帧里裁剪框与黑底错位，黑底的上下边漏出来成两条横线（静止时不出现，位移慢到每帧不足一像素时也看不见，will-change 提层救不了）。
  // 用两层反向 translateX：外层是透明的 overflow 窗口从左滑入，内层带黑底白字反向滑出同样距离，两个位移时刻抵消，内容钉在原位，只有窗口边缘在扫。全程只有 transform。
  // 101% 不是 100%：外层滑出后右边缘与行容器左边缘重合，宽度非整数时抗锯齿会漏半像素黑，多 1% 让两条边错开
  .line-mask {
    position: absolute;
    inset: 0;
    overflow: hidden;
    transform: translateX(-101%);
    transition: transform 0.55s cubic-bezier(0.3, 0, 0.12, 1);
    pointer-events: none;
    z-index: 2;

    // 黑底与 padding 在内层不在外层：外层只是窗口，带上黑底会整块跟着滑而不是被揭示
    .line-text-mask {
      height: 100%;
      box-sizing: border-box;
      padding: var(--lyric-line-padding);
      background: black;
      transform: translateX(101%);
      transition: transform 0.55s cubic-bezier(0.3, 0, 0.12, 1);
    }
  }

  .original, .trans, .roma {
    width: 100%;
    max-width: 100%;
    font-family: $font-cn-bold;
    font-weight: bold;
    color: black;
    text-align: left;
    display: block;
    white-space: normal;
    overflow-wrap: break-word;
    word-break: normal;
    transform-origin: left center;
    transition: transform 0.4s cubic-bezier(0.3, 0, 0.12, 1);
  }

  .line-text-mask .original,
  .line-text-mask .trans,
  .line-text-mask .roma {
    color: white;
  }

  // 字号属于角色不属于轨：轨组合变化时由 trackRoles 重新分配（原文关掉后译文用主要字号）
  .role-primary { font-size: 20px; }
  .role-secondary { font-size: 14px; }
  .role-tertiary { font-size: 12px; }

  &.active {
    // 内外两层的时长与曲线必须严格一致，差一点内容就会在扫过时晃
    .line-mask,
    .line-mask .line-text-mask {
      transform: translateX(0);
      transition-duration: 0.62s;
    }

    .original, .trans, .roma {
      transform: scale(1.15) translateX(26px);
    }
  }
}

.music-interlude {
  padding-top: 0;
  padding-left: 25px;
  width: 240px;
  height: 0;
  opacity: 0;
  transform: scale(0);
  transition: 0.8s cubic-bezier(1, -0.49, 0.61, 0.36);
  display: flex;
  align-items: center;

  &.music-interlude-in {
    padding-top: 10px;
    height: 60px;
    opacity: 1;
    transform: scale(1);
    transition: 0.8s cubic-bezier(0.3, 0, 0.12, 1);
  }

  @keyframes interlude-in {
    from { opacity: 0; transform: scale(0); height: 0; }
    to { opacity: 1; transform: scale(1); height: 60px; }
  }

  .interlude-left {
    .diamond-wrap {
      position: relative;
      cursor: pointer;
    }

    .diamond {
      width: 28px;
      height: 28px;
      border: 2px solid black;
      position: relative;

      .diamond-inner {
        position: absolute;
        inset: 7.5%;
        background: black;
      }
    }
  }

  .interlude-right {
    margin-left: 15px;
    width: 100%;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    position: relative;

    .triangle {
      width: 0;
      height: 0;
      border-top: 6px solid black;
      border-left: 6px solid transparent;
      position: absolute;
      top: 1px;
      right: 0;
    }

    .remaining {
      font: 8px $font-cn-bold;
      color: black;
      white-space: nowrap;
    }

    .interlude-title {
      padding: 0 4px;
      width: 100%;
      background: black;
      display: flex;
      align-items: center;
      white-space: nowrap;

      .title {
        font: 10px $font-cn-bold;
        color: white;
      }
    }

    .interlude-progress {
      margin-top: 3px;
      width: 100%;
      height: 4px;
      background: black;
    }
  }
}

.lyric-nodata {
  display: flex;
  justify-content: center;
  align-items: center;

  .diag-line {
    width: 0;
    height: 0;
    position: absolute;
    background: linear-gradient(
      to bottom right,
      transparent 0%,
      transparent calc(50% - 0.5px),
      rgba(0, 0, 0, 0.8) 50%,
      transparent calc(50% + 0.5px),
      transparent 100%
    );
    animation: nodata-grow 0.8s 0.5s cubic-bezier(0.32, 0.81, 0.56, 0.98) forwards;

    @keyframes nodata-grow {
      from { width: 0; height: 0; }
      to { width: 38%; height: 38%; }
    }
  }

  .line1 { left: 4%; bottom: 4%; }
  .line2 { top: 4%; right: 4%; }

  .nodata-interlude {
    position: absolute;
    top: calc(50% + 24px);
    opacity: 0;
    animation: nodata-diamond-in 0.4s 1.5s cubic-bezier(0.3, 0, 0.12, 1) forwards;

    @keyframes nodata-diamond-in {
      from { opacity: 0; transform: scale(0.5); }
      to { opacity: 1; transform: scale(1); }
    }

    .diamond {
      width: 28px;
      height: 28px;
      border: 2px solid black;
      position: relative;

      .diamond-inner {
        position: absolute;
        inset: 7.5%;
        background: black;
      }
    }
  }

  .tip {
    font: 16px $font-en-title;
    color: black;
    white-space: nowrap;
    opacity: 0;
    animation: tip-flicker 0.1s 1.3s forwards;

    @keyframes tip-flicker {
      10%, 50%, 90% { opacity: 0; }
      20%, 70%, 100% { opacity: 1; }
    }
  }

  // 加载失败：红字表明出错，可点。hover 时换成"重新加载"告诉用户点了会怎样，中文字形 Bender 没有，换中文字体
  .tip-failed {
    color: #c42b1c;
    cursor: pointer;

    .tip-hover {
      display: none;
      font: 15px $font-cn-bold;
    }

    &:hover {
      .tip-idle { display: none; }
      .tip-hover { display: inline; }
    }
  }
}

$corner-offset: -4px;
$corner-size: 1.853vh;

.corner {
  width: $corner-size;
  height: $corner-size;
  border: 1px solid black;
  position: absolute;
}

.c-tl { top: $corner-offset; left: $corner-offset; }
.c-tr { top: $corner-offset; right: $corner-offset; }
.c-bl { bottom: $corner-offset; left: $corner-offset; }
.c-br {
  bottom: $corner-offset;
  right: $corner-offset;

  .corner-dot {
    width: 0.75vh;
    height: 0.75vh;
    background: black;
    position: absolute;
    top: 50%;
    left: 50%;
    transform: translate(-50%, -50%);
  }
}

// diamond 倍速标签 + 暂停脉冲
.diamond-wrap {
  position: relative;
  cursor: pointer;
}

.diamond-pulse {
  position: absolute;
  inset: 0;
  width: 28px;
  height: 28px;
  border: 2px solid black;
  pointer-events: none;
  animation: diamond-pulse-ring 3s linear infinite;

  &.pulse-finite {
    animation-iteration-count: 1;
  }
}

@keyframes diamond-pulse-ring {
  0%        { opacity: 1; scale: 1; }
  66.67%    { opacity: 0; scale: 1.5; }
  100%      { opacity: 0; scale: 1.5; }
}

.speed-label {
  position: absolute;
  top: 50%;
  left: 50%;
  font: 14px $font-en-title;
  color: white;
  pointer-events: none;
  z-index: 1;
  animation: speed-pop-out 0.5s cubic-bezier(0.16, 1, 0.3, 1) forwards;
}

@keyframes speed-pop-out {
  0% { opacity: 1; transform: translate(-50%, -50%) scale(1); }
  100% { opacity: 0; transform: translate(-50%, -50%) scale(2.5); }
}

.lyric-fade-enter-active { transition: 0.4s cubic-bezier(0.3, 0.79, 0.55, 0.99); }
.lyric-fade-leave-active { transition: 0.2s cubic-bezier(0.3, 0.79, 0.55, 0.99); }
.lyric-fade-enter-from,
.lyric-fade-leave-to { transform: scale(0.85); opacity: 0; }
</style>
