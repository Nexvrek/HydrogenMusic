// 插件宿主的 IPC 封装
//
// 这一层只做类型化转发，不含业务逻辑。类型与 src-tauri/src/plugins 的 serde 形态一一对应，Rust 侧改字段这里必须同步改，两边对不上会在运行时才暴露成 undefined。
//
// 注意 plugin_call 的错误类型不是字符串而是结构化对象：桥接层要按 kind 决定"还能不能重试"（QR 轮询靠它区分继续轮询还是落终止态），裸字符串前缀表达不了。

import {
  pluginCall,
  pluginCommitInstall,
  pluginIcon as pluginIconCommand,
  pluginList,
  pluginLogout,
  pluginPreviewInstallFromFile,
  pluginPreviewInstallFromUrl,
  pluginSetEnabled,
  pluginTakeResetNotices,
  pluginUninstall,
} from '@/services/tauriCommands'

/** 验签裁决结果。判定全在 Rust 做，前端只展示不判定 */
export type PluginSignatureStatus =
  | { status: 'verified' }
  | { status: 'unsigned' }
  | { status: 'badSignature' }
  | { status: 'hashMismatch'; file: string }

/** 插件 manifest 声明的能力，与 Rust 侧 Capabilities 同形 */
export interface PluginCapabilities {
  search: boolean
  playlist: boolean
  collect: boolean
  albumArtistDetail: boolean
  onlineMv: boolean
  lyric: boolean
  recommendPublic: boolean
  recommendPersonal: boolean
  likeImport: boolean
  trackDetail: boolean
}

export interface PluginSummary {
  id: string
  enabled: boolean
  installedAt: string
  displayName: string
  description: string
  author: string
  version: string
  hosts: string[]
  qualities: string[]
  /** 没为这个插件选过音质时用的档位（manifest 声明的，或 qualities 第一档）。包读不出来时为 null */
  defaultQuality: string | null
  /** 插件建议且保证支持的分页上限；宿主还会硬夹到 1000 */
  pageSize: number
  /** manifest 契约级别，老插件据此保留旧分页行为且不挂 v4 方法 */
  schemaVersion: number
  capabilities: PluginCapabilities
  /** manifest 有 auth 段。登录怎么走由插件的登录向导决定，宿主只需要知道要不要登录 */
  requiresAuth: boolean
  /** 包读不出来时为 null，此时看 brokenReason */
  signature: PluginSignatureStatus | null
  brokenReason: string | null
  /** 仅表示磁盘上存在凭证字段，真实登录态必须调用 provider.checkLoginStatus() */
  hasCredentials: boolean
}

/** 安装前给用户看的摘要。包字节留在 Rust，前端只拿 token */
export interface InstallPreview {
  token: number
  id: string
  displayName: string
  description: string
  author: string
  version: string
  hosts: string[]
  capabilities: PluginCapabilities
  requiresAuth: boolean
  signature: PluginSignatureStatus
  /** 非 null 即"这是一次覆盖"，值是已装版本号 */
  replacesVersion: string | null
  /**
   * 这次安装的性质。id 是插件自己声明的，撞上了不代表出自同一个作者，所以两种覆盖都要提醒兼容风险，区别只在措辞：update = 信任等级没变，replace = 未认证换成了认证。
   * 反方向（认证被未认证覆盖）在 Rust 侧就拒了，前端不会看到
   */
  installKind: 'fresh' | 'update' | 'replace'
}

export type PluginCallError =
  | { kind: 'notFound' }
  | { kind: 'disabled' }
  | { kind: 'broken'; reason: string }
  | { kind: 'unknownMethod'; method: string }
  | { kind: 'capabilityNotDeclared'; method: string }
  | { kind: 'timeout' }
  | { kind: 'pluginError'; message: string }
  | { kind: 'internal'; message: string }
  /** 排队期间被同组更晚的调用取代，没执行。不是故障，静默丢弃即可 */
  | { kind: 'canceled' }

/** 这次调用是被调度作废的，不是出错了。调用方据此静默返回，不报错不重试 */
export function isCanceled(error: unknown): boolean {
  return isPluginCallError(error) && error.kind === 'canceled'
}

/** Rust 侧抛回来的到底是不是结构化调用错误。不是的话按内部错误处理 */
export function isPluginCallError(value: unknown): value is PluginCallError {
  return typeof value === 'object' && value !== null && typeof (value as { kind?: unknown }).kind === 'string'
}

/**
 * 这次失败值不值得再试一次。超时与宿主内部错误可能是偶发的；插件自己抛的业务错误、能力没声明、方法不认识这些再试一百次也是同样结果
 */
export function isRetryable(error: PluginCallError): boolean {
  return error.kind === 'timeout' || error.kind === 'internal'
}
// canceled 不在可重试之列：它不是没成功，是这次结果压根没人要了

/**
 * 写日志用的错误描述，与给用户看的那份分开。
 *
 * 这里不能图省事用 String(error)：调用失败时拿到的是 Rust 传回的结构化对象，直接转字符串是 [object Object]，日志写了等于没写，而这条恰恰是插件出问题时唯一的排查线索。各变体的负载字段名不同，逐个取出来拼进去
 */
export function describePluginErrorForLog(error: unknown): string {
  if (!isPluginCallError(error)) {
    return error instanceof Error ? error.message : String(error)
  }
  switch (error.kind) {
    case 'broken':
      return `broken: ${error.reason}`
    case 'unknownMethod':
    case 'capabilityNotDeclared':
      return `${error.kind}: ${error.method}`
    case 'pluginError':
    case 'internal':
      return `${error.kind}: ${error.message}`
    default:
      return error.kind
  }
}

/** 给用户看的文案。不暴露内部路径与结构，排查细节走 debug.log */
export function describePluginError(error: PluginCallError): string {
  switch (error.kind) {
    case 'notFound':
      return '插件未安装'
    case 'disabled':
      return '插件已停用'
    case 'broken':
      return `插件无法运行：${error.reason}`
    case 'unknownMethod':
      return '插件不支持该操作'
    case 'capabilityNotDeclared':
      return '插件未声明该能力'
    case 'timeout':
      return '插件响应超时'
    case 'pluginError':
      return error.message
    case 'internal':
      return '插件宿主内部错误'
    case 'canceled':
      // 正常不会走到用户面前：调用方拿到 canceled 就该静默收场
      return '操作已被新的操作取代'
  }
}

export function listPlugins(): Promise<{ plugins: PluginSummary[] }> {
  return pluginList<{ plugins: PluginSummary[] }>()
}

/** 启动时因安装包签名不再通过、已被清掉登录与数据的插件 */
export interface PluginResetNotice {
  id: string
  displayName: string
}

/** 取走即清空，只在启动时取一次 */
export function takePluginResetNotices(): Promise<PluginResetNotice[]> {
  return pluginTakeResetNotices<PluginResetNotice[]>()
}

/** 插件图标（data URL）。包里没放图标时为 null，调用方自己决定怎么占位 */
export function pluginIcon(id: string): Promise<string | null> {
  return pluginIconCommand(id)
}

export function previewInstallFromFile(path: string): Promise<InstallPreview> {
  return pluginPreviewInstallFromFile<InstallPreview>(path)
}

export function previewInstallFromUrl(url: string): Promise<InstallPreview> {
  return pluginPreviewInstallFromUrl<InstallPreview>(url)
}

export function commitInstall(token: number): Promise<PluginSummary> {
  return pluginCommitInstall<PluginSummary>(token)
}

export function setPluginEnabled(id: string, enabled: boolean): Promise<void> {
  return pluginSetEnabled(id, enabled)
}

export function uninstallPlugin(id: string): Promise<void> {
  return pluginUninstall(id)
}

export function logoutPlugin(id: string): Promise<void> {
  return pluginLogout(id)
}

/**
 * 调插件方法。args 必须是位置参数数组，与契约签名一一对应。
 *
 * cancelGroup 传了就进同名取消组：插件宿主是单线程串行的，同组调用排队期间被更晚的一次取代就直接作废、不进插件。用于"高频重发、只有最新那次有意义"的调用（切歌解析流地址、拉歌词）。不传即不参与作废，作废要调用方明确认领，分页拉取这类每次结果都要的调用绝不能被顺手杀掉
 */
export function callPlugin<T>(
  id: string,
  method: string,
  args: unknown[] = [],
  cancelGroup?: string,
): Promise<T> {
  return pluginCall<T>(id, method, args, cancelGroup)
}
