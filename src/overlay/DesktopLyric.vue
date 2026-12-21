<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'
import { emitToWindow, listenWindow } from '@/services/tauriEvents'
import {
  acceptsAuxEnvelope,
  AUX_EVENTS,
  type AuxActionMessage,
  type AuxEnvelope,
  type DesktopLyricProjection,
} from '@/overlay/protocol'
import {
  DESKTOP_LYRIC_FONT_MAX,
  DESKTOP_LYRIC_FONT_MIN,
  DESKTOP_LYRIC_FONT_STEP,
  DESKTOP_LYRIC_OPACITY_MAX,
  DESKTOP_LYRIC_OPACITY_MIN,
  DESKTOP_LYRIC_OPACITY_STEP,
  desktopLyricOpacityLevel,
  desktopLyricPrimaryText,
  desktopLyricAlternatingSlots,
  desktopLyricCycleSeconds,
  desktopLyricClockRunning,
  desktopLyricNextSecondary,
  desktopLyricScrollTiming,
  desktopLyricSecondaryText,
} from '@/overlay/desktopLyricModel'

const appWindow = getCurrentWebviewWindow()
const projection = ref<DesktopLyricProjection | null>(null)
const primaryLine = ref<HTMLDivElement>()
const secondaryLine = ref<HTMLDivElement>()
const alternatingLeftLine = ref<HTMLDivElement>()
const alternatingRightLine = ref<HTMLDivElement>()
let lineAnimations: Animation[] = []
const lastSeqBySource = new Map<string, number>()
let disposed = false
const unlistens: Array<() => void> = []

// 单行时这一行显示哪一轨由设置决定，双行时恒为投影的主文本
const primaryText = computed(() => {
  const state = projection.value
  return state ? desktopLyricPrimaryText(state) : ''
})

const secondaryText = computed(() => {
  const state = projection.value
  return state ? desktopLyricSecondaryText(state) : ''
})

const diamondDuration = computed(() => desktopLyricCycleSeconds(projection.value?.bpm ?? null))

// 投影没到之前按完全不透明画，避免歌词在启动时先淡一下再补上
const opacityLevel = computed(() =>
  desktopLyricOpacityLevel(projection.value?.display.opacityLevel ?? DESKTOP_LYRIC_OPACITY_MAX),
)

// 锁定穿透后 WebView 收不到 mouseleave，CSS :hover 会冻在锁定瞬间；解锁时鼠标若不在窗口上也没有事件来解冻，摘掉门控类边框会凭空浮现。hover 视觉一律由这个 JS 状态驱动，锁定时强制清掉
const hovering = ref(false)
watch(() => projection.value?.display.locked, locked => {
  if (locked) hovering.value = false
})

// 菱形旋转：JS 调度 + CSS transition（主播放器同款），每周期步进 90°、transition 半周期长；暂停只是停掉调度，进行中的半圈 transition 自然转完，不像 animation-play-state 那样转一半冻住
const diamondAngle = ref(0)
let diamondTimer: ReturnType<typeof setInterval> | null = null

const diamondActive = computed(() => {
  const state = projection.value
  return !!state && state.noLyrics && state.playing && !state.buffering
})

function syncDiamondRotation() {
  if (diamondTimer) {
    clearInterval(diamondTimer)
    diamondTimer = null
  }
  if (diamondActive.value) {
    diamondTimer = setInterval(() => { diamondAngle.value += 90 }, diamondDuration.value * 1000)
  }
}

// 周期随 BPM 变化时也要重建 interval
watch([diamondActive, diamondDuration], syncDiamondRotation)
const alternatingSlots = computed(() => {
  const state = projection.value
  return state ? desktopLyricAlternatingSlots(state) : null
})

function cancelLineAnimations() {
  for (const animation of lineAnimations) animation.cancel()
  lineAnimations = []
}

function createLineAnimation(element: HTMLDivElement | undefined, enabled = true): Animation | null {
  if (!enabled) return null
  const state = projection.value
  const wrapper = element?.parentElement
  if (!state || !element || !wrapper) return null
  const overflow = Math.max(0, element.scrollWidth - wrapper.clientWidth)
  const timing = desktopLyricScrollTiming(state.start, state.end, state.position)
  if (overflow <= 0 || timing.durationMs <= 0) return null
  const endTransform = `translateX(-${overflow}px)`
  const animation = element.animate(
    [
      { transform: 'translateX(0)', offset: 0 },
      { transform: 'translateX(0)', offset: timing.headEnd },
      { transform: endTransform, offset: timing.tailStart },
      { transform: endTransform, offset: 1 },
    ],
    { duration: timing.durationMs, easing: 'linear', fill: 'forwards' },
  )
  animation.pause()
  return animation
}

function syncAnimation(animation: Animation | null) {
  const state = projection.value
  if (!animation || !state) return
  animation.currentTime = desktopLyricScrollTiming(state.start, state.end, state.position).currentTimeMs
  if (desktopLyricClockRunning(state)) animation.play()
  else animation.pause()
}

function syncLineAnimations() {
  for (const animation of lineAnimations) syncAnimation(animation)
}

// 重建代次：连续两次 rebuild 的 nextTick 回调都会执行，不比对的话前一个回调创建的动画会被后一个覆盖数组而失去引用，cancel 不到还可能同时写同一元素的 transform
let rebuildGen = 0

function rebuildLineAnimations() {
  cancelLineAnimations()
  const gen = ++rebuildGen
  void nextTick(() => {
    if (gen !== rebuildGen) return
    const slots = alternatingSlots.value
    const animations = slots
      ? [
          createLineAnimation(alternatingLeftLine.value, slots.left.active),
          createLineAnimation(alternatingRightLine.value, slots.right.active),
        ]
      : [
          createLineAnimation(primaryLine.value),
          createLineAnimation(secondaryLine.value),
        ]
    lineAnimations = animations.filter((animation): animation is Animation => animation !== null)
    syncLineAnimations()
  })
}

function applyEnvelope(message: AuxEnvelope<DesktopLyricProjection>) {
  if (!acceptsAuxEnvelope(lastSeqBySource, message)) return
  lastSeqBySource.set(message.source, message.seq)
  projection.value = message.payload
}

async function startDrag() {
  await appWindow.startDragging()
}

// 控制条 action（目标状态语义 + 单调 seq，主窗口按 seq 丢乱序）；时间基线：窗口 reload/HMR 后从 0 起步会被主窗口留存的旧 source 桶全部拒收
let actionSeq = 0

function sendAction(message: AuxActionMessage) {
  actionSeq = Math.max(actionSeq + 1, Date.now() * 1000)
  void emitToWindow('main', AUX_EVENTS.action, {
    source: appWindow.label,
    seq: actionSeq,
    payload: message,
  } satisfies AuxEnvelope<AuxActionMessage>)
}

function adjustFontSize(delta: number) {
  const current = projection.value?.display.fontSize ?? 32
  const next = Math.min(DESKTOP_LYRIC_FONT_MAX, Math.max(DESKTOP_LYRIC_FONT_MIN, current + delta))
  if (next !== current) sendAction({ role: 'desktopLyric', action: 'setFontSize', fontSize: next })
}

function adjustOpacity(delta: number) {
  const current = opacityLevel.value
  const next = desktopLyricOpacityLevel(current + delta)
  if (next !== current) sendAction({ role: 'desktopLyric', action: 'setOpacityLevel', opacityLevel: next })
}

function toggleLineCount() {
  const next = (projection.value?.display.lineCount ?? 2) === 1 ? 2 : 1
  sendAction({ role: 'desktopLyric', action: 'setLineCount', lineCount: next })
}

function cycleSecondary() {
  const state = projection.value
  const current = state?.display.secondary ?? 'next'
  const next = desktopLyricNextSecondary(current, {
    hasTranslation: state?.hasTranslation ?? false,
    hasRomanization: state?.hasRomanization ?? false,
  }, state?.display.lineCount ?? 2)
  if (next !== current) sendAction({ role: 'desktopLyric', action: 'setSecondary', secondary: next })
}

function lockLyric() {
  // 锁定后整窗穿透，控制条自身不可再点；解锁走托盘菜单或主窗口右键面板
  sendAction({ role: 'desktopLyric', action: 'setLocked', locked: true })
}

function closeLyric() {
  sendAction({ role: 'desktopLyric', action: 'setEnabled', enabled: false })
}

const secondaryLabel = computed(() => {
  const mode = projection.value?.display.secondary ?? 'next'
  if (mode === 'translation') return '译'
  if (mode === 'romanization') return '罗'
  // 单行没有"下一句"可言，那一档在单行的名字是"原"
  return mode === 'original' ? '原' : '下'
})

// 宽度调整：窗口左右边缘热区按下交给 OS 原生 resize（startResizeDragging），鼠标拖到哪宽度到哪，没有"控制条随窗口移动导致同一鼠标位置反复算新值"的反馈循环；min/max 在 Rust 侧锁死高度只放宽度、max 宽=工作区宽
// 宽度提交只在边缘拖拽会话内武装：字号联动高度等程序化 resize 不落库，否则一次 A+ 就把"自适应宽度"（desktopLyricWidth=null，按工作区 75%）固化成当前像素值
let widthCommitArmed = false

async function onEdgeResizeDown(direction: 'West' | 'East', e: PointerEvent) {
  e.preventDefault()
  widthCommitArmed = true
  await appWindow.startResizeDragging(direction)
}

// OS 接管拖拽后 JS 收不到 pointerup，靠 onResized 防抖把最终宽度落 settings
let widthCommitTimer: ReturnType<typeof setTimeout> | null = null

function scheduleWidthCommit(width: number) {
  if (widthCommitTimer) clearTimeout(widthCommitTimer)
  widthCommitTimer = setTimeout(() => {
    widthCommitTimer = null
    widthCommitArmed = false
    sendAction({ role: 'desktopLyric', action: 'setWidth', width: Math.round(width) })
  }, 600)
}

watch([
  () => projection.value?.trackKey,
  () => projection.value?.start,
  () => projection.value?.end,
  () => projection.value?.lineIndex,
  () => projection.value?.primary,
  () => projection.value?.nextPrimary,
  () => projection.value?.alternating,
  secondaryText,
  () => projection.value?.display.fontSize,
], rebuildLineAnimations)

watch([
  () => projection.value?.position,
  () => projection.value?.playing,
  () => projection.value?.buffering,
], () => {
  void nextTick(syncLineAnimations)
})

onMounted(async () => {
  // 必须用窗口定向 listen：顶层 listen 是 EventTarget.Any，会把 emitTo 别的辅助窗口的投影也收进来；部分注册失败时撤销已成功的那部分，不留没有 unlisten 句柄的半套监听
  const listenResults = await Promise.allSettled([
    listenWindow<AuxEnvelope<DesktopLyricProjection>>(AUX_EVENTS.bootstrap, event => applyEnvelope(event.payload)),
    listenWindow<AuxEnvelope<DesktopLyricProjection>>(AUX_EVENTS.state, event => applyEnvelope(event.payload)),
    // 隐藏恢复：隐藏期间 WebView 可能暂停过事件投递，收到 shown 主动拉一次完整投影兜底
    listenWindow(AUX_EVENTS.shown, () => {
      void emitToWindow('main', AUX_EVENTS.ready, { role: 'desktopLyric' })
    }),
  ])
  const granted = listenResults
    .filter((r): r is PromiseFulfilledResult<() => void> => r.status === 'fulfilled')
    .map(r => r.value)
  if (disposed || listenResults.some(r => r.status === 'rejected')) {
    for (const fn of granted) fn()
    return
  }
  unlistens.push(...granted)
  void document.fonts.ready.then(rebuildLineAnimations)
  // resize 后滚动 overflow 变了：按新 viewport 重建动画（rebuild 内部自带防抖代次），不重建的话缩窄后滚不到尾、放宽后滚过头。宽度落库只在拖拽会话武装过才提交
  void appWindow.onResized(event => {
    rebuildLineAnimations()
    if (!widthCommitArmed) return
    void appWindow.scaleFactor().then(scale => {
      scheduleWidthCommit(event.payload.width / scale)
    })
  }).then(unlisten => {
    if (disposed) unlisten()
    else unlistens.push(unlisten)
  })
  // ready 事件可能在主窗口投影服务装监听前发出（Rust 先建窗的冷启动竞态）：没收到任何投影就间隔重发，事件当加速器、重试当兜底
  let readyAttempts = 0
  const sendReady = () => {
    if (disposed || projection.value !== null || readyAttempts >= 10) return
    readyAttempts += 1
    void emitToWindow('main', AUX_EVENTS.ready, { role: 'desktopLyric' })
    setTimeout(sendReady, 1000)
  }
  sendReady()
})

onBeforeUnmount(() => {
  disposed = true
  cancelLineAnimations()
  if (widthCommitTimer) clearTimeout(widthCommitTimer)
  if (diamondTimer) clearInterval(diamondTimer)
  for (const unlisten of unlistens) unlisten()
})
</script>

<template>
  <div
    class="desktop-lyric"
    :class="{ hovering }"
    :style="{
      '--lyric-font-size': `${projection?.display.fontSize ?? 32}px`,
      '--lyric-opacity': opacityLevel / 10,
    }"
    @mouseenter="hovering = true"
    @mouseleave="hovering = false"
  >
    <div
      class="drag-surface"
      :class="{ 'alternating-layout': alternatingSlots }"
      @mousedown.left="startDrag"
    >
      <div v-if="projection && !projection.noLyrics && alternatingSlots" class="alternating-stack">
        <div class="alternating-slot left-slot">
          <div
            ref="alternatingLeftLine"
            class="lyric-line alternating-line left-line"
            :class="{ active: alternatingSlots.left.active }"
          >{{ alternatingSlots.left.text }}</div>
        </div>
        <div class="alternating-slot right-slot">
          <div
            ref="alternatingRightLine"
            class="lyric-line alternating-line right-line"
            :class="{ active: alternatingSlots.right.active }"
          >{{ alternatingSlots.right.text }}</div>
        </div>
      </div>

      <div v-else-if="projection && !projection.noLyrics" class="lyric-stack">
        <div class="line-viewport primary-viewport">
          <div ref="primaryLine" class="lyric-line primary-line">{{ primaryText }}</div>
        </div>
        <div v-if="secondaryText" class="line-viewport secondary-viewport">
          <div ref="secondaryLine" class="lyric-line secondary-line">{{ secondaryText }}</div>
        </div>
      </div>

      <div v-else class="no-lyrics" aria-label="暂无歌词">
        <span class="diamond-shadow">
          <span
            class="diamond-frame"
            :style="{
              transform: `rotate(${diamondAngle}deg)`,
              transition: `transform ${diamondDuration / 2}s cubic-bezier(0.3, 0, 0.12, 1)`,
            }"
          ><i></i></span>
        </span>
        <span class="no-lyrics-label">NO LYRIC DATA</span>
      </div>
    </div>

    <!-- 左右边缘 resize 热区：按下交给 OS 原生拖拽调宽 -->
    <div class="edge-resize edge-left" aria-label="拖动左边缘调整宽度" @pointerdown="onEdgeResizeDown('West', $event)" @mousedown.stop></div>
    <div class="edge-resize edge-right" aria-label="拖动右边缘调整宽度" @pointerdown="onEdgeResizeDown('East', $event)" @mousedown.stop></div>

    <div class="controls-bar" @mousedown.stop>
      <span class="controls-code">LYRIC / DESKTOP</span>
      <div class="controls-actions">
        <button aria-label="减小字号" @click="adjustFontSize(-DESKTOP_LYRIC_FONT_STEP)">A-</button>
        <button aria-label="增大字号" @click="adjustFontSize(DESKTOP_LYRIC_FONT_STEP)">A+</button>
        <button
          aria-label="降低歌词不透明度"
          :disabled="opacityLevel <= DESKTOP_LYRIC_OPACITY_MIN"
          @click="adjustOpacity(-DESKTOP_LYRIC_OPACITY_STEP)"
        >◐-</button>
        <button
          aria-label="提高歌词不透明度"
          :disabled="opacityLevel >= DESKTOP_LYRIC_OPACITY_MAX"
          @click="adjustOpacity(DESKTOP_LYRIC_OPACITY_STEP)"
        >◐+</button>
        <button aria-label="切换单行双行" @click="toggleLineCount">{{ projection?.display.lineCount ?? 2 }}L</button>
        <button aria-label="切换次行内容" @click="cycleSecondary">{{ secondaryLabel }}</button>
        <button aria-label="锁定桌面歌词（穿透后从托盘或主窗口解锁）" @click="lockLyric">锁</button>
        <button class="close-button" aria-label="关闭桌面歌词" @click="closeLyric">×</button>
      </div>
    </div>
  </div>
</template>

<style scoped lang="scss">
.desktop-lyric {
  width: 100%;
  height: 100%;
  position: relative;
  overflow: hidden;
  color: white;
  font-family: 'SourceHanSansCN-Bold', 'Microsoft YaHei', sans-serif;
  --lyric-font-size: 32px;
  transition: background 0.2s;

  // hover 显出窗口实际边界：半透明黑底 + 1px 不透明白色内边，调宽度时用户能直接看到歌词框此刻的占比（inset shadow 不占布局）；用 .hovering 不用 :hover，锁定穿透后伪类会冻住，JS 状态才能在锁定时确定性清掉
  &.hovering {
    background: rgba(0, 0, 0, 0.35);
    box-shadow: inset 0 0 0 1px white;
  }
}

.drag-surface {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  // 上侧多留的空间给顶部控制条，下侧贴近窗口底边
  padding: 28px 28px 18px;
  cursor: grab;
  // 不透明度只作用在这一层：hover 的半透明黑底与白边由父层画、控制条和边缘热区是兄弟，三者都不跟着淡。调到最低档时控制条仍然看得清，用户能把它调回来
  opacity: var(--lyric-opacity, 1);
  transition: opacity 0.18s;

  &:active {
    cursor: grabbing;
  }

  &.alternating-layout {
    padding: 28px 8px 18px;
  }
}

.lyric-stack {
  width: 100%;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
}

.alternating-stack {
  width: 100%;
  height: 100%;
  position: relative;
}

.alternating-slot {
  width: 100%;
  position: absolute;
  // 横向滚动要裁边，纵向多留一点给 g/y 下伸部和文字描边。
  overflow: visible;
  clip-path: inset(-8px 0);
}

.left-slot {
  top: 0;
  left: 0;
}

.right-slot {
  right: 0;
  bottom: 0;
}

.alternating-line {
  font-size: var(--lyric-font-size);
  line-height: 1.28;
  transition: color 0.22s;

  &.active {
    color: #f5c400;
  }
}

.left-line {
  min-width: 0;
  text-align: left;
}

.right-line {
  min-width: 0;
  margin-left: auto;
  text-align: right;
}

.line-viewport {
  width: 100%;
  // 居中布局也只裁横向，不能让 viewport 吃掉字体下伸部。
  overflow: visible;
  clip-path: inset(-8px 0);
}

// 基类不带 text-align：交替布局的 left/right 与它同优先级，写在这会按定义顺序把对齐盖掉
.lyric-line {
  width: max-content;
  min-width: 100%;
  white-space: nowrap;
  color: white;
  text-shadow:
    -2px -2px 0 rgba(0, 0, 0, 0.88),
    2px -2px 0 rgba(0, 0, 0, 0.88),
    -2px 2px 0 rgba(0, 0, 0, 0.88),
    2px 2px 0 rgba(0, 0, 0, 0.88),
    0 3px 8px rgba(0, 0, 0, 0.85);
  will-change: transform;
}

.primary-line {
  font-size: var(--lyric-font-size);
  line-height: 1.28;
  text-align: center;
}

.secondary-line {
  font-size: calc(var(--lyric-font-size) * 0.62);
  line-height: 1.25;
  opacity: 0.78;
  text-align: center;
}

.no-lyrics {
  display: flex;
  align-items: center;
  gap: 16px;
  color: white;
  text-shadow: 0 2px 5px rgba(0, 0, 0, 0.9);
}

.diamond-shadow {
  width: 30px;
  height: 30px;
  filter: drop-shadow(0 2px 2px rgba(0, 0, 0, 0.85));
}

.diamond-frame {
  width: 30px;
  height: 30px;
  display: block;
  position: relative;
  // 旋转由 JS 步进 diamondAngle + 行内 transition 驱动（暂停要转完当前半圈，不用 CSS animation）

  &::before,
  &::after,
  i {
    content: '';
    position: absolute;
    inset: 5px;
    border: 2px solid white;
    transform: rotate(45deg);
  }

  &::after {
    inset: 11px;
    border-width: 1px;
  }

  i {
    inset: 14px;
    border: none;
    background: white;
  }
}

.no-lyrics-label {
  font-family: 'Bender-Bold', sans-serif;
  font-size: 15px;
  letter-spacing: 2px;
}

.controls-bar {
  // 挂窗口顶部：字号变化时窗口高度从底边伸缩，顶部位置稳定，连点 A+/A- 时按钮不会从鼠标底下跑掉。进入动画配套改从上往下淡入
  position: absolute;
  left: 50%;
  top: 5px;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 4px 5px 4px 9px;
  background: rgba(8, 8, 8, 0.82);
  border-left: 3px solid #f5c400;
  box-shadow: 6px 6px 0 rgba(0, 0, 0, 0.35);
  opacity: 0;
  transform: translate(-50%, -7px);
  pointer-events: none;
  transition: opacity 0.18s, transform 0.18s cubic-bezier(0.3, 0, 0.12, 1);
}

.desktop-lyric.hovering .controls-bar {
  opacity: 1;
  transform: translate(-50%, 0);
  pointer-events: auto;
}

.controls-code {
  color: rgba(255, 255, 255, 0.48);
  font-family: 'Bender-Bold', sans-serif;
  font-size: 9px;
  letter-spacing: 1px;
  white-space: nowrap;
}

.controls-actions {
  display: flex;
  gap: 2px;

  button {
    min-width: 27px;
    height: 23px;
    padding: 0 5px;
    border: 1px solid rgba(255, 255, 255, 0.3);
    color: rgba(255, 255, 255, 0.82);
    font-size: 10px;
    transition: background 0.18s, color 0.18s, border-color 0.18s;

    &:hover {
      background: white;
      border-color: white;
      color: black;
    }

    // 到头的档位按钮暗掉：不透明度有上下界，按钮点不动时得看得出来
    &:disabled {
      opacity: 0.35;
      cursor: default;

      &:hover {
        background: none;
        border-color: rgba(255, 255, 255, 0.3);
        color: rgba(255, 255, 255, 0.82);
      }
    }
  }

  .close-button:hover {
    background: #c42b1c;
    border-color: #c42b1c;
    color: white;
  }
}

// 左右边缘 resize 热区：hover 出黄色细线提示可拖，配合窗口 hover 边框看清当前占比
.edge-resize {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 8px;
  cursor: ew-resize;
  touch-action: none;
  z-index: 2;

  &::before {
    content: '';
    position: absolute;
    top: 0;
    bottom: 0;
    width: 2px;
    background: transparent;
    transition: background 0.15s;
  }

  // 内层 :hover 叠加 hovering 门控：锁定冻结的边缘 :hover 单独点不亮黄线，真实悬停时鼠标事件恢复流动，冻结态也会被浏览器重算掉
  .desktop-lyric.hovering &:hover::before {
    background: #f5c400;
  }
}

.edge-left {
  left: 0;

  &::before { left: 0; }
}

.edge-right {
  right: 0;

  &::before { right: 0; }
}

</style>
