// 外链视频导入：先下到本地，再交给 offlineMvImport 走既有的校验链路。
//
// 下载阶段借用 offlineMvImportStore 的任务表（stage = 'downloading'），所以用户看到的是一条从下载到落库的连续进度，而不是"下载"和"导入"两个互不相干的东西。
// 交棒那一下是同步的：先 finishTask 收摊下载任务，紧接着 importOfflineMvVideo 建新任务，两者在同一个同步块里，Vue 批量更新后 UI 只会看到最终状态，不会闪。
//
// taskId 一号三用：Rust 侧的进度事件路由键、取消 id、以及任务表的代次。
import { cancelExternalVideo, downloadExternalVideo, type VideoCandidate } from '@/services/tauriCommands'
import { importOfflineMvVideo } from '@/services/offlineMvImport'
import {
  EXTERNAL_VIDEO_PROGRESS_EVENT,
  listenTauri,
  type UnlistenFn,
} from '@/services/tauriEvents'
import {
  useOfflineMvImportStore,
  type OfflineMvImportTarget,
} from '@/stores/offlineMvImportStore'
import { useNoticeStore } from '@/stores/noticeStore'
import { debugFileLog, errorFileLog } from '@/utils/debug'

/** 与 Rust 侧 external_video.rs 的 CANCELED 常量对应，取消不是失败 */
const CANCELED = 'EXTERNAL_VIDEO_CANCELED'

/** 域名只进日志不进界面：排查时要知道这条是哪个 CDN 给的，用户不关心 */
function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return ''
  }
}

let nextTaskId = 1

interface ProgressPayload {
  taskId: number
  receivedBytes: number
  totalBytes: number | null
}

/**
 * 下一个外链视频并导入为当前曲目的 MV。同曲已有进行中任务时静默返回，与本地文件导入同一口径
 */
export async function importOfflineMvFromUrl(
  target: OfflineMvImportTarget,
  candidate: VideoCandidate,
): Promise<void> {
  const importStore = useOfflineMvImportStore()
  const notice = useNoticeStore()
  if (importStore.getTask(target)?.status === 'running') return

  // 目标快照：浅拷贝三字段，切歌不会写错人
  const t: OfflineMvImportTarget = { id: target.id, source: target.source, title: target.title }
  const taskId = nextTaskId++

  importStore.beginTask({
    taskId,
    target: t,
    videoPath: candidate.url,
    status: 'running',
    stage: 'downloading',
    percent: 0,
    receivedBytes: 0,
    error: null,
    cancel: () => {
      void cancelExternalVideo(taskId)
    },
  })
  // 点完候选面板就关了，进度在 MV 编辑面板里，不说一声用户会以为什么都没发生
  notice.push(`开始下载「${t.title}」的视频，进度查看需右键 MV 按钮`)
  void debugFileLog('mv-external', 'start', { taskId, host: hostOf(candidate.url), kind: candidate.kind })

  let unlisten: UnlistenFn | null = null
  try {
    unlisten = await listenTauri<ProgressPayload>(EXTERNAL_VIDEO_PROGRESS_EVENT, event => {
      if (event.payload.taskId !== taskId) return
      const total = event.payload.totalBytes
      // 对方不报 Content-Length 时算不出百分比，字节数顶上，避免进度条停在 0 装死
      const percent =
        total !== null && total > 0
          ? Math.min(100, Math.round((event.payload.receivedBytes / total) * 100))
          : 0
      importStore.updateProgress(t, taskId, 'downloading', percent, event.payload.receivedBytes)
    })

    const path = await downloadExternalVideo({
      taskId,
      url: candidate.url,
      filename: t.title,
      kind: candidate.kind,
    })
    if (!importStore.isCurrent(t, taskId)) return // 已取消或被替换，落地的文件留在下载目录里

    // 交棒：下载任务收摊，导入紧接着建自己的任务
    importStore.finishTask(t, taskId)
    await importOfflineMvVideo(t, path)
  } catch (e) {
    const message = String(e)
    if (!importStore.isCurrent(t, taskId)) return
    if (message.includes(CANCELED)) {
      // 用户自己取消的，任务记录在 cancelTask 里已经删了，这里只留一条调试痕迹
      void debugFileLog('mv-external', 'canceled', { taskId })
      return
    }
    importStore.failTask(t, taskId, message)
    notice.push(`「${t.title}」视频下载失败：${message}`, { type: 'error' })
    void errorFileLog('mv-external', 'download-failed', { taskId, host: hostOf(candidate.url), error: message })
  } finally {
    unlisten?.()
  }
}
