// 壳与 Rust 之间的 IPC 类型与调用，唯一真源。字段名与 src-tauri/setup/src/commands.rs 的 serde 输出一一对应。
import { invoke } from '@tauri-apps/api/core'
import {
  listenTauri,
  SETUP_EXIT_BLOCKED_EVENT,
  SETUP_FINISHED_EVENT,
  SETUP_STAGE_EVENT,
  type UnlistenFn,
} from '@/services/tauriEvents'

export type SetupMode = 'install' | 'update' | 'uninstall'
export type StageState = 'pending' | 'running' | 'done' | 'failed'

export interface StageView {
  id: string
  label: string
  state: StageState
  detail: string | null
}

export interface Finished {
  ok: boolean
  error: string | null
  logPath: string
  /** 尽力项的提示（卸载时没删干净的目录之类），不算失败 */
  notes: string[]
}

export interface Progress {
  stages: StageView[]
  finished: Finished | null
}

export interface DataCategory {
  id: string
  label: string
  desc: string
  flag: string
  dirs: string[]
}

export interface InstalledInfo {
  version: string | null
  dir: string
}

export interface Bootstrap {
  mode: SetupMode
  version: string
  /** 有效安装（卸载键 + 主程序都在）才有 */
  installed: InstalledInfo | null
  defaultDir: string
  dirLocked: boolean
  /** 注册表有残留记录但不是有效安装 */
  residualRecord: boolean
  elevated: boolean
  dataCategories: DataCategory[]
  /** 更新模式 Rust 早就开跑了，晚到的前端靠它追上 */
  progress: Progress
  /** 执行线程正在跑 */
  busy: boolean
  logPath: string
}

export interface RunningInfo {
  running: boolean
  exePath: string | null
}

export const api = {
  bootstrap: () => invoke<Bootstrap>('setup_bootstrap'),
  pickDir: (current: string) => invoke<string | null>('setup_pick_dir', { current }),
  checkRunning: () => invoke<RunningInfo>('setup_check_running'),
  runInstall: (dir: string, desktopShortcut: boolean) =>
    invoke<void>('setup_run_install', { dir, desktopShortcut }),
  runUpdate: () => invoke<void>('setup_run_update'),
  runUninstall: (categories: string[]) => invoke<void>('setup_run_uninstall', { categories }),
  launchApp: (dir: string) => invoke<void>('setup_launch_app', { dir }),
  openLog: () => invoke<void>('setup_open_log'),
  openDir: (dir: string) => invoke<void>('setup_open_dir', { dir }),
  exit: () => invoke<void>('setup_exit'),
}

export function onStage(handler: (stage: StageView) => void): Promise<UnlistenFn> {
  return listenTauri<StageView>(SETUP_STAGE_EVENT, (event) => handler(event.payload))
}

export function onFinished(handler: (finished: Finished) => void): Promise<UnlistenFn> {
  return listenTauri<Finished>(SETUP_FINISHED_EVENT, (event) => handler(event.payload))
}

/** Alt+F4 在进行中被拒时 Rust 发这个，payload 是原因文案 */
export function onExitBlocked(handler: (reason: string) => void): Promise<UnlistenFn> {
  return listenTauri<string>(SETUP_EXIT_BLOCKED_EVENT, (event) => handler(event.payload))
}
