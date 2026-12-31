import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import {
  cancelUpdate,
  checkForUpdates,
  getEmergencyNotice,
  getUpdateStatus,
  restartForUpdate,
} from '@/services/tauriCommands'
import { listenTauriSingleton, UPDATE_STATUS_CHANGED_EVENT } from '@/services/tauriEvents'
import { useSettingsStore } from '@/stores/settingsStore'
import { useNoticeStore } from '@/stores/noticeStore'
import { errorFileLog } from '@/utils/debug'

export type UpdatePhase =
  | 'idle'
  | 'disabled'
  | 'checking'
  | 'downloading'
  | 'upToDate'
  | 'available'
  | 'ready'
  | 'installing'
  | 'cancelled'
  | 'failed'

export interface UpdateStatus {
  phase: UpdatePhase
  currentVersion: string
  version: string | null
  downloadedBytes: number
  totalBytes: number | null
  emergency: boolean
  reason: string | null
  error: string | null
  /** 本版本安装失败停用中（Rust 真源=config 分区独立标记文件） */
  installFailed: boolean
  /** Rust inner 锁内单调递增的状态代次；前端只接受不小于已见代次的状态 */
  seq: number
}

export interface InstalledUpdateNotice {
  version: string
  emergency: boolean
  reason: string
  announcement: string
}

/** Rust get_emergency_notice 的响应：failed=true 为"上次安装失败"的未安装公告 */
export interface EmergencyNotice extends InstalledUpdateNotice {
  failed: boolean
}

export interface UpdateNoticePreview extends InstalledUpdateNotice {
  title: string
  failed?: boolean
}

/** 更新就绪/可用动画的展示内容；kind 决定按钮组合与文案 */
export interface UpdateAnimation {
  kind: 'ready' | 'available'
  version: string
  seq: number
}

const SIX_HOURS = 6 * 60 * 60 * 1000
const MAX_JITTER = 15 * 60 * 1000
const RELEASES_URL = 'https://github.com/Nexvrek/HydrogenMusic/releases'

export const useUpdaterStore = defineStore('updater', () => {
  const status = ref<UpdateStatus>({
    phase: 'idle',
    currentVersion: '0.0.0',
    version: null,
    downloadedBytes: 0,
    totalBytes: null,
    emergency: false,
    reason: null,
    error: null,
    installFailed: false,
    seq: 0,
  })

  // 事件与 command 返回可能乱序到达（Ready 提交后 disable 才广播 Disabled，但旧 Ready 的 emit/返回值晚到）。只接受代次不倒退的状态，旧 Ready 不得把 UI 从 Disabled 写回"下次启动时自动更新"
  let seenSeq = 0
  const animation = ref<UpdateAnimation | null>(null)
  let presentedSeq = 0

  function presentAnimation(next: UpdateStatus, force: boolean) {
    if (next.phase === 'ready' && !next.emergency && next.version !== null) {
      if (!force && presentedSeq === next.seq) return
      presentedSeq = next.seq
      animation.value = { kind: 'ready', version: next.version, seq: next.seq }
      return
    }
    if (next.phase === 'available' && next.version !== null) {
      if (!force && presentedSeq === next.seq) return
      presentedSeq = next.seq
      animation.value = { kind: 'available', version: next.version, seq: next.seq }
      return
    }
    animation.value = null
  }

  function acceptStatus(
    next: UpdateStatus,
    options: { forcePresent?: boolean } = {},
  ): UpdateStatus {
    if (next.seq >= seenSeq) {
      seenSeq = next.seq
      status.value = next
      presentAnimation(next, options.forcePresent === true)
    }
    return status.value
  }

  const notice = ref<EmergencyNotice | null>(null)
  const previewNotice = ref<UpdateNoticePreview | null>(null)
  let checkTimer: ReturnType<typeof setTimeout> | null = null

  const statusText = computed(() => {
    // 安装失败规范：本版本安装失败后更新功能整体停用（安装其他版本自动解除）
    if (status.value.installFailed) {
      return '上次更新安装失败，更新功能已停用；请从官方渠道下载并安装其他版本'
    }
    switch (status.value.phase) {
      case 'disabled': return '自动检查已关闭；仍可手动检查'
      case 'checking': return '正在检查新版本...'
      case 'downloading': {
        const total = status.value.totalBytes
        const percent = total ? Math.min(100, Math.round(status.value.downloadedBytes / total * 100)) : null
        return percent === null ? '正在后台下载并验签...' : `正在后台下载并验签 ${percent}%`
      }
      case 'upToDate': return `当前已是最新版本 v${status.value.currentVersion}`
      case 'available': return `发现新版本 v${status.value.version}`
      case 'ready': return status.value.emergency
        ? '紧急安全补丁已验签，正在保存数据并闪断更新'
        : `v${status.value.version} 已准备就绪，下次启动时自动更新`
      case 'installing': return '正在启动更新安装器...'
      case 'cancelled': return '已取消更新'
      case 'failed': return status.value.error || '更新检查失败'
      default: return `当前版本 v${status.value.currentVersion}`
    }
  })

  const updating = computed(
    () => status.value.phase === 'checking' || status.value.phase === 'downloading',
  )

  function clearTimer() {
    if (checkTimer) clearTimeout(checkTimer)
    checkTimer = null
  }

  function scheduleNext(delay = SIX_HOURS + Math.random() * MAX_JITTER) {
    clearTimer()
    if (!useSettingsStore().automaticUpdatesEnabled || status.value.installFailed) return
    checkTimer = setTimeout(() => {
      void checkNow(false)
    }, delay)
  }

  async function checkNow(manual = true) {
    clearTimer()
    try {
      const result = await checkForUpdates<UpdateStatus>(manual)
      // 主动点击检查时允许重新弹出就绪/可用动画（同一代次也重新展示）
      acceptStatus(result, { forcePresent: true })
    } catch (e) {
      // 停用守卫/退出中等 Rust 拒绝：状态行文案已覆盖，这里只留痕
      console.error('检查更新被拒绝:', e)
    } finally {
      if (useSettingsStore().automaticUpdatesEnabled && status.value.phase !== 'ready') {
        scheduleNext()
      }
    }
  }

  async function cancelNow() {
    try {
      await cancelUpdate()
    } catch (e) {
      void errorFileLog('updater', 'cancel-failed', { error: String(e) })
      useNoticeStore().push('取消更新失败', { type: 'error' })
    }
  }

  async function restartNow() {
    try {
      await restartForUpdate()
      return true
    } catch (e) {
      void errorFileLog('updater', 'restart-failed', { error: String(e) })
      useNoticeStore().push('启动更新安装器失败', { type: 'error' })
      return false
    }
  }

  async function openReleasesPage() {
    try {
      const { openUrl } = await import('@tauri-apps/plugin-opener')
      await openUrl(RELEASES_URL)
      return true
    } catch (e) {
      void errorFileLog('updater', 'open-releases-failed', { error: String(e) })
      useNoticeStore().push('无法打开 GitHub Releases 页面', { type: 'error' })
      return false
    }
  }

  async function setAutomatic(enabled: boolean) {
    if (enabled) {
      scheduleNext(0)
    } else {
      clearTimer()
    }
  }

  /** 关闭公告：纯内存操作，零 IO 零失败路径，"已展示"标记在弹出前就已写入 */
  function dismissNotice() {
    notice.value = null
  }

  function dismissAnimation() {
    animation.value = null
  }

  function showNoticePreview(preview: UpdateNoticePreview) {
    previewNotice.value = preview
  }

  function dismissNoticePreview() {
    previewNotice.value = null
  }

  async function start() {
    // 启动初始化由 main.ts 直接触发（不等待、不接 rejection），每一步失败只留痕，不能抛出未捕获 rejection，也不能阻断后面的步骤
    try {
      await listenTauriSingleton<UpdateStatus>(UPDATE_STATUS_CHANGED_EVENT, 'updater', payload => {
        acceptStatus(payload)
      })
    } catch (e) {
      void errorFileLog('updater', 'start-failed', { step: 'listen', error: String(e) })
    }

    try {
      acceptStatus(await getUpdateStatus<UpdateStatus>())
    } catch (e) {
      // 取不到初始状态就保持默认值，用户手动点检查更新照常可用
      void errorFileLog('updater', 'start-failed', { step: 'status', error: String(e) })
    }

    try {
      // Rust 侧在返回前已写"已展示"标记；关闭公告因此不需要任何回执
      notice.value = await getEmergencyNotice<EmergencyNotice>()
    } catch (e) {
      void errorFileLog('updater', 'start-failed', { step: 'notice', error: String(e) })
    }

    if (useSettingsStore().automaticUpdatesEnabled) scheduleNext(3000)
  }

  return {
    status,
    notice,
    previewNotice,
    animation,
    statusText,
    updating,
    start,
    checkNow,
    cancelNow,
    restartNow,
    openReleasesPage,
    dismissAnimation,
    setAutomatic,
    dismissNotice,
    showNoticePreview,
    dismissNoticePreview,
  }
})
