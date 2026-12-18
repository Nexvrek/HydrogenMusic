import { invoke } from '@tauri-apps/api/core'

// 前端控制台调试开关（开发用）；开启后会打印 DEBUG 守卫日志，并注册仅用于 UI 展示的 update(...) 公告预览命令；默认关闭，开发调试时改为 true，提交前改回 false
export const DEBUG = false

let fileLoggingEnabled = false

type DebugField = string | number | boolean | null | undefined

export function setFrontendFileLogging(enabled: boolean): void {
  fileLoggingEnabled = enabled
}

function formatDebugValue(value: DebugField): string {
  if (value === null) return 'null'
  if (value === undefined) return 'undefined'
  return String(value).replace(/[\r\n\t]/g, ' ').slice(0, 300)
}

/** 写入用户主动开启的 debug.log；调用方不得传 cookie、完整 URL 或本地路径。 */
export async function debugFileLog(
  scope: string,
  event: string,
  fields: Record<string, DebugField> = {},
): Promise<void> {
  if (!fileLoggingEnabled) return
  const details = Object.entries(fields)
    .map(([key, value]) => `${key}=${formatDebugValue(value)}`)
    .join(' ')
  const message = `[${scope}] ${event}${details ? ` ${details}` : ''}`
  try {
    await invoke('frontend_debug_log', { message })
  } catch (error) {
    if (DEBUG) console.error('[debug-log] 写入失败:', error)
  }
}

/** 错误级日志：致命/故障类节点专用，绕过"调试日志输出"开关始终落盘。与用户可见的 UI 错误提示配对使用（UI 提醒 + err 日志排查缺一不可）。脱敏纪律同 debugFileLog：不传 cookie、完整 URL 或本地路径以外的敏感内容。 */
export async function errorFileLog(
  scope: string,
  event: string,
  fields: Record<string, DebugField> = {},
): Promise<void> {
  const details = Object.entries(fields)
    .map(([key, value]) => `${key}=${formatDebugValue(value)}`)
    .join(' ')
  const message = `[${scope}] ${event}${details ? ` ${details}` : ''}`
  try {
    await invoke('frontend_error_log', { message })
  } catch (error) {
    if (DEBUG) console.error('[error-log] 写入失败:', error)
  }
}

// 启动时无条件输出调试通道状态
console.log(
  '%c═══ 调试通道状态 ═══\n' +
  `  前端控制台:   ${DEBUG ? '开启' : '关闭'}\n` +
  '  后端终端/文件: 见终端输出\n' +
  '═══════════════════',
  'color: gray'
)
