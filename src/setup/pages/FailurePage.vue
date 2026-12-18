<script setup lang="ts">
// 失败页：错误原文 + 各阶段状态 + 附注。日志路径给出来，用户反馈时能找到
import type { Finished, SetupMode, StageView } from '../protocol'
import StageList from '../parts/StageList.vue'

defineProps<{
  mode: SetupMode
  finished: Finished
  stages: StageView[]
}>()
</script>

<template>
  <div class="failure">
    <p class="error">{{ finished.error ?? '未知错误' }}</p>
    <p v-if="mode !== 'uninstall'" class="hint">可能已写入部分文件，重试会原地覆盖。</p>
    <p v-else class="hint">安装目录里保留了 uninstall.exe，处理完占用后可以再试。</p>
    <StageList :stages="stages" />
    <p class="log">LOG · {{ finished.logPath }}</p>
  </div>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

.failure {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.error {
  margin: 0;
  padding: 8px 12px;
  border-left: 3px solid #ff5a48;
  background: rgba(255, 90, 72, 0.1);
  color: #ff5a48;
  font: 13px/1.6 $font-cn-bold;
  overflow-wrap: anywhere;
  max-height: 96px;
  overflow-y: auto;
}

.hint {
  margin: 0;
  color: rgba(255, 255, 255, 0.6);
  font: 12px/1.6 $font-cn-bold;
}

.log {
  margin: 0;
  color: rgba(255, 255, 255, 0.35);
  font: 10px $font-en-geo;
  letter-spacing: 0.06em;
  overflow-wrap: anywhere;
}
</style>
