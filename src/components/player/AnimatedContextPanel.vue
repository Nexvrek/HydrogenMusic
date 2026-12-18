<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'

const props = withDefaults(defineProps<{
  open: boolean
  code: string
  title: string
  status?: string
  statusMuted?: boolean
  width?: number
  ariaLabel: string
}>(), {
  status: '',
  statusMuted: false,
  width: 330,
})

defineEmits<{ close: [] }>()

const panelRef = ref<HTMLElement | null>(null)
const headerRef = ref<HTMLElement | null>(null)
// 只做水平贴边收回。垂直方向不挪面板：底边永远钉在触发按钮上方，放不下时限制正文高度、正文自己滚动。垂直也平移的话，窗口矮时面板顶边会被钉在窗口上沿，收起时底边往上缩、黑条头停在原处不落，整个收起看起来是倒着的
const panelOffset = ref({ x: 0 })
const bodyMaxHeight = ref<number | null>(null)
const guideMotion = ref<'opening' | 'closing' | null>(props.open ? 'opening' : null)
let resizeObserver: ResizeObserver | null = null
let positionFrame: number | null = null

watch(() => props.open, (open) => {
  guideMotion.value = open ? 'opening' : 'closing'
  // 水平位置跟着触发按钮走（父级给的 --panel-anchor-x），每次打开位置都可能变，尺寸没变时 ResizeObserver 不会触发，这里补一次贴边收回的计算
  if (open) schedulePanelPosition()
})

function updatePanelPosition() {
  positionFrame = null
  const panel = panelRef.value
  if (!panel) return

  const panelRect = panel.getBoundingClientRect()
  const bodyRect = document.body.getBoundingClientRect()
  const baseLeft = panelRect.left - panelOffset.value.x
  const baseRight = panelRect.right - panelOffset.value.x
  // 留出面板阴影的空间，保证整个可见区域都落在 body 内。
  const inset = 12
  let x = 0

  if (baseLeft < bodyRect.left + inset) x = bodyRect.left + inset - baseLeft
  else if (baseRight > bodyRect.right - inset) x = bodyRect.right - inset - baseRight

  if (x !== panelOffset.value.x) panelOffset.value = { x }

  // 底边是定死的，往上能长多高就是正文的上限；按底边算，与面板当前展开到多高无关
  const headerHeight = headerRef.value?.offsetHeight ?? 0
  const room = Math.floor(panelRect.bottom - (bodyRect.top + inset) - headerHeight)
  const next = room > 0 ? room : 0
  if (next !== bodyMaxHeight.value) bodyMaxHeight.value = next
}

function schedulePanelPosition() {
  if (positionFrame !== null) return
  positionFrame = requestAnimationFrame(updatePanelPosition)
}

function observePanel(panel: HTMLElement | null) {
  resizeObserver?.disconnect()
  resizeObserver = null
  if (!panel) return

  resizeObserver = new ResizeObserver(schedulePanelPosition)
  resizeObserver.observe(panel)
  resizeObserver.observe(document.body)
  const playerFrame = panel.closest('.player-frame')
  if (playerFrame) resizeObserver.observe(playerFrame)
  updatePanelPosition()
}

watch(panelRef, observePanel)

onMounted(() => {
  window.addEventListener('resize', schedulePanelPosition, { passive: true })
})

onBeforeUnmount(() => {
  resizeObserver?.disconnect()
  resizeObserver = null
  window.removeEventListener('resize', schedulePanelPosition)
  if (positionFrame !== null) cancelAnimationFrame(positionFrame)
  positionFrame = null
})
</script>

<template>
  <section
    ref="panelRef"
    class="animated-context-panel context-panel"
    :class="{ open: props.open }"
    :style="{
      width: `${props.width}px`,
      left: `calc(var(--panel-anchor-x, 100%) - ${props.width / 2}px)`,
      transform: `translateX(${panelOffset.x}px)`,
    }"
    :aria-label="props.ariaLabel"
    :aria-hidden="!props.open"
    :inert="!props.open"
  >
    <header ref="headerRef" class="panel-header-stage">
      <div class="panel-header-banner">
        <div class="panel-heading">
          <span class="panel-code">{{ props.code }}</span>
          <strong>
            {{ props.title }}
            <em v-if="props.status" :class="{ muted: props.statusMuted }">{{ props.status }}</em>
          </strong>
        </div>
        <button class="close-button" :aria-label="`关闭${props.title}`" @click="$emit('close')">×</button>
      </div>
      <span class="panel-guide" :class="guideMotion" aria-hidden="true"></span>
    </header>

    <div class="panel-body-reveal">
      <div class="panel-body-surface">
        <div
          class="panel-body-scroll"
          :style="bodyMaxHeight === null ? undefined : { maxHeight: `${bodyMaxHeight}px` }"
        >
          <slot></slot>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

.animated-context-panel {
  --panel-travel: 0%;
  // 垂直高度固定；水平居中在触发按钮正上方（left 由 --panel-anchor-x 算，见模板）
  position: absolute;
  bottom: 36px;
  background: transparent;
  visibility: hidden;
  pointer-events: none;
  z-index: 101;
  transition:
    --panel-travel 0.28s 0.3s cubic-bezier(0.3, 0, 0.12, 1),
    visibility 0s 0.7s;

  &.open {
    --panel-travel: 50%;
    visibility: visible;
    pointer-events: auto;
    z-index: 102;
    transition:
      --panel-travel 0.28s 0.16s cubic-bezier(0.3, 0, 0.12, 1),
      visibility 0s;
  }

}

.panel-header-stage {
  position: relative;
  height: 54px;

  // 横幅本身使用 clip-path 展开，直接挂 box-shadow 会被一并裁掉；后置实体层用真实左右边界跟随同一 travel 变量，让 header 阴影完整保留。
  &::before {
    content: '';
    position: absolute;
    inset: 0 calc(50% - var(--panel-travel));
    background: black;
    box-shadow: 10px 10px 0 rgba(0, 0, 0, 0.08);
    pointer-events: none;
  }
}

.panel-header-banner {
  position: relative;
  z-index: 1;
  height: 54px;
  padding: 9px 10px 9px 14px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  color: white;
  background: black;
  // 横幅以自身中心为基准对称展开，--panel-travel 是 header 与黄条共享的唯一动画进度。
  clip-path: inset(
    0 calc(50% - var(--panel-travel))
    0 calc(50% - var(--panel-travel))
  );
}

.panel-heading {
  min-width: 0;
  display: flex;
  flex-direction: column;

  .panel-code {
    font: 9px $font-en-title;
    letter-spacing: 1.4px;
    opacity: 0.5;
  }

  strong {
    overflow: hidden;
    font: 15px $font-cn-heavy;
    white-space: nowrap;
    text-overflow: ellipsis;

    em {
      margin-left: 7px;
      padding: 1px 4px;
      color: black;
      background: #f0d849;
      font: 9px $font-cn-bold;
      font-style: normal;

      &.muted {
        color: rgba(255, 255, 255, 0.55);
        background: rgba(255, 255, 255, 0.12);
      }
    }
  }
}

.close-button {
  width: 30px;
  height: 30px;
  flex: 0 0 auto;
  color: white;
  border: 1px solid rgba(255, 255, 255, 0.35);
  font-size: 18px;
  transition: all 0.25s cubic-bezier(0.3, 0, 0.12, 1);

  &:hover {
    color: black;
    background: white;
  }
}

// 横幅不足 5px 时黄条保持居中；容得下后贴住其左侧内边缘，最终不越出 panel。
.panel-guide {
  position: absolute;
  top: 0;
  bottom: 0;
  left: min(calc(50% - 2.5px), calc(50% - var(--panel-travel)));
  width: 5px;
  background: #f0d849;
  opacity: 0;
  z-index: 2;

  &.opening {
    animation: panel-guide-flash-open 0.44s linear both;
  }

  &.closing {
    animation: panel-guide-flash-close 0.4s 0.3s linear both;
  }
}

.panel-body-reveal {
  position: relative;
  // 盖住 header 阴影向下延伸的内部部分，只留下与正文连续的外轮廓阴影。
  z-index: 1;
  display: grid;
  grid-template-rows: 0fr;
  transition: grid-template-rows 0.3s cubic-bezier(0.3, 0, 0.12, 1);
}

.panel-body-surface {
  min-height: 0;
  overflow: hidden;
  border: 1px solid rgba(0, 0, 0, 0.16);
  border-top: 0;
  background: rgba(245, 246, 242, 0.97);
  box-shadow: 10px 10px 0 rgba(0, 0, 0, 0.08);
  backdrop-filter: blur(12px);
  opacity: 0;
  transition: opacity 0s 0.3s;
}

// 滚动放在内层：外层 surface 的 overflow: hidden 负责收起动画的裁切，挪到外层会让收起途中冒出滚动条
.panel-body-scroll {
  overflow-y: auto;
}

.animated-context-panel.open {
  .panel-body-reveal {
    grid-template-rows: 1fr;
    transition: grid-template-rows 0.42s 0.44s cubic-bezier(0.16, 1, 0.3, 1);
  }

  .panel-body-surface {
    opacity: 1;
    transition: opacity 0s 0.44s;
  }
}

@property --panel-travel {
  syntax: '<percentage>';
  inherits: true;
  initial-value: 50%;
}

@keyframes panel-guide-flash-open {
  0% { opacity: 0; }
  8% { opacity: 1; }
  16% { opacity: 0; }
  24% { opacity: 1; }
  32% { opacity: 0; }
  36%, 100% { opacity: 1; }
}

@keyframes panel-guide-flash-close {
  0%, 65% { opacity: 1; }
  72% { opacity: 0; }
  80% { opacity: 1; }
  88% { opacity: 0; }
  96% { opacity: 1; }
  100% { opacity: 0; }
}
</style>
