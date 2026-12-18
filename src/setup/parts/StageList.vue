<script setup lang="ts">
// 阶段列表：编号 / 名称 / 状态。进行中的行带一条来回跑的不定进度条（transform 循环，合成器动画）
import type { StageView } from '../protocol'

defineProps<{ stages: StageView[] }>()

const STATE_TEXT: Record<StageView['state'], string> = {
  pending: 'STANDBY',
  running: 'RUNNING',
  done: 'DONE',
  failed: 'FAILED',
}
</script>

<template>
  <ol class="stage-list">
    <li v-for="(stage, index) in stages" :key="stage.id" class="stage" :class="stage.state">
      <span class="no">{{ String(index + 1).padStart(2, '0') }}</span>
      <span class="body">
        <span class="row">
          <span class="label">{{ stage.label }}</span>
          <span class="state">{{ STATE_TEXT[stage.state] }}</span>
        </span>
        <span class="bar"><i></i></span>
        <span v-if="stage.detail" class="detail">{{ stage.detail }}</span>
      </span>
    </li>
  </ol>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

.stage-list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.stage {
  display: grid;
  grid-template-columns: 34px 1fr;
  gap: 10px;
  color: rgba(255, 255, 255, 0.38);

  &.running { color: #f5c400; }
  &.done { color: white; }
  &.failed { color: #ff5a48; }
}

.no {
  padding-top: 2px;
  font: 16px $font-en-title;
}

.body {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.row {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
}

.label { font: 14px $font-cn-bold; }

.state {
  font: 9px $font-en-geo;
  letter-spacing: 0.12em;
}

.bar {
  position: relative;
  display: block;
  height: 4px;
  overflow: hidden;
  background: rgba(255, 255, 255, 0.08);

  i {
    position: absolute;
    inset: 0;
    display: block;
    background: currentColor;
    transform: scaleX(0);
    transform-origin: left;
    transition: transform 0.3s cubic-bezier(0.16, 1, 0.3, 1);
  }
}

.done .bar i { transform: scaleX(1); }
.failed .bar i { transform: scaleX(1); }

// 不定进度：一段 30% 宽的亮条从左到右循环，只动 transform
.running .bar i {
  width: 30%;
  transform: none;
  animation: stage-sweep 1.1s cubic-bezier(0.4, 0, 0.6, 1) infinite;
}

@keyframes stage-sweep {
  from { transform: translateX(-100%); }
  to { transform: translateX(340%); }
}

.detail {
  color: #ff5a48;
  font: 11px/1.5 $font-cn-bold;
  overflow-wrap: anywhere;
}
</style>
