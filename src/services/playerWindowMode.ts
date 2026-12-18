import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { useNoticeStore } from '@/stores/noticeStore'
import { useOfflineMvStore } from '@/stores/offlineMvStore'
import { useOnlineMvStore } from '@/stores/onlineMvStore'
import { usePlayerStore } from '@/stores/playerStore'
import { useUiStore } from '@/stores/uiStore'
import { errorFileLog } from '@/utils/debug'
import type { PlayerWindowMode, PlayerWindowModeSnapshot } from '@/overlay/protocol'

const PREPARE_EVENT = 'player-window-mode-prepare'
const RESTORE_EVENT = 'player-window-mode-restore'

/** 标题栏与托盘最终都进 Rust 的目标状态事务，前端只负责收口属于主 realm 的播放器和自定义全屏状态。 */
export async function setPlayerWindowMode(mode: PlayerWindowMode): Promise<PlayerWindowModeSnapshot> {
  return invoke<PlayerWindowModeSnapshot>('set_player_window_mode', { mode })
}

interface PlayerWindowRequest {
  requestId: number
  mode: PlayerWindowMode
}

async function reply(requestId: number, error: unknown = null) {
  await invoke('player_window_mode_ready', {
    requestId,
    success: error === null,
    error: error === null ? null : String(error),
  })
}

async function prepareMini(requestId: number) {
  const player = usePlayerStore()
  const onlineMv = useOnlineMvStore()
  const offlineMv = useOfflineMvStore()
  const ui = useUiStore()
  try {
    if (onlineMv.open) onlineMv.close()
    if (offlineMv.segmentActive || offlineMv.activeSegment) offlineMv.stopActiveSegment()
    if (ui.isFullscreen) await ui.toggleFullscreen()
    const win = getCurrentWindow()
    if (await win.isMaximized()) await win.unmaximize()
    player.widgetState = true
    await reply(requestId)
  } catch (error) {
    void errorFileLog('player-window', 'prepare-mini-failed', { reason: String(error) })
    await reply(requestId, error)
  }
}

async function restoreMain(requestId: number) {
  const player = usePlayerStore()
  const ui = useUiStore()
  try {
    if (ui.isFullscreen) await ui.toggleFullscreen()
    const win = getCurrentWindow()
    if (await win.isMaximized()) await win.unmaximize()
    player.widgetState = true
    await reply(requestId)
  } catch (error) {
    void errorFileLog('player-window', 'restore-main-failed', { reason: String(error) })
    await reply(requestId, error)
  }
}

export async function installPlayerWindowModeListeners(): Promise<() => void> {
  const notice = useNoticeStore()
  const unlistens = await Promise.all([
    listen<PlayerWindowRequest>(PREPARE_EVENT, event => { void prepareMini(event.payload.requestId) }),
    listen<PlayerWindowRequest>(RESTORE_EVENT, event => { void restoreMain(event.payload.requestId) }),
    listen<string>('player-window-error', event => { notice.push(event.payload, { type: 'error' }) }),
  ])
  return () => { for (const unlisten of unlistens) unlisten() }
}
