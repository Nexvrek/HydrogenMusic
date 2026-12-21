<script setup lang="ts">
// 中央面板壳：全屏遮罩 + 黑色三闪 header + 纸面正文展开，视觉语言与本地歌词管理面板同源。受控组件（open 驱动），内部 Teleport 到 body（浮层不受调用处层叠上下文与 overflow 限制），遮罩自带点击关闭。正文由默认 slot 提供，落在可滚动的纸面区内
import { computed } from 'vue'

const props = defineProps<{
  open: boolean
  /** header 左侧索引块，空格分隔的两段各占一行，如 "PLG 01" */
  code: string
  /** 标题上方的英文小字 */
  subtitle: string
  title: string
  /** 标题下的一行小字，可选 */
  tagline?: string
}>()

const emit = defineEmits<{ close: [] }>()

const codeLines = computed(() => props.code.split(' '))
</script>

<template>
  <Teleport to="body">
    <Transition name="center-panel" :duration="460">
      <div class="center-panel-mask" v-if="open" @pointerdown.self="emit('close')">
        <section class="center-panel">
          <header class="shell-header">
            <div class="header-index">
              <template v-for="(line, i) in codeLines" :key="i">{{ line }}<br v-if="i < codeLines.length - 1" /></template>
            </div>
            <div class="header-copy">
              <span>{{ subtitle }}</span>
              <h2>{{ title }}</h2>
              <p v-if="tagline">{{ tagline }}</p>
            </div>
            <button class="shell-close" aria-label="关闭面板" @click="emit('close')">×</button>
          </header>

          <div class="shell-body-reveal">
            <div class="shell-body-surface">
              <slot />
            </div>
          </div>
        </section>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

.center-panel-mask {
  position: fixed;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 32px;
  background: rgba(8, 10, 10, 0.54);
  backdrop-filter: blur(5px);
  z-index: $z-float-panel;
}

.center-panel {
  position: relative;
  width: min(780px, 100%);
  max-height: calc(100vh - 64px);
  color: black;
}

.shell-header {
  position: relative;
  min-height: 102px;
  padding: 18px 22px;
  display: grid;
  grid-template-columns: 54px 1fr 36px;
  gap: 16px;
  align-items: center;
  color: white;
  background: rgba(0, 0, 0, 0.94);
  border-bottom: 6px solid #eedb4d;
  box-shadow: 18px 18px 0 rgba(0, 0, 0, 0.32);
  backdrop-filter: blur(12px);
  z-index: 0;
}

.shell-body-reveal {
  position: relative;
  display: grid;
  grid-template-rows: 1fr;
  z-index: 1;
}

.shell-body-surface {
  min-height: 0;
  max-height: calc(100vh - 166px);
  padding: 0 24px 18px;
  overflow: auto;
  background:
    linear-gradient(90deg, transparent 23px, rgba(0, 0, 0, 0.06) 24px, transparent 25px),
    #eceee9;
  border: 1px solid rgba(255, 255, 255, 0.7);
  border-top: 0;
  box-shadow: 18px 18px 0 rgba(0, 0, 0, 0.32);
}

.center-panel-enter-active.center-panel-mask {
  animation: center-mask-open 0.28s linear both;
}

.center-panel-enter-active .shell-header {
  animation: center-header-open 0.28s linear both;
}

.center-panel-enter-active .shell-body-reveal {
  animation: center-body-open 0.18s 0.28s cubic-bezier(0.16, 1, 0.3, 1) both;
}

.center-panel-enter-active .shell-body-surface {
  animation: center-body-show 0s 0.28s both;
}

.center-panel-leave-active.center-panel-mask {
  // 退场完成前继续占住整个交互面，防止点击穿透到背景
  pointer-events: auto;
  animation: center-mask-close 0.28s 0.18s linear both;
}

// 离场期间挡住点击穿透，排在 header（z-index 0）与正文（z-index 1）之上。2 是组件内部层序（A 域）的裸小数值，伪元素在 .center-panel-mask 的层叠上下文内只和遮罩里的兄弟比较，与 $z-float-* 不在同一个域
.center-panel-leave-active.center-panel-mask::after {
  content: '';
  position: fixed;
  inset: 0;
  z-index: 2;
  cursor: default;
}

.center-panel-leave-active .shell-body-reveal {
  animation: center-body-close 0.18s cubic-bezier(0.3, 0, 0.12, 1) both;
}

.center-panel-leave-active .shell-body-surface {
  animation: center-body-hide 0s 0.18s both;
}

.center-panel-leave-active .shell-header {
  animation: center-header-close 0.28s 0.18s linear both;
}

// 第三次闪烁才启用遮罩模糊；退场逆序时最先撤掉模糊
@keyframes center-mask-open {
  0%, 65% { backdrop-filter: none; }
  66%, 100% { backdrop-filter: blur(5px); }
}

@keyframes center-mask-close {
  0%, 34% { backdrop-filter: blur(5px); }
  35%, 100% { backdrop-filter: none; }
}

@keyframes center-header-open {
  // 第一次：纯实体
  0%, 8% { opacity: 0; background: black; box-shadow: none; backdrop-filter: none; }
  9%, 21% { opacity: 1; background: black; box-shadow: none; backdrop-filter: none; }
  22%, 33% { opacity: 0; background: black; box-shadow: none; backdrop-filter: none; }
  // 第二次：实体加阴影
  34%, 50% { opacity: 1; background: black; box-shadow: 12px 12px 0 rgba(0, 0, 0, 0.28); backdrop-filter: none; }
  51%, 65% { opacity: 0; background: black; box-shadow: 12px 12px 0 rgba(0, 0, 0, 0.28); backdrop-filter: none; }
  // 第三次：实体、阴影和模糊全部稳定显示
  66%, 100% { opacity: 1; background: rgba(0, 0, 0, 0.94); box-shadow: 18px 18px 0 rgba(0, 0, 0, 0.32); backdrop-filter: blur(12px); }
}

@keyframes center-header-close {
  // 第三次逆向：先从完整材质闪出
  0%, 14% { opacity: 1; background: rgba(0, 0, 0, 0.94); box-shadow: 18px 18px 0 rgba(0, 0, 0, 0.32); backdrop-filter: blur(12px); }
  15%, 29% { opacity: 0; background: rgba(0, 0, 0, 0.94); box-shadow: 18px 18px 0 rgba(0, 0, 0, 0.32); backdrop-filter: blur(12px); }
  // 第二次逆向：只保留阴影
  30%, 46% { opacity: 1; background: black; box-shadow: 12px 12px 0 rgba(0, 0, 0, 0.28); backdrop-filter: none; }
  47%, 61% { opacity: 0; background: black; box-shadow: 12px 12px 0 rgba(0, 0, 0, 0.28); backdrop-filter: none; }
  // 第一次逆向：纯实体后消失
  62%, 82% { opacity: 1; background: black; box-shadow: none; backdrop-filter: none; }
  83%, 100% { opacity: 0; background: black; box-shadow: none; backdrop-filter: none; }
}

@keyframes center-body-open {
  from { grid-template-rows: 0fr; }
  to { grid-template-rows: 1fr; }
}

@keyframes center-body-show {
  from { opacity: 0; pointer-events: none; }
  to { opacity: 1; pointer-events: auto; }
}

@keyframes center-body-close {
  from { grid-template-rows: 1fr; }
  to { grid-template-rows: 0fr; }
}

@keyframes center-body-hide {
  from { opacity: 1; }
  to { opacity: 0; }
}

.header-index {
  height: 54px;
  padding: 7px 0 0 9px;
  border-left: 4px solid #eedb4d;
  font: 14px/17px $font-en-title;
  letter-spacing: 1px;
}

.header-copy {
  min-width: 0;

  > span {
    font: 9px $font-en-title;
    letter-spacing: 2px;
    opacity: 0.46;
  }

  h2 {
    margin: 2px 0 0;
    font: 22px $font-cn-heavy;
  }

  p {
    margin: 2px 0 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    font: 10px $font-cn-bold;
    opacity: 0.5;
  }
}

.shell-close {
  width: 36px;
  height: 36px;
  color: white;
  border: 1px solid rgba(255, 255, 255, 0.45);
  font-size: 22px;
  transition: all 0.25s cubic-bezier(0.3, 0, 0.12, 1);

  &:hover {
    color: black;
    background: white;
  }
}

@media (max-width: 760px), (max-height: 620px) {
  .center-panel-mask {
    padding: 16px;
  }

  .center-panel {
    max-height: calc(100vh - 32px);
  }

  .shell-body-surface {
    max-height: calc(100vh - 134px);
    padding-right: 16px;
    padding-left: 16px;
  }
}
</style>
