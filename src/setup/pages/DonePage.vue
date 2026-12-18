<script setup lang="ts">
// 完成页：安装 / 更新 / 卸载共用，文案与附注按模式切
import type { Bootstrap, Finished } from '../protocol'

const props = defineProps<{
  boot: Bootstrap
  finished: Finished
  /** 卸载模式：没勾选、保留下来的类别 */
  kept: string[]
}>()

function lead(): string {
  switch (props.boot.mode) {
    case 'install':
      return `HydrogenMusic v${props.boot.version} 已安装完成。`
    case 'update':
      return `HydrogenMusic 已更新到 v${props.boot.version}。`
    case 'uninstall':
      return 'HydrogenMusic 已卸载。'
  }
}
</script>

<template>
  <div class="done">
    <p class="lead">{{ lead() }}</p>
    <p v-if="boot.mode !== 'uninstall' && boot.elevated" class="text">
      安装管理器以管理员身份运行，这里不代为启动，请从开始菜单打开 HydrogenMusic。
    </p>
    <template v-if="boot.mode === 'uninstall' && kept.length">
      <p class="text">保留了这些数据，重新安装后仍可使用：</p>
      <ul class="kept">
        <li v-for="item in kept" :key="item">{{ item }}</li>
      </ul>
    </template>
    <ul v-if="finished.notes.length" class="notes">
      <li v-for="note in finished.notes" :key="note">{{ note }}</li>
    </ul>
  </div>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

.done {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.lead {
  margin: 0;
  font: 16px/1.6 $font-cn-bold;
}

.text {
  margin: 0;
  color: rgba(255, 255, 255, 0.7);
  font: 12px/1.6 $font-cn-bold;
}

.kept {
  margin: 0;
  padding-left: 18px;
  color: rgba(255, 255, 255, 0.7);
  font: 12px/1.7 $font-cn-bold;
}

.notes {
  margin: 4px 0 0;
  padding: 8px 12px;
  list-style: none;
  border-left: 3px solid #f5c400;
  background: rgba(245, 196, 0, 0.08);
  color: #f5c400;
  font: 12px/1.6 $font-cn-bold;
  overflow-wrap: anywhere;
}
</style>
