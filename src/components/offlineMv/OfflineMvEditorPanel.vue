<script setup lang="ts">
import { ref, computed, watch } from 'vue'
import { usePlayerStore } from '@/stores/playerStore'
import { useOfflineMvStore } from '@/stores/offlineMvStore'
import { useOfflineMvImportStore } from '@/stores/offlineMvImportStore'
import { formatTime } from '@/utils/formatTime'
import AnimatedContextPanel from '@/components/player/AnimatedContextPanel.vue'
import type { OfflineMvTimingSegment } from '@/types/offlineMv'

const player = usePlayerStore()
const offlineMv = useOfflineMvStore()
const importStore = useOfflineMvImportStore()

// pickSource 由 MusicPlayer 接住：来源面板是 body 层的中央面板，不能挂在本右键面板内部，不然点中央面板会触发全局的"点外部关闭右键面板"，把承载它的父面板一起关掉
defineEmits<{ close: []; pickSource: [] }>()
defineProps<{ open: boolean }>()

const currentOfflineMv = computed(() => {
  if (!player.currentTrack) return null
  return offlineMv.getForTrack(player.currentTrack)
})

// 当前歌的导入任务（任务表按 trackKey 存活于 store：切歌/关面板后回来仍可见进度与失败态，多首歌可并发导入互不影响）
const importTask = computed(() =>
  player.currentTrack ? importStore.getTask(player.currentTrack) : null)

const progressText = computed(() => {
  const task = importTask.value
  if (task === null || task.status !== 'running') return ''
  if (task.stage === 'saving') return '正在保存'
  if (task.stage === 'downloading') {
    if (task.percent > 0) return `正在下载 ${task.percent}%`
    // 对方没报总大小就算不出百分比，拿已下字节顶上，不然停在 0% 看着像卡死
    const mb = (task.receivedBytes ?? 0) / 1024 / 1024
    return mb > 0 ? `正在下载 ${mb.toFixed(1)} MB` : '正在下载'
  }
  const label = task.stage === 'hashing' ? '正在校验文件' : '正在扫描视频解码'
  return `${label} ${task.percent}%`
})

// saving 期间整套视频/时间轴编辑都锁住：候选事务正在写盘，这时点"移除"或改轴，提交成功后 commitForTrack 会把新条目装回内存，用户刚做的操作被静默反转
const savingLocked = computed(() => importTask.value?.status === 'running' && importTask.value.stage === 'saving')

const newStart = ref(0)
// 默认结束时间 = 当前音乐总时长
const newEnd = computed(() => Math.floor(player.audio.duration) || 0)
const newEndOverride = ref<number | null>(null)
const newEndValue = computed({
  get: () => newEndOverride.value ?? newEnd.value,
  set: (v: number) => { newEndOverride.value = v },
})
const newVideoTiming = ref(0)

function cancelImport() {
  if (player.currentTrack) importStore.cancelTask(player.currentTrack)
}

function clearImportError() {
  if (player.currentTrack) importStore.clearFailed(player.currentTrack)
}

function addSegment() {
  if (!player.currentTrack || !currentOfflineMv.value) return
  if (newStart.value >= newEndValue.value) return

  const segment: OfflineMvTimingSegment = {
    start: newStart.value,
    end: newEndValue.value,
    videoTiming: newVideoTiming.value,
  }
  offlineMv.addTimingSegment(player.currentTrack, segment)
  // 下一段起始 = 上一段结束，结束恢复为歌曲总时长
  newStart.value = newEndValue.value
  newEndOverride.value = null
  newVideoTiming.value = 0
}

// 切歌时重置表单
watch(() => player.currentTrack?.id, () => {
  newStart.value = 0
  newEndOverride.value = null
  newVideoTiming.value = 0
})

function removeSegment(index: number) {
  if (!player.currentTrack) return
  offlineMv.removeTimingSegment(player.currentTrack, index)
}

function useCurrentProgress() {
  newStart.value = Math.floor(player.audio.progress)
}

function removeOfflineMv() {
  if (!player.currentTrack) return
  offlineMv.removeForTrack(player.currentTrack)
}
</script>

<template>
  <AnimatedContextPanel
    :open="open"
    code="OFFLINE MV / EDITOR"
    title="MV 编辑"
    ariaLabel="MV 编辑"
    :width="320"
    @close="$emit('close')"
  >
    <div class="offline-mv-editor-panel-body">
      <div class="save-error" v-if="offlineMv.saveFailed" role="alert">
        MV 数据保存失败，请检查数据目录
      </div>
      <div class="save-error" v-if="offlineMv.playbackError" role="alert">
        {{ offlineMv.playbackError }}
      </div>

      <!-- 视频选择 -->
      <div class="row video-row">
        <span class="label">视频</span>
        <span class="video-path" v-if="currentOfflineMv">{{ currentOfflineMv.videoPath.split(/[\\/]/).pop() }}</span>
        <span class="video-path empty" v-else>未选择</span>
        <button class="btn" :disabled="importTask?.status === 'running'" @click="$emit('pickSource')">{{ currentOfflineMv ? '更换' : '选择' }}</button>
        <button class="btn danger" v-if="currentOfflineMv" :disabled="savingLocked" @click="removeOfflineMv">移除</button>
      </div>
      <!-- 导入校验进度（两阶段均显示百分比；长任务必须有进度输出）+ 校验期可取消；saving 阶段不可取消（写盘已开始，取消无法回滚），按钮隐藏 -->
      <div class="verify-progress" v-if="importTask?.status === 'running'" role="status">
        <span>{{ progressText }}</span>
        <button class="btn cancel-btn" v-if="importTask.stage !== 'saving'" @click="cancelImport">取消</button>
      </div>
      <!-- 失败态会话内存续存：下次打开面板依旧可见，清除后可重新导入 -->
      <div class="save-error verify-failed" v-if="importTask?.status === 'failed'" role="alert">
        <span>{{ importTask.error }}</span>
        <button class="btn cancel-btn" @click="clearImportError">清除</button>
      </div>

      <template v-if="currentOfflineMv">
        <!-- 时间段列表 -->
        <div class="timing-list">
          <div v-for="(seg, i) in currentOfflineMv.timing" :key="i" class="timing-row">
            <span class="seg-info">
              音乐 {{ formatTime(seg.start) }} 到 {{ formatTime(seg.end) }}
              <span class="seg-video">视频从 {{ formatTime(seg.videoTiming) }}</span>
            </span>
            <button class="remove-btn" :disabled="savingLocked" @click="removeSegment(i)">×</button>
          </div>
          <div v-if="currentOfflineMv.timing.length === 0" class="timing-empty">暂无时间段</div>
        </div>

        <!-- 添加时间段 -->
        <div class="add-form">
          <div class="form-row">
            <span class="form-label">音乐起始</span>
            <div class="input-wrap">
              <input type="number" v-model.number="newStart" min="0" step="0.5" />
              <button class="icon-btn" @click="useCurrentProgress">⏱</button>
            </div>
          </div>
          <div class="form-row">
            <span class="form-label">音乐结束</span>
            <input type="number" v-model.number="newEndValue" min="0" step="0.5" />
          </div>
          <div class="form-row">
            <span class="form-label">视频起始</span>
            <input type="number" v-model.number="newVideoTiming" min="0" step="0.5" />
          </div>
          <button class="btn add-btn" :disabled="savingLocked" @click="addSegment">添加时间段</button>
        </div>
      </template>
    </div>
  </AnimatedContextPanel>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

.offline-mv-editor-panel-body {
  max-height: 346px;
  padding: 10px 14px;
  overflow-y: auto;

  .save-error {
    margin-bottom: 10px;
    padding: 6px 8px;
    border-left: 3px solid #c42b1c;
    color: #c42b1c;
    background: rgba(196, 43, 28, 0.06);
    font: 11px $font-cn-bold;
  }

  // 导入校验进度：黄色引导条风格（进行中，非错误）；右侧取消按钮校验期可见，保存阶段隐藏
  .verify-progress {
    margin-bottom: 10px;
    padding: 6px 8px;
    border-left: 3px solid #f5c400;
    color: rgba(0, 0, 0, 0.72);
    background: rgba(245, 196, 0, 0.08);
    font: 11px $font-cn-bold;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }

  .verify-failed {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }

  .cancel-btn {
    flex-shrink: 0;
  }

  .row {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-bottom: 10px;
  }

  .label {
    font: 12px $font-cn-bold;
    opacity: 0.5;
    flex-shrink: 0;
  }

  .video-path {
    font: 11px $font-cn-bold;
    opacity: 0.6;
    flex: 1;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    &.empty { opacity: 0.25; }
  }

  .btn {
    font: 11px $font-cn-bold;
    padding: 3px 10px;
    background: transparent;
    border: 1px solid rgba(0, 0, 0, 0.25);
    color: black;
    flex-shrink: 0;
    transition: all 0.25s;

    &:hover { background: black; border-color: black; color: white; }
    &.danger,
    &.cancel-btn {
      color: #c42b1c;
      border-color: rgba(196, 43, 28, 0.55);

      &:hover { background: #c42b1c; border-color: #c42b1c; color: white; }
    }
  }

  .timing-list {
    margin-bottom: 10px;

    .timing-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 5px 0;
      border-bottom: 1px solid rgba(0, 0, 0, 0.04);

      .seg-info {
        font: 12px $font-en-title;
        .seg-video { opacity: 0.4; margin-left: 8px; }
      }

      .remove-btn {
        font-size: 14px;
        opacity: 0.6;
        padding: 0 4px;
        color: #c42b1c;
        &:hover { opacity: 1; background: #c42b1c; color: white; }
      }
    }

    .timing-empty {
      font: 12px $font-cn-bold;
      opacity: 0.25;
      padding: 8px 0;
    }
  }

  .seg-info {
    font: 12px $font-cn-bold;
  }

  .add-form {
    .form-row {
      display: flex;
      align-items: center;
      gap: 8px;
      margin-bottom: 6px;

      .form-label {
        font: 12px $font-cn-bold;
        opacity: 0.5;
        width: 56px;
        flex-shrink: 0;
      }

      input {
        width: 72px;
        padding: 3px 6px;
        font: 12px $font-en-title;
        border: 1px solid rgba(0, 0, 0, 0.15);
        background: transparent;
        outline: none;
        &:focus { border-color: black; }
      }

      .input-wrap {
        display: flex;
        gap: 2px;

        .icon-btn {
          padding: 3px 6px;
          font-size: 12px;
          border: 1px solid rgba(0, 0, 0, 0.15);
          background: transparent;
          &:hover { background: rgba(0, 0, 0, 0.05); }
        }
      }
    }

    .add-btn {
      margin-top: 8px;
      width: 100%;
    }
  }
}
</style>
