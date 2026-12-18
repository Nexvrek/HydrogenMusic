<script setup lang="ts">
import { ref } from 'vue'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { useNoticeStore } from '@/stores/noticeStore'
import { usePlayerStore } from '@/stores/playerStore'
import { useUiStore } from '@/stores/uiStore'
import { setPlayerWindowMode } from '@/services/playerWindowMode'
import { errorFileLog } from '@/utils/debug'

const appWindow = getCurrentWindow()
const notice = useNoticeStore()
const player = usePlayerStore()
const ui = useUiStore()
const switching = ref(false)
const switchFailed = ref(false)

async function switchToMini() {
  if (switching.value) return
  switching.value = true
  try {
    await setPlayerWindowMode('mini')
  } catch (error) {
    switchFailed.value = true
    window.setTimeout(() => { switchFailed.value = false }, 500)
    notice.push('悬浮播放器切换失败，请重试', { type: 'error' })
    void errorFileLog('player-window', 'titlebar-switch-failed', { reason: String(error) })
  } finally {
    switching.value = false
  }
}

function minimize() {
  appWindow.minimize()
}

function toggleMaximize() {
  appWindow.toggleMaximize()
}

function close() {
  appWindow.close()
}
</script>

<template>
  <!-- 全屏时整组隐藏：全屏下最小化/最大化语义混乱，关闭走快捷键或退出全屏后再点 -->
  <div v-if="!ui.isFullscreen" class="window-controls" :class="{ 'with-backdrop': !player.widgetState }">
    <div class="control-btn window-mode" :class="{ shake: switchFailed }" :aria-disabled="switching" @click="switchToMini">
      <!-- 大小双窗口配切换箭头：表达窗口形态迁移，不把它画成最小化的第二份。 -->
      <svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
        <rect x="3" y="4" width="13" height="10" fill="none" stroke="currentColor" stroke-width="1.6"/>
        <rect x="9" y="15" width="12" height="5" fill="none" stroke="currentColor" stroke-width="1.6"/>
        <path d="M17 8h4m0 0-2-2m2 2-2 2M7 17H3m0 0 2-2m-2 2 2 2" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="square" stroke-linejoin="miter"/>
      </svg>
    </div>
    <div class="control-btn" @click="minimize">
      <svg viewBox="0 0 1024 1024" xmlns="http://www.w3.org/2000/svg">
        <path d="M65.24 456.15h893.52v111.7H65.24z" />
      </svg>
    </div>
    <div class="control-btn" @click="toggleMaximize">
      <svg viewBox="0 0 1024 1024" xmlns="http://www.w3.org/2000/svg">
        <path d="M128.58 895.42V128.58h766.85v766.84H128.58zm671-671H224.43v575.13h575.13V224.43z" />
      </svg>
    </div>
    <div class="control-btn close" @click="close">
      <svg viewBox="0 0 1024 1024" xmlns="http://www.w3.org/2000/svg">
        <path d="M956.17 875.41l-80.76 80.76L512 592.76 148.59 956.17l-80.76-80.76L431.24 512 67.83 148.59l80.76-80.76L512 431.24 875.41 67.83l80.76 80.76L592.76 512z" />
      </svg>
    </div>
  </div>
</template>

<style scoped lang="scss">
.window-controls {
  display: flex;
  align-items: center;
  gap: 4px;
  -webkit-app-region: no-drag;
  padding: 0;
  border-radius: 0;
  transition: background 0.3s;

  &.with-backdrop {
    background: rgba(255, 255, 255, 0.35);
  }

  .control-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 10px;
    opacity: 0.4;
    transition: 0.2s;
    cursor: pointer;

    &:hover {
      opacity: 1;
      background: black;
      svg { fill: white; }
    }

    &.close:hover {
      background: #c42b1c;
      svg { fill: black; }
    }

    &.window-mode svg { fill: none; }
    &.window-mode:hover svg { color: white; stroke: white; }

    &.shake {
      color: #c42b1c;
      animation: control-shake 0.5s;
    }

    svg {
      width: 16px;
      height: 16px;
      fill: currentColor;
    }
  }
}

@keyframes control-shake {
  0%, 100% { transform: translateX(0); }
  20%, 60% { transform: translateX(-2px); }
  40%, 80% { transform: translateX(2px); }
}
</style>
