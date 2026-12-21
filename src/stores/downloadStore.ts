import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import { getProvider, selectedQuality } from '@/services/cloudProviders'
import { loadAppData, saveAppData } from '@/services/appData'
import { registerFlush } from '@/services/flushRegistry'
import { DOWNLOAD_PROGRESS_EVENT, listenTauri } from '@/services/tauriEvents'
import {
  cancelDownload,
  deleteDownloadedFile,
  downloadSong,
  getDownloadedFile,
  pauseDownload,
  resumeDownload,
} from '@/services/tauriCommands'
import { useLibraryStore } from '@/stores/libraryStore'
import { usePlayerStore } from '@/stores/playerStore'
import { useSessionStore } from '@/stores/sessionStore'
import { trackKey } from '@/utils/trackKey'
import { buildDownloadFilename } from '@/utils/downloadFilename'
import { debugFileLog } from '@/utils/debug'
import type { DownloadProgressEvent, DownloadTask } from '@/types/download'
import type { Track } from '@/types/track'

const STALL_TIMEOUT_MS = 45_000
const STALL_CHECK_MS = 5_000
const ACTIVE_STATUSES = new Set<DownloadTask['status']>([
  'queued', 'resolving', 'running', 'paused', 'canceling',
])

interface DownloadData {
  tasks: DownloadTask[]
}

let taskSequence = 0

export const useDownloadStore = defineStore('download', () => {
  const tasks = ref<DownloadTask[]>([])
  const queuePaused = ref(false)
  const saveFailed = ref(false)
  let workerRunning = false
  let currentTaskId: string | null = null
  let lastProgressAt = 0
  let lastUserActivityAt = Date.now()
  let stallTimer: ReturnType<typeof setInterval> | null = null
  const timeoutTaskIds = new Set<string>()
  const finalizingTaskIds = new Set<string>()
  const resolveWaiters = new Map<string, () => void>()

  const activeTasks = computed(() => tasks.value.filter(
    task => task.status !== 'completed' && task.status !== 'missing',
  ))
  const completedTasks = computed(() => tasks.value.filter(
    task => task.status === 'completed' || task.status === 'missing',
  ))

  // hydrate 读取失败（unavailable）时保持 false：本会话只读运行，空任务列表不得覆盖用户的下载记录文件（Rust 侧写禁是第二道防线）
  let persistAllowed = false

  function persist(): Promise<boolean> {
    if (!persistAllowed) {
      saveFailed.value = true
      return Promise.resolve(false)
    }
    return saveAppData('download_tasks', { tasks: tasks.value } satisfies DownloadData).then(ok => {
      saveFailed.value = !ok
      return ok
    })
  }

  function taskFor(track: Track | null, _quality?: string): DownloadTask | null {
    if (!track || track.source === 'local') return null
    const key = trackKey(track)
    return tasks.value.find(task => task.trackKey === key) ?? null
  }

  function currentStatus(taskId: string): DownloadTask['status'] | null {
    return tasks.value.find(task => task.taskId === taskId)?.status ?? null
  }

  function nextTaskId(): string {
    taskSequence++
    return `dl_${Date.now().toString(36)}_${taskSequence.toString(36)}`
  }

  async function enqueue(track: Track): Promise<'queued' | 'busy' | 'completed' | 'unsupported'> {
    if (track.source === 'local') return 'unsupported'
    // 下载源就是播放源，provider 在即可下载，不再单独声明下载能力
    const provider = getProvider(track.source)
    if (!provider) return 'unsupported'
    // 档位按曲目所属插件取，在入队这一刻定下来记进任务（之后改音质不影响已入队的）
    const quality = selectedQuality(provider)

    const existing = taskFor(track)
    if (existing?.status === 'completed') return 'completed'
    if (existing && ACTIVE_STATUSES.has(existing.status)) return 'busy'
    if (existing) {
      Object.assign(existing, {
        source: track.source,
        trackId: track.id,
        trackKey: trackKey(track),
        title: track.title,
        artist: track.artist,
        artistNames: track.artists?.map(artist => artist.name),
        album: track.album,
        coverUrl: track.coverUrl,
        quality,
        status: 'queued',
        progress: 0,
        receivedBytes: 0,
        totalBytes: null,
        filename: null,
        filePath: null,
        manifestPresent: false,
        error: '',
        completedAt: null,
      } satisfies Partial<DownloadTask>)
    } else {
      tasks.value.push({
        taskId: nextTaskId(),
        trackKey: trackKey(track),
        source: track.source,
        trackId: track.id,
        title: track.title,
        artist: track.artist,
        artistNames: track.artists?.map(artist => artist.name),
        album: track.album,
        coverUrl: track.coverUrl,
        quality,
        status: 'queued',
        progress: 0,
        receivedBytes: 0,
        totalBytes: null,
        filename: null,
        filePath: null,
        manifestPresent: false,
        error: '',
        createdAt: Date.now(),
        completedAt: null,
      })
    }
    void persist()
    // 入队不改队列级暂停意图。用户明确暂停后，新任务只排队，等他再次点开始。
    if (!queuePaused.value) void processQueue()
    return 'queued'
  }

  async function runTask(task: DownloadTask) {
    const provider = getProvider(task.source)
    if (!provider) {
      task.status = 'failed'
      task.error = '该来源当前不可用'
      void debugFileLog('download', 'unsupported', { taskId: task.taskId, source: task.source })
      return
    }

    try {
      task.status = 'resolving'
      task.error = ''
      currentTaskId = task.taskId
      lastProgressAt = Date.now()
      void debugFileLog('download', 'started', {
        taskId: task.taskId,
        source: task.source,
        quality: task.quality,
      })
      await persist()
      const interrupted = new Promise<null>(resolve => {
        resolveWaiters.set(task.taskId, () => resolve(null))
      })
      const stream = await Promise.race([
        provider.getStreamUrl(task.trackId, task.quality),
        interrupted,
      ])
      resolveWaiters.delete(task.taskId)
      if (currentStatus(task.taskId) === 'canceling') {
        tasks.value = tasks.value.filter(item => item.taskId !== task.taskId)
        void debugFileLog('download', 'canceled', { taskId: task.taskId, source: task.source })
        return
      }
      const statusAfterResolve = currentStatus(task.taskId)
      if (statusAfterResolve !== 'resolving') {
        if (statusAfterResolve === 'failed') {
          void debugFileLog('download', 'timed-out', { taskId: task.taskId, source: task.source })
        }
        return
      }
      if (queuePaused.value) {
        task.status = 'queued'
        return
      }
      if (stream === undefined) {
        task.status = 'interrupted'
        task.error = '来源状态已变化，请重试'
        return
      }
      if (stream !== null && 'unavailableReason' in stream) {
        // 插件说了放不了、为什么（比如没有播放权限），原因直接给用户看
        task.status = 'failed'
        task.error = stream.unavailableReason
        void debugFileLog('download', 'stream-unavailable', {
          taskId: task.taskId,
          source: task.source,
          reason: stream.unavailableReason,
        })
        return
      }
      if (!stream?.url) {
        task.status = 'failed'
        task.error = '获取下载链接失败'
        void debugFileLog('download', 'stream-unavailable', {
          taskId: task.taskId,
          source: task.source,
        })
        return
      }

      const extension = /^[a-z0-9]{1,8}$/i.test(stream.type ?? '') ? stream.type! : 'mp3'
      const filename = buildDownloadFilename(
        task.title,
        task.artist,
        task.artistNames,
        extension,
      )
      task.status = 'running'
      task.totalBytes = stream.size && stream.size > 0 ? stream.size : null
      lastProgressAt = Date.now()
      const result = await downloadSong(task.taskId, stream.url, filename, task.totalBytes)
      task.progress = 100
      task.receivedBytes = result.size
      task.totalBytes = result.size
      task.filename = result.filename
      task.filePath = result.path
      task.manifestPresent = true
      task.error = ''
      finalizingTaskIds.add(task.taskId)
      try {
        const imported = await useLibraryStore().importDownloadedFile(result.path, {
          originSource: task.source,
          originTrackId: task.trackId,
          title: task.title,
          artist: task.artist,
          album: task.album,
          coverUrl: task.coverUrl,
        })
        // 三态分开说：persist-failed 是进了内存没落盘，stale 是压根没入库（导入期间用户删了东西），文案不能反着说
        if (imported === 'persist-failed') {
          task.error = '下载已完成并加入音乐库，但音乐库持久化失败，重启后可能丢失'
        } else if (imported === 'stale') {
          task.error = '下载已完成，但音乐库当时正在变更，未自动加入音乐库（文件还在，可手动添加或重扫）'
        }
      } catch (error) {
        // 文件下载已经成功；入库失败只作为警告，不改变下载任务终态。
        task.error = `下载已完成，但导入本地音乐库失败：${String(error)}`
      }
      // 入库尝试结束后才暴露 completed，避免用户立即删除与迟到的入库响应打架。
      task.status = 'completed'
      task.completedAt = Date.now()
      void debugFileLog('download', 'completed', {
        taskId: task.taskId,
        source: task.source,
        bytes: result.size,
        libraryWarning: task.error !== '',
      })
    } catch (error) {
      resolveWaiters.delete(task.taskId)
      if (timeoutTaskIds.delete(task.taskId)) {
        task.status = 'failed'
        task.error = '长时间无下载进度，任务已自动取消'
        void debugFileLog('download', 'timed-out', { taskId: task.taskId, source: task.source })
      } else if (currentStatus(task.taskId) === 'canceling' || String(error).includes('DOWNLOAD_CANCELED')) {
        tasks.value = tasks.value.filter(item => item.taskId !== task.taskId)
        void debugFileLog('download', 'canceled', { taskId: task.taskId, source: task.source })
      } else {
        task.status = 'failed'
        task.error = String(error)
        void debugFileLog('download', 'failed', {
          taskId: task.taskId,
          source: task.source,
          errorType: typeof error,
        })
      }
    } finally {
      finalizingTaskIds.delete(task.taskId)
      currentTaskId = null
    }
  }

  async function processQueue() {
    if (workerRunning || queuePaused.value) return
    workerRunning = true
    try {
      while (!queuePaused.value) {
        const next = tasks.value.find(task => task.status === 'queued')
        if (!next) break
        await runTask(next)
        await persist()
      }
    } finally {
      workerRunning = false
    }
  }

  async function startQueue() {
    queuePaused.value = false
    const paused = tasks.value.find(task => task.status === 'paused')
    if (paused) {
      try {
        await resumeDownload(paused.taskId)
        paused.status = 'running'
        lastProgressAt = Date.now()
      } catch (error) {
        queuePaused.value = true
        paused.error = String(error)
        await persist()
        return
      }
    }
    for (const task of tasks.value) {
      if (task.status === 'failed' || task.status === 'interrupted') {
        task.status = 'queued'
        task.error = ''
        task.progress = 0
        task.receivedBytes = 0
      }
    }
    void persist()
    void processQueue()
  }

  async function pauseQueue() {
    queuePaused.value = true
    const running = tasks.value.find(task => task.status === 'running'
      && !finalizingTaskIds.has(task.taskId))
    if (running) {
      try {
        await pauseDownload(running.taskId)
        running.status = 'paused'
      } catch (error) {
        queuePaused.value = false
        running.error = String(error)
      }
      await persist()
    }
  }

  async function cancelTask(taskId: string) {
    const task = tasks.value.find(item => item.taskId === taskId)
    if (!task || task.status === 'completed' || finalizingTaskIds.has(taskId)) return
    if (task.status === 'canceling') return
    if (task.status === 'running' || task.status === 'paused') {
      const previousStatus = task.status
      task.status = 'canceling'
      try {
        await cancelDownload(taskId)
      } catch (error) {
        task.status = previousStatus
        task.error = String(error)
      }
    } else if (task.status === 'resolving') {
      task.status = 'canceling'
      resolveWaiters.get(taskId)?.()
    } else {
      tasks.value = tasks.value.filter(item => item.taskId !== taskId)
    }
    await persist()
  }

  async function clearActiveTasks() {
    queuePaused.value = true
    const taskIds = activeTasks.value.map(task => task.taskId)
    for (const taskId of taskIds) await cancelTask(taskId)
    await persist()
  }

  async function deleteCompletedTask(taskId: string): Promise<boolean> {
    const task = tasks.value.find(item => item.taskId === taskId
      && (item.status === 'completed' || item.status === 'missing'))
    if (!task) return false
    const player = usePlayerStore()
    const library = useLibraryStore()
    const session = useSessionStore()
    // 等播放引擎把这个文件的句柄全放掉再删：解码线程还开着它的话，删除不一定删得干净
    const released = task.filePath ? await player.releaseLocalFile(task.filePath) : null
    try {
      // missing 表示 Rust 安全清单已无可删除目标，只清理前端失效引用，绝不信任前端路径发起任意删除
      let path = task.filePath
      if (task.status !== 'missing' || task.manifestPresent) {
        try {
          path = (await deleteDownloadedFile(taskId)).path
        } catch (deleteError) {
          // 运行中安全清单被外部移除：重新向 Rust 求证；仅确认已无授权记录时降级为清内部引用
          const info = await getDownloadedFile(taskId)
          if (info !== null) throw deleteError
          task.manifestPresent = false
        }
      }
      // 路径以 Rust 回执为准（清单里那条才是真被删掉的），事务身份沿用出门时那张凭据：收尾要按它撤自己的释放令牌，别动别的文件正在进行的删除。task.filePath 为空时压根没发起过释放事务，凭据按"不持有令牌"构造（-1，同 releaseLocalFile 对非当前曲的返回）。
      // 续不续播由 purgeLocalFile 现读播放意图决定，不看删除发起时的状态
      if (path) player.purgeLocalFile({ ...(released ?? { wasCurrent: false, gen: -1 }), filePath: path })
      const librarySaved = path ? await library.removeDeletedFile(path) : true
      tasks.value = tasks.value.filter(item => item.taskId !== taskId)
      const tasksSaved = await persist()
      await session.flush()
      saveFailed.value = !librarySaved || !tasksSaved
      return true
    } catch (error) {
      if (released) player.restoreReleasedLocalFile(released)
      task.error = String(error)
      return false
    }
  }

  async function reconcileCompleted() {
    let changed = false
    for (const task of tasks.value) {
      if (task.status !== 'completed') continue
      const info = await getDownloadedFile(task.taskId)
      if (!info?.exists) {
        task.status = 'missing'
        task.manifestPresent = info !== null
        task.error = '本地文件已不存在'
        changed = true
      } else {
        task.filePath = info.path
        task.manifestPresent = true
        task.receivedBytes = info.size ?? task.receivedBytes
        task.totalBytes = info.size ?? task.totalBytes
      }
    }
    if (changed) await persist()
  }

  async function hydrate() {
    const result = await loadAppData<DownloadData>('download_tasks')
    if (result.status === 'unavailable') {
      // 下载记录读取失败：只读运行（新下载仍可用但记录不落盘），saveFailed 界面可见
      saveFailed.value = true
    } else {
      persistAllowed = true
      const data = result.status === 'loaded' ? result.data : null
      tasks.value = Array.isArray(data?.tasks) ? data.tasks : []
    }
    let changed = false
    for (const task of tasks.value) {
      task.manifestPresent ??= false
      if (ACTIVE_STATUSES.has(task.status)) {
        task.status = 'interrupted'
        task.error = '上次下载被中断'
        changed = true
      }
    }
    if (changed) await persist()
    await reconcileCompleted()

    const win = window as unknown as {
      __download_progress_unlisten?: () => void
      __download_activity_handler?: () => void
    }
    win.__download_progress_unlisten?.()
    win.__download_progress_unlisten = await listenTauri<DownloadProgressEvent>(DOWNLOAD_PROGRESS_EVENT, event => {
      const task = tasks.value.find(item => item.taskId === event.payload.taskId)
      if (!task || (task.status !== 'running' && task.status !== 'paused')) return
      task.receivedBytes = event.payload.receivedBytes
      task.totalBytes = event.payload.totalBytes ?? task.totalBytes
      task.progress = task.totalBytes && task.totalBytes > 0
        ? Math.min(100, event.payload.receivedBytes / task.totalBytes * 100)
        : 0
      lastProgressAt = Date.now()
    })

    if (win.__download_activity_handler) {
      document.removeEventListener('pointerdown', win.__download_activity_handler, true)
      document.removeEventListener('keydown', win.__download_activity_handler, true)
    }
    win.__download_activity_handler = () => { lastUserActivityAt = Date.now() }
    document.addEventListener('pointerdown', win.__download_activity_handler, true)
    document.addEventListener('keydown', win.__download_activity_handler, true)

    if (stallTimer) clearInterval(stallTimer)
    stallTimer = setInterval(() => {
      const now = Date.now()
      if (!currentTaskId
        || now - lastProgressAt < STALL_TIMEOUT_MS
        || now - lastUserActivityAt < STALL_TIMEOUT_MS) return
      const task = tasks.value.find(item => item.taskId === currentTaskId)
      if (!task || (task.status !== 'running' && task.status !== 'resolving')) return
      if (finalizingTaskIds.has(task.taskId)) return
      if (task.status === 'resolving') {
        task.status = 'failed'
        task.error = '长时间无下载进度，任务已自动取消'
        resolveWaiters.get(task.taskId)?.()
        void persist()
      } else {
        timeoutTaskIds.add(task.taskId)
        task.status = 'canceling'
        void cancelDownload(task.taskId)
      }
    }, STALL_CHECK_MS)
    // 只读会话不注册退出 flush：persist 已被闸住，注册也只会空转
    if (persistAllowed) registerFlush('downloads', async () => { await persist() })
  }

  return {
    tasks,
    activeTasks,
    completedTasks,
    queuePaused,
    saveFailed,
    taskFor,
    enqueue,
    startQueue,
    pauseQueue,
    cancelTask,
    clearActiveTasks,
    deleteCompletedTask,
    hydrate,
  }
})
