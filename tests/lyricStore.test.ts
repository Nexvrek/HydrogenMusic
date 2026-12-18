import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'
import type { LyricData } from '@/types/lyrics'
import type { Track } from '@/types/track'

const mocks = vi.hoisted(() => ({
  loadAppData: vi.fn(),
  saveAppData: vi.fn(),
  loadLyricForTrack: vi.fn(),
  errorFileLog: vi.fn<typeof import('@/utils/debug').errorFileLog>(),
}))

vi.mock('@/utils/debug', async importOriginal => ({
  ...(await importOriginal<typeof import('@/utils/debug')>()),
  errorFileLog: mocks.errorFileLog,
}))

vi.mock('@/stores/playerStore', async () => {
  const { defineStore } = await import('pinia')
  const { reactive, ref } = await import('vue')
  return {
    usePlayerStore: defineStore('lyric-test-player', () => {
      const lyricOffsets = ref<Record<string, number>>({})
      return {
        currentTrack: ref<Track | null>(null),
        audio: reactive({ progress: 0 }),
        lyricOffsets,
        lyricOffsetFor: (t: Track) => lyricOffsets.value[`${t.source}:${t.id}`] ?? 0,
        setLyricOffset: (t: Track, seconds: number) => {
          lyricOffsets.value = { ...lyricOffsets.value, [`${t.source}:${t.id}`]: seconds }
        },
      }
    }),
  }
})

vi.mock('@/services/appData', () => ({
  loadAppData: mocks.loadAppData,
  saveAppData: mocks.saveAppData,
}))

vi.mock('@/services/lyricService', () => ({
  loadLyricForTrack: mocks.loadLyricForTrack,
  networkFallbackForTrack: (_track: Track, enabled: boolean) => enabled ? 'default' : 'never',
}))

vi.mock('@/services/cloudProviders', () => ({
  getProvider: (source: string) => source === 'demo' ? { displayName: '示例插件' } : null,
}))

import { useLyricStore } from '@/stores/lyricStore'
import { useNoticeStore } from '@/stores/noticeStore'
import { usePlayerStore as useRealPlayerStore } from '@/stores/playerStore'

/**
 * 上面 vi.mock 把 playerStore 换成了个现造的假 store，它的 currentTrack 是可写 ref，而真 store 里那个是 computed。类型仍然指向真模块，所以在取回来这一处收窄成假 store 的形状，四个写入点就不用各自绕只读，而且写进去的值照样按 Track 检
 */
type FakePlayer = {
  currentTrack: Track | null
  audio: { progress: number }
  lyricOffsets: Record<string, number>
}
const usePlayerStore = () => useRealPlayerStore() as unknown as FakePlayer

function track(id: string, overrides: Partial<Track> = {}): Track {
  return {
    id,
    title: `song-${id}`,
    artist: 'artist',
    album: 'album',
    duration: 180,
    filePath: '',
    source: 'demo',
    ...overrides,
  }
}

function lyrics(text: string): LyricData {
  return {
    availability: 'available',
    hasTranslation: false,
    hasRomanization: false,
    lines: [{ time: 1, text }, { time: 3, text: `${text}-next` }],
  }
}

beforeEach(() => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
  mocks.loadAppData.mockResolvedValue({ status: 'loaded', data: {} })
  mocks.saveAppData.mockResolvedValue(true)
  mocks.loadLyricForTrack.mockResolvedValue(null)
})

describe('lyricStore 常驻歌词状态', () => {
  it('切歌后自行加载歌词，不依赖 MusicPlayer 组件挂载', async () => {
    const player = usePlayerStore()
    const lyric = useLyricStore()
    const current = track('1')
    const result = lyrics('current')
    mocks.loadLyricForTrack.mockResolvedValueOnce(result)

    player.currentTrack = current
    await nextTick()
    await vi.waitFor(() => expect(lyric.lyricData).toEqual(result))

    expect(mocks.loadLyricForTrack).toHaveBeenCalledWith(current, { networkFallback: 'default' })
  })

  it('旧歌曲请求晚返回时不覆盖新歌曲歌词', async () => {
    const player = usePlayerStore()
    const lyric = useLyricStore()
    let resolveFirst!: (value: LyricData) => void
    let resolveSecond!: (value: LyricData) => void
    mocks.loadLyricForTrack
      .mockReturnValueOnce(new Promise(resolve => { resolveFirst = resolve }))
      .mockReturnValueOnce(new Promise(resolve => { resolveSecond = resolve }))

    player.currentTrack = track('a')
    await nextTick()
    await vi.waitFor(() => expect(mocks.loadLyricForTrack).toHaveBeenCalledTimes(1))
    player.currentTrack = track('b')
    await nextTick()
    await vi.waitFor(() => expect(mocks.loadLyricForTrack).toHaveBeenCalledTimes(2))

    const second = lyrics('second')
    resolveSecond(second)
    await vi.waitFor(() => expect(lyric.lyricData).toEqual(second))
    resolveFirst(lyrics('stale'))
    await nextTick()

    expect(lyric.lyricData).toEqual(second)
  })

  // 没读成与没有歌词是两回事：前者亮可点的 LOAD FAILED、通知带重试，后者只是空歌词态
  it('加载失败置 loadFailed 并发带重试的通知，重试成功后清掉', async () => {
    const player = usePlayerStore()
    const lyric = useLyricStore()
    mocks.loadLyricForTrack.mockRejectedValueOnce(new Error('plugin down'))

    player.currentTrack = track('fail')
    await nextTick()
    await vi.waitFor(() => expect(lyric.loadFailed).toBe(true))
    const notices = useNoticeStore().notices
    expect(notices.map(n => n.text)).toEqual(['歌词加载失败'])
    expect(notices[0].action?.label).toBe('重试')

    const result = lyrics('recovered')
    mocks.loadLyricForTrack.mockResolvedValueOnce(result)
    notices[0].action?.handler()
    expect(lyric.loadFailed).toBe(false)
    await vi.waitFor(() => expect(lyric.lyricData).toEqual(result))
    expect(lyric.loadFailed).toBe(false)
  })

  // 插件调用失败拿到的是结构化对象，日志里得是真实原因，别记成 error=[object Object]
  it('插件调用失败时错误日志记真实原因', async () => {
    const player = usePlayerStore()
    const lyric = useLyricStore()
    mocks.loadLyricForTrack.mockRejectedValueOnce({ kind: 'pluginError', message: 'Error: 请求失败: 连接失败' })

    player.currentTrack = track('net')
    await nextTick()
    await vi.waitFor(() => expect(lyric.loadFailed).toBe(true))
    expect(mocks.errorFileLog).toHaveBeenCalledWith('lyric', 'load-failed', {
      error: 'pluginError: Error: 请求失败: 连接失败',
    })
  })

  // 读文件出错不抛错，而是交回一份 malformed，同样是没读成
  it('加载结果是 malformed 时同样置 loadFailed 并通知', async () => {
    const player = usePlayerStore()
    const lyric = useLyricStore()
    mocks.loadLyricForTrack.mockResolvedValueOnce({
      availability: 'malformed',
      lines: [],
      hasTranslation: false,
      hasRomanization: false,
    } satisfies LyricData)

    player.currentTrack = track('locked')
    await nextTick()
    await vi.waitFor(() => expect(lyric.loadFailed).toBe(true))
    expect(useNoticeStore().notices.map(n => n.text)).toEqual(['歌词加载失败'])
  })

  it('切歌之后旧歌曲才失败：不亮失败、不通知', async () => {
    const player = usePlayerStore()
    const lyric = useLyricStore()
    let rejectFirst!: (error: unknown) => void
    mocks.loadLyricForTrack
      .mockReturnValueOnce(new Promise((_, reject) => { rejectFirst = reject }))
      .mockResolvedValueOnce(null)

    player.currentTrack = track('old')
    await nextTick()
    await vi.waitFor(() => expect(mocks.loadLyricForTrack).toHaveBeenCalledTimes(1))
    player.currentTrack = track('new')
    await nextTick()
    await vi.waitFor(() => expect(mocks.loadLyricForTrack).toHaveBeenCalledTimes(2))
    rejectFirst(new Error('late failure'))
    await nextTick()

    expect(lyric.loadFailed).toBe(false)
    expect(useNoticeStore().notices).toHaveLength(0)
  })

  it('显示投影和活动行都来自 store 的统一状态', async () => {
    const player = usePlayerStore()
    const lyric = useLyricStore()
    lyric.lyricData = {
      availability: 'available',
      hasTranslation: true,
      hasRomanization: true,
      lines: [
        { time: 1, text: 'one', translation: '一', romanization: 'yi' },
        { time: 3, text: 'two', translation: '二', romanization: 'er' },
      ],
    }
    lyric.showOriginal = false
    lyric.showRomanization = false
    player.audio.progress = 2.8
    await nextTick()

    expect(lyric.displayLines).toEqual([
      { time: 1, text: '', translation: '一', romanization: undefined },
      { time: 3, text: '', translation: '二', romanization: undefined },
    ])
    expect(lyric.activeLineIndex).toBe(1)
  })

  it('歌词偏移只作用于当前曲目，按歌词时钟选行', async () => {
    const player = usePlayerStore()
    const lyric = useLyricStore()
    const result = lyrics('a') // 两行：1 秒、3 秒
    mocks.loadLyricForTrack.mockResolvedValueOnce(result)
    player.lyricOffsets = { 'demo:1': 1.5, 'demo:2': -9 }
    player.currentTrack = track('1')
    await vi.waitFor(() => expect(lyric.lyricData).toEqual(result))
    player.audio.progress = 3.5
    await nextTick()

    // 歌词延后 1.5 秒：进度 3.5 对应歌词时间 2，仍在第一行
    expect(lyric.lyricOffset).toBe(1.5)
    expect(lyric.lyricClock).toBe(2)
    expect(lyric.activeLineIndex).toBe(0)

    player.lyricOffsets = { 'demo:2': -9 }
    await nextTick()
    expect(lyric.lyricOffset).toBe(0)
    expect(lyric.activeLineIndex).toBe(1)
  })

  // 输入框里的值当场生效但不落盘：试听值盖过已保存的值，只作用于设它时的那首歌；撤掉回到已保存的；保存才写进按曲目的偏移
  it('歌词偏移试听：当场生效、不落盘，换歌不带过去，保存后撤掉试听', async () => {
    const player = usePlayerStore()
    const lyric = useLyricStore()
    mocks.loadLyricForTrack.mockResolvedValue(lyrics('a'))
    player.lyricOffsets = { 'demo:1': 1 }
    player.currentTrack = track('1')
    player.audio.progress = 3.5
    await nextTick()

    lyric.previewLyricOffset(-2.5)
    expect(lyric.lyricOffset).toBe(-2.5)
    expect(lyric.lyricClock).toBe(6)
    expect(lyric.savedLyricOffset).toBe(1)
    expect(player.lyricOffsets).toEqual({ 'demo:1': 1 })

    // 换歌：试听只属于上一首，新歌用它自己已保存的值
    player.currentTrack = track('2')
    await nextTick()
    expect(lyric.lyricOffset).toBe(0)
    player.currentTrack = track('1')
    await nextTick()
    lyric.previewLyricOffset(null)
    expect(lyric.lyricOffset).toBe(1)

    lyric.previewLyricOffset(4.25)
    lyric.saveLyricOffset(4.25)
    expect(player.lyricOffsets).toEqual({ 'demo:1': 4.25 })
    expect(lyric.lyricOffset).toBe(4.25)
    // 保存时撤掉了试听：之后改已保存的值，起作用的跟着变
    player.lyricOffsets = { 'demo:1': 0.5 }
    await nextTick()
    expect(lyric.lyricOffset).toBe(0.5)
  })

  it('歌词偏移：没有当前曲目时试听只撤不设，保存直接抛错', () => {
    const lyric = useLyricStore()
    lyric.previewLyricOffset(3)
    expect(lyric.lyricOffset).toBe(0)
    expect(() => lyric.saveLyricOffset(3)).toThrow(/没有当前曲目/)
  })
})

describe('lyricStore 网络歌词黑名单', () => {
  it('下载入库曲目沿用原平台键，并识别旧 filePath 键', () => {
    const lyric = useLyricStore()
    const downloaded = track('local-id', {
      source: 'local',
      filePath: 'C:\\music\\download.flac',
      originSource: 'demo',
      originTrackId: '99',
    })

    expect(lyric.getLyricKey(downloaded)).toBe('demo:99')
    lyric.lyricBlacklist[downloaded.filePath] = { title: downloaded.title, artist: downloaded.artist }
    expect(lyric.isNetworkLyricDisabled(downloaded)).toBe(true)
  })

  it('保存失败时回滚黑名单并保留可见错误', async () => {
    const player = usePlayerStore()
    const lyric = useLyricStore()
    const current = track('99')
    player.currentTrack = current
    await lyric.loadBlacklist()
    await vi.waitFor(() => expect(mocks.loadLyricForTrack).toHaveBeenCalledTimes(1))
    mocks.loadLyricForTrack.mockClear()
    mocks.saveAppData.mockResolvedValueOnce(false)

    await lyric.toggleCurrentNetworkLyric()

    expect(lyric.lyricBlacklist).toEqual({})
    expect(lyric.networkSaveError).toBe('网络歌词开关保存失败，请重试')
    expect(mocks.loadLyricForTrack).not.toHaveBeenCalled()
  })
})
