import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const mocks = vi.hoisted(() => {
  // 与真 settingsStore 同语义的 mock：update 真应用 patch（读改写竞态测试依赖）；
  // runExclusive 用真实串行链（读改写竞态用例的被测机制）
  let chain: Promise<unknown> = Promise.resolve()
  const settings = {
    scanFolders: [] as string[],
    scanBlacklist: [] as string[],
    update: vi.fn(async (patch: { scanFolders?: string[]; scanBlacklist?: string[] }) => {
      await new Promise(resolve => setTimeout(resolve, 0)) // 模拟 IPC 往返窗口
      if (patch.scanFolders) settings.scanFolders = patch.scanFolders
      if (patch.scanBlacklist) settings.scanBlacklist = patch.scanBlacklist
    }),
    runExclusive: <T>(fn: () => Promise<T>): Promise<T> => {
      const run = chain.then(fn)
      chain = run.then(() => undefined, () => undefined)
      return run
    },
  }
  return {
    scanMusicDirectory: vi.fn(),
    getTrackMetadata: vi.fn(),
    loadAppData: vi.fn(),
    saveAppData: vi.fn(async () => true),
    errorFileLog: vi.fn(async () => {}),
    settings,
  }
})

vi.mock('@/services/tauriCommands', async importOriginal => {
  const original = await importOriginal<typeof import('@/services/tauriCommands')>()
  return {
    ...original,
    scanMusicDirectory: mocks.scanMusicDirectory,
    getTrackMetadata: mocks.getTrackMetadata,
  }
})
vi.mock('@/services/appData', () => ({
  loadAppData: mocks.loadAppData,
  saveAppData: mocks.saveAppData,
}))
vi.mock('@/stores/settingsStore', () => ({ useSettingsStore: () => mocks.settings }))
// 错误日志换成 spy：过期重扫类用例要断言"没写错误日志"
vi.mock('@/utils/debug', async importOriginal => {
  const original = await importOriginal<typeof import('@/utils/debug')>()
  return { ...original, errorFileLog: mocks.errorFileLog }
})

import { useLibraryStore } from '@/stores/libraryStore'
import { useLikeStore } from '@/stores/likeStore'
import { useNoticeStore } from '@/stores/noticeStore'
import { filterLibraryTracks } from '@/utils/librarySearch'
import { trackKey } from '@/utils/trackKey'
import type { CloudProvider } from '@/types/cloudProvider'

const filePath = 'C:\\downloads\\song.flac'
const parsedMeta = {
  id: 'local-id',
  title: 'bad filename title',
  artist: 'unknown artist',
  album: 'unknown album',
  duration: 201,
  filePath,
  trackNumber: 3,
  year: 2026,
  sampleRate: 96000,
  bitDepth: 24,
  bitrate: 3000,
  bpm: 128,
  format: 'flac',
}

// command 返回形状的包装：扫描带完整度、元数据读取带 missing 三分
const scanOk = (tracks: typeof parsedMeta[]) => ({ tracks, complete: true, unsupported: [] as string[] })
const scanPartial = (tracks: typeof parsedMeta[]) => ({ tracks, complete: false, unsupported: [] as string[] })
const metaOk = (tracks: typeof parsedMeta[]) => ({ tracks, missing: [] as string[], unsupported: [] as string[] })
type ScanPayload = ReturnType<typeof scanOk>
type MetaPayload = ReturnType<typeof metaOk>

describe('libraryStore 下载曲目', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    mocks.settings.scanFolders = []
    mocks.settings.scanBlacklist = []
    mocks.loadAppData.mockResolvedValue({ status: 'missing' })
    mocks.scanMusicDirectory.mockResolvedValue(scanOk([]))
    mocks.getTrackMetadata.mockResolvedValue(metaOk([parsedMeta]))
  })

  it('导入时用云端展示信息覆盖错误标签，并保留本地技术元数据和 extraFiles', async () => {
    const library = useLibraryStore()

    expect(await library.importDownloadedFile(filePath, {
      originSource: 'demo',
      originTrackId: '123',
      title: 'cloud title',
      artist: 'cloud artist',
      album: 'cloud album',
      coverUrl: 'https://example.com/cover.jpg',
    })).toBe('saved')

    expect(library.tracks[0]).toMatchObject({
      source: 'local',
      originSource: 'demo',
      originTrackId: '123',
      title: 'cloud title',
      artist: 'cloud artist',
      album: 'cloud album',
      coverUrl: 'https://example.com/cover.jpg',
      duration: 201,
      sampleRate: 96000,
      bitDepth: 24,
      bitrate: 3000,
      bpm: 128,
      format: 'flac',
    })
    expect(mocks.saveAppData).toHaveBeenCalledWith('library', expect.objectContaining({
      extraFiles: [filePath],
    }))
  })

  it('重新下载会解除同一本地文件的旧排除记录', async () => {
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded',
      data: {
        tracks: [],
        extraFiles: [],
        excludedKeys: ['local:local-id'],
      },
    })
    const library = useLibraryStore()
    await library.restore()

    await library.importDownloadedFile(filePath, {
      originSource: 'demo',
      originTrackId: '123',
      title: 'cloud title',
      artist: 'cloud artist',
      album: 'cloud album',
    })

    expect(library.tracks).toHaveLength(1)
    expect(mocks.saveAppData).toHaveBeenCalledWith('library', expect.objectContaining({
      excludedKeys: [],
    }))
  })

  it('rescanAll 按 filePath 保留下载来源和云端展示元数据', async () => {
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded',
      data: {
        tracks: [{
          ...parsedMeta,
          title: 'cloud title',
          artist: 'cloud artist',
          album: 'cloud album',
          coverUrl: 'https://example.com/cover.jpg',
          source: 'local',
          originSource: 'demo',
          originTrackId: '123',
        }],
        extraFiles: [filePath],
        excludedKeys: [],
      },
    })
    const library = useLibraryStore()
    await library.restore()

    await library.rescanAll()

    expect(library.tracks).toHaveLength(1)
    expect(library.tracks[0]).toMatchObject({
      source: 'local',
      originSource: 'demo',
      originTrackId: '123',
      title: 'cloud title',
      artist: 'cloud artist',
      album: 'cloud album',
      coverUrl: 'https://example.com/cover.jpg',
      duration: 201,
      sampleRate: 96000,
      bitDepth: 24,
      bitrate: 3000,
      format: 'flac',
    })
    expect(mocks.saveAppData).toHaveBeenCalledWith('library', expect.objectContaining({
      extraFiles: [filePath],
    }))
  })

  // 后台重扫期间删除扫描根：旧扫描结果整体丢弃，不复活已删根的曲目
  it('扫描期间删除目录，旧扫描结束后不写回幽灵曲目', async () => {
    mocks.settings.scanFolders = ['C:\\Music']
    let resolveScan!: (result: ScanPayload) => void
    mocks.scanMusicDirectory.mockReturnValueOnce(
      new Promise<ScanPayload>(resolve => { resolveScan = resolve }),
    )
    const library = useLibraryStore()

    const scanPromise = library.rescanAll() // 后台重扫开始，扫描悬挂
    await Promise.resolve()
    await library.removeFolder('C:\\Music') // 扫描未结束时用户删除该根
    expect(library.tracks).toHaveLength(0)

    resolveScan(scanOk([{ ...parsedMeta, filePath: 'C:\\Music\\ghost.flac' }])) // 旧扫描此刻返回
    await scanPromise

    expect(library.tracks).toHaveLength(0) // 已删根的曲目不得复活
  })

  // 删除目录 = 目录下全部消失（纯按路径，不区分所有权来源），extraFiles 同步清；目录外的曲目与手动导入记录不受影响
  it('removeFolder 按路径全删，目录外保留', async () => {
    const plainTrack = { ...parsedMeta, id: 'plain', filePath: 'C:\\Music\\plain.flac' }
    const manualTrack = { ...parsedMeta, id: 'manual', filePath: 'C:\\Music\\manual.flac' }
    const outsideTrack = { ...parsedMeta, id: 'outside', filePath: 'D:\\Other\\keep.flac' }
    mocks.settings.scanFolders = ['C:\\Music']
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded',
      data: {
        tracks: [plainTrack, manualTrack, outsideTrack],
        // 等价大小写/斜杠路径的手动导入记录同样按身份清理
        extraFiles: ['c:/music/MANUAL.FLAC', outsideTrack.filePath],
        excludedKeys: [],
      },
    })
    const library = useLibraryStore()
    await library.restore()

    await library.removeFolder('C:\\Music')

    expect(library.tracks.map(t => t.id)).toEqual(['outside']) // 目录下全删（含手动导入）
    expect(mocks.saveAppData).toHaveBeenCalledWith('library', expect.objectContaining({
      extraFiles: [outsideTrack.filePath], // 目录下的手动导入记录同步清理
    }))
  })

  // 级联删除：扫描根有父子关联，删父根连同子根一并移出列表，曲目立即消失，不存在"子根还在列表里但歌没了"的矛盾窗口
  it('removeFolder 删除父根时级联移除子根', async () => {
    const parentTrack = { ...parsedMeta, id: 'p', filePath: 'C:\\Music\\a.flac' }
    const childTrack = { ...parsedMeta, id: 'c', filePath: 'C:\\Music\\Favorites\\b.flac' }
    mocks.settings.scanFolders = ['C:\\Music', 'C:\\Music\\Favorites', 'D:\\Other']
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded',
      data: { tracks: [parentTrack, childTrack], extraFiles: [], excludedKeys: [] },
    })
    const library = useLibraryStore()
    await library.restore()

    await library.removeFolder('C:\\Music')

    // settings.update 收到的新扫描根列表：父与子根都被移除，无关根保留
    expect(mocks.settings.update).toHaveBeenCalledWith({
      scanFolders: ['D:\\Other'],
    })
    expect(library.tracks).toHaveLength(0)
  })

  // 删除被父根覆盖的子根：仅移除列表条目，曲目不消失（父根仍拥有）
  it('removeFolder 删除子根不删曲目', async () => {
    const favTrack = { ...parsedMeta, id: 'fav', filePath: 'C:\\Music\\Favorites\\a.flac' }
    mocks.settings.scanFolders = ['C:\\Music', 'C:\\Music\\Favorites']
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded',
      data: { tracks: [favTrack], extraFiles: [], excludedKeys: [] },
    })
    const library = useLibraryStore()
    await library.restore()

    await library.removeFolder('C:\\Music\\Favorites')

    expect(mocks.settings.update).toHaveBeenCalledWith({ scanFolders: ['C:\\Music'] })
    expect(library.tracks).toHaveLength(1) // 曲目保留：父根拥有它们
  })

  // 层级规范化：重扫时被父根覆盖的子根跳过，不重复走盘
  it('rescanAll 跳过被其他根覆盖的子根', async () => {
    mocks.settings.scanFolders = ['C:\\Music', 'C:\\Music\\Favorites']
    mocks.scanMusicDirectory.mockResolvedValue(scanOk([]))
    mocks.getTrackMetadata.mockResolvedValue(metaOk([]))
    const library = useLibraryStore()
    await library.restore()

    await library.rescanAll()

    expect(mocks.scanMusicDirectory).toHaveBeenCalledTimes(1)
    // 三参：黑名单 + 白名单穿透根（父根扫描时其下显式子根作为白名单传入）
    expect(mocks.scanMusicDirectory).toHaveBeenCalledWith('C:\\Music', [], ['C:\\Music\\Favorites'])
  })

  // 扫描黑名单：扫描调用透传 settings.scanBlacklist
  it('扫描调用携带黑名单', async () => {
    mocks.settings.scanFolders = []
    mocks.settings.scanBlacklist = ['C:\\Music\\skip']
    mocks.scanMusicDirectory.mockResolvedValue(scanOk([]))
    const library = useLibraryStore()
    await library.restore()

    await library.scanFolder('C:\\Music')
    expect(mocks.scanMusicDirectory).toHaveBeenCalledWith('C:\\Music', ['C:\\Music\\skip'], [])
  })

  // 显式扫描根 > 黑名单的对称实现：覆盖扫描根的黑名单条目（相等或祖先）对该根不生效，否则 walk 在根节点被剪枝，静默扫出 0 首。
  // 大小写/斜杠差异按身份键比较；根内部的条目照常传给扫描器
  it('scanFolder 过滤覆盖该根的黑名单条目', async () => {
    mocks.settings.scanFolders = []
    mocks.settings.scanBlacklist = ['C:\\a\\b', 'c:/A/B/C', 'C:\\a\\b\\c\\inner', 'D:\\other']
    mocks.scanMusicDirectory.mockResolvedValue(scanOk([]))
    const library = useLibraryStore()
    await library.restore()

    await library.scanFolder('C:\\a\\b\\c')
    // 祖先条目 C:\a\b 与相等条目 c:/A/B/C 被过滤；根内部条目与无关条目保留
    expect(mocks.scanMusicDirectory).toHaveBeenCalledWith(
      'C:\\a\\b\\c', ['C:\\a\\b\\c\\inner', 'D:\\other'], [],
    )
  })

  it('rescanAll 逐根过滤覆盖该根的黑名单条目', async () => {
    mocks.settings.scanFolders = ['C:\\a\\b\\c']
    mocks.settings.scanBlacklist = ['C:\\a\\b']
    mocks.scanMusicDirectory.mockResolvedValue(scanOk([]))
    const library = useLibraryStore()
    await library.restore()

    await library.rescanAll()
    expect(mocks.scanMusicDirectory).toHaveBeenCalledWith('C:\\a\\b\\c', [], [])
  })

  it('显式重新添加目录只解除成功扫到曲目的旧排除记录', async () => {
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded',
      data: { tracks: [], extraFiles: [], excludedKeys: ['local:local-id', 'local:untouched'] },
    })
    mocks.scanMusicDirectory.mockResolvedValue(scanOk([parsedMeta]))
    const library = useLibraryStore()
    await library.restore()

    await library.scanFolder('C:\\downloads', { reimport: true })

    expect(library.tracks.map(t => t.id)).toEqual(['local-id'])
    expect(mocks.saveAppData).toHaveBeenLastCalledWith('library', expect.objectContaining({
      excludedKeys: ['local:untouched'],
    }))
  })

  it('普通目录扫描仍不复活手动移除的曲目', async () => {
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded',
      data: { tracks: [], extraFiles: [], excludedKeys: ['local:local-id'] },
    })
    mocks.scanMusicDirectory.mockResolvedValue(scanOk([parsedMeta]))
    const library = useLibraryStore()
    await library.restore()

    await library.scanFolder('C:\\downloads')

    expect(library.tracks).toHaveLength(0)
    expect(mocks.saveAppData).toHaveBeenLastCalledWith('library', expect.objectContaining({
      excludedKeys: ['local:local-id'],
    }))
  })

  it('显式重新添加目录扫描失败时保留旧排除记录', async () => {
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded',
      data: { tracks: [], extraFiles: [], excludedKeys: ['local:local-id'] },
    })
    mocks.scanMusicDirectory.mockRejectedValueOnce(new Error('scan failed'))
    const library = useLibraryStore()
    await library.restore()

    await library.scanFolder('C:\\downloads', { reimport: true })
    mocks.scanMusicDirectory.mockResolvedValueOnce(scanOk([parsedMeta]))
    await library.scanFolder('C:\\downloads')

    expect(library.tracks).toHaveLength(0)
    expect(mocks.saveAppData).toHaveBeenLastCalledWith('library', expect.objectContaining({
      excludedKeys: ['local:local-id'],
    }))
  })

  it('显式重新添加目录扫描期间删根不解除旧排除记录', async () => {
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded',
      data: { tracks: [], extraFiles: [], excludedKeys: ['local:local-id'] },
    })
    let resolveScan!: (result: ScanPayload) => void
    mocks.scanMusicDirectory.mockReturnValueOnce(
      new Promise<ScanPayload>(resolve => { resolveScan = resolve }),
    )
    const library = useLibraryStore()
    await library.restore()

    const pending = library.scanFolder('C:\\downloads', { reimport: true })
    await vi.waitFor(() => expect(mocks.scanMusicDirectory).toHaveBeenCalledTimes(1))
    await library.removeFolder('C:\\downloads')
    resolveScan(scanOk([parsedMeta]))
    await pending
    mocks.scanMusicDirectory.mockResolvedValueOnce(scanOk([parsedMeta]))
    await library.scanFolder('C:\\downloads')

    expect(library.tracks).toHaveLength(0)
    expect(mocks.saveAppData).toHaveBeenLastCalledWith('library', expect.objectContaining({
      excludedKeys: ['local:local-id'],
    }))
  })

  it('显式重新添加目录的过期扫描裁决不解除旧排除记录', async () => {
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded',
      data: { tracks: [], extraFiles: [], excludedKeys: ['local:local-id'] },
    })
    let resolveScan!: (result: ScanPayload) => void
    mocks.scanMusicDirectory.mockReturnValueOnce(
      new Promise<ScanPayload>(resolve => { resolveScan = resolve }),
    )
    const library = useLibraryStore()
    await library.restore()

    const pending = library.scanFolder('C:\\downloads', { reimport: true })
    await vi.waitFor(() => expect(mocks.scanMusicDirectory).toHaveBeenCalledTimes(1))
    const otherMeta = { ...parsedMeta, id: 'other', filePath: 'D:\\other.flac' }
    mocks.getTrackMetadata.mockResolvedValueOnce(metaOk([otherMeta]))
    await library.addFiles([otherMeta.filePath]) // 推进 verifySeq，让旧目录扫描失去裁决权
    resolveScan(scanOk([parsedMeta]))
    await pending

    expect(library.tracks.map(t => t.id)).toEqual(['other'])
    expect(mocks.saveAppData).toHaveBeenLastCalledWith('library', expect.objectContaining({
      excludedKeys: ['local:local-id'],
    }))
  })

  it('黑名单同路径转换与添加扫描根在一次设置更新中提交', async () => {
    mocks.settings.scanBlacklist = ['c:/MUSIC', 'D:\\other']
    const library = useLibraryStore()
    await library.restore()

    await library.scanFolder('C:\\Music', { reimport: true, removeExactBlacklist: true })

    expect(mocks.settings.update).toHaveBeenCalledTimes(1)
    expect(mocks.settings.update).toHaveBeenCalledWith({
      scanFolders: ['C:\\Music'],
      scanBlacklist: ['D:\\other'],
    })
  })

  it('黑名单同路径转换设置失败时不改配置也不启动扫描', async () => {
    mocks.settings.scanBlacklist = ['C:\\Music', 'D:\\other']
    mocks.settings.update.mockRejectedValueOnce(new Error('settings failed'))
    const library = useLibraryStore()
    await library.restore()

    await library.scanFolder('C:\\Music', { reimport: true, removeExactBlacklist: true })

    expect(mocks.settings.scanFolders).toEqual([])
    expect(mocks.settings.scanBlacklist).toEqual(['C:\\Music', 'D:\\other'])
    expect(mocks.scanMusicDirectory).not.toHaveBeenCalled()
    expect(mocks.errorFileLog).toHaveBeenCalledWith(
      'library', 'scan-folder-settings-failed', expect.any(Object),
    )
    expect(useNoticeStore().notices.some(n => n.text === '设置保存失败，未做任何更改')).toBe(true)
  })

  // 删除按钮 fire-and-forget，并发 removeFolder 若各基于旧快照构造 patch，后一次会把前一次已删的根重新写回。读改写段经 runExclusive 串行后不复活
  it('快速删除两个扫描根不复活已删目录', async () => {
    mocks.settings.scanFolders = ['C:\\A', 'C:\\B']
    const library = useLibraryStore()

    await Promise.all([library.removeFolder('C:\\A'), library.removeFolder('C:\\B')])

    expect(mocks.settings.scanFolders).toEqual([])
  })

  // addFiles 读元数据期间目标路径所在目录被删 → 旧结果整体丢弃（filePath 在 C:\downloads 下）
  it('addFiles 在途期间目标目录被删后丢弃结果', async () => {
    let resolveMeta!: (result: MetaPayload) => void
    mocks.getTrackMetadata.mockReturnValueOnce(
      new Promise<MetaPayload>(resolve => { resolveMeta = resolve }),
    )
    mocks.settings.scanFolders = ['C:\\downloads']
    const library = useLibraryStore()

    const pending = library.addFiles([filePath])
    await Promise.resolve()
    await library.removeFolder('C:\\downloads') // 删除覆盖了导入目标的目录
    resolveMeta(metaOk([parsedMeta]))
    await pending

    expect(library.tracks).toHaveLength(0) // 迟到的元数据不得合并入库
  })

  it('importDownloadedFile 在途期间目标目录被删后作废（stale）', async () => {
    let resolveMeta!: (result: MetaPayload) => void
    mocks.getTrackMetadata.mockReturnValueOnce(
      new Promise<MetaPayload>(resolve => { resolveMeta = resolve }),
    )
    mocks.settings.scanFolders = ['C:\\downloads']
    const library = useLibraryStore()

    const pending = library.importDownloadedFile(filePath, {
      originSource: 'demo',
      originTrackId: '123',
      title: 'cloud title',
      artist: 'cloud artist',
      album: 'cloud album',
    })
    await Promise.resolve()
    await library.removeFolder('C:\\downloads')
    resolveMeta(metaOk([parsedMeta]))

    expect(await pending).toBe('stale')
    expect(library.tracks).toHaveLength(0)
  })

  // 删除只作废"目标被覆盖"的在途操作：删无关目录不影响别人的导入
  it('删除无关目录不作废在途导入', async () => {
    let resolveMeta!: (result: MetaPayload) => void
    mocks.getTrackMetadata.mockReturnValueOnce(
      new Promise<MetaPayload>(resolve => { resolveMeta = resolve }),
    )
    mocks.settings.scanFolders = ['D:\\Unrelated']
    const library = useLibraryStore()

    const pending = library.importDownloadedFile(filePath, {
      originSource: 'demo',
      originTrackId: '123',
      title: 'cloud title',
      artist: 'cloud artist',
      album: 'cloud album',
    })
    await Promise.resolve()
    await library.removeFolder('D:\\Unrelated') // 与 C:\downloads 下的目标无关
    resolveMeta(metaOk([parsedMeta]))

    expect(await pending).toBe('saved')
    expect(library.tracks).toHaveLength(1)
  })

  // 目录扫描是增量合并，期间的合法新增（下载入库等）不该把整次扫描作废
  it('下载入库不作废在途的目录扫描', async () => {
    const scannedMeta = { ...parsedMeta, id: 'scanned', filePath: 'C:\\Music\\s.flac' }
    let resolveScan!: (result: ScanPayload) => void
    mocks.scanMusicDirectory.mockReturnValueOnce(
      new Promise<ScanPayload>(resolve => { resolveScan = resolve }),
    )
    mocks.getTrackMetadata.mockResolvedValue(metaOk([scannedMeta]))
    const library = useLibraryStore()

    const scanPending = library.scanFolder('C:\\Music') // 扫描挂起
    await new Promise(resolve => setTimeout(resolve, 0))
    mocks.getTrackMetadata.mockResolvedValueOnce(metaOk([parsedMeta]))
    await library.importDownloadedFile(filePath, { // 扫描期间下载完成入库
      originSource: 'demo',
      originTrackId: '123',
      title: 'cloud title',
      artist: 'cloud artist',
      album: 'cloud album',
    })
    resolveScan(scanOk([scannedMeta]))
    await scanPending

    expect(library.tracks.map(t => t.id).sort()).toEqual(['local-id', 'scanned']) // 两边都在
  })

  // 旧扫描的成功元数据不反转期间完成的同路径导入：大响应经 fetch 通道回传可乱序，期间有裁决落地（verifySeq 推进）时旧扫描放弃对既有记录的刷新，纯新增照常
  it('过期扫描裁决不覆盖期间的同路径导入', async () => {
    const staleMeta = { ...parsedMeta, title: 'stale scan title' }
    let resolveScan!: (result: ScanPayload) => void
    mocks.scanMusicDirectory.mockReturnValueOnce(
      new Promise<ScanPayload>(resolve => { resolveScan = resolve }),
    )
    const library = useLibraryStore()

    const scanPending = library.scanFolder('C:\\Music') // 扫描挂起（读到的是导入前的旧内容）
    await new Promise(resolve => setTimeout(resolve, 0))
    mocks.getTrackMetadata.mockResolvedValueOnce(metaOk([parsedMeta]))
    await library.importDownloadedFile(filePath, {
      originSource: 'demo',
      originTrackId: '123',
      title: 'cloud title',
      artist: 'cloud artist',
      album: 'cloud album',
    })
    resolveScan(scanOk([staleMeta])) // 旧扫描带同路径旧元数据晚到
    await scanPending

    expect(library.tracks.find(t => t.filePath === filePath)?.title).toBe('cloud title')
  })

  // 串行链只排队不取消：两个无关导入按发起顺序执行，谁也不作废谁，全部成功入库
  it('两个并发导入互不取消，全部成功入库', async () => {
    let resolveA!: (result: MetaPayload) => void
    const trackB = { ...parsedMeta, id: 'b-id', filePath: 'D:\\more\\b.flac' }
    mocks.getTrackMetadata.mockReturnValueOnce(
      new Promise<MetaPayload>(resolve => { resolveA = resolve }),
    )
    mocks.getTrackMetadata.mockResolvedValueOnce(metaOk([trackB]))
    const library = useLibraryStore()

    const pendingA = library.addFiles([filePath]) // A 挂起在读元数据
    const pendingB = library.importDownloadedFile(trackB.filePath, { // B 排队等 A 落地
      originSource: 'demo',
      originTrackId: '456',
      title: 't', artist: 'a', album: 'al',
    })
    resolveA(metaOk([parsedMeta]))
    await pendingA
    expect(await pendingB).toBe('saved')

    expect(library.tracks).toHaveLength(2) // 两次导入都成功
  })

  // removeTrack 没找到目标不递增代次：无效点击不能取消在途导入
  it('removeTrack 未命中目标不作废在途导入', async () => {
    let resolveMeta!: (result: MetaPayload) => void
    mocks.getTrackMetadata.mockReturnValueOnce(
      new Promise<MetaPayload>(resolve => { resolveMeta = resolve }),
    )
    const library = useLibraryStore()

    const pending = library.addFiles([filePath])
    await Promise.resolve()
    library.removeTrack('nonexistent') // 未命中：不得递增删除代次
    resolveMeta(metaOk([parsedMeta]))
    await pending

    expect(library.tracks).toHaveLength(1)
  })

  // 手动"添加文件"与重新下载同为显式重新导入意图，解除旧排除记录
  it('addFiles 解除同曲目的旧排除记录', async () => {
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded',
      data: { tracks: [], extraFiles: [], excludedKeys: ['local:local-id'] },
    })
    const library = useLibraryStore()
    await library.restore()

    await library.addFiles([filePath])

    expect(library.tracks).toHaveLength(1)
    expect(mocks.saveAppData).toHaveBeenCalledWith('library', expect.objectContaining({
      excludedKeys: [],
    }))
  })

  // 删除已不存在的根是 no-op：快速双击第二发不能白写设置、发伪删除事件错杀之后开始的导入
  it('重复删除同一扫描根，第二次完全 no-op', async () => {
    mocks.settings.scanFolders = ['C:\\Music']
    const library = useLibraryStore()

    await library.removeFolder('C:\\Music')
    const updateCalls = mocks.settings.update.mock.calls.length

    let resolveMeta!: (result: MetaPayload) => void
    mocks.getTrackMetadata.mockReturnValueOnce(
      new Promise<MetaPayload>(resolve => { resolveMeta = resolve }),
    )
    const importing = library.importDownloadedFile('C:\\Music\\late.flac', {
      originSource: 'demo', originTrackId: '9', title: 't', artist: 'a', album: 'al',
    })
    await Promise.resolve()
    await library.removeFolder('C:\\Music') // 第二发：目标已不存在
    resolveMeta(metaOk([{ ...parsedMeta, id: 'late', filePath: 'C:\\Music\\late.flac' }]))

    expect(mocks.settings.update.mock.calls.length).toBe(updateCalls) // 没有第二次设置写入
    expect(await importing).toBe('saved') // 伪删除事件没有发生，导入不被错杀
  })

  // 扫描期间文件被精确删除（下载管理物理删除）：迟到的扫描结果不得把它复活成幽灵曲目
  it('扫描期间物理删除的文件不入库', async () => {
    const ghost = { ...parsedMeta, id: 'ghost', filePath: 'C:\\Music\\gone.flac' }
    const alive = { ...parsedMeta, id: 'alive', filePath: 'C:\\Music\\here.flac' }
    let resolveScan!: (result: ScanPayload) => void
    mocks.scanMusicDirectory.mockReturnValueOnce(
      new Promise<ScanPayload>(resolve => { resolveScan = resolve }),
    )
    const library = useLibraryStore()

    const pending = library.scanFolder('C:\\Music')
    await vi.waitFor(() => expect(mocks.scanMusicDirectory).toHaveBeenCalledTimes(1)) // 扫描确已挂起
    await library.removeDeletedFile('C:\\Music\\gone.flac') // 扫描中文件被物理删除
    resolveScan(scanOk([ghost, alive]))
    await pending

    expect(library.tracks.map(t => t.id)).toEqual(['alive']) // 被删文件不复活，其余照常入库
  })

  // scanning 是计数不是布尔：并发扫描先结束的不能把后结束的"扫描中"标志关掉
  it('并发扫描时先结束的一个不关闭扫描中状态', async () => {
    let resolveA!: (result: ScanPayload) => void
    let resolveB!: (result: ScanPayload) => void
    mocks.scanMusicDirectory
      .mockReturnValueOnce(new Promise<ScanPayload>(resolve => { resolveA = resolve }))
      .mockReturnValueOnce(new Promise<ScanPayload>(resolve => { resolveB = resolve }))
    const library = useLibraryStore()

    const scanA = library.scanFolder('C:\\A')
    const scanB = library.scanFolder('D:\\B')
    await vi.waitFor(() => expect(mocks.scanMusicDirectory).toHaveBeenCalledTimes(2)) // 两个扫描都已挂起
    expect(library.scanning).toBe(true)

    resolveA(scanOk([]))
    await scanA
    expect(library.scanning).toBe(true) // B 还在扫

    resolveB(scanOk([]))
    await scanB
    expect(library.scanning).toBe(false)
  })

  // 部分扫描结果（complete=false）不能当完整快照做整表替换：临时读不到的子树不等于用户删了歌
  it('rescanAll 拿到部分结果时回填旧曲目不删除', async () => {
    const oldTrack = { ...parsedMeta, id: 'old', filePath: 'C:\\Music\\locked\\old.flac' }
    const seenTrack = { ...parsedMeta, id: 'seen', filePath: 'C:\\Music\\seen.flac' }
    mocks.settings.scanFolders = ['C:\\Music']
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded',
      data: { tracks: [oldTrack], extraFiles: [], excludedKeys: [] },
    })
    mocks.scanMusicDirectory.mockResolvedValue(scanPartial([seenTrack]))
    const library = useLibraryStore()
    await library.restore()

    await library.rescanAll()

    expect(library.tracks.map(t => t.id).sort()).toEqual(['old', 'seen']) // 没扫到的旧歌回填，不消失
  })

  // extraFiles 核对（快捷方式模型）：missing 标灰不删；存在但这次读不出的原样保留不标
  it('rescanAll 标灰 missing 的单独添加文件并保留临时读不出的', async () => {
    const stuck = { ...parsedMeta, id: 'stuck', filePath: 'C:\\extra\\stuck.flac' }
    const gone = { ...parsedMeta, id: 'gone2', filePath: 'C:\\extra\\gone.flac' }
    mocks.settings.scanFolders = []
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded',
      data: { tracks: [stuck, gone], extraFiles: [stuck.filePath, gone.filePath], excludedKeys: [] },
    })
    // stuck 存在但读不出（哪个数组都不在）；gone 路径已不存在
    mocks.getTrackMetadata.mockResolvedValue({ tracks: [], missing: [gone.filePath], unsupported: [] })
    const library = useLibraryStore()
    await library.restore()

    await library.rescanAll()

    expect(library.tracks.find(t => t.id === 'stuck')?.unavailable).toBeUndefined() // 临时读不出的不标
    expect(library.tracks.find(t => t.id === 'gone2')?.unavailable).toBe('missing') // 确认没了的标灰不删
    expect(mocks.saveAppData).toHaveBeenCalledWith('library', expect.objectContaining({
      extraFiles: [stuck.filePath, gone.filePath], // 记录一条不少
    }))
  })

  // 同一批新曲目里的重复 trackKey（等价路径拼写撞出同 ID）只入库一条，extraFiles 也只持久化一条
  it('mergeTracks 批内重复 trackKey 去重', async () => {
    const dupA = { ...parsedMeta, id: 'same-id', filePath: 'C:\\Music\\dup.flac' }
    const dupB = { ...parsedMeta, id: 'same-id', filePath: 'c:/music/DUP.FLAC' }
    mocks.getTrackMetadata.mockResolvedValueOnce(metaOk([dupA, dupB]))
    const library = useLibraryStore()

    await library.addFiles([dupA.filePath, dupB.filePath])

    expect(library.tracks).toHaveLength(1)
    expect(mocks.saveAppData).toHaveBeenCalledWith('library', expect.objectContaining({
      extraFiles: [dupA.filePath], // 等价拼写只留第一条
    }))
  })

  // 读不出的单独添加文件（损坏/被换成非音频）标灰为 broken，记录保留
  it('rescanAll 标灰 unsupported 的单独添加文件', async () => {
    const broken = { ...parsedMeta, id: 'broken', filePath: 'C:\\extra\\broken.flac' }
    mocks.settings.scanFolders = []
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded',
      data: { tracks: [broken], extraFiles: [broken.filePath], excludedKeys: [] },
    })
    mocks.getTrackMetadata.mockResolvedValue({ tracks: [], missing: [], unsupported: [broken.filePath] })
    const library = useLibraryStore()
    await library.restore()

    await library.rescanAll()

    expect(library.tracks.find(t => t.id === 'broken')?.unavailable).toBe('broken')
    expect(mocks.saveAppData).toHaveBeenCalledWith('library', expect.objectContaining({
      extraFiles: [broken.filePath],
    }))
  })

  // 黑名单只影响扫描不动已入库曲目：全量重扫时黑名单内的旧曲目回填保留
  it('rescanAll 保留黑名单内的已入库曲目', async () => {
    const banned = { ...parsedMeta, id: 'banned', filePath: 'C:\\Music\\skip\\banned.flac' }
    mocks.settings.scanFolders = ['C:\\Music']
    mocks.settings.scanBlacklist = ['C:\\Music\\skip']
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded',
      data: { tracks: [banned], extraFiles: [], excludedKeys: [] },
    })
    mocks.scanMusicDirectory.mockResolvedValue(scanOk([])) // 扫描按黑名单跳过 skip
    const library = useLibraryStore()
    await library.restore()

    await library.rescanAll()

    expect(library.tracks.map(t => t.id)).toEqual(['banned']) // 已入库的不因黑名单被重扫清掉
  })

  // 多根一 partial 一 complete：partial 根没扫到的不知道状态不标，complete 根确认没了的标灰
  it('rescanAll 混合完整度按根分别处理', async () => {
    const keepOld = { ...parsedMeta, id: 'keep-old', filePath: 'C:\\A\\old.flac' }
    const dropOld = { ...parsedMeta, id: 'drop-old', filePath: 'D:\\B\\gone.flac' }
    mocks.settings.scanFolders = ['C:\\A', 'D:\\B']
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded',
      data: { tracks: [keepOld, dropOld], extraFiles: [], excludedKeys: [] },
    })
    mocks.scanMusicDirectory
      .mockResolvedValueOnce(scanPartial([])) // A 根 partial
      .mockResolvedValueOnce(scanOk([])) // B 根完整且没扫到 gone
    const library = useLibraryStore()
    await library.restore()

    await library.rescanAll()

    expect(library.tracks.find(t => t.id === 'keep-old')?.unavailable).toBeUndefined()
    expect(library.tracks.find(t => t.id === 'drop-old')?.unavailable).toBe('missing')
  })

  // 标灰也按最具体意图裁决：显式子根穿透黑名单的区域真实扫过，没扫到就标灰；黑名单区域本次没扫，不知道状态，原样保留不标
  it('rescanAll 标灰穿透区已消失的曲目而不动黑名单区的', async () => {
    const goneInWhite = { ...parsedMeta, id: 'gone-white', filePath: 'C:\\a\\b\\c\\gone.flac' }
    const bannedOld = { ...parsedMeta, id: 'banned-old', filePath: 'C:\\a\\b\\other.flac' }
    mocks.settings.scanFolders = ['C:\\a', 'C:\\a\\b\\c']
    mocks.settings.scanBlacklist = ['C:\\a\\b']
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded',
      data: { tracks: [goneInWhite, bannedOld], extraFiles: [], excludedKeys: [] },
    })
    mocks.scanMusicDirectory.mockResolvedValue(scanOk([])) // 完整扫描：c 里已经没有 gone.flac
    const library = useLibraryStore()
    await library.restore()

    await library.rescanAll()

    expect(library.tracks.find(t => t.id === 'gone-white')?.unavailable).toBe('missing')
    expect(library.tracks.find(t => t.id === 'banned-old')?.unavailable).toBeUndefined()
  })

  // 黑名单区的 extraFile 核对结果照常生效：区域没被扫描不代表逐一核对也跳过，missing 照标
  it('rescanAll 标灰黑名单区确认不存在的 extraFile', async () => {
    const zombie = { ...parsedMeta, id: 'zombie', filePath: 'C:\\Music\\skip\\z.flac' }
    mocks.settings.scanFolders = ['C:\\Music']
    mocks.settings.scanBlacklist = ['C:\\Music\\skip']
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded',
      data: { tracks: [zombie], extraFiles: [zombie.filePath], excludedKeys: [] },
    })
    mocks.scanMusicDirectory.mockResolvedValue(scanOk([]))
    mocks.getTrackMetadata.mockResolvedValue({ tracks: [], missing: [zombie.filePath], unsupported: [] })
    const library = useLibraryStore()
    await library.restore()

    await library.rescanAll()

    expect(library.tracks.find(t => t.id === 'zombie')?.unavailable).toBe('missing')
    expect(mocks.saveAppData).toHaveBeenCalledWith('library', expect.objectContaining({
      extraFiles: [zombie.filePath],
    }))
  })

  // addFiles 本次已确认 missing/unsupported 的路径不写进 extraFiles
  it('addFiles 不持久化确认无效的路径', async () => {
    mocks.getTrackMetadata.mockResolvedValueOnce({
      tracks: [parsedMeta],
      missing: ['C:\\downloads\\ghost.flac'],
      unsupported: ['C:\\downloads\\broken.flac'],
    })
    const library = useLibraryStore()

    await library.addFiles([filePath, 'C:\\downloads\\ghost.flac', 'C:\\downloads\\broken.flac'])

    expect(mocks.saveAppData).toHaveBeenCalledWith('library', expect.objectContaining({
      extraFiles: [filePath],
    }))
  })

  // 库里已有的记录被重新添加确认读不出：标灰不删（快捷方式模型），记录保留
  it('addFiles 标灰既有的确认无效记录', async () => {
    const broken = { ...parsedMeta, id: 'broken', filePath: 'C:\\extra\\broken.flac' }
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded',
      data: { tracks: [broken], extraFiles: [broken.filePath], excludedKeys: [] },
    })
    mocks.getTrackMetadata.mockResolvedValueOnce({ tracks: [], missing: [], unsupported: [broken.filePath] })
    const library = useLibraryStore()
    await library.restore()

    await library.addFiles([broken.filePath])

    expect(library.tracks.find(t => t.id === 'broken')?.unavailable).toBe('broken')
    expect(mocks.saveAppData).toHaveBeenCalledWith('library', expect.objectContaining({
      extraFiles: [broken.filePath],
    }))
  })

  // 删除基线在发起时取：前面的导入占着队列时"先点添加、后点移除"，后发的移除必须赢
  it('排队中的导入不反转用户后发的移除', async () => {
    const p = 'C:\\extra\\p.flac'
    const track = { ...parsedMeta, id: 'p1', filePath: p, source: 'local' as const }
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded',
      data: { tracks: [track], extraFiles: [p], excludedKeys: [] },
    })
    // 第一个导入挂起占住队列；P 的重新导入排在其后
    let resolveFirst!: (r: MetaPayload) => void
    mocks.getTrackMetadata
      .mockReturnValueOnce(new Promise<MetaPayload>(resolve => { resolveFirst = resolve }))
      .mockResolvedValueOnce(metaOk([{ ...parsedMeta, id: 'p1', filePath: p }]))
    const library = useLibraryStore()
    await library.restore()

    const first = library.addFiles(['C:\\other\\a.flac'])
    const second = library.addFiles([p]) // 排队，尚未执行
    library.removeTrack('p1') // 用户在 P 的导入排队期间移除 P

    await vi.waitFor(() => expect(mocks.getTrackMetadata).toHaveBeenCalledTimes(1))
    resolveFirst(metaOk([]))
    await first
    await second

    expect(library.tracks.find(t => t.filePath === p)).toBeUndefined()
    expect(library.extraFiles).not.toContain(p)
  })

  // 文件管理面板移除：统一 removeTrack 语义，曲目消失+排除名单+记录清除，重扫不复活
  it('removeExtraFile 删除曲目并进排除名单', async () => {
    const extra = { ...parsedMeta, id: 'extra1', filePath: 'C:\\extra\\one.flac', source: 'local' as const }
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded',
      data: { tracks: [extra], extraFiles: [extra.filePath], excludedKeys: [] },
    })
    const library = useLibraryStore()
    await library.restore()

    library.removeExtraFile(extra.filePath)

    expect(library.tracks.find(t => t.id === 'extra1')).toBeUndefined()
    expect(library.extraFiles).toEqual([])
    expect(mocks.saveAppData).toHaveBeenCalledWith('library', expect.objectContaining({
      extraFiles: [],
      excludedKeys: ['local:extra1'],
    }))
  })

  // 记录还在但曲目已不在库（临时读不出的文件进了 extraFiles 没入库）：同样建排除，文件在扫描根内时重扫也不复活
  it('removeExtraFile 曲目缺席时清记录并建排除', async () => {
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded',
      data: { tracks: [], extraFiles: ['C:\\extra\\orphan.flac'], excludedKeys: [] },
    })
    const library = useLibraryStore()
    await library.restore()

    library.removeExtraFile('C:\\extra\\orphan.flac')

    expect(library.extraFiles).toEqual([])
    // 排除键 = local:<FNV-1a(路径键)>：必须与 Rust 重扫产出的曲目 trackKey 一致才能真正挡住复活
    expect(mocks.saveAppData).toHaveBeenCalledWith('library', expect.objectContaining({
      extraFiles: [],
      excludedKeys: ['local:35c0920933606e94'],
    }))
  })

  // 同路径并发 addFiles 走串行链：裁决顺序=发起顺序，先发的旧 gone 裁决不能反转后发的成功导入
  it('同路径并发 addFiles 先发的 gone 不删后发的成功导入', async () => {
    const p = 'C:\\extra\\p.flac'
    const pMeta = { ...parsedMeta, id: 'p-id', filePath: p }
    let resolveFirst!: (r: MetaPayload) => void
    mocks.getTrackMetadata
      .mockReturnValueOnce(new Promise<MetaPayload>(resolve => { resolveFirst = resolve }))
      .mockResolvedValueOnce(metaOk([pMeta]))
    const library = useLibraryStore()

    const first = library.addFiles([p]) // 此刻 p 损坏
    const second = library.addFiles([p]) // 用户修好文件后再次添加
    await vi.waitFor(() => expect(mocks.getTrackMetadata).toHaveBeenCalledTimes(1)) // 后发的在排队，没抢跑
    resolveFirst({ tracks: [], missing: [], unsupported: [p] })
    await first
    await second

    expect(library.tracks.map(t => t.id)).toEqual(['p-id']) // 终态由后发的新裁决决定
    expect(mocks.saveAppData).toHaveBeenLastCalledWith('library', expect.objectContaining({ extraFiles: [p] }))
  })

  // 反向时序：先发的成功导入入库后，后发的确认无效裁决把它标灰（不删）
  it('同路径并发 addFiles 后发的 gone 裁决标灰先发导入的记录', async () => {
    const p = 'C:\\extra\\p.flac'
    const pMeta = { ...parsedMeta, id: 'p-id', filePath: p }
    let resolveFirst!: (r: MetaPayload) => void
    mocks.getTrackMetadata
      .mockReturnValueOnce(new Promise<MetaPayload>(resolve => { resolveFirst = resolve }))
      .mockResolvedValueOnce({ tracks: [], missing: [], unsupported: [p] })
    const library = useLibraryStore()

    const first = library.addFiles([p]) // 此刻 p 还能读
    const second = library.addFiles([p]) // 期间 p 损坏，后发的确认无效
    await vi.waitFor(() => expect(mocks.getTrackMetadata).toHaveBeenCalledTimes(1))
    resolveFirst(metaOk([pMeta]))
    await first
    await second

    expect(library.tracks.find(t => t.id === 'p-id')?.unavailable).toBe('broken')
    expect(mocks.saveAppData).toHaveBeenLastCalledWith('library', expect.objectContaining({ extraFiles: [p] }))
  })

  // extraFiles 元数据读取失败：中止整次重建保留旧表，且用户必须看得见（不能只剩后台 console）
  it('rescanAll 文件核对失败保留旧表并通知', async () => {
    const keep = { ...parsedMeta, id: 'keep', filePath: 'C:\\extra\\keep.flac' }
    mocks.settings.scanFolders = []
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded',
      data: { tracks: [keep], extraFiles: [keep.filePath], excludedKeys: [] },
    })
    mocks.getTrackMetadata.mockRejectedValueOnce(new Error('ipc 失败'))
    const library = useLibraryStore()
    await library.restore()

    await library.rescanAll()

    expect(library.tracks.map(t => t.id)).toEqual(['keep'])
    expect(mocks.saveAppData).not.toHaveBeenCalled()
    expect(useNoticeStore().notices).toHaveLength(1)
    expect(mocks.errorFileLog).toHaveBeenCalledWith('library', 'rescan-extra-files-failed', expect.anything())
  })

  // 过期任务在 extraFiles 阶段晚 reject：同样静默，不产出通知和错误日志
  it('过期重扫的文件核对晚失败不弹通知不写错误日志', async () => {
    const keep = { ...parsedMeta, id: 'keep', filePath: 'C:\\extra\\keep.flac' }
    mocks.settings.scanFolders = []
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded',
      data: { tracks: [keep], extraFiles: [keep.filePath], excludedKeys: [] },
    })
    let rejectFirst!: (e: unknown) => void
    mocks.getTrackMetadata
      .mockReturnValueOnce(new Promise<MetaPayload>((_, reject) => { rejectFirst = reject }))
      .mockResolvedValueOnce(metaOk([keep]))
    const library = useLibraryStore()
    await library.restore()

    const first = library.rescanAll()
    await vi.waitFor(() => expect(mocks.getTrackMetadata).toHaveBeenCalledTimes(1))
    await library.rescanAll() // 后发起的成功提交，first 失去提交权
    rejectFirst(new Error('ipc 失败'))
    await first

    expect(useNoticeStore().notices).toHaveLength(0)
    expect(mocks.errorFileLog).not.toHaveBeenCalled()
  })

  // partial 先返回、任务在后续 await 才过期：日志挪到提交后，过期任务不留 partial 记录
  it('先拿到 partial 后过期的重扫不写 partial 日志', async () => {
    mocks.settings.scanFolders = ['C:\\A', 'D:\\B']
    let resolveB!: (r: ScanPayload) => void
    mocks.scanMusicDirectory
      .mockResolvedValueOnce(scanPartial([])) // 旧任务根 A partial，立即返回
      .mockReturnValueOnce(new Promise<ScanPayload>(resolve => { resolveB = resolve })) // 旧任务根 B 挂起
      .mockResolvedValueOnce(scanOk([]))
      .mockResolvedValueOnce(scanOk([]))
    const library = useLibraryStore()

    const first = library.rescanAll()
    await vi.waitFor(() => expect(mocks.scanMusicDirectory).toHaveBeenCalledTimes(2))
    await library.rescanAll() // 新任务两根都完整，成功提交
    resolveB(scanOk([]))
    await first

    expect(mocks.errorFileLog).not.toHaveBeenCalled()
    expect(useNoticeStore().notices).toHaveLength(0) // 新任务无 partial，旧任务无提交权
  })

  // 失去提交权的旧重扫晚 reject：不弹通知不写错误日志，用户不该收到过期任务的失败
  it('过期的并发重扫晚失败不弹通知不写错误日志', async () => {
    mocks.settings.scanFolders = ['C:\\Music']
    let rejectFirst!: (e: unknown) => void
    mocks.scanMusicDirectory
      .mockReturnValueOnce(new Promise<ScanPayload>((_, reject) => { rejectFirst = reject }))
      .mockResolvedValueOnce(scanOk([]))
    const library = useLibraryStore()

    const first = library.rescanAll() // 先发起，挂起
    await vi.waitFor(() => expect(mocks.scanMusicDirectory).toHaveBeenCalledTimes(1))
    await library.rescanAll() // 后发起的成功提交，first 失去提交权
    rejectFirst(new Error('目录无法访问'))
    await first

    expect(useNoticeStore().notices).toHaveLength(0)
    expect(mocks.errorFileLog).not.toHaveBeenCalled()
  })

  // 同理，旧重扫晚返回 partial 也不该写 partial 错误日志
  it('过期的并发重扫晚返回 partial 不写错误日志', async () => {
    mocks.settings.scanFolders = ['C:\\Music']
    let resolveFirst!: (result: ScanPayload) => void
    mocks.scanMusicDirectory
      .mockReturnValueOnce(new Promise<ScanPayload>(resolve => { resolveFirst = resolve }))
      .mockResolvedValueOnce(scanOk([]))
    const library = useLibraryStore()

    const first = library.rescanAll()
    await vi.waitFor(() => expect(mocks.scanMusicDirectory).toHaveBeenCalledTimes(1))
    await library.rescanAll()
    resolveFirst(scanPartial([]))
    await first

    expect(useNoticeStore().notices).toHaveLength(0)
    expect(mocks.errorFileLog).not.toHaveBeenCalled()
  })

  // 根打不开（拔盘/根被换成文件）：该根曲目全部标灰，其他根照常处理，不中止整次重扫
  it('rescanAll 根失败标灰该根曲目且不中止其他根', async () => {
    const onBadRoot = { ...parsedMeta, id: 'bad-root-song', filePath: 'E:\\Music\\a.flac' }
    const onGoodRoot = { ...parsedMeta, id: 'good-root-song', filePath: 'C:\\Music\\b.flac' }
    mocks.settings.scanFolders = ['E:\\Music', 'C:\\Music']
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded',
      data: { tracks: [onBadRoot, onGoodRoot], extraFiles: [], excludedKeys: [] },
    })
    mocks.scanMusicDirectory
      .mockRejectedValueOnce(new Error('无法访问扫描目录')) // E 盘拔了
      .mockResolvedValueOnce(scanOk([onGoodRoot]))
    const library = useLibraryStore()
    await library.restore()

    await library.rescanAll()

    expect(library.tracks.find(t => t.id === 'bad-root-song')?.unavailable).toBe('missing')
    expect(library.tracks.find(t => t.id === 'good-root-song')?.unavailable).toBeUndefined()
    expect(useNoticeStore().notices).toHaveLength(1) // 坏根有通知
    expect(mocks.saveAppData).toHaveBeenCalled() // 重扫照常提交
  })

  // 现场核对：文件修好了就恢复彩色刷新元数据，还坏着就按新原因刷新标记
  it('verifyTrack 恢复可用曲目并刷新不可用原因', async () => {
    const gray = { ...parsedMeta, id: 'gray', filePath: 'C:\\extra\\gray.flac', unavailable: 'missing' as const }
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded',
      data: { tracks: [gray], extraFiles: [gray.filePath], excludedKeys: [] },
    })
    const library = useLibraryStore()
    await library.restore()

    // 文件回来了：核对读到 → 清灰
    mocks.getTrackMetadata.mockResolvedValueOnce(metaOk([{ ...parsedMeta, id: 'gray', filePath: gray.filePath }]))
    expect(await library.verifyTrack(library.tracks[0])).toBe('ok')
    expect(library.tracks[0].unavailable).toBeUndefined()

    // 又变成损坏：核对刷新原因
    mocks.getTrackMetadata.mockResolvedValueOnce({ tracks: [], missing: [], unsupported: [gray.filePath] })
    expect(await library.verifyTrack(library.tracks[0])).toBe('broken')
    expect(library.tracks[0].unavailable).toBe('broken')

    // 暂时读不出（三边都不在）：保留现有标记
    mocks.getTrackMetadata.mockResolvedValueOnce({ tracks: [], missing: [], unsupported: [] })
    expect(await library.verifyTrack(library.tracks[0])).toBe('unknown')
    expect(library.tracks[0].unavailable).toBe('broken')
  })

  // 弹框"移除所有不可用歌曲"：只删带标记的，进排除名单防重扫复活
  it('removeAllUnavailable 只删标灰曲目并挡住重扫复活', async () => {
    const gray = { ...parsedMeta, id: 'gray', filePath: 'C:\\extra\\gray.flac', source: 'local' as const, unavailable: 'missing' as const }
    const alive = { ...parsedMeta, id: 'alive', filePath: 'C:\\extra\\alive.flac', source: 'local' as const }
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded',
      data: { tracks: [gray, alive], extraFiles: [gray.filePath, alive.filePath], excludedKeys: [] },
    })
    const library = useLibraryStore()
    await library.restore()

    library.removeAllUnavailable()

    expect(library.tracks.map(t => t.id)).toEqual(['alive'])
    expect(mocks.saveAppData).toHaveBeenCalledWith('library', expect.objectContaining({
      extraFiles: [alive.filePath],
      excludedKeys: ['local:gray'],
    }))
  })

  // addFiles 选中库里没有的无效文件：不入库、当场通知（用户在场的同步交互不静默变灰）
  it('addFiles 拒绝库中没有的无效路径并通知', async () => {
    mocks.getTrackMetadata.mockResolvedValueOnce({
      tracks: [],
      missing: ['C:\\downloads\\ghost.flac'],
      unsupported: ['C:\\downloads\\broken.flac'],
    })
    const library = useLibraryStore()

    await library.addFiles(['C:\\downloads\\ghost.flac', 'C:\\downloads\\broken.flac'])

    expect(library.tracks).toHaveLength(0)
    expect(useNoticeStore().notices).toHaveLength(1)
    expect(useNoticeStore().notices[0].text).toContain('2 个文件无法读取')
  })

  // 扫描器确认损坏的文件（枚举到但解析失败）标 broken，不能跟着"没扫到"标成 missing：文件明明在盘上
  it('rescanAll 对扫描器确认损坏的文件标 broken 而非 missing', async () => {
    const broken = { ...parsedMeta, id: 'broken', filePath: 'C:\\Music\\broken.flac' }
    const gone = { ...parsedMeta, id: 'gone', filePath: 'C:\\Music\\gone.flac' }
    mocks.settings.scanFolders = ['C:\\Music']
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded',
      data: { tracks: [broken, gone], extraFiles: [], excludedKeys: [] },
    })
    mocks.scanMusicDirectory.mockResolvedValue({ tracks: [], complete: true, unsupported: [broken.filePath] })
    const library = useLibraryStore()
    await library.restore()

    await library.rescanAll()

    expect(library.tracks.find(t => t.id === 'broken')?.unavailable).toBe('broken')
    expect(library.tracks.find(t => t.id === 'gone')?.unavailable).toBe('missing')
  })

  // 现场核对是库变更：作废在途重扫，旧重扫拍的过期状态迟到提交不能反转刚核对出的结果
  it('verifyTrack 的核对结果不被迟到的旧重扫反转', async () => {
    const gray = { ...parsedMeta, id: 'gray', filePath: 'C:\\Music\\a.flac', source: 'local' as const, unavailable: 'missing' as const }
    mocks.settings.scanFolders = ['C:\\Music']
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded',
      data: { tracks: [gray], extraFiles: [], excludedKeys: [] },
    })
    let resolveScan!: (r: ScanPayload) => void
    mocks.scanMusicDirectory.mockReturnValueOnce(new Promise<ScanPayload>(resolve => { resolveScan = resolve }))
    const library = useLibraryStore()
    await library.restore()

    const rescan = library.rescanAll() // 旧重扫在途（扫描时文件还不在）
    await vi.waitFor(() => expect(mocks.scanMusicDirectory).toHaveBeenCalledTimes(1))
    // 用户放回文件后双击：现场核对成功清灰
    mocks.getTrackMetadata.mockResolvedValueOnce(metaOk([{ ...parsedMeta, id: 'gray', filePath: gray.filePath }]))
    expect(await library.verifyTrack(library.tracks[0])).toBe('ok')
    resolveScan(scanOk([])) // 旧重扫此刻返回："完整扫描没扫到 a.flac"
    await rescan

    expect(library.tracks[0].unavailable).toBeUndefined() // 旧重扫已被核对作废，不得再标灰
  })

  // 批量移除后重扫（文件还在盘上、又能读了）也不复活：移除进了排除名单
  it('removeAllUnavailable 后重扫不复活已移除曲目', async () => {
    const gray = { ...parsedMeta, id: 'gray', filePath: 'C:\\Music\\a.flac', source: 'local' as const, unavailable: 'broken' as const }
    mocks.settings.scanFolders = ['C:\\Music']
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded',
      data: { tracks: [gray], extraFiles: [], excludedKeys: [] },
    })
    const library = useLibraryStore()
    await library.restore()

    library.removeAllUnavailable()
    mocks.scanMusicDirectory.mockResolvedValue(scanOk([{ ...parsedMeta, id: 'gray', filePath: gray.filePath }]))
    await library.rescanAll()

    expect(library.tracks).toHaveLength(0)
  })

  // 手动播放裁决：好歌直通原 index；灰歌核对通过按身份重新定位；确认不行给弹框原因
  it('resolvePlayIntent 好歌直通、灰歌核对后按身份重定位', async () => {
    const gray = { ...parsedMeta, id: 'gray', filePath: 'C:\\extra\\gray.flac', source: 'local' as const, unavailable: 'missing' as const }
    const alive = { ...parsedMeta, id: 'alive', filePath: 'C:\\extra\\alive.flac', source: 'local' as const }
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded',
      data: { tracks: [alive, gray], extraFiles: [alive.filePath, gray.filePath], excludedKeys: [] },
    })
    const library = useLibraryStore()
    await library.restore()

    expect(await library.resolvePlayIntent(library.tracks[0], 0)).toEqual({ action: 'play', index: 0 })

    // 灰歌核对期间前一行被移除：返回的 index 按身份重新定位到 0
    let resolveMeta!: (r: MetaPayload) => void
    mocks.getTrackMetadata.mockReturnValueOnce(new Promise<MetaPayload>(resolve => { resolveMeta = resolve }))
    const pending = library.resolvePlayIntent(library.tracks[1], 1)
    library.removeTrack('alive')
    resolveMeta(metaOk([{ ...parsedMeta, id: 'gray', filePath: gray.filePath }]))
    expect(await pending).toEqual({ action: 'play', index: 0 })
  })

  it('resolvePlayIntent 确认不可用给弹框原因', async () => {
    const gray = { ...parsedMeta, id: 'gray', filePath: 'C:\\extra\\gray.flac', source: 'local' as const, unavailable: 'missing' as const }
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded',
      data: { tracks: [gray], extraFiles: [gray.filePath], excludedKeys: [] },
    })
    mocks.getTrackMetadata.mockResolvedValueOnce({ tracks: [], missing: [], unsupported: [gray.filePath] })
    const library = useLibraryStore()
    await library.restore()

    expect(await library.resolvePlayIntent(library.tracks[0], 0)).toEqual({ action: 'prompt', reason: 'broken' })
    expect(library.tracks[0].unavailable).toBe('broken') // 核对顺带刷新了原因
  })

  // 快速连点两首灰歌：先点的核对迟到返回，只认最后一次意图，旧意图作废不播不弹
  it('resolvePlayIntent 乱序返回时旧意图作废', async () => {
    const grayA = { ...parsedMeta, id: 'a', filePath: 'C:\\extra\\a.flac', source: 'local' as const, unavailable: 'missing' as const }
    const grayB = { ...parsedMeta, id: 'b', filePath: 'C:\\extra\\b.flac', source: 'local' as const, unavailable: 'missing' as const }
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded',
      data: { tracks: [grayA, grayB], extraFiles: [grayA.filePath, grayB.filePath], excludedKeys: [] },
    })
    let resolveA!: (r: MetaPayload) => void
    mocks.getTrackMetadata
      .mockReturnValueOnce(new Promise<MetaPayload>(resolve => { resolveA = resolve }))
      .mockResolvedValueOnce(metaOk([{ ...parsedMeta, id: 'b', filePath: grayB.filePath }]))
    const library = useLibraryStore()
    await library.restore()

    const first = library.resolvePlayIntent(library.tracks[0], 0) // A 核对挂起
    const second = await library.resolvePlayIntent(library.tracks[1], 1) // B 后点，先返回
    expect(second).toEqual({ action: 'play', index: 1 })
    resolveA(metaOk([{ ...parsedMeta, id: 'a', filePath: grayA.filePath }])) // A 核对成功但已过期
    expect(await first).toEqual({ action: 'stale' })
  })

  // 其他播放入口（小组件/云音乐/切歌键）的用户动作也作废在途核对：迟到结果不抢回播放
  it('invalidatePlayIntent 作废在途的灰歌核对', async () => {
    const gray = { ...parsedMeta, id: 'gray', filePath: 'C:\\extra\\gray.flac', source: 'local' as const, unavailable: 'missing' as const }
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded',
      data: { tracks: [gray], extraFiles: [gray.filePath], excludedKeys: [] },
    })
    let resolveMeta!: (r: MetaPayload) => void
    mocks.getTrackMetadata.mockReturnValueOnce(new Promise<MetaPayload>(resolve => { resolveMeta = resolve }))
    const library = useLibraryStore()
    await library.restore()

    const pending = library.resolvePlayIntent(library.tracks[0], 0)
    library.invalidatePlayIntent() // 用户在小组件点了别的歌
    resolveMeta(metaOk([{ ...parsedMeta, id: 'gray', filePath: gray.filePath }]))

    expect(await pending).toEqual({ action: 'stale' })
  })

  // 连发核对乱序：先发的旧 IPC 结果不得写回覆盖后发的新裁决
  it('verifyTrack 连发乱序时旧结果不写回', async () => {
    const gray = { ...parsedMeta, id: 'gray', filePath: 'C:\\extra\\gray.flac', source: 'local' as const, unavailable: 'missing' as const }
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded',
      data: { tracks: [gray], extraFiles: [gray.filePath], excludedKeys: [] },
    })
    let resolveFirst!: (r: MetaPayload) => void
    mocks.getTrackMetadata
      .mockReturnValueOnce(new Promise<MetaPayload>(resolve => { resolveFirst = resolve }))
      .mockResolvedValueOnce({ tracks: [], missing: [], unsupported: [gray.filePath] })
    const library = useLibraryStore()
    await library.restore()

    const first = library.verifyTrack(library.tracks[0]) // 第一次核对挂起
    expect(await library.verifyTrack(library.tracks[0])).toBe('broken') // 第二次先返回：损坏
    resolveFirst(metaOk([{ ...parsedMeta, id: 'gray', filePath: gray.filePath }])) // 第一次此刻才返回"能读"

    expect(await first).toBe('stale') // 旧结果作废（stale 不是 unknown：调用方按最新库状态重新裁决）
    expect(library.tracks[0].unavailable).toBe('broken') // 后发的新裁决没被反转
  })

  // 核对期间目标被用户移除：不弹针对不存在曲目的确认框
  it('resolvePlayIntent 核对期间曲目被移除返回 stale', async () => {
    const gray = { ...parsedMeta, id: 'gray', filePath: 'C:\\extra\\gray.flac', source: 'local' as const, unavailable: 'missing' as const }
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded',
      data: { tracks: [gray], extraFiles: [gray.filePath], excludedKeys: [] },
    })
    let resolveMeta!: (r: MetaPayload) => void
    mocks.getTrackMetadata.mockReturnValueOnce(new Promise<MetaPayload>(resolve => { resolveMeta = resolve }))
    const library = useLibraryStore()
    await library.restore()

    const pending = library.resolvePlayIntent(library.tracks[0], 0)
    library.removeTrack('gray')
    resolveMeta({ tracks: [], missing: [gray.filePath], unsupported: [] })

    expect(await pending).toEqual({ action: 'stale' })
  })

  // 核对结果跟现状一样时不动库：启动对账期间双击一首还是灰的歌，不白白作废整轮对账
  it('verifyTrack 同值核对不作废在途重扫', async () => {
    const gray = { ...parsedMeta, id: 'gray', filePath: 'C:\\Music\\gray.flac', source: 'local' as const, unavailable: 'missing' as const }
    const found = { ...parsedMeta, id: 'found', filePath: 'C:\\Music\\found.flac' }
    mocks.settings.scanFolders = ['C:\\Music']
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded',
      data: { tracks: [gray], extraFiles: [], excludedKeys: [] },
    })
    let resolveScan!: (r: ScanPayload) => void
    mocks.scanMusicDirectory.mockReturnValueOnce(new Promise<ScanPayload>(resolve => { resolveScan = resolve }))
    const library = useLibraryStore()
    await library.restore()

    const rescan = library.rescanAll() // 启动对账在途
    await vi.waitFor(() => expect(mocks.scanMusicDirectory).toHaveBeenCalledTimes(1))
    mocks.getTrackMetadata.mockResolvedValueOnce({ tracks: [], missing: [gray.filePath], unsupported: [] })
    expect(await library.verifyTrack(library.tracks[0])).toBe('missing') // 还是缺失，状态没变
    resolveScan(scanOk([found])) // 对账带回新歌
    await rescan

    expect(library.tracks.map(t => t.id).sort()).toEqual(['found', 'gray']) // 对账照常提交，没被同值核对作废
  })

  // 增量导入落地也推进核对写回代次：旧核对的 IPC 结果不得反转刚导入修好的文件
  it('导入落地后在途核对的旧结果不写回', async () => {
    const gray = { ...parsedMeta, id: 'gray', filePath: 'C:\\extra\\gray.flac', source: 'local' as const, unavailable: 'broken' as const }
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded',
      data: { tracks: [gray], extraFiles: [gray.filePath], excludedKeys: [] },
    })
    let resolveVerify!: (r: MetaPayload) => void
    mocks.getTrackMetadata
      .mockReturnValueOnce(new Promise<MetaPayload>(resolve => { resolveVerify = resolve }))
      .mockResolvedValueOnce(metaOk([{ ...parsedMeta, id: 'gray', filePath: gray.filePath }]))
    const library = useLibraryStore()
    await library.restore()

    const verify = library.verifyTrack(library.tracks[0]) // 核对挂起
    await library.addFiles([gray.filePath]) // 用户重新导入修好的文件，清灰
    expect(library.tracks[0].unavailable).toBeUndefined()
    resolveVerify({ tracks: [], missing: [], unsupported: [gray.filePath] }) // 旧核对此刻返回"损坏"

    expect(await verify).toBe('stale')
    expect(library.tracks[0].unavailable).toBeUndefined() // 导入的清灰没被旧核对反转
  })

  // 核对被更新的裁决作废（stale）时按最新库状态重新裁决：恢复了就直接播，不弹"暂时读不出"错框
  it('resolvePlayIntent 核对被重扫作废后按最新状态直接播', async () => {
    const gray = { ...parsedMeta, id: 'gray', filePath: 'C:\\Music\\gray.flac', source: 'local' as const, unavailable: 'missing' as const }
    mocks.settings.scanFolders = ['C:\\Music']
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded',
      data: { tracks: [gray], extraFiles: [], excludedKeys: [] },
    })
    let resolveVerify!: (r: MetaPayload) => void
    mocks.getTrackMetadata.mockReturnValueOnce(new Promise<MetaPayload>(resolve => { resolveVerify = resolve }))
    mocks.scanMusicDirectory.mockResolvedValue(scanOk([{ ...parsedMeta, id: 'gray', filePath: gray.filePath }]))
    const library = useLibraryStore()
    await library.restore()

    const pending = library.resolvePlayIntent(library.tracks[0], 0) // 双击灰歌，核对挂起
    await library.rescanAll() // 重扫发现文件恢复，清灰并作废在途核对
    expect(library.tracks[0].unavailable).toBeUndefined()
    resolveVerify({ tracks: [], missing: [gray.filePath], unsupported: [] }) // 旧核对返回过期的"缺失"

    expect(await pending).toEqual({ action: 'play', index: 0 }) // 按最新状态直接播，不弹框
  })

  // 过期核对连失败都不算数：异常路径也先查代次，不对着刚恢复的歌报"暂时读不出"
  it('过期核对以异常结束也返回 stale', async () => {
    const gray = { ...parsedMeta, id: 'gray', filePath: 'C:\\extra\\gray.flac', source: 'local' as const, unavailable: 'broken' as const }
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded',
      data: { tracks: [gray], extraFiles: [gray.filePath], excludedKeys: [] },
    })
    let rejectVerify!: (e: unknown) => void
    mocks.getTrackMetadata
      .mockReturnValueOnce(new Promise<MetaPayload>((_, reject) => { rejectVerify = reject }))
      .mockResolvedValueOnce(metaOk([{ ...parsedMeta, id: 'gray', filePath: gray.filePath }]))
    const library = useLibraryStore()
    await library.restore()

    const verify = library.verifyTrack(library.tracks[0]) // 核对挂起
    await library.addFiles([gray.filePath]) // 期间导入修好，清灰+推进代次
    rejectVerify(new Error('ipc 失败')) // 旧核对以异常收场

    expect(await verify).toBe('stale')
    expect(library.tracks[0].unavailable).toBeUndefined() // 恢复状态不受影响
    expect(mocks.errorFileLog).not.toHaveBeenCalled() // 过期失败不留错误日志
  })

  // 下载导入落地同样推进核对写回代次
  it('下载导入落地后在途核对的旧结果不写回', async () => {
    const gray = { ...parsedMeta, id: 'gray', filePath: 'C:\\extra\\gray.flac', source: 'local' as const, unavailable: 'broken' as const }
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded',
      data: { tracks: [gray], extraFiles: [gray.filePath], excludedKeys: [] },
    })
    let resolveVerify!: (r: MetaPayload) => void
    mocks.getTrackMetadata
      .mockReturnValueOnce(new Promise<MetaPayload>(resolve => { resolveVerify = resolve }))
      .mockResolvedValueOnce(metaOk([{ ...parsedMeta, id: 'gray', filePath: gray.filePath }]))
    const library = useLibraryStore()
    await library.restore()

    const verify = library.verifyTrack(library.tracks[0]) // 核对挂起
    await library.importDownloadedFile(gray.filePath, { // 用户重新下载同一文件
      originSource: 'demo',
      originTrackId: '99',
      title: 't', artist: 'a', album: 'al',
    })
    expect(library.tracks[0].unavailable).toBeUndefined()
    resolveVerify({ tracks: [], missing: [], unsupported: [gray.filePath] }) // 旧核对说损坏

    expect(await verify).toBe('stale')
    expect(library.tracks[0].unavailable).toBeUndefined() // 下载恢复的状态没被反转
  })

  // 核对期间目标被删除（删除类不推进代次）：异常收场也走存在性早退，不算故障不写错误日志
  it('核对期间目标被删除后异常收场也返回 stale', async () => {
    const gray = { ...parsedMeta, id: 'gray', filePath: 'C:\\extra\\gray.flac', source: 'local' as const, unavailable: 'missing' as const }
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded',
      data: { tracks: [gray], extraFiles: [gray.filePath], excludedKeys: [] },
    })
    let rejectVerify!: (e: unknown) => void
    mocks.getTrackMetadata.mockReturnValueOnce(new Promise<MetaPayload>((_, reject) => { rejectVerify = reject }))
    const library = useLibraryStore()
    await library.restore()

    const verify = library.verifyTrack(library.tracks[0]) // 核对挂起
    library.removeTrack('gray') // 用户删了这首
    rejectVerify(new Error('ipc 失败'))

    expect(await verify).toBe('stale')
    expect(mocks.errorFileLog).not.toHaveBeenCalled() // 目标没了不是故障，不留误导日志
  })

  // 核对 IPC 失败当"暂时确认不了"：不抛异常、不改状态
  it('verifyTrack 核对失败返回 unknown 且不改状态', async () => {
    const gray = { ...parsedMeta, id: 'gray', filePath: 'C:\\Music\\a.flac', source: 'local' as const, unavailable: 'missing' as const }
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded',
      data: { tracks: [gray], extraFiles: [], excludedKeys: [] },
    })
    mocks.getTrackMetadata.mockRejectedValueOnce(new Error('ipc 失败'))
    const library = useLibraryStore()
    await library.restore()

    expect(await library.verifyTrack(library.tracks[0])).toBe('unknown')
    expect(library.tracks[0].unavailable).toBe('missing')
  })

  // 并发 rescanAll 乱序返回：后发起的拥有提交权，先发起的旧快照不得覆盖
  it('并发重扫乱序返回时旧结果不覆盖新结果', async () => {
    const newTrack = { ...parsedMeta, id: 'new', filePath: 'C:\\Music\\new.flac' }
    mocks.settings.scanFolders = ['C:\\Music']
    let resolveFirst!: (result: ScanPayload) => void
    mocks.scanMusicDirectory
      .mockReturnValueOnce(new Promise<ScanPayload>(resolve => { resolveFirst = resolve }))
      .mockResolvedValueOnce(scanOk([newTrack]))
    const library = useLibraryStore()

    const first = library.rescanAll() // 先发起，挂起
    await vi.waitFor(() => expect(mocks.scanMusicDirectory).toHaveBeenCalledTimes(1))
    const second = library.rescanAll() // 后发起，立即完成
    await second
    expect(library.tracks.map(t => t.id)).toEqual(['new'])

    resolveFirst(scanOk([])) // 先发起的此刻才返回（旧快照：空）
    await first

    expect(library.tracks.map(t => t.id)).toEqual(['new']) // 旧快照没有提交权
  })

  // 缓存读取失败（临时 IO 错误）：只读运行，重扫结果不得覆盖用户原缓存文件
  it('restore 读取 unavailable 后本会话禁止写回', async () => {
    mocks.loadAppData.mockResolvedValue({ status: 'unavailable', error: '文件被占用' })
    const library = useLibraryStore()
    await library.restore()

    await library.rescanAll()
    expect(library.tracks).toHaveLength(0) // scanFolders 为空，重扫无结果
    expect(mocks.saveAppData).not.toHaveBeenCalled()

    // 删除入口同样被闸住
    expect(await library.removeDeletedFile(filePath)).toBe(false)
    expect(mocks.saveAppData).not.toHaveBeenCalled()
  })
})

// ── 曲库所有权提交矩阵 ──
//
// 9 条改库路径都必须推进所有权代次：在途 rescanAll 提交旧快照时被整体作废，不能把期间已删/已改的结果写回。
// 删除类路径还要按 removalEvents 精确命中，无关目录与无关曲目的在途导入不受牵连

function trackMeta(id: string, path: string) {
  return { ...parsedMeta, id, filePath: path }
}

function cachedTrack(id: string, path: string, extra: Record<string, unknown> = {}) {
  return { ...parsedMeta, id, filePath: path, source: 'local', ...extra }
}

async function startPendingRescan(library: ReturnType<typeof useLibraryStore>, scanFolders: string[]) {
  mocks.settings.scanFolders = scanFolders
  let resolveScan!: (value: ScanPayload) => void
  const gate = new Promise<ScanPayload>(resolve => { resolveScan = resolve })
  mocks.scanMusicDirectory.mockReturnValueOnce(gate)
  const rescan = library.rescanAll()
  await vi.waitFor(() => expect(mocks.scanMusicDirectory).toHaveBeenCalledTimes(1))
  return { rescan, resolveScan }
}

describe('libraryStore 所有权提交矩阵', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    mocks.settings.scanFolders = []
    mocks.settings.scanBlacklist = []
    mocks.loadAppData.mockResolvedValue({ status: 'missing' })
    mocks.scanMusicDirectory.mockResolvedValue(scanOk([]))
    mocks.getTrackMetadata.mockResolvedValue(metaOk([parsedMeta]))
  })

  it('scanFolder 新增扫描根作废在途重扫', async () => {
    const library = useLibraryStore()
    const { rescan, resolveScan } = await startPendingRescan(library, ['C:\\Music'])
    mocks.scanMusicDirectory.mockResolvedValueOnce(scanOk([trackMeta('added', 'C:\\Music2\\added.flac')]))

    await library.scanFolder('C:\\Music2')
    resolveScan(scanOk([trackMeta('ghost', 'C:\\Music\\ghost.flac')]))
    await rescan

    expect(library.tracks.map(t => t.id)).toEqual(['added'])
  })

  it('scanFolder 重扫已有扫描根同样作废在途重扫', async () => {
    const library = useLibraryStore()
    const { rescan, resolveScan } = await startPendingRescan(library, ['C:\\Music'])
    mocks.scanMusicDirectory.mockResolvedValueOnce(scanOk([trackMeta('again', 'C:\\Music\\again.flac')]))

    await library.scanFolder('C:\\Music')
    resolveScan(scanOk([trackMeta('ghost', 'C:\\Music\\ghost.flac')]))
    await rescan

    expect(library.tracks.map(t => t.id)).toEqual(['again'])
  })

  it('addFiles 作废在途重扫', async () => {
    const library = useLibraryStore()
    const { rescan, resolveScan } = await startPendingRescan(library, ['C:\\Music'])
    mocks.getTrackMetadata.mockResolvedValueOnce(metaOk([trackMeta('added', 'C:\\dl\\added.flac')]))

    await library.addFiles(['C:\\dl\\added.flac'])
    resolveScan(scanOk([trackMeta('ghost', 'C:\\Music\\ghost.flac')]))
    await rescan

    expect(library.tracks.map(t => t.id)).toEqual(['added'])
  })

  it('importDownloadedFile 作废在途重扫', async () => {
    const library = useLibraryStore()
    const { rescan, resolveScan } = await startPendingRescan(library, ['C:\\Music'])
    mocks.getTrackMetadata.mockResolvedValueOnce(metaOk([trackMeta('down', 'C:\\Music\\down.flac')]))

    await library.importDownloadedFile('C:\\Music\\down.flac', {
      originSource: 'demo', originTrackId: '1', title: 't', artist: 'a', album: 'al',
    })
    resolveScan(scanOk([trackMeta('ghost', 'C:\\Music\\ghost.flac')]))
    await rescan

    expect(library.tracks.map(t => t.id)).toEqual(['down'])
  })

  it('verifyTrack 裁决落地作废在途重扫', async () => {
    const gray = cachedTrack('gray', 'C:\\extra\\gray.flac', { unavailable: 'missing' })
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded',
      data: { tracks: [gray], extraFiles: [], excludedKeys: [] },
    })
    const library = useLibraryStore()
    await library.restore()
    const { rescan, resolveScan } = await startPendingRescan(library, ['C:\\Music'])
    mocks.getTrackMetadata.mockResolvedValueOnce(metaOk([trackMeta('gray', 'C:\\extra\\gray.flac')]))

    expect(await library.verifyTrack(library.tracks[0])).toBe('ok')
    resolveScan(scanOk([trackMeta('ghost', 'C:\\Music\\ghost.flac')]))
    await rescan

    expect(library.tracks.map(t => t.id)).toEqual(['gray'])
    expect(library.tracks[0].unavailable).toBeUndefined()
  })

  it('removeAllUnavailable 作废在途重扫', async () => {
    const gray = cachedTrack('gray', 'C:\\extra\\gray.flac', { unavailable: 'missing' })
    const alive = cachedTrack('alive', 'C:\\extra\\alive.flac')
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded',
      data: { tracks: [gray, alive], extraFiles: [], excludedKeys: [] },
    })
    const library = useLibraryStore()
    await library.restore()
    const { rescan, resolveScan } = await startPendingRescan(library, ['C:\\Music'])

    library.removeAllUnavailable()
    resolveScan(scanOk([trackMeta('ghost', 'C:\\Music\\ghost.flac')]))
    await rescan

    expect(library.tracks.map(t => t.id)).toEqual(['alive'])
  })

  it('removeFolder 顶层根作废在途重扫', async () => {
    const library = useLibraryStore()
    const { rescan, resolveScan } = await startPendingRescan(library, ['C:\\Music'])

    await library.removeFolder('C:\\Music')
    resolveScan(scanOk([trackMeta('ghost', 'C:\\Music\\ghost.flac')]))
    await rescan

    expect(library.tracks).toHaveLength(0)
  })

  it('removeFolder 删被父根覆盖的子根作废在途重扫但不误杀子根下的在途导入', async () => {
    const library = useLibraryStore()
    const { rescan, resolveScan } = await startPendingRescan(library, ['C:\\Music', 'C:\\Music\\sub'])
    let resolveMeta!: (result: MetaPayload) => void
    mocks.getTrackMetadata.mockReturnValueOnce(new Promise<MetaPayload>(resolve => { resolveMeta = resolve }))
    const importing = library.addFiles(['C:\\Music\\sub\\in.flac'])
    await Promise.resolve()

    await library.removeFolder('C:\\Music\\sub')
    resolveMeta(metaOk([trackMeta('in', 'C:\\Music\\sub\\in.flac')]))
    await importing
    resolveScan(scanOk([trackMeta('ghost', 'C:\\Music\\ghost.flac')]))
    await rescan

    expect(library.tracks.map(t => t.id)).toEqual(['in'])
  })

  it('removeTrack 作废在途重扫', async () => {
    const one = cachedTrack('one', 'C:\\Music\\one.flac')
    const other = cachedTrack('other', 'C:\\Music\\other.flac')
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded',
      data: { tracks: [one, other], extraFiles: [], excludedKeys: [] },
    })
    const library = useLibraryStore()
    await library.restore()
    const { rescan, resolveScan } = await startPendingRescan(library, ['C:\\Music'])

    library.removeTrack('one')
    resolveScan(scanOk([trackMeta('ghost', 'C:\\Music\\ghost.flac')]))
    await rescan

    expect(library.tracks.map(t => t.id)).toEqual(['other'])
  })

  it('removeExtraFile 命中曲目走 remove-track 作废在途重扫', async () => {
    const track = cachedTrack('x', 'C:\\Music\\x.flac')
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded',
      data: { tracks: [track], extraFiles: [], excludedKeys: [] },
    })
    const library = useLibraryStore()
    await library.restore()
    const { rescan, resolveScan } = await startPendingRescan(library, ['C:\\Music'])

    library.removeExtraFile('C:\\Music\\x.flac')
    resolveScan(scanOk([trackMeta('ghost', 'C:\\Music\\ghost.flac')]))
    await rescan

    expect(library.tracks).toHaveLength(0)
  })

  it('removeExtraFile 曲目缺席走 remove-extra 作废在途重扫', async () => {
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded',
      data: { tracks: [], extraFiles: ['C:\\Music\\y.flac'], excludedKeys: [] },
    })
    const library = useLibraryStore()
    await library.restore()
    const { rescan, resolveScan } = await startPendingRescan(library, ['C:\\Music'])

    library.removeExtraFile('C:\\Music\\y.flac')
    resolveScan(scanOk([trackMeta('ghost', 'C:\\Music\\ghost.flac')]))
    await rescan

    expect(library.tracks).toHaveLength(0)
    expect(library.extraFiles).toEqual([])
  })

  // 库里还没有这条记录时也必须推进代次：在途重扫可能已经扫到这个新文件但尚未提交，跳过提交会把已删文件重新写回库
  it('removeDeletedFile 对库中不存在的路径仍推进代次，挡住重扫复活', async () => {
    const library = useLibraryStore()
    const { rescan, resolveScan } = await startPendingRescan(library, ['C:\\Music'])

    await library.removeDeletedFile('C:\\Music\\new.flac')
    resolveScan(scanOk([trackMeta('new', 'C:\\Music\\new.flac')]))
    await rescan

    expect(library.tracks).toHaveLength(0)
  })
})

// ── 喜欢视图顺序与建队上下文 ──
//
// 两条行为各有一个用户可感知的语义钉在这里：
// 喜欢视图最近喜欢的在顶部（likedKeys 自然序整体反转）；
// 建队剥掉搜索层（搜索只定位歌，播放范围是视图条件下的完整列表）。
// 展示/建队列表由 LocalLibrary.vue 按选中歌单用 filterLibraryTracks 组装，这里对同一纯函数按同样的调用形态断言

function localTrack(id: string, title: string, album = '专辑A', artist = '歌手甲') {
  return {
    id,
    title,
    artist,
    album,
    duration: 100,
    filePath: `C:\\music\\${id}.flac`,
    source: 'local',
  } as unknown as ReturnType<typeof useLibraryStore>['tracks'][number]
}

function cloudVM(id: string) {
  return {
    id,
    source: 'demo',
    title: `曲目${id}`,
    artist: '歌手',
    album: '专辑',
    duration: 100,
    coverUrl: 'http://cover',
    artists: [{ id: 'a1', name: '歌手' }],
    albumInfo: { id: 'al1', name: '专辑' },
    qualitySr: {},
  }
}

/** 只实现 importFrom 用得上的那几个字段 */
function likeProvider(tracks: ReturnType<typeof cloudVM>[]) {
  return {
    platformId: 'demo',
    loggedIn: true,
    userProfile: { id: 'u1', nickname: 'u', avatarUrl: '' },
    capabilities: { likeImport: true },
    getLikedTracks: vi.fn(async () => tracks),
  } as unknown as CloudProvider
}

describe('喜欢视图顺序与建队上下文', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    mocks.loadAppData.mockResolvedValue({ status: 'missing' })
    mocks.saveAppData.mockResolvedValue(true)
  })

  it('喜欢视图最近喜欢的在顶部：likedKeys 整体反转，本地云端不分组', async () => {
    const library = useLibraryStore()
    const like = useLikeStore()
    await like.hydrate()
    await like.importFrom(likeProvider([cloudVM('c1')]))
    library.tracks = [localTrack('l1', '本地歌'), localTrack('l2', '另一首本地歌')]
    // 本地与云端交错喜欢：任何"本地一组、云端一组再拼接反转"的实现都摆不出这条时间线，只有按 likedKeys 统一混序才对
    like.toggle(library.tracks[0])
    like.toggle(cloudVM('c2'))
    like.toggle(library.tracks[1])

    // likedKeys 自然序 [c1,l1,c2,l2] 整体反转：最近喜欢的本地歌浮在最顶
    expect(library.likedQueueTracks.map(t => trackKey(t))).toEqual([
      'local:l2',
      'demo:c2',
      'local:l1',
      'demo:c1',
    ])
    // 展示与建队同一份顺序（无条件过滤原引用返回），切歌跟着看到的列表走
    expect(filterLibraryTracks(library.likedQueueTracks, '', null)).toBe(library.likedQueueTracks)
  })

  it('建队剥掉搜索层，专辑过滤保留', () => {
    const library = useLibraryStore()
    library.tracks = [
      localTrack('1', '红色的歌', '专辑A'),
      localTrack('2', '蓝色的歌', '专辑A'),
      localTrack('3', '红色的歌二', '专辑B'),
    ]
    library.filterByAlbum('专辑A', '歌手甲')
    library.setSearchQuery('红色')

    // 展示列表：搜索与过滤叠加；建队列表：同一 filter、搜索剥掉
    expect(filterLibraryTracks(library.tracks, library.searchQuery, library.viewFilter).map(t => t.id)).toEqual(['1'])
    expect(filterLibraryTracks(library.tracks, '', library.viewFilter).map(t => t.id)).toEqual(['1', '2'])
  })

  it('喜欢建队同样无视搜索词', async () => {
    const library = useLibraryStore()
    const like = useLikeStore()
    await like.hydrate()
    await like.importFrom(likeProvider([cloudVM('c1'), cloudVM('c2')]))
    library.setSearchQuery('曲目c2')

    expect(filterLibraryTracks(library.likedQueueTracks, library.searchQuery, null).map(t => trackKey(t))).toEqual(['demo:c2'])
    expect(filterLibraryTracks(library.likedQueueTracks, '', null)).toHaveLength(2)
  })
})
