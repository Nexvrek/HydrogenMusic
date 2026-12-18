<script setup lang="ts">
// 主程序在跑：让用户自己去退出。壳不杀进程，"强行继续"只是把决定交给 NSIS（它会直接结束进程）
import type { SetupMode } from '../protocol'

defineProps<{
  mode: SetupMode
  exePath: string | null
}>()
</script>

<template>
  <div class="running">
    <p class="lead">HydrogenMusic 正在运行。</p>
    <p class="path">{{ exePath ?? '（路径不可读）' }}</p>
    <p class="text">请先从托盘菜单退出它，让播放进度与设置保存完，再点「重新检测」。</p>
    <p class="warn">
      「强行继续」会由安装程序直接结束该进程：未保存的会话与播放进度、正在后台下载的更新、已下载待安装的更新都会丢失。
    </p>
  </div>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

.running {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.lead {
  margin: 0;
  font: 15px/1.6 $font-cn-bold;
}

.path {
  margin: 0;
  padding: 8px 12px;
  border-left: 3px solid #f5c400;
  background: rgba(0, 0, 0, 0.3);
  color: rgba(255, 255, 255, 0.75);
  font: 12px/1.5 $font-cn-bold;
  overflow-wrap: anywhere;
}

.text {
  margin: 0;
  color: rgba(255, 255, 255, 0.7);
  font: 12px/1.6 $font-cn-bold;
}

.warn {
  margin: 4px 0 0;
  color: #ff5a48;
  font: 12px/1.6 $font-cn-bold;
}
</style>
