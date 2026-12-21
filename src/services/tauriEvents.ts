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

interface SingletonSlot {
  unlisten: UnlistenFn | null
  disposed: boolean
}

// 同 (event, owner) 只有一个有效监听：再次注册时新代次接管，旧 handler 不再触发、旧 unlisten 当场调用；旧 listen Promise 迟到 resolve 时发现槽位已作废立即自清。
// 槽位放模块级不用 window：HMR 只替换业务模块时按 owner 接管旧监听，替换本模块时靠下面的 dispose 全清
const singletonSlots = new Map<string, SingletonSlot>()

function singletonKey(event: string, owner: string): string {
  return `${event}\0${owner}`
}

function disposeSlot(slot: SingletonSlot): void {
  if (slot.disposed) return
  slot.disposed = true
  slot.unlisten?.()
  slot.unlisten = null
}

function disposeAllSingletonListeners(): void {
  for (const slot of singletonSlots.values()) disposeSlot(slot)
  singletonSlots.clear()
}

export interface TauriSingletonListener {
  /** 监听注册完成（或已被接管/注销）时 resolve */
  ready: Promise<void>
  /** 注销本次注册；已被后面同 key 的注册接管时 no-op，未 resolve 的 listen 回来时也会自清 */
  close: () => void
}

/**
 * 单例监听句柄版：作用域销毁时需要主动注销的调用方用这个，其它地方直接用 listenTauriSingleton。
 * 同一 (event, owner) 重复注册时后到的接管前面的
 */
export function openTauriSingletonListener<T>(
  event: string,
  owner: string,
  handler: (payload: T) => void,
): TauriSingletonListener {
  const key = singletonKey(event, owner)
  const previous = singletonSlots.get(key)
  if (previous) disposeSlot(previous)
  const slot: SingletonSlot = { unlisten: null, disposed: false }
  singletonSlots.set(key, slot)
  const ready = listenTauri<T>(event, inner => {
    if (!slot.disposed) handler(inner.payload)
  }).then(unlisten => {
    if (slot.disposed || singletonSlots.get(key) !== slot) {
      unlisten()
      return
    }
    slot.unlisten = unlisten
  })
  const close = () => {
    if (slot.disposed) return
    disposeSlot(slot)
    if (singletonSlots.get(key) === slot) singletonSlots.delete(key)
  }
  return { ready, close }
}

/**
 * 单例监听：同一 (event, owner) 重复注册时后到的接管前面的。
 * 返回的 Promise 在本次注册落定（或已被接管作废）时 resolve，启动链需要"先装好监听再往下走"的继续 await
 */
export function listenTauriSingleton<T>(
  event: string,
  owner: string,
  handler: (payload: T) => void,
): Promise<void> {
  return openTauriSingletonListener(event, owner, handler).ready
}

/** 测试用：清空全部单例槽位并注销已持有的监听，用例之间不残留在途注册；还没 resolve 的旧 listen 之后 resolve 时照样自清 */
export function resetTauriSingletonListenersForTest(): void {
  disposeAllSingletonListeners()
}

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    disposeAllSingletonListeners()
  })
}

/** overlay 必须窗口定向监听：顶层 listen 是 EventTarget.Any，会把发给别的窗口的事件也收进来 */
export function listenWindow<T>(event: string, handler: (event: TauriEvent<T>) => void): Promise<UnlistenFn> {
  return getCurrentWebviewWindow().listen<T>(event, handler)
}

export function emitToWindow(target: string, event: string, payload?: unknown): Promise<void> {
  return tauriEventApi.emitTo(target, event, payload)
}
