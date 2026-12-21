// Tauri 事件名与监听/发送包装的唯一真源。事件名字面量只在这里出现，业务模块从常量导入；本模块不依赖任何 store，overlay 与 setup 独立入口也可安全引用
import * as tauriEventApi from '@tauri-apps/api/event'
import type { Event as TauriEvent, UnlistenFn } from '@tauri-apps/api/event'
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'

export type { UnlistenFn }

export const APP_FLUSH_EXIT_EVENT = 'app-flush-exit'
export const AUDIO_EVENT = 'audio:event'
export const MEDIA_CONTROLS_EVENT = 'media-controls'
export const DOWNLOAD_PROGRESS_EVENT = 'download-progress'
export const SETTINGS_CHANGED_EVENT = 'settings-changed'
export const UPDATE_STATUS_CHANGED_EVENT = 'update-status-changed'
export const MV_DIGEST_PROGRESS_EVENT = 'mv-digest-progress'
export const EXTERNAL_VIDEO_PROGRESS_EVENT = 'external-video-progress'
export const PLAYER_WINDOW_ERROR_EVENT = 'player-window-error'
export const PLAYER_WINDOW_MODE_STATE_EVENT = 'player-window-mode-state'
export const PLAYER_WINDOW_PREPARE_EVENT = 'player-window-mode-prepare'
export const PLAYER_WINDOW_RESTORE_EVENT = 'player-window-mode-restore'
export const SETUP_STAGE_EVENT = 'setup-stage'
export const SETUP_FINISHED_EVENT = 'setup-finished'
export const SETUP_EXIT_BLOCKED_EVENT = 'setup-exit-blocked'

export const AUX_EVENTS = {
  ready: 'aux:ready',
  bootstrap: 'aux:bootstrap',
  state: 'aux:state',
  action: 'aux:action',
  // Rust show 窗口后发给该窗口：瞬态窗（托盘菜单）hide 不销毁，靠它重放入场动画
  shown: 'aux:shown',
} as const

export function listenTauri<T>(event: string, handler: (event: TauriEvent<T>) => void): Promise<UnlistenFn> {
  return tauriEventApi.listen<T>(event, handler)
}

/** overlay 必须窗口定向监听：顶层 listen 是 EventTarget.Any，会把发给别的窗口的事件也收进来 */
export function listenWindow<T>(event: string, handler: (event: TauriEvent<T>) => void): Promise<UnlistenFn> {
  return getCurrentWebviewWindow().listen<T>(event, handler)
}

export function emitToWindow(target: string, event: string, payload?: unknown): Promise<void> {
  return tauriEventApi.emitTo(target, event, payload)
}
