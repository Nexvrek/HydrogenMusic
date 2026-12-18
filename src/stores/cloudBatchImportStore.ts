import { defineStore } from 'pinia'
import { computed, reactive, ref } from 'vue'

import {
  collectTracksToTargets,
  formatBatchCollectionResultMessages,
  formatBatchCollectionResults,
  type BatchCollectionReport,
  type BatchCollectionStores,
  type CollectionTarget,
  type CollectionTargetResult,
} from '@/services/batchCollections'
import { useNoticeStore } from '@/stores/noticeStore'
import type { Track } from '@/types/track'
import { errorFileLog } from '@/utils/debug'
import { trackKey } from '@/utils/trackKey'

/** 缺失的歌最多逐条提示几首，其余合成一条 */
const MAX_MISSING_NOTICES = 3
/** 缺失汇总日志里带几首的明细。日志单个字段截到 300 字符，带多了也看不到 */
const MAX_MISSING_LOG_SAMPLES = 5

export type CloudBatchImportMode =
  | { kind: 'selected-targets'; targets: CollectionTarget[] }
  | { kind: 'new-playlist'; name: string }

export interface CloudBatchLoadResult {
  tracks: Track[]
  /** 歌手取数允许返回已拿到的部分，但必须交给用户决定，不能静默当完整结果导入。 */
  partial?: { reason: string }
}

export interface CloudBatchImportRequest {
  pluginId: string
  /** 同一个来源请求共享 loader Promise，调用方应使用稳定的来源类型与 id 拼这个键。 */
  sourceKey: string
  sourceLabel: string
  mode: CloudBatchImportMode
  loader: () => Promise<CloudBatchLoadResult>
  /** 专辑缺失行在取数前已经是确定事实，通知且不进入添加集合。 */
  missing?: Array<{ title: string; reason: string }>
  stores: BatchCollectionStores & {
    playlist: BatchCollectionStores['playlist'] & {
      importTracks(name: string, tracks: Track[]): string | null
    }
  }
}

export type CloudBatchTaskStatus = 'queued' | 'loading' | 'waiting-decision' | 'saving' | 'completed' | 'failed'

export interface CloudBatchImportTask {
  id: number
  pluginId: string
  sourceKey: string
  sourceLabel: string
  mode: CloudBatchImportMode
  status: CloudBatchTaskStatus
  report: BatchCollectionReport | null
}

export interface CloudBatchPendingDecision {
  taskId: number
  pluginId: string
  sourceLabel: string
  count: number
  reason: string
}

interface DecisionGate {
  resolve(confirmed: boolean): void
}

function failedReport(targets: CollectionTarget[], reason: string): BatchCollectionReport {
  const results: CollectionTargetResult[] = targets.map(target => ({ target, status: 'failure', count: 0, reason }))
  return { results, message: formatBatchCollectionResults(results) }
}

export const useCloudBatchImportStore = defineStore('cloudBatchImport', () => {
  const tasks = ref<CloudBatchImportTask[]>([])
  const pendingDecisions = ref<CloudBatchPendingDecision[]>([])
  const pluginTails = new Map<string, Promise<void>>()
  const sharedLoads = new Map<string, Promise<CloudBatchLoadResult>>()
  const decisionGates = new Map<number, DecisionGate>()
  let nextTaskId = 1

  const activeCount = computed(() => tasks.value.filter(task =>
    task.status === 'queued' || task.status === 'loading' || task.status === 'waiting-decision' || task.status === 'saving').length)

  function targetsOf(mode: CloudBatchImportMode): CollectionTarget[] {
    if (mode.kind === 'selected-targets') return mode.targets
    return [{ kind: 'playlist', id: '', name: mode.name }]
  }

  function loadShared(request: CloudBatchImportRequest): Promise<CloudBatchLoadResult> {
    const key = `${request.pluginId}:${request.sourceKey}`
    const existing = sharedLoads.get(key)
    if (existing) return existing
    const load = request.loader().finally(() => {
      if (sharedLoads.get(key) === load) sharedLoads.delete(key)
    })
    sharedLoads.set(key, load)
    return load
  }

  function waitForDecision(task: CloudBatchImportTask, partial: NonNullable<CloudBatchLoadResult['partial']>, count: number): Promise<boolean> {
    task.status = 'waiting-decision'
    pendingDecisions.value.push({
      taskId: task.id,
      pluginId: task.pluginId,
      sourceLabel: task.sourceLabel,
      count,
      reason: partial.reason,
    })
    return new Promise(resolve => decisionGates.set(task.id, { resolve }))
  }

  async function saveNewPlaylist(request: CloudBatchImportRequest, tracks: Track[]): Promise<BatchCollectionReport> {
    const mode = request.mode
    if (mode.kind !== 'new-playlist') throw new Error('任务模式不匹配')
    const id = request.stores.playlist.importTracks(mode.name, tracks)
    if (id === null) {
      const report = failedReport(targetsOf(mode), '歌单名称为空')
      void errorFileLog('cloud-batch-import', 'new-playlist-invalid-name', { plugin: request.pluginId })
      return report
    }
    const ok = await request.stores.playlist.flush()
    const target: CollectionTarget = { kind: 'playlist', id, name: mode.name.trim() }
    const count = new Set(tracks.map(trackKey)).size
    const result: CollectionTargetResult = ok
      ? { target, status: 'success', count }
      : { target, status: 'failure', count, reason: '歌单数据保存失败' }
    if (!ok) void errorFileLog('cloud-batch-import', 'new-playlist-flush-failed', {
      plugin: request.pluginId,
      count,
    })
    return { results: [result], message: formatBatchCollectionResults([result]) }
  }

  async function runTask(
    request: CloudBatchImportRequest,
    task: CloudBatchImportTask,
    queuedSharedLoad?: Promise<CloudBatchLoadResult>,
  ): Promise<void> {
    const notice = useNoticeStore()
    task.status = 'loading'
    notice.push('正在加载歌曲数据')
    // 缺失的歌逐条提示几首就够了，一张专辑报上百首缺失时一首一条会把通知刷成墙；日志也只记一条，带前若干首
    const missingRows = request.missing ?? []
    for (const missing of missingRows.slice(0, MAX_MISSING_NOTICES)) {
      notice.push(`${missing.title}：${missing.reason}`, { type: 'error' })
    }
    if (missingRows.length > MAX_MISSING_NOTICES) {
      notice.push(`另有 ${missingRows.length - MAX_MISSING_NOTICES} 首无法导入`, { type: 'error' })
    }
    if (missingRows.length > 0) {
      void errorFileLog('cloud-batch-import', 'source-tracks-missing', {
        plugin: request.pluginId,
        source: request.sourceKey,
        count: missingRows.length,
        samples: missingRows
          .slice(0, MAX_MISSING_LOG_SAMPLES)
          .map(missing => `${missing.title}：${missing.reason}`)
          .join(' | '),
      })
    }
    let loaded: CloudBatchLoadResult
    try {
      loaded = await (queuedSharedLoad ?? loadShared(request))
    } catch (error) {
      const reason = '歌曲数据获取失败'
      task.report = failedReport(targetsOf(request.mode), reason)
      task.status = 'failed'
      notice.push(task.report.message, { type: 'error' })
      void errorFileLog('cloud-batch-import', 'load-failed', {
        plugin: request.pluginId,
        source: request.sourceKey,
        error: String(error),
      })
      return
    }

    if (loaded.partial) {
      const confirmed = await waitForDecision(task, loaded.partial, loaded.tracks.length)
      if (!confirmed) {
        // 用户拒绝部分结果是正常裁决，不是故障：不写 error 日志，也不把它包装成导入失败。
        task.report = null
        task.status = 'completed'
        notice.push('已取消使用部分歌曲，未添加到本地歌单')
        return
      }
    }

    task.status = 'saving'
    task.report = request.mode.kind === 'selected-targets'
      ? await collectTracksToTargets(loaded.tracks, request.mode.targets, request.stores)
      : await saveNewPlaylist(request, loaded.tracks)
    task.status = task.report.results.some(result => result.status === 'failure') ? 'failed' : 'completed'
    for (const message of formatBatchCollectionResultMessages(task.report.results)) {
      const isFailure = task.report.results.some(result => result.status === 'failure' && message.includes(result.reason))
      notice.push(message, { type: isFailure ? 'error' : 'info' })
    }
  }

  /** 同插件任务接到同一条尾链上，不同插件各有一条链，天然可以并行。 */
  function enqueue(request: CloudBatchImportRequest): number {
    const task = reactive<CloudBatchImportTask>({
      id: nextTaskId++,
      pluginId: request.pluginId,
      sourceKey: request.sourceKey,
      sourceLabel: request.sourceLabel,
      mode: request.mode,
      status: 'queued',
      report: null,
    })
    tasks.value.push(task)
    // 取数从 enqueue 时就进共享池：同插件的后续保存仍按 FIFO，但相同来源不用等前一笔保存结束才开始网络请求；不同插件同时点同一来源也能直接复用这份在途结果。
    const queuedSharedLoad = loadShared(request)
    const previous = pluginTails.get(request.pluginId) ?? Promise.resolve()
    const current = previous.catch(() => undefined).then(() => runTask(request, task, queuedSharedLoad)).finally(() => {
      if (pluginTails.get(request.pluginId) === current) pluginTails.delete(request.pluginId)
    })
    pluginTails.set(request.pluginId, current)
    return task.id
  }

  /** App 只消费队头决定，确认后当前插件 FIFO 才继续。 */
  function confirm(taskId: number): boolean {
    const gate = decisionGates.get(taskId)
    if (!gate) return false
    decisionGates.delete(taskId)
    pendingDecisions.value = pendingDecisions.value.filter(item => item.taskId !== taskId)
    gate.resolve(true)
    return true
  }

  /** 这里只放弃导入本地部分结果，不向插件或上游虚构取消请求。 */
  function cancel(taskId: number): boolean {
    const gate = decisionGates.get(taskId)
    if (!gate) return false
    decisionGates.delete(taskId)
    pendingDecisions.value = pendingDecisions.value.filter(item => item.taskId !== taskId)
    gate.resolve(false)
    return true
  }

  return { tasks, pendingDecisions, activeCount, enqueue, confirm, cancel }
})
