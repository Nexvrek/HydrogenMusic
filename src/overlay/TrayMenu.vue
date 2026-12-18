<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import { emitTo } from '@tauri-apps/api/event'
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'
import {
  acceptsAuxEnvelope,
  AUX_EVENTS,
  type AuxActionMessage,
  type AuxEnvelope,
  type PlayerWindowModeSnapshot,
  type TrayMenuProjection,
} from '@/overlay/protocol'

const appWindow = getCurrentWebviewWindow()
const projection = ref<TrayMenuProjection | null>(null)
const playerWindow = ref<PlayerWindowModeSnapshot | null>(null)
const pendingAction = ref<'mode' | 'top' | null>(null)
const failedAction = ref<'mode' | 'top' | null>(null)
let lastPlayerWindowRevision = -1

// 菜单窗 realm 没有 settingsStore，前端日志开关没人初始化；直接 invoke 由 Rust 侧开关裁决落不落盘
function trayLog(event: string, fields: Record<string, string | number | boolean | null | undefined> = {}) {
  const details = Object.entries(fields).map(([key, value]) => `${key}=${String(value)}`).join(' ')
  void invoke('frontend_debug_log', { message: `[tray-menu] ${event}${details ? ` ${details}` : ''}` })
}
// hide 不销毁组件，重新弹出靠 aux:shown 换 key 重放入场动画
const showCount = ref(0)
const lastSeqBySource = new Map<string, number>()
let disposed = false
const unlistens: Array<() => void> = []

function applyPlayerWindowSnapshot(snapshot: PlayerWindowModeSnapshot) {
  if (snapshot.revision <= lastPlayerWindowRevision) return
  lastPlayerWindowRevision = snapshot.revision
  playerWindow.value = snapshot
}

function applyEnvelope(message: AuxEnvelope<TrayMenuProjection>) {
  if (!acceptsAuxEnvelope(lastSeqBySource, message)) {
    trayLog('projection-rejected', { source: message.source, seq: message.seq })
    return
  }
  lastSeqBySource.set(message.source, message.seq)
  projection.value = message.payload
  trayLog('projection-applied', {
    seq: message.seq,
    playing: message.payload.playing,
    canPlay: message.payload.canPlay,
    lyricEnabled: message.payload.lyricEnabled,
    lyricLocked: message.payload.lyricLocked,
  })
}

// 业务域动作（播放器在主窗口 realm）：aux:action 事件，seq 防重复投递；时间基线：窗口 reload/HMR 后从 0 起步会被主窗口留存的旧 source 桶全部拒收
let actionSeq = 0

function sendAction(message: AuxActionMessage) {
  actionSeq = Math.max(actionSeq + 1, Date.now() * 1000)
  void emitTo('main', AUX_EVENTS.action, {
    source: appWindow.label,
    seq: actionSeq,
    payload: message,
  } satisfies AuxEnvelope<AuxActionMessage>)
}

function togglePlay() {
  const state = projection.value
  if (!state?.canPlay) return
  trayLog('click-toggle-play', { current: state.playing })
  sendAction({ role: 'trayMenu', action: 'setPlaying', playing: !state.playing })
}

function playPrev() {
  if (!projection.value?.canPlay) return
  sendAction({ role: 'trayMenu', action: 'playPrev' })
}

function playNext() {
  if (!projection.value?.canPlay) return
  sendAction({ role: 'trayMenu', action: 'playNext' })
}

// Rust 域动作（不依赖主窗口 WebView 活性）：tray_menu_action 收口 command；一次性按钮（显示主窗口/锁定/退出）的关菜单由 Rust 分支顺带 hide，词是可重复按钮不关
function rustAction(action: string, value?: boolean) {
  invoke('tray_menu_action', { action, value: value ?? null }).catch((error: unknown) => {
    void invoke('frontend_error_log', { message: `[tray-menu] action-failed action=${action} error=${String(error)}` })
  })
}

async function runOneShot(kind: 'mode' | 'top', action: string, value: boolean) {
  if (pendingAction.value) return
  pendingAction.value = kind
  failedAction.value = null
  try {
    await invoke('tray_menu_action', { action, value })
  } catch (error) {
    failedAction.value = kind
    setTimeout(() => { if (failedAction.value === kind) failedAction.value = null }, 500)
    void invoke('frontend_error_log', { message: `[tray-menu] action-failed action=${action} error=${String(error)}` })
  } finally {
    pendingAction.value = null
  }
}

function togglePlayerWindowMode() {
  const mode = playerWindow.value?.mode ?? 'main'
  void runOneShot('mode', 'set-player-window-mode', mode !== 'mini')
}

function togglePlayerAlwaysOnTop() {
  const current = projection.value?.playerAlwaysOnTop ?? playerWindow.value?.playerAlwaysOnTop ?? false
  void runOneShot('top', 'set-player-always-on-top', !current)
}

function toggleLyric() {
  const state = projection.value
  if (!state) {
    trayLog('click-lyric-no-projection')
    return
  }
  trayLog('click-lyric', { current: state.lyricEnabled })
  rustAction('set-lyric-enabled', !state.lyricEnabled)
}

function toggleLock() {
  const state = projection.value
  if (!state?.lyricEnabled) return
  rustAction('set-lyric-locked', !state.lyricLocked)
}

function onKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape') rustAction('hide')
}

onMounted(async () => {
  window.addEventListener('keydown', onKeydown)
  // 必须用窗口定向 listen：顶层 listen 是 EventTarget.Any，会收到 emitTo 发给别的窗口的事件，歌词投影（无 canPlay 字段）会把这里的投影覆盖成 undefined 导致全按钮禁用；部分注册失败时撤销已成功的那部分，不留没有 unlisten 句柄的半套监听
  const listenResults = await Promise.allSettled([
    appWindow.listen<AuxEnvelope<TrayMenuProjection>>(AUX_EVENTS.bootstrap, event => applyEnvelope(event.payload)),
    appWindow.listen<AuxEnvelope<TrayMenuProjection>>(AUX_EVENTS.state, event => applyEnvelope(event.payload)),
    appWindow.listen<PlayerWindowModeSnapshot>('player-window-mode-state', event => applyPlayerWindowSnapshot(event.payload)),
    appWindow.listen(AUX_EVENTS.shown, () => {
      showCount.value += 1
      // 首次建窗时 Rust 的定向事件可能早于 WebView listener 就绪，shown 后主动拉真源，事件只负责加速。
      void invoke<PlayerWindowModeSnapshot>('get_player_window_mode').then(applyPlayerWindowSnapshot)
    }),
  ])
  const granted = listenResults
    .filter((r): r is PromiseFulfilledResult<() => void> => r.status === 'fulfilled')
    .map(r => r.value)
  if (disposed || listenResults.some(r => r.status === 'rejected')) {
    for (const fn of granted) fn()
    if (listenResults.some(r => r.status === 'rejected')) trayLog('listener-install-failed')
    return
  }
  unlistens.push(...granted)
  void invoke<PlayerWindowModeSnapshot>('get_player_window_mode').then(applyPlayerWindowSnapshot).catch((error: unknown) => {
    trayLog('player-window-state-failed', { error: String(error) })
  })
  // ready 事件可能在主窗口投影服务装监听前发出（冷启动竞态）：没收到任何投影就间隔重发，事件当加速器、重试当兜底
  let readyAttempts = 0
  const sendReady = () => {
    if (disposed || projection.value !== null || readyAttempts >= 10) return
    readyAttempts += 1
    trayLog('ready-sent', { attempt: readyAttempts })
    void emitTo('main', AUX_EVENTS.ready, { role: 'trayMenu' })
    setTimeout(sendReady, 1000)
  }
  sendReady()
})

onBeforeUnmount(() => {
  disposed = true
  window.removeEventListener('keydown', onKeydown)
  for (const unlisten of unlistens) unlisten()
})
</script>

<template>
  <div class="tray-menu" :key="showCount">
    <span class="menu-code">TRAY / CONTROL</span>

    <button class="menu-row" :disabled="pendingAction !== null" @click="rustAction('show-main')">显示主窗口</button>
    <button class="menu-row" :class="{ shake: failedAction === 'mode' }" :disabled="pendingAction !== null" @click="togglePlayerWindowMode">{{ playerWindow?.mode === 'mini' ? '还原播放器' : '悬浮播放器' }}</button>

    <div class="play-row" :class="{ disabled: pendingAction !== null }">
      <button
        class="icon-btn"
        aria-label="上一首"
        :disabled="!projection?.canPlay"
        @click="playPrev"
      >
        <svg viewBox="0 0 14 14"><path d="M11.5 2 L5 7 L11.5 12 Z M2.5 2 L4.2 2 L4.2 12 L2.5 12 Z" fill="currentColor"/></svg>
      </button>
      <button
        class="icon-btn"
        :aria-label="projection?.playing ? '暂停' : '播放'"
        :disabled="!projection?.canPlay"
        @click="togglePlay"
      >
        <svg v-if="projection?.playing" viewBox="0 0 14 14"><path d="M3.5 2 L5.7 2 L5.7 12 L3.5 12 Z M8.3 2 L10.5 2 L10.5 12 L8.3 12 Z" fill="currentColor"/></svg>
        <svg v-else viewBox="0 0 14 14"><path d="M3.8 2 L11.5 7 L3.8 12 Z" fill="currentColor"/></svg>
      </button>
      <button
        class="icon-btn"
        aria-label="下一首"
        :disabled="!projection?.canPlay"
        @click="playNext"
      >
        <svg viewBox="0 0 14 14"><path d="M2.5 2 L9 7 L2.5 12 Z M9.8 2 L11.5 2 L11.5 12 L9.8 12 Z" fill="currentColor"/></svg>
      </button>
      <button
        class="icon-btn lyric-btn"
        :class="{ active: projection?.lyricEnabled }"
        aria-label="浮动歌词开关"
        @click="toggleLyric"
      >词</button>
    </div>

    <button
      class="menu-row"
      :disabled="!projection?.lyricEnabled || pendingAction !== null"
      @click="toggleLock"
    >{{ projection?.lyricLocked ? '解锁歌词' : '锁定歌词' }}</button>

    <button class="menu-row" :class="{ shake: failedAction === 'top' }" :disabled="pendingAction !== null" @click="togglePlayerAlwaysOnTop">{{ projection?.playerAlwaysOnTop ? '取消置顶' : '置顶播放器' }}</button>

    <div class="menu-divider"></div>

    <button class="menu-row" @click="rustAction('quit')">退出</button>
  </div>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

// 窗口透明，阴影画在窗口内：右下各留 6px 余量给硬阴影
.tray-menu {
  position: absolute;
  top: 0;
  left: 0;
  right: 6px;
  bottom: 6px;
  display: flex;
  flex-direction: column;
  padding: 6px 0;
  background: #0a0a0a;
  border-left: 3px solid #f5c400;
  box-shadow: 6px 6px 0 rgba(0, 0, 0, 0.35);
  // 从托盘方向（下）向上展开，0.18s 先快后慢；失焦 hide 无退场动画
  animation: menu-in 0.18s cubic-bezier(0.16, 1, 0.3, 1);
}

@keyframes menu-in {
  from { clip-path: inset(100% 0 0 0); }
  to { clip-path: inset(0 0 0 0); }
}

@keyframes row-shake {
  0%, 100% { transform: translateX(0); }
  20%, 60% { transform: translateX(-2px); }
  40%, 80% { transform: translateX(2px); }
}

.menu-code {
  padding: 2px 12px 4px;
  color: rgba(255, 255, 255, 0.42);
  font: 9px $font-en-title;
  letter-spacing: 1.5px;
}

.menu-row {
  height: 30px;
  padding: 0 12px;
  text-align: left;
  color: white;
  font: 13px $font-cn-bold;
  transition: background 0.15s, color 0.15s;

  &:not(:disabled):hover {
    background: white;
    color: #0a0a0a;
  }

  &.shake {
    color: #c42b1c;
    animation: row-shake 0.5s;
  }

  &:disabled {
    color: rgba(255, 255, 255, 0.24);
    cursor: default;
  }
}

.play-row {
  display: flex;
  gap: 4px;
  padding: 7px 12px;

  &.disabled { pointer-events: none; opacity: 0.45; }
}

.icon-btn {
  width: 34px;
  height: 26px;
  display: flex;
  align-items: center;
  justify-content: center;
  border: 1px solid rgba(255, 255, 255, 0.3);
  color: rgba(255, 255, 255, 0.82);
  font: 12px $font-cn-bold;
  transition: background 0.15s, color 0.15s, border-color 0.15s;

  svg {
    width: 14px;
    height: 14px;
  }

  &:not(:disabled):hover {
    background: white;
    border-color: white;
    color: #0a0a0a;
  }

  &:disabled {
    border-color: rgba(255, 255, 255, 0.14);
    color: rgba(255, 255, 255, 0.24);
    cursor: default;
  }
}

// 词按钮开启态：黄色描边黄字（与歌词窗控制条同色语言）
.lyric-btn.active {
  border-color: #f5c400;
  color: #f5c400;

  &:hover {
    background: #f5c400;
    border-color: #f5c400;
    color: #0a0a0a;
  }
}

.menu-divider {
  height: 1px;
  margin: 4px 12px;
  background: rgba(255, 255, 255, 0.14);
}
</style>
