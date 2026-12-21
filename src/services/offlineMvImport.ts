// 离线 MV 导入唯一入口：sha256 → 白名单 → 全流扫描 → 保存映射
// 全流程收口于此。任何现在/未来的导入入口只允许调本文件的 importOfflineMvVideo，禁止绕过校验直接 offlineMvStore.saveForTrack。
//
// 生命周期语义：
// 任务按 trackKey 进 offlineMvImportStore 任务表，多首歌并发，切歌/关面板都不中断。
// 目标快照在任务开始时抓好（含云厂商 source），落库只认快照，切歌不会写错人。
// 成功就 commitForTrack(快照, 路径, 空轴) 候选事务落库，轴的生命周期跟着视频走，换视频不继承旧轴。
// 失败/取消完全不碰 offlineMvStore 的写接口，旧视频旧轴原样躺着；进了 saving 的提交不可撤销。
// 完成/失败走全局通知告知，因为进度 UI 那会儿可能早就不在了。
import { listenTauri, MV_DIGEST_PROGRESS_EVENT, type UnlistenFn } from '@/services/tauriEvents'
import { convertFileSrc } from '@tauri-apps/api/core'
import {
  mvVideoDigest,
  mvVideoDigestCancel,
  mvVideoIsVerified,
  mvVideoMarkVerified,
} from '@/services/tauriCommands'
import { scanOfflineMvVideo } from '@/utils/offlineMvScan'
import { useOfflineMvStore } from '@/stores/offlineMvStore'
import {
  useOfflineMvImportStore,
  type OfflineMvImportTarget,
} from '@/stores/offlineMvImportStore'
import { useNoticeStore } from '@/stores/noticeStore'
import { debugFileLog, errorFileLog } from '@/utils/debug'
import { trackKey } from '@/utils/trackKey'

/** 支持的视频扩展名。唯一定义处，来源面板的文件选择器也读这份 */
export const VIDEO_EXTENSIONS = ['mp4', 'webm', 'mkv', 'mov', 'avi']

interface DigestProgressPayload {
  taskId: number
  done: number
  total: number
}

// 任务 id 会话内全局递增：身兼任务代次 / Rust 取消 id / 进度事件路由键
let nextTaskId = 1

/**
 * 导入入口：拿到一个本地视频路径就走完整校验落库。
 * 来源怎么来的不归这里管（选文件在 services/sourcePicker，外链下载在 services/externalVideo），但所有来源最终都必须经过这个函数，不许绕过校验直接写 offlineMvStore。
 */
export async function importOfflineMvVideo(
  target: OfflineMvImportTarget,
  videoPath: string,
): Promise<void> {
  const importStore = useOfflineMvImportStore()
  const offlineMv = useOfflineMvStore()
  const notice = useNoticeStore()
  if (importStore.getTask(target)?.status === 'running') return

  // 目标快照：浅拷贝三字段，不持有外部 Track 引用
  const t: OfflineMvImportTarget = { id: target.id, source: target.source, title: target.title }
  const taskId = nextTaskId++
  const controller = new AbortController()
  const cancel = () => {
    controller.abort()
    void mvVideoDigestCancel(taskId)
  }

  importStore.beginTask({
    taskId,
    target: t,
    videoPath,
    status: 'running',
    stage: 'hashing',
    percent: 0,
    error: null,
    cancel,
  })
  void debugFileLog('mv-import', 'start', { taskId, key: trackKey(t) })

  // listen 全程包在 try/finally 内、可空句柄：注册 reject 时不能让任务永久卡在 hashing
  let unlisten: UnlistenFn | null = null
  try {
    unlisten = await listenTauri<DigestProgressPayload>(MV_DIGEST_PROGRESS_EVENT, event => {
      // 多任务并发：按 taskId 路由，别的任务的进度不串台
      if (event.payload.taskId !== taskId || event.payload.total <= 0) return
      importStore.updateProgress(
        t,
        taskId,
        'hashing',
        Math.min(100, Math.round((event.payload.done / event.payload.total) * 100)),
      )
    })

    const digest = await mvVideoDigest(taskId, videoPath)
    if (!importStore.isCurrent(t, taskId)) return // 已取消/被替换：迟到结果整体丢弃

    if (!(await mvVideoIsVerified(digest))) {
      if (!importStore.isCurrent(t, taskId)) return
      importStore.updateProgress(t, taskId, 'scanning', 0)
      const result = await scanOfflineMvVideo(
        convertFileSrc(videoPath),
        percent => importStore.updateProgress(t, taskId, 'scanning', percent),
        controller.signal,
      )
      if (!importStore.isCurrent(t, taskId)) return // abort 后 resolve 也在此静默丢弃
      if (!result.ok) {
        const message = result.error ?? '视频校验失败'
        importStore.failTask(t, taskId, message)
        notice.push(`「${t.title}」MV 导入失败：${message}`, { type: 'error' })
        // 现场快照跟着失败原因一起落盘，事后靠这条日志区分数据饿死和解码卡死
        void errorFileLog('mv-import', 'scan-failed', { taskId, error: message, ...result.diagnostics })
        return
      }
      await mvVideoMarkVerified(digest)
      if (!importStore.isCurrent(t, taskId)) return
    }

    // 成功终态：候选事务落库 + 空轴（轴跟着视频走，落盘成功才算导入完成，先写盘成了才改内存，失败/退出时旧视频旧轴一点不动）。
    // 进事务前先标 saving：提交是线性化点，写盘开始后取消回滚不了副作用，所以这个阶段 cancelTask 是 no-op，UI 也把取消按钮藏了
    importStore.updateProgress(t, taskId, 'saving', 100)
    const persisted = await offlineMv.commitForTrack(t, videoPath, [])
    if (!importStore.isCurrent(t, taskId)) return
    if (!persisted) {
      importStore.failTask(t, taskId, 'MV 数据保存失败，请检查数据目录')
      notice.push(`「${t.title}」MV 导入失败：数据保存失败`, { type: 'error' })
      void errorFileLog('mv-import', 'persist-failed', { taskId })
      return
    }
    importStore.finishTask(t, taskId)
    notice.push(`「${t.title}」MV 导入完成`)
    void debugFileLog('mv-import', 'done', { taskId })
  } catch (e) {
    if (!importStore.isCurrent(t, taskId)) return // 取消引发的 reject 静默
    const message = `视频校验失败：${String(e)}`
    importStore.failTask(t, taskId, message)
    notice.push(`「${t.title}」MV 导入失败`, { type: 'error' })
    void errorFileLog('mv-import', 'verify-error', { taskId, error: String(e) })
  } finally {
    unlisten?.()
  }
}
