import { getCurrentWindow } from '@tauri-apps/api/window'
import { playerWindowModeReady, setPlayerWindowMode as setPlayerWindowModeCommand } from '@/services/tauriCommands'
import {
  listenTauri,
  PLAYER_WINDOW_ERROR_EVENT,
  PLAYER_WINDOW_PREPARE_EVENT,
  PLAYER_WINDOW_RESTORE_EVENT,
} from '@/services/tauriEvents'
import { useNoticeStore } from '@/stores/noticeStore'
import { useOfflineMvStore } from '@/stores/offlineMvStore'
import { useOnlineMvStore } from '@/stores/onlineMvStore'
import { usePlayerStore } from '@/stores/playerStore'
import { useUiStore } from '@/stores/uiStore'
import { errorFileLog } from '@/utils/debug'
import type { PlayerWindowMode, PlayerWindowModeSnapshot } from '@/overlay/protocol'

/** 标题栏与托盘最终都进 Rust 的目标状态事务，前端只负责收口属于主 realm 的播放器和自定义全屏状态。 */
export async function setPlayerWindowMode(mode: PlayerWindowMode): Promise<PlayerWindowModeSnapshot> {
  return setPlayerWindowModeCommand<PlayerWindowModeSnapshot>(mode)
}

interface PlayerWindowRequest {
  requestId: number
  mode: PlayerWindowMode
}

async function reply(requestId: number, error: unknown = null) {
  await playerWindowModeReady(requestId, error === null, error === null ? null : String(error))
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
    listenTauri<PlayerWindowRequest>(PLAYER_WINDOW_PREPARE_EVENT, event => { void prepareMini(event.payload.requestId) }),
    listenTauri<PlayerWindowRequest>(PLAYER_WINDOW_RESTORE_EVENT, event => { void restoreMain(event.payload.requestId) }),
    listenTauri<string>(PLAYER_WINDOW_ERROR_EVENT, event => { notice.push(event.payload, { type: 'error' }) }),
  ])
  return () => { for (const unlisten of unlistens) unlisten() }
}
