<script setup lang="ts">
// 全局通知：右上角悬浮，右侧靠边滑入/滑出；每条右侧一个按钮：默认为暂停符+圆环倒计时（10s 顺时针缩短，走完消失），点暂停 → 停止倒计时转常驻、按钮变 ×；点 × 关闭；相同通知聚合 xN。
import { useNoticeStore, NOTICE_DURATION_MS } from '@/stores/noticeStore'

const noticeStore = useNoticeStore()

// 圆环参数：SVG stroke-dashoffset 从 0 走到周长 = 顺时针逐渐缩短
const RING_RADIUS = 9
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS

function onButtonClick(id: number, pinned: boolean) {
  if (pinned) {
    noticeStore.dismiss(id)
  } else {
    noticeStore.pin(id)
  }
}

// 离场那条会被切成 position: absolute（让后面的通知立刻上移），此后它的收缩宽度基准从自身内容变成容器宽度，而容器在它脱流瞬间就按剩余通知重算，剩下的更窄或一条不剩时，离场条被挤窄、文字重排，滑出位移也跟着缩水。离场前把像素宽度冻住，脱流后原样滑出（全局 border-box，offsetWidth 即精确值）
function lockLeaveSize(el: Element) {
  const node = el as HTMLElement
  node.style.width = `${node.offsetWidth}px`
}
</script>

<template>
  <!-- Teleport 到 body：主窗口自己是层叠上下文（#app 的 position:fixed 与 .main-window 的启动动画各算一层），里面的 z-index 出不去，写多大都会被任何 Teleport 出来的浮层压住。通知与所有 UI 状态解耦、随时可能出现，必须待在 body 这一层才排得进全局次序 -->
  <Teleport to="body">
    <div class="global-notice-layer">
      <!-- :duration 显式定死：连续消失时最下面那条往往还在 move 上移途中，它身上 move 的 transitionend 会被 Vue 误判成离场结束、节点被当场移除。固定时长后 Vue 不再靠 transitionend 猜，数值与下方 0.4s 过渡保持一致 -->
      <TransitionGroup name="notice-slide" :duration="400" @before-leave="lockLeaveSize">
        <div
          v-for="notice in noticeStore.notices"
          :key="notice.id"
          class="notice-item"
          :class="{ error: notice.type === 'error' }"
        >
          <p class="notice-text">
            {{ notice.text }}
            <span v-if="notice.count > 1" class="notice-count">x{{ notice.count }}</span>
          </p>
          <button
            v-if="notice.action"
            class="notice-action"
            @click="notice.action.handler()"
          >{{ notice.action.label }}</button>
          <button
            class="notice-btn"
            @click="onButtonClick(notice.id, notice.pinned)"
          >
            <!-- 倒计时圆环：timerGen 变化（聚合重置）时重启动画 -->
            <svg
              v-if="!notice.pinned"
              :key="notice.timerGen"
              class="notice-ring"
              viewBox="0 0 24 24"
            >
              <circle
                class="ring-track"
                cx="12" cy="12" :r="RING_RADIUS"
                fill="none"
              ></circle>
              <circle
                class="ring-progress"
                cx="12" cy="12" :r="RING_RADIUS"
                fill="none"
                :stroke-dasharray="RING_CIRCUMFERENCE"
                :style="{ animationDuration: `${NOTICE_DURATION_MS}ms` }"
              ></circle>
              <!-- 暂停符号 -->
              <rect x="9" y="8" width="2" height="8" fill="currentColor"></rect>
              <rect x="13" y="8" width="2" height="8" fill="currentColor"></rect>
            </svg>
            <!-- 常驻态：× 关闭 -->
            <svg v-else class="notice-close" viewBox="0 0 24 24">
              <path
                d="M7 7 L17 17 M17 7 L7 17"
                stroke="currentColor"
                stroke-width="2"
                fill="none"
              ></path>
            </svg>
          </button>
        </div>
      </TransitionGroup>
    </div>
  </Teleport>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

.global-notice-layer {
  position: fixed;
  top: 46px; // 标题栏之下
  right: 0;
  z-index: $z-float-toast;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 8px;
  pointer-events: none; // 层不拦截，单条恢复
}

.notice-item {
  pointer-events: auto;
  display: flex;
  align-items: center;
  gap: 10px;
  max-width: 360px;
  padding: 10px 12px 10px 14px;
  background: black;
  color: white;
  border-left: 3px solid #f5c400; // 方舟黄 accent
  box-shadow: 6px 6px 0 rgba(0, 0, 0, 0.25); // 硬阴影，直角工业风

  &.error {
    border-left-color: #c42b1c;
  }
}

.notice-text {
  margin: 0;
  font: 13px $font-cn-bold;
  line-height: 1.5;
}

.notice-count {
  margin-left: 6px;
  padding: 0 5px;
  background: #f5c400;
  color: black;
  font: 11px $font-en-title;
}

.error .notice-count {
  background: #c42b1c;
  color: white;
}

.notice-action {
  flex-shrink: 0;
  padding: 3px 8px;
  background: transparent;
  border: 1px solid rgba(255, 255, 255, 0.5);
  color: white;
  font: 12px $font-cn-bold;
  cursor: pointer;
  transition: all 0.3s cubic-bezier(0.3, 0, 0.12, 1);

  &:hover {
    background: white;
    color: black;
  }
}

.notice-btn {
  flex-shrink: 0;
  width: 28px;
  height: 28px;
  padding: 0;
  background: transparent;
  border: none;
  color: white;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;

  &:hover {
    color: #f5c400;
  }
}

.notice-ring,
.notice-close {
  width: 24px;
  height: 24px;
}

.ring-track {
  stroke: rgba(255, 255, 255, 0.2);
  stroke-width: 2;
}

.ring-progress {
  stroke: currentColor;
  stroke-width: 2;
  transform: rotate(-90deg); // 12 点方向起步
  transform-origin: center;
  animation-name: notice-ring-countdown;
  animation-timing-function: linear;
  animation-fill-mode: forwards;
}

// dashoffset 0 → 周长：可见弧长顺时针逐渐缩短到无
@keyframes notice-ring-countdown {
  from { stroke-dashoffset: 0; }
  to { stroke-dashoffset: 56.549; } // 2π×9，与脚本 RING_CIRCUMFERENCE 一致
}

// move 必须排在 enter/leave 规则之前：正在 move 中的条目开始离场时两个 class 并存，后声明的规则会整个覆盖 transition，让离场时保住"滑出+淡出"而不是只剩 move 的 transform
.notice-slide-move {
  transition: transform 0.3s cubic-bezier(0.3, 0, 0.12, 1);
}

// 右侧滑入/滑出
.notice-slide-enter-active,
.notice-slide-leave-active {
  transition: transform 0.4s cubic-bezier(0.16, 1, 0.3, 1), opacity 0.4s;
}

.notice-slide-enter-from,
.notice-slide-leave-to {
  transform: translateX(110%);
  opacity: 0;
}

// 正在离开的那条必须脱离文档流，下面的通知才会立刻开始上移；留在流里的话它整整占位到动画播完，move 的 FLIP 对比不出位置变化，剩下的只能在它被移除的那一瞬间硬跳一下。right 显式钉住：absolute 之后不再受容器 align-items: flex-end 约束，而通知宽度不定，不钉会在滑出时先向左歪一下；宽度由 before-leave 钩子冻成像素值，不然 absolute 后按容器重算会被挤窄重排
.notice-slide-leave-active {
  position: absolute;
  right: 0;
}

</style>
