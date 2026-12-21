// overlay 独立 realm 的 IPC 收口：辅助窗只依赖这一份 command 壳，不 import 主窗口 store 或主网关
import { invoke } from '@tauri-apps/api/core'

export function frontendDebugLog(message: string): Promise<void> {
  return invoke('frontend_debug_log', { message })
}

export function frontendErrorLog(message: string): Promise<void> {
  return invoke('frontend_error_log', { message })
}

export function setPlayerWindowMode(mode: 'main' | 'mini'): Promise<void> {
  return invoke('set_player_window_mode', { mode })
}

export function trayMenuAction(action: string, value: boolean | null = null): Promise<void> {
  return invoke('tray_menu_action', { action, value })
}

export function getPlayerWindowMode<T>(): Promise<T> {
  return invoke('get_player_window_mode')
}
