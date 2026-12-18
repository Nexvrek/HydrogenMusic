// 离线 MV 导入任务表：按 trackKey 索引，多首歌可并发导入；切歌/关面板只影响 UI，任务后台继续；失败态会话内存续存（下次打开面板可见）。
// 任务表纯运行态，不持久化、不注册 flush。退出时校验中（hashing/scanning）的任务作废不落盘，已进 saving 的候选事务不可撤销，退出会等它写完并保留结果（见 cancelAllTasks）。
import { ref, markRaw } from 'vue'
import { defineStore } from 'pinia'
import { trackKey, type TrackKeySource } from '@/utils/trackKey'

/** 目标快照：任务开始时浅拷贝（含云厂商 source），完成落库/通知只用它，绝不读当前歌 computed，切歌不会错写 */
export interface OfflineMvImportTarget extends TrackKeySource {
  /** 通知文案用（「歌名」MV 导入完成/失败） */
  title: string
}

// downloading = 外链视频正在下到本地，落地后转交同一套校验链路。
// 它借用这张任务表而不是另起一套，是为了让用户看到一条连续的进度，而不是两件互不相干的事。
// saving = 校验通过、候选事务写盘中。提交是线性化点，这个阶段不能取消，不然会出现"UI 说取消了、盘和内存其实已经导入"的哑状态
export type OfflineMvImportStage = 'downloading' | 'hashing' | 'scanning' | 'saving'

export interface OfflineMvImportTask {
  /** 会话内全局递增，身兼三职：任务代次（迟到结果比对）、Rust 取消 id、进度事件路由键 */
  taskId: number
  target: OfflineMvImportTarget
  videoPath: string
  status: 'running' | 'failed'
  /** running 时非空 */
  stage: OfflineMvImportStage | null
  percent: number
  /** 已下载字节数。下载阶段对方不报 Content-Length 时算不出百分比，只能拿它顶上，不然进度条停在 0 看着就是卡死了 */
  receivedBytes?: number
  /** failed 时非空 */
  error: string | null
  /** 取消句柄（markRaw 非响应式）：abort 前端扫描 + fire-and-forget 调 Rust cancel */
  cancel: () => void
}

export const useOfflineMvImportStore = defineStore('offlineMvImport', () => {
  // key = trackKey(target)；同一歌同时最多一个任务，不同歌并行
  const tasks = ref<Record<string, OfflineMvImportTask>>({})

  function getTask(track: TrackKeySource): OfflineMvImportTask | null {
    return tasks.value[trackKey(track)] ?? null
  }

  /** 开始任务：覆盖同 key 的旧失败记录（失败态再点即重试）。同 key 已 running 由 service 先行拒绝，此处不二次防御 */
  function beginTask(task: OfflineMvImportTask) {
    tasks.value[trackKey(task.target)] = { ...task, cancel: markRaw(task.cancel) }
  }

  /** 代次判定：该 key 当前记录仍是此 taskId 且 running。所有 await 落地点先过它，不过则整体丢弃 */
  function isCurrent(target: TrackKeySource, taskId: number): boolean {
    const task = tasks.value[trackKey(target)]
    return task?.taskId === taskId && task.status === 'running'
  }

  function updateProgress(
    target: TrackKeySource,
    taskId: number,
    stage: OfflineMvImportStage,
    percent: number,
    receivedBytes?: number,
  ) {
    if (!isCurrent(target, taskId)) return
    const task = tasks.value[trackKey(target)]
    task.stage = stage
    task.percent = percent
    if (receivedBytes !== undefined) task.receivedBytes = receivedBytes
  }

  /** 失败终态：记录错误，会话内存续存（面板红字 + 可取消清除重试） */
  function failTask(target: TrackKeySource, taskId: number, error: string) {
    if (!isCurrent(target, taskId)) return
    const task = tasks.value[trackKey(target)]
    task.status = 'failed'
    task.stage = null
    task.error = error
  }

  /** 成功终态：删除记录（结果已由 offlineMvStore 落库） */
  function finishTask(target: TrackKeySource, taskId: number) {
    if (!isCurrent(target, taskId)) return
    delete tasks.value[trackKey(target)]
  }

  /** 用户取消（仅 running 生效）：先删记录（UI 立即恢复 + 代次作废迟到结果），再调 cancel 句柄协作停止底层（abort 扫描 / Rust 停读盘）。
   * saving 阶段不可取消：写盘已经开始，取消回滚不了副作用，只会造成"UI 说取消了实际已导入"，所以 UI 那边也同步把取消按钮藏了 */
  function cancelTask(track: TrackKeySource) {
    const key = trackKey(track)
    const task = tasks.value[key]
    if (!task || task.status !== 'running' || task.stage === 'saving') return
    delete tasks.value[key]
    task.cancel()
  }

  /** 清除失败态（面板"清除"按钮），之后可重新导入 */
  function clearFailed(track: TrackKeySource) {
    const key = trackKey(track)
    if (tasks.value[key]?.status === 'failed') {
      delete tasks.value[key]
    }
  }

  /** 退出链统一作废：flushAll 开始前同步清空校验中/失败态的任务并协作停止底层，此后迟到的扫描 resolve 都被 isCurrent 拦住，不会在退出 flush 期间落盘。
   * saving 阶段的任务例外，保留不动：提交是不可撤销的线性化点，候选事务已经在 mv 保存队列里了，退出 flush 会排在它后面等它完成，结果保留（"退出即作废"只管还没进提交的） */
  function cancelAllTasks() {
    for (const key of Object.keys(tasks.value)) {
      const task = tasks.value[key]
      if (task.status === 'running' && task.stage === 'saving') continue
      delete tasks.value[key]
      if (task.status === 'running') task.cancel()
    }
  }

  return {
    tasks,
    getTask,
    beginTask,
    isCurrent,
    updateProgress,
    failTask,
    finishTask,
    cancelTask,
    clearFailed,
    cancelAllTasks,
  }
})
