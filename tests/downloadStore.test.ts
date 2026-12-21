import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import type { Track } from '@/types/track'

const mocks = vi.hoisted(() => {
  const releaseToken = Symbol('release')
  return {
    getProvider: vi.fn(),
    selectedQuality: vi.fn((): string => 'standard'),
    getStreamUrl: vi.fn(),
    downloadSong: vi.fn(),
    pauseDownload: vi.fn(async () => undefined),
    cancelDownload: vi.fn(async () => undefined),
    deleteDownloadedFile: vi.fn(),
    getDownloadedFile: vi.fn(),
    saveAppData: vi.fn(async () => true),
    releaseToken,
    releaseLocalFile: vi.fn(() => ({ filePath: '', wasCurrent: true, releaseToken, playGenAtRelease: 1 })),
    restoreReleasedLocalFile: vi.fn(),
    purgeLocalFile: vi.fn(),
    removeDeletedFile: vi.fn(async () => true),
    // 返回类型跟生产签名写全，别按默认返回值推成单一结果。
    // 推窄了的话另外两态的用例连喂都喂不进来，而那两态本来就有用例在盯着
    importDownloadedFile: vi.fn(
      async (): Promise<'saved' | 'persist-failed' | 'stale'> => 'saved',
    ),
    sessionFlush: vi.fn(async () => undefined),
    loadAppData: vi.fn(async (_name: string) => ({ status: 'missing' as const })),
    tauriListen: vi.fn(
      async (_event: string, _handler: (event: { payload: unknown }) => void): Promise<() => void> => () => {},
    ),
  }
})

vi.mock('@/services/cloudProviders', () => ({
  getProvider: mocks.getProvider,
  selectedQuality: mocks.selectedQuality,
}))
vi.mock('@/services/appData', () => ({
  loadAppData: mocks.loadAppData,
  saveAppData: mocks.saveAppData,
}))
vi.mock('@/services/flushRegistry', () => ({ registerFlush: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: mocks.tauriListen }))
vi.mock('@/stores/playerStore', () => ({
  usePlayerStore: () => ({
    releaseLocalFile: mocks.releaseLocalFile,
    restoreReleasedLocalFile: mocks.restoreReleasedLocalFile,
    purgeLocalFile: mocks.purgeLocalFile,
  }),
  noReleaseCredential: (filePath: string) => ({ filePath, wasCurrent: false }),
  withReleasedFilePath: (released: { filePath: string; wasCurrent: boolean }, filePath: string) =>
    released.wasCurrent ? { ...released, filePath } : { filePath, wasCurrent: false },
}))
vi.mock('@/stores/libraryStore', () => ({
  useLibraryStore: () => ({
    removeDeletedFile: mocks.removeDeletedFile,
    importDownloadedFile: mocks.importDownloadedFile,
  }),
}))
vi.mock('@/stores/sessionStore', () => ({
  useSessionStore: () => ({ flush: mocks.sessionFlush }),
}))
vi.mock('@/services/tauriCommands', () => ({
  downloadSong: mocks.downloadSong,
  pauseDownload: mocks.pauseDownload,
  resumeDownload: vi.fn(async () => undefined),
  cancelDownload: mocks.cancelDownload,
  getDownloadedFile: mocks.getDownloadedFile,
  deleteDownloadedFile: mocks.deleteDownloadedFile,
}))

import { useDownloadStore } from '@/stores/downloadStore'
import { resetTauriSingletonListenersForTest } from '@/services/tauriEvents'

function track(id: string): Track {
  return {
    id,
    title: `song-${id}`,
    artist: 'artist',
    album: 'album',
    duration: 180,
    filePath: '',
    source: 'demo',
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(res => { resolve = res })
  return { promise, resolve }
}

describe('downloadStore 串行下载', () => {
  beforeEach(() => {
    resetTauriSingletonListenersForTest()
    setActivePinia(createPinia())
    vi.clearAllMocks()
    mocks.selectedQuality.mockReturnValue('standard')
    mocks.getProvider.mockReturnValue({
      capabilities: { download: true },
      getStreamUrl: mocks.getStreamUrl,
    })
    mocks.getStreamUrl.mockImplementation(async (id: string) => ({
      url: `https://example.com/${id}.flac`,
      br: 1000,
      type: 'flac',
      size: 2048,
    }))
    mocks.downloadSong.mockImplementation(async (taskId: string, _url: string, filename: string) => ({
      path: `C:\\downloads\\${taskId}.flac`,
      filename,
      size: 2048,
    }))
    mocks.getDownloadedFile.mockResolvedValue(null)
    mocks.deleteDownloadedFile.mockResolvedValue({
      path: 'C:\\downloads\\song.flac',
      deleted: true,
      alreadyMissing: false,
    })
  })

  it('完成后保存实际文件信息，重复点击不再次下载', async () => {
    const downloads = useDownloadStore()
    expect(await downloads.enqueue(track('1'))).toBe('queued')

    await vi.waitFor(() => expect(downloads.completedTasks).toHaveLength(1))
    expect(downloads.completedTasks[0]).toMatchObject({
      trackKey: 'demo:1',
      status: 'completed',
      progress: 100,
      filename: 'artist - song-1.flac',
      totalBytes: 2048,
    })
    expect(await downloads.enqueue(track('1'))).toBe('completed')
    expect(mocks.downloadSong).toHaveBeenCalledTimes(1)
  })

  it('下载完成后立即用任务展示信息导入本地音乐库', async () => {
    const downloads = useDownloadStore()
    const sourceTrack = {
      ...track('11'),
      title: 'cloud title',
      artist: 'cloud artist',
      album: 'cloud album',
      coverUrl: 'https://example.com/cover.jpg',
    }

    await downloads.enqueue(sourceTrack)

    await vi.waitFor(() => expect(mocks.importDownloadedFile).toHaveBeenCalledWith(
      expect.stringMatching(/\\downloads\\.+\.flac$/),
      {
        originSource: 'demo',
        originTrackId: '11',
        title: 'cloud title',
        artist: 'cloud artist',
        album: 'cloud album',
        coverUrl: 'https://example.com/cover.jpg',
      },
    ))
  })

  it('队列暂停后新增任务只排队，不擅自恢复用户暂停意图', async () => {
    const downloads = useDownloadStore()
    await downloads.pauseQueue()

    expect(downloads.queuePaused).toBe(true)
    expect(await downloads.enqueue(track('paused-add'))).toBe('queued')
    expect(downloads.queuePaused).toBe(true)
    expect(downloads.tasks[0]?.status).toBe('queued')
    expect(mocks.downloadSong).not.toHaveBeenCalled()
  })

  it('本地入库结束前不暴露 completed，避免删除后迟到入库', async () => {
    const imported = deferred<'saved' | 'persist-failed' | 'stale'>()
    mocks.importDownloadedFile.mockReturnValueOnce(imported.promise)
    const downloads = useDownloadStore()

    await downloads.enqueue(track('13'))

    await vi.waitFor(() => expect(mocks.importDownloadedFile).toHaveBeenCalledTimes(1))
    expect(downloads.tasks[0]?.status).toBe('running')
    expect(downloads.completedTasks).toHaveLength(0)

    await downloads.pauseQueue()
    await downloads.cancelTask(downloads.tasks[0]!.taskId)
    expect(mocks.pauseDownload).not.toHaveBeenCalled()
    expect(mocks.cancelDownload).not.toHaveBeenCalled()
    expect(downloads.tasks[0]?.status).toBe('running')

    imported.resolve('saved')
    await vi.waitFor(() => expect(downloads.tasks[0]?.status).toBe('completed'))
  })

  it('本地入库失败不污染下载成功状态，并留下明确警告', async () => {
    mocks.importDownloadedFile.mockRejectedValueOnce(new Error('metadata unreadable'))
    const downloads = useDownloadStore()

    await downloads.enqueue(track('12'))

    await vi.waitFor(() => expect(downloads.tasks[0]?.status).toBe('completed'))
    await vi.waitFor(() => expect(downloads.tasks[0]?.error).toContain('导入本地音乐库失败'))
    expect(downloads.tasks[0]?.error).toContain('metadata unreadable')
  })

  it('入库成功但落盘失败（persist-failed）时提示重启可能丢失', async () => {
    mocks.importDownloadedFile.mockResolvedValueOnce('persist-failed')
    const downloads = useDownloadStore()

    await downloads.enqueue(track('15'))

    await vi.waitFor(() => expect(downloads.tasks[0]?.status).toBe('completed'))
    expect(downloads.tasks[0]?.error).toContain('音乐库持久化失败')
  })

  // 三态区分：stale 是"根本没进音乐库"，文案不能像 persist-failed 那样说"已加入"
  it('入库因删除作废（stale）时如实提示未加入音乐库', async () => {
    mocks.importDownloadedFile.mockResolvedValueOnce('stale')
    const downloads = useDownloadStore()

    await downloads.enqueue(track('14'))

    await vi.waitFor(() => expect(downloads.tasks[0]?.status).toBe('completed'))
    expect(downloads.tasks[0]?.error).toContain('未自动加入音乐库')
  })

  it('同曲目在途时返回 busy，且不同曲目严格串行', async () => {
    const first = deferred<{ path: string; filename: string; size: number }>()
    mocks.downloadSong
      .mockImplementationOnce(() => first.promise)
      .mockResolvedValueOnce({ path: 'C:\\downloads\\2.flac', filename: '2.flac', size: 1024 })

    const downloads = useDownloadStore()
    expect(await downloads.enqueue(track('1'))).toBe('queued')
    expect(await downloads.enqueue(track('1'))).toBe('busy')
    expect(await downloads.enqueue(track('2'))).toBe('queued')

    await vi.waitFor(() => expect(mocks.downloadSong).toHaveBeenCalledTimes(1))
    first.resolve({ path: 'C:\\downloads\\1.flac', filename: '1.flac', size: 1024 })
    await vi.waitFor(() => expect(mocks.downloadSong).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(downloads.completedTasks).toHaveLength(2))
    expect(mocks.downloadSong.mock.calls[0]?.[0]).not.toBe(mocks.downloadSong.mock.calls[1]?.[0])
  })

  // 插件宿主串行执行，带了取消组的调用会被同组后发的顶掉。下载任务跟切歌毫无关系，被顺手作废的后果是解析直接失败、任务标红，所以它一个组都不能报
  it('解析下载地址不报取消组，切歌作废不了正在跑的下载', async () => {
    const downloads = useDownloadStore()
    await downloads.enqueue(track('1'))

    await vi.waitFor(() => expect(mocks.getStreamUrl).toHaveBeenCalled())
    expect(mocks.getStreamUrl).toHaveBeenCalledWith('1', 'standard')
  })

  // 档位不再由调用方传：入队时按曲目所属插件取一次，记进任务，解析时照这个档位要
  it('入队时按所属插件取档位并记进任务', async () => {
    mocks.selectedQuality.mockReturnValue('hq')
    const downloads = useDownloadStore()
    await downloads.enqueue(track('q'))

    expect(mocks.selectedQuality).toHaveBeenCalledWith(mocks.getProvider.mock.results[0]?.value)
    expect(downloads.tasks[0]?.quality).toBe('hq')
    await vi.waitFor(() => expect(mocks.getStreamUrl).toHaveBeenCalledWith('q', 'hq'))
  })

  it('链接解析失败会结束当前任务并继续后续队列', async () => {
    mocks.getStreamUrl
      .mockRejectedValueOnce(new Error('provider failed'))
      .mockResolvedValueOnce({ url: 'https://example.com/2.mp3', br: 1000, type: 'mp3', size: 100 })

    const downloads = useDownloadStore()
    await downloads.enqueue(track('1'))
    await downloads.enqueue(track('2'))

    await vi.waitFor(() => expect(downloads.tasks.find(task => task.trackId === '1')?.status).toBe('failed'))
    await vi.waitFor(() => expect(downloads.tasks.find(task => task.trackId === '2')?.status).toBe('completed'))
  })

  it('重试旧失败任务时刷新结构化歌手并生成跨平台安全文件名', async () => {
    const downloads = useDownloadStore()
    downloads.tasks.push({
      taskId: 'dl_legacy_artist',
      trackKey: 'demo:8',
      source: 'demo',
      trackId: '8',
      title: 'old title',
      artist: 'LongestSoloEver / DayumDahlia',
      album: 'album',
      quality: 'standard',
      status: 'failed',
      progress: 0,
      receivedBytes: 0,
      totalBytes: null,
      filename: null,
      filePath: null,
      manifestPresent: false,
      error: '非法文件名',
      createdAt: 1,
      completedAt: null,
    })
    const retryTrack = {
      ...track('8'),
      title: "Open The Door (That's Not My Neighbor Song) (feat. DayumDahlia)",
      artist: 'LongestSoloEver / DayumDahlia',
      artists: [
        { id: 'a', name: 'LongestSoloEver' },
        { id: 'b', name: 'DayumDahlia' },
      ],
    }

    expect(await downloads.enqueue(retryTrack)).toBe('queued')
    await vi.waitFor(() => expect(downloads.completedTasks).toHaveLength(1))
    expect(mocks.downloadSong).toHaveBeenCalledWith(
      'dl_legacy_artist',
      'https://example.com/8.flac',
      "LongestSoloEver、DayumDahlia - Open The Door (That's Not My Neighbor Song) (feat. DayumDahlia).flac",
      2048,
    )
  })

  it('获取链接阶段取消不会等待旧请求返回，后续任务继续执行', async () => {
    const firstStream = deferred<{ url: string; br: number; type: string; size: number }>()
    mocks.getStreamUrl
      .mockImplementationOnce(() => firstStream.promise)
      .mockResolvedValueOnce({ url: 'https://example.com/2.mp3', br: 1000, type: 'mp3', size: 100 })

    const downloads = useDownloadStore()
    await downloads.enqueue(track('1'))
    await downloads.enqueue(track('2'))
    await vi.waitFor(() => expect(downloads.tasks.find(task => task.trackId === '1')?.status).toBe('resolving'))

    const firstTask = downloads.tasks.find(task => task.trackId === '1')!
    await downloads.cancelTask(firstTask.taskId)

    await vi.waitFor(() => expect(downloads.tasks.some(task => task.trackId === '1')).toBe(false))
    await vi.waitFor(() => expect(downloads.tasks.find(task => task.trackId === '2')?.status).toBe('completed'))
    expect(mocks.downloadSong).toHaveBeenCalledTimes(1)
  })

  it('运行中安全清单被外部移除时，只清内部失效引用', async () => {
    mocks.deleteDownloadedFile.mockRejectedValueOnce(new Error('下载记录不存在'))
    mocks.getDownloadedFile.mockResolvedValueOnce(null)
    const downloads = useDownloadStore()
    downloads.tasks.push({
      taskId: 'dl_external',
      trackKey: 'demo:9',
      source: 'demo',
      trackId: '9',
      title: 'song-9',
      artist: 'artist',
      album: 'album',
      quality: 'lossless',
      status: 'completed',
      progress: 100,
      receivedBytes: 1024,
      totalBytes: 1024,
      filename: 'song.flac',
      filePath: 'C:\\downloads\\song.flac',
      manifestPresent: true,
      error: '',
      createdAt: 1,
      completedAt: 2,
    })

    expect(await downloads.deleteCompletedTask('dl_external')).toBe(true)
    expect(mocks.getDownloadedFile).toHaveBeenCalledWith('dl_external')
    // 收尾拿的是出门时那张凭据（带令牌身份与释放代次），路径以回执为准
    expect(mocks.purgeLocalFile).toHaveBeenCalledWith(
      expect.objectContaining({ filePath: 'C:\\downloads\\song.flac', releaseToken: mocks.releaseToken, playGenAtRelease: 1 }),
    )
    expect(downloads.tasks).toHaveLength(0)
  })

  it('删除成功但没发起过释放事务：凭据按不持有令牌构造', async () => {
    mocks.deleteDownloadedFile.mockResolvedValueOnce({
      path: 'C:\\downloads\\song.flac',
      deleted: true,
      alreadyMissing: false,
    })
    const downloads = useDownloadStore()
    downloads.tasks.push({
      taskId: 'dl_nofile',
      trackKey: 'demo:11',
      source: 'demo',
      trackId: '11',
      title: 'song-11',
      artist: 'artist',
      album: 'album',
      quality: 'lossless',
      status: 'completed',
      progress: 100,
      receivedBytes: 1024,
      totalBytes: 1024,
      filename: 'song.flac',
      filePath: null,
      manifestPresent: false,
      error: '',
      createdAt: 1,
      completedAt: 2,
    })

    expect(await downloads.deleteCompletedTask('dl_nofile')).toBe(true)
    expect(mocks.releaseLocalFile).not.toHaveBeenCalled()
    expect(mocks.purgeLocalFile).toHaveBeenCalledWith({ filePath: 'C:\\downloads\\song.flac', wasCurrent: false })
  })

  // 删除失败且清单里记录还在：把文件还给播放器，让它按最新意图恢复
  it('删除失败且记录仍在时把文件还给播放器', async () => {
    mocks.deleteDownloadedFile.mockRejectedValueOnce(new Error('删除下载文件失败: 占用中'))
    mocks.getDownloadedFile.mockResolvedValueOnce({ path: 'C:\\downloads\\song.flac', exists: true, size: 1024 })
    const downloads = useDownloadStore()
    downloads.tasks.push({
      taskId: 'dl_busy',
      trackKey: 'demo:10',
      source: 'demo',
      trackId: '10',
      title: 'song-10',
      artist: 'artist',
      album: 'album',
      quality: 'lossless',
      status: 'completed',
      progress: 100,
      receivedBytes: 1024,
      totalBytes: 1024,
      filename: 'song.flac',
      filePath: 'C:\\downloads\\song.flac',
      manifestPresent: true,
      error: '',
      createdAt: 1,
      completedAt: 2,
    })

    expect(await downloads.deleteCompletedTask('dl_busy')).toBe(false)
    expect(mocks.restoreReleasedLocalFile).toHaveBeenCalledTimes(1)
    expect(mocks.purgeLocalFile).not.toHaveBeenCalled()
    expect(downloads.tasks).toHaveLength(1) // 任务留着，用户能重试
  })

  it('文件被外部删除但安全清单仍在时，由 Rust 撤销清单', async () => {
    mocks.deleteDownloadedFile.mockResolvedValueOnce({
      path: 'C:\\downloads\\missing.flac',
      deleted: false,
      alreadyMissing: true,
    })
    const downloads = useDownloadStore()
    downloads.tasks.push({
      taskId: 'dl_missing',
      trackKey: 'demo:10',
      source: 'demo',
      trackId: '10',
      title: 'song-10',
      artist: 'artist',
      album: 'album',
      quality: 'lossless',
      status: 'missing',
      progress: 100,
      receivedBytes: 1024,
      totalBytes: 1024,
      filename: 'missing.flac',
      filePath: 'C:\\downloads\\missing.flac',
      manifestPresent: true,
      error: '本地文件已不存在',
      createdAt: 1,
      completedAt: 2,
    })

    expect(await downloads.deleteCompletedTask('dl_missing')).toBe(true)
    expect(mocks.deleteDownloadedFile).toHaveBeenCalledWith('dl_missing')
    expect(mocks.getDownloadedFile).not.toHaveBeenCalled()
  })

  it('并发 hydrate 两次：仅后一次进度监听生效，前一次 unlisten 被调', async () => {
    vi.useFakeTimers()
    const win: Record<string, unknown> = {}
    vi.stubGlobal('window', win)
    vi.stubGlobal('document', { addEventListener: vi.fn(), removeEventListener: vi.fn() })
    const handlers: Array<(event: { payload: unknown }) => void> = []
    const unlistens = [vi.fn(), vi.fn()]
    let releaseSecond: () => void = () => {}
    mocks.tauriListen
      .mockImplementationOnce(async (_event, handler) => {
        handlers.push(handler)
        return unlistens[0]
      })
      .mockImplementationOnce((_event, handler) => {
        handlers.push(handler)
        return new Promise(resolve => {
          releaseSecond = () => resolve(unlistens[1])
        })
      })
    try {
      const downloads = useDownloadStore()
      const first = downloads.hydrate()
      const second = downloads.hydrate()
      await first
      expect(handlers).toHaveLength(2)
      expect(unlistens[0]).toHaveBeenCalledTimes(1)
      expect(Object.keys(win)).toEqual(['__download_activity_handler'])

      releaseSecond()
      await second
      expect(unlistens[1]).not.toHaveBeenCalled()
    } finally {
      resetTauriSingletonListenersForTest()
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })
})
