<script setup lang="ts">
import { ref, onMounted, onBeforeUnmount, nextTick, watch } from 'vue'

defineProps<{
  hideScrollbar?: boolean
  fadeMoreBelow?: boolean
}>()

const containerRef = ref<HTMLElement | null>(null)
const thumbRef = ref<HTMLElement | null>(null)
const trackRef = ref<HTMLElement | null>(null)
const hasMoreAbove = ref(false)
const hasMoreBelow = ref(false)

let hideTimer: ReturnType<typeof setTimeout> | null = null
let dragging = false
let hovering = false
let dragStartY = 0
let dragStartScroll = 0
let currentThumbHeight = 0
let resizeObserver: ResizeObserver | null = null
let mutationObserver: MutationObserver | null = null
const observedChildren = new Set<Element>()
let ticking = false

function updateThumb() {
  const el = containerRef.value
  if (!el) return

  const { scrollHeight, clientHeight, scrollTop } = el
  const content = el.firstElementChild
  if (content) {
    const viewportRect = el.getBoundingClientRect()
    const contentRect = content.getBoundingClientRect()
    // scrollHeight 会把可滚动空白与亚像素取整也算进去，报告已经完整露出时会误判；直接看实际内容边界：只有内容真的越过可视区域，才提示对应方向还有东西
    hasMoreAbove.value = contentRect.top < viewportRect.top - 1
    hasMoreBelow.value = contentRect.bottom > viewportRect.bottom + 1
  } else {
    hasMoreAbove.value = false
    hasMoreBelow.value = false
  }

  const thumb = thumbRef.value
  const track = trackRef.value
  if (!thumb || !track) return
  if (scrollHeight <= clientHeight) {
    currentThumbHeight = 0
    thumb.style.height = '0px'
    thumb.style.transform = 'translateY(0)'
    track.classList.remove('scrolling', 'scrollable')
    return
  }

  const ratio = clientHeight / scrollHeight
  currentThumbHeight = Math.max(ratio * clientHeight, 24)
  const trackRange = clientHeight - currentThumbHeight
  const translateY = (scrollTop / (scrollHeight - clientHeight)) * trackRange

  // transform 走 GPU 合成，不触发 layout
  thumb.style.height = currentThumbHeight + 'px'
  thumb.style.transform = `translateY(${translateY}px)`
  // 尺寸观察只同步几何，不代表用户动过滚动条。这里若顺手加 scrolling，页面挂载、异步内容替换和路由入场都会把中间尺寸的黑条亮出来，等隐藏计时器到期才消失
  track.classList.add('scrollable')
}

function scheduleHide() {
  if (hideTimer) clearTimeout(hideTimer)
  if (dragging || hovering) return
  hideTimer = setTimeout(() => {
    if (!dragging && !hovering && trackRef.value) {
      trackRef.value.classList.remove('scrolling')
    }
  }, 1500)
}

function requestThumbUpdate() {
  if (ticking) return
  ticking = true
  requestAnimationFrame(() => {
    updateThumb()
    ticking = false
  })
}

function onScroll() {
  trackRef.value?.classList.add('scrolling')
  requestThumbUpdate()
  scheduleHide()
}

function observeContentChildren() {
  const el = containerRef.value
  if (!el || !resizeObserver) return
  for (const child of Array.from(el.children)) {
    if (observedChildren.has(child)) continue
    observedChildren.add(child)
    resizeObserver.observe(child)
  }
  for (const child of [...observedChildren]) {
    if (child.parentElement === el) continue
    resizeObserver.unobserve(child)
    observedChildren.delete(child)
  }
}

function onTrackEnter() {
  hovering = true
  if (hideTimer) clearTimeout(hideTimer)
  // 感应区进入也加 scrolling，确保 thumb 显示
  trackRef.value?.classList.add('scrolling')
}

function onTrackLeave() {
  hovering = false
  scheduleHideHover()
}

function scheduleHideHover() {
  if (hideTimer) clearTimeout(hideTimer)
  if (dragging) return
  hideTimer = setTimeout(() => {
    if (!dragging && !hovering && trackRef.value) {
      trackRef.value.classList.remove('scrolling')
    }
  }, 5000)
}

function onThumbMouseDown(e: MouseEvent) {
  e.preventDefault()
  e.stopPropagation()
  dragging = true
  dragStartY = e.clientY
  dragStartScroll = containerRef.value?.scrollTop ?? 0
  thumbRef.value?.classList.add('active')
  document.addEventListener('mousemove', onDragMove)
  document.addEventListener('mouseup', onDragEnd)
}

function onDragMove(e: MouseEvent) {
  const el = containerRef.value
  if (!el) return
  const { scrollHeight, clientHeight } = el
  const trackRange = clientHeight - currentThumbHeight
  const delta = e.clientY - dragStartY
  el.scrollTop = dragStartScroll + (delta / trackRange) * (scrollHeight - clientHeight)
}

function onDragEnd() {
  dragging = false
  thumbRef.value?.classList.remove('active')
  document.removeEventListener('mousemove', onDragMove)
  document.removeEventListener('mouseup', onDragEnd)
  scheduleHide()
}

function onTrackClick(e: MouseEvent) {
  const el = containerRef.value
  if (!el || e.target === thumbRef.value) return
  const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
  const clickRatio = (e.clientY - rect.top) / rect.height
  el.scrollTop = clickRatio * (el.scrollHeight - el.clientHeight)
}

/** 滚动条那一带也得能用滚轮：轨道浮在内容之上，但它是内容的兄弟不是祖先，滚轮事件冒泡上去找不到可滚动的容器，于是鼠标停在滚动条附近滚轮完全没反应。deltaMode 只认像素：WebView2 是 Chromium，恒为 0 */
function onTrackWheel(event: WheelEvent) {
  const el = containerRef.value
  if (!el) return
  event.preventDefault()
  el.scrollTop += event.deltaY
}

onMounted(() => {
  const el = containerRef.value
  if (el) {
    el.addEventListener('scroll', onScroll, { passive: true })
    // 只观察 viewport 自身看不到列表内容变高：外框没变，旧 thumb 会留到下一次偶然回调，画面会短暂出现两段条。同时观察 slot 的直接子节点；列表增删由 ResizeObserver 触发，节点替换由 MutationObserver 重新挂观察，统一进同一帧更新。
    resizeObserver = new ResizeObserver(requestThumbUpdate)
    resizeObserver.observe(el)
    observeContentChildren()
    mutationObserver = new MutationObserver(() => {
      observeContentChildren()
      requestThumbUpdate()
    })
    mutationObserver.observe(el, { childList: true })
    requestThumbUpdate()
  }
  if (trackRef.value) {
    trackRef.value.addEventListener('mouseenter', onTrackEnter)
    trackRef.value.addEventListener('mouseleave', onTrackLeave)
  }
})

onBeforeUnmount(() => {
  containerRef.value?.removeEventListener('scroll', onScroll)
  trackRef.value?.removeEventListener('mouseenter', onTrackEnter)
  trackRef.value?.removeEventListener('mouseleave', onTrackLeave)
  resizeObserver?.disconnect()
  mutationObserver?.disconnect()
  observedChildren.clear()
  if (hideTimer) clearTimeout(hideTimer)
  document.removeEventListener('mousemove', onDragMove)
  document.removeEventListener('mouseup', onDragEnd)
})

watch(() => containerRef.value?.scrollHeight, () => nextTick(requestThumbUpdate))

defineExpose({ el: containerRef })
</script>

<template>
  <div
    class="scroll-area"
    :class="{
      'hide-scrollbar': hideScrollbar,
      'fade-more-above': fadeMoreBelow && hasMoreAbove,
      'fade-more-below': fadeMoreBelow && hasMoreBelow,
    }"
  >
    <div class="scroll-content" ref="containerRef">
      <slot></slot>
    </div>
    <div
      v-if="!hideScrollbar"
      ref="trackRef"
      class="scroll-track"
      @click="onTrackClick"
      @wheel="onTrackWheel"
    >
      <div
        ref="thumbRef"
        class="scroll-thumb"
        @mousedown="onThumbMouseDown"
      ></div>
    </div>
  </div>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

.scroll-area {
  position: relative;
  flex: 1;
  min-height: 0;
  overflow: hidden;
}

// 感应区宽度。内容要让开同样的量，两处必须同源，各写各的就会一边压着一边空着。真源在 variables 里：使用点不止本组件，内容想铺满整个可交互区域时要拿它抵消这段 padding
$track-width: $scroll-track-width;

.scroll-content {
  width: 100%;
  height: 100%;
  overflow-y: auto;
  // 给滚动条让出一条道：感应区浮在内容之上，而且带点击跳转，不让开的话最右侧那一条既被压住又点不动（点击落在感应区上）。统一在这里让，避免每个使用点各自处理，比如只有更新公告面板自己让 26px，别处没让的话，同一个组件就会有两种表现
  padding-right: $track-width;
  scrollbar-width: none;
  &::-webkit-scrollbar { display: none; }
}

.scroll-area.hide-scrollbar .scroll-content {
  padding-right: 0;
}

// 无滚动条形态用内容本身提示对应方向还有东西。蒙版只削内容像素，不盖交互层；只有那一侧确实存在未显示内容才渐隐，滚到边界立即撤掉，内容没溢出时两边都不加
.scroll-area.fade-more-above.fade-more-below .scroll-content {
  mask-image: linear-gradient(to bottom, transparent 0, black 42px, black calc(100% - 42px), transparent 100%);
  -webkit-mask-image: linear-gradient(to bottom, transparent 0, black 42px, black calc(100% - 42px), transparent 100%);
}

.scroll-area.fade-more-above:not(.fade-more-below) .scroll-content {
  mask-image: linear-gradient(to bottom, transparent 0, black 42px, black 100%);
  -webkit-mask-image: linear-gradient(to bottom, transparent 0, black 42px, black 100%);
}

.scroll-area.fade-more-below:not(.fade-more-above) .scroll-content {
  mask-image: linear-gradient(to bottom, black 0, black calc(100% - 42px), transparent 100%);
  -webkit-mask-image: linear-gradient(to bottom, black 0, black calc(100% - 42px), transparent 100%);
}

// 条的两档宽度。槽与条共用，两者必须同宽同速，错开一点就会露出边
$thumb-width: 6px;
$thumb-width-hover: 12px;
// 加粗的速度与横播放器进度条 hover 变粗一致（那边是 height 0.2s）：同样是"鼠标压上去，细线变厚"，两处快慢不一会显得不是一套东西
$thumb-grow: width 0.2s cubic-bezier(0.3, 0, 0.12, 1);

.scroll-track {
  position: absolute;
  top: 0;
  right: 0;
  width: $track-width;
  height: 100%;
  cursor: default;

  // 轨道槽：hover 时浮出一层浅底，贯穿整列高度。有了它才看得出条在整条轨道里的位置。宽度与条同步同速，贴左向右长
  &::before {
    content: '';
    position: absolute;
    top: 0;
    left: 0;
    width: $thumb-width;
    height: 100%;
    background: rgba(0, 0, 0, 0.1);
    opacity: 0;
    transition: opacity 0.3s, $thumb-grow;
  }

  &.scrollable:hover::before {
    width: $thumb-width-hover;
    opacity: 1;
  }

  .scroll-thumb {
    opacity: 0;
    transition: opacity 0.3s, $thumb-grow;
  }

  &:hover .scroll-thumb,
  &.scrolling .scroll-thumb {
    opacity: 1;
  }

  // 鼠标进入这一列就把条加粗，不要求压在条上。条只有 6px 而列有 20px，进了列却还得再对准一次才给反馈，那这条感应区等于白留
  &:hover .scroll-thumb {
    width: $thumb-width-hover;
  }
}

.scroll-thumb {
  position: absolute;
  top: 0;
  // 贴左向右长：右边固定的话变粗时整条会往左挪，位置跟着宽度动；左边钉住之后条的起点不变，加粗只是往右长出来，与槽同一个锚点
  left: 0;
  width: $thumb-width;
  background: black;
  will-change: transform;

  &:hover, &.active {
    width: $thumb-width-hover;
  }
}
</style>
