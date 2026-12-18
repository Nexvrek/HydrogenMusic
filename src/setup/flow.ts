// 页面状态机，纯函数：模式 × 当前页 × 事件 → 下一页。组件只负责发事件与画页面，判断都在这里，Vitest 钉住。
import type { Finished, SetupMode } from './protocol'

export type Page =
  | 'loading'
  | 'welcome'
  | 'select'
  | 'running'
  | 'progress'
  | 'done'
  | 'failure'
  | 'noRecord'

export type FlowEvent =
  | { type: 'bootstrap'; mode: SetupMode; installed: boolean; finished: Finished | null; busy: boolean }
  /** 用户按了安装/卸载，检测到主程序在跑 */
  | { type: 'appRunning' }
  /** 开跑了（首次、重新检测后没在跑、强行继续、重试） */
  | { type: 'started' }
  /** 运行中页面点返回 */
  | { type: 'back' }
  | { type: 'finished'; ok: boolean }

/** 进入"开始"前的那一页：安装是欢迎页，卸载是勾选页 */
export function formPage(mode: SetupMode): Page {
  return mode === 'uninstall' ? 'select' : 'welcome'
}

export function transition(page: Page, event: FlowEvent, mode: SetupMode): Page {
  switch (event.type) {
    case 'bootstrap': {
      if (event.finished) return event.finished.ok ? 'done' : 'failure'
      if (event.busy) return 'progress'
      if (event.mode === 'update') return 'progress'
      if (event.mode === 'uninstall') return event.installed ? 'select' : 'noRecord'
      return 'welcome'
    }
    case 'appRunning':
      return page === 'welcome' || page === 'select' || page === 'running' ? 'running' : page
    case 'started':
      return 'progress'
    case 'back':
      return page === 'running' ? formPage(mode) : page
    case 'finished':
      return event.ok ? 'done' : 'failure'
  }
}

/** 完成页/失败页有哪些按钮，按模式定死 */
export interface ActionSet {
  openLog: boolean
  retry: boolean
  openDir: boolean
  launch: boolean
  /** 完成页第一个按钮的文案：安装叫完成，更新叫关闭 */
  closeLabel: string
}

export function failureActions(mode: SetupMode): ActionSet {
  return {
    openLog: true,
    retry: mode !== 'uninstall',
    openDir: mode === 'uninstall',
    launch: false,
    closeLabel: '退出',
  }
}

export function doneActions(mode: SetupMode, elevated: boolean): ActionSet {
  return {
    openLog: false,
    retry: false,
    openDir: false,
    launch: mode !== 'uninstall' && !elevated,
    closeLabel: mode === 'update' ? '关闭' : '完成',
  }
}

/** 版本比较（只认 x.y.z 数字段），-1 / 0 / 1；解析不了按相等处理 */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => v.split('.').slice(0, 3).map((p) => Number.parseInt(p, 10))
  const pa = parse(a)
  const pb = parse(b)
  if (pa.some(Number.isNaN) || pb.some(Number.isNaN)) return 0
  for (let i = 0; i < 3; i += 1) {
    const x = pa[i] ?? 0
    const y = pb[i] ?? 0
    if (x !== y) return x < y ? -1 : 1
  }
  return 0
}

/** 覆盖安装措辞：升级 / 降级 / 重装 */
export function overwriteVerb(installedVersion: string | null, targetVersion: string): string {
  if (!installedVersion) return '覆盖'
  const cmp = compareVersions(installedVersion, targetVersion)
  if (cmp < 0) return '升级'
  if (cmp > 0) return '降级'
  return '重装'
}
