<script setup lang="ts">
// 下载管理展示层：任务调度与文件删除都由 downloadStore 负责
import { computed } from 'vue'
import ScrollArea from '@/components/shared/ScrollArea.vue'
import { useDownloadStore } from '@/stores/downloadStore'
import type { DownloadTask } from '@/types/download'

const props = defineProps<{
  subTab: 0 | 1
}>()

const downloads = useDownloadStore()
const visibleTasks = computed(() => props.subTab === 0 ? downloads.activeTasks : downloads.completedTasks)

const statusLabels: Record<DownloadTask['status'], string> = {
  queued: '等待中',
  resolving: '获取链接',
  running: '下载中',
  paused: '已暂停',
  canceling: '取消中',
  completed: '已完成',
  failed: '下载失败',
  canceled: '已取消',
  interrupted: '下载中断',
  missing: '文件缺失',
}

function formatBytes(bytes: number | null): string {
  if (!bytes || bytes <= 0) return '--'
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
}

function progressLabel(task: DownloadTask): string {
  if (task.status === 'running' || task.status === 'paused') return `${Math.trunc(task.progress)}%`
  return statusLabels[task.status]
}
</script>

<template>
  <ScrollArea class="playlist-scroll download-list">
    <div class="download-control" v-if="subTab === 0 && downloads.activeTasks.length > 0">
      <button :class="{ selected: !downloads.queuePaused }" @click="downloads.startQueue">开始</button>
      <button :class="{ selected: downloads.queuePaused }" @click="downloads.pauseQueue">暂停</button>
      <button class="download-clear" @click="downloads.clearActiveTasks">清空</button>
      <div class="control-tracker" :class="downloads.queuePaused ? 'at-pause' : 'at-start'"></div>
    </div>

    <div class="download-save-error" v-if="downloads.saveFailed">下载记录保存失败，请检查数据目录</div>

    <div class="download-items" v-if="visibleTasks.length > 0">
      <div
        class="download-item"
        :class="{ missing: task.status === 'missing' }"
        v-for="(task, index) in visibleTasks"
        :key="task.taskId"
        @contextmenu.prevent="subTab === 0 ? downloads.cancelTask(task.taskId) : undefined"
      >
        <span class="download-index">{{ String(index + 1).padStart(2, '0') }}</span>
        <div class="download-main">
          <div class="download-heading">
            <span class="download-name">{{ task.title }}</span>
            <span class="download-state">{{ subTab === 0 ? progressLabel(task) : formatBytes(task.totalBytes) }}</span>
          </div>
          <span class="download-artist">{{ task.artist }}</span>
          <div class="download-progress" v-if="subTab === 0">
            <div class="download-progress-fill" :style="{ width: `${task.progress}%` }"></div>
          </div>
          <span class="download-error" v-if="task.error">{{ task.error }}</span>
        </div>
        <button
          class="download-remove"
          v-if="subTab === 1"
          @click="downloads.deleteCompletedTask(task.taskId)"
        >删除</button>
      </div>
    </div>

    <div class="download-none" v-else>NONE</div>
  </ScrollArea>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

.download-list {
  height: 100%;
  position: relative;
}

.download-control {
  height: 26px;
  margin: 0 5px 10px;
  display: flex;
  align-items: center;
  position: relative;

  button {
    width: 42px;
    height: 24px;
    position: relative;
    z-index: 1;
    font: 12px $font-cn-bold;
    color: rgba(0, 0, 0, 0.45);
    transition: color 0.2s;
    cursor: pointer;
    &.selected { color: white; }
  }

  .download-clear {
    width: 44px;
    margin-left: auto;
    color: #c42b1c;
    border: 1px solid rgba(196, 43, 28, 0.55);
    transition: all 0.3s cubic-bezier(0.3, 0, 0.12, 1);
    &:hover { color: white; border-color: #c42b1c; background: #c42b1c; }
  }

  .control-tracker {
    width: 42px;
    height: 24px;
    position: absolute;
    top: 1px;
    left: 0;
    background: black;
    transition: left 0.25s cubic-bezier(0.3, 0, 0.12, 1);
    &.at-pause { left: 42px; }
  }
}

.download-save-error {
  margin: 0 5px 8px;
  padding: 5px 7px;
  color: #c42b1c;
  border-left: 2px solid #c42b1c;
  background: rgba(196, 43, 28, 0.06);
  font: 10px $font-cn-bold;
}

.download-items { padding: 0 5px 10px; }

.download-item {
  min-height: 58px;
  padding: 8px 4px;
  display: flex;
  align-items: flex-start;
  gap: 8px;
  transition: background 0.2s;
  &:hover { background: rgba(0, 0, 0, 0.045); }
  &.missing { opacity: 0.5; }
}

.download-index {
  width: 22px;
  flex-shrink: 0;
  padding-top: 1px;
  font: 13px $font-en-title;
  color: rgba(0, 0, 0, 0.36);
}

.download-main {
  flex: 1;
  min-width: 0;
}

.download-heading {
  display: flex;
  align-items: center;
  gap: 6px;
}

.download-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  font: 13px $font-cn-bold;
}

.download-state {
  flex-shrink: 0;
  font: 10px $font-en-title;
  color: rgba(0, 0, 0, 0.45);
}

.download-artist,
.download-error {
  display: block;
  margin-top: 2px;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  font: 10px $font-cn-bold;
  color: rgba(0, 0, 0, 0.35);
}

.download-error { color: #c42b1c; }

.download-progress {
  height: 5px;
  margin-top: 6px;
  background: rgba(0, 0, 0, 0.1);
  overflow: hidden;
}

.download-progress-fill {
  height: 100%;
  background: black;
  transition: width 0.2s linear;
}

.download-remove {
  width: 38px;
  height: 26px;
  flex-shrink: 0;
  margin-top: 3px;
  border: 1px solid rgba(196, 43, 28, 0.55);
  color: #c42b1c;
  font: 11px $font-cn-bold;
  transition: all 0.3s cubic-bezier(0.3, 0, 0.12, 1);
  &:hover { color: white; background: #c42b1c; border-color: #c42b1c; }
}

.download-none {
  width: 100%;
  position: absolute;
  top: 45%;
  text-align: center;
  font: 16px $font-en-title;
}
</style>
