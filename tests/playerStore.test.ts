import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { nextTick, type Ref } from 'vue'
import type { Track } from '@/types/track'
import type { QueueSource } from '@/types/queue'
import type { StreamInfo, StreamUnavailable } from '@/types/cloudProvider'
import type { AudioSource } from '@/types/audioSource'
import type { ArmedNext, PlaybackFailure, PlayOptions } from '@/composables/useAudioPlayer'

/**
 * 可控 resolve 的流地址解析。三态各有各的分支：完整信息正常起播、null 是解析失败走失败链、undefined 是这次调用被取消组作废（既不算失败也不推进）。
 * 各处共用这个标注，避免手写不同类型时漏掉三态中的某一态
 */
type ResolveStream = (r: StreamInfo | null | undefined) => void

/** 一份流信息，用例只写自己关心的那一项（通常是 url），其余取默认 */
function stream(over: Partial<StreamInfo> = {}): StreamInfo {
  return { url: 'http://mock/song', br: 320000, type: 'mp3', size: null, level: 'exhigh', ...over }
}

// ── 依赖打桩 ──
// 音频引擎：不真的放歌，只记录 play/seek 调用
vi.mock('@/composables/useAudioPlayer', async () => {
  const { ref } = await import('vue')
  const hasTrack = ref(false)
  const playing = ref(false)
  const progress = ref(0)
  const duration = ref(0)
  const volume = ref(0.8)
  const loading = ref(false)
  const buffering = ref(false)
  const bufferedRanges = ref([])
  const seekable = ref<boolean | null>(null)
  // 生产里 pauseByUser 内部就是"记下用户否决位 + 下暂停命令"，桩保持同样的可观察效果：断言 pause 调用次数的用例不因入口拆成两个而失真
  const pause = vi.fn()
  const stub = {
    playing,
    progress,
    duration,
    volume,
    loading,
    buffering,
    bufferedRanges,
    seekable,
    hasTrack,
    play: vi.fn((_source: AudioSource, _options: PlayOptions) => { hasTrack.value = true }),
    pause,
    pauseByUser: vi.fn(() => { pause() }),
    resume: vi.fn(),
    seek: vi.fn((_time: number, _resume?: boolean) => {}),
    setVolume: vi.fn(),
    setFadeEnabled: vi.fn(),
    stop: vi.fn(() => { hasTrack.value = false }),
    onEnd: vi.fn(),
    primeDisplay: vi.fn(),
    prepareStandby: vi.fn(async (_source: AudioSource, _bitrate: number | null, _order: number) => true),
    releaseStandbys: vi.fn((_keep: ReadonlyMap<string, number>) => {}),
    dropStandby: vi.fn((_key: string) => {}),
    releaseFile: vi.fn(async (_path: string) => {}),
    armNext: vi.fn((_next: ArmedNext | null) => {}),
    // 桩是模块级单例，测试对状态的赋值（含经 Pinia 解包写进 ref 的）会跨用例存活。
    // 归零收口在这一处：桩加新状态字段时同步补进来，别再让 beforeEach 手抄清单漏字段
    resetState: () => {
      hasTrack.value = false
      playing.value = false
      progress.value = 0
      duration.value = 0
      volume.value = 0.8
      loading.value = false
      buffering.value = false
      bufferedRanges.value = []
      seekable.value = null
    },
  }
  return { useAudioPlayer: () => stub }
})
// Tauri API：测试环境没有原生层
vi.mock('@tauri-apps/api/core', () => ({
  convertFileSrc: (p: string) => `asset://${p}`,
  invoke: vi.fn(async () => ({})),
}))
// 云端播放：本体不含任何平台实现，provider 由已启用插件提供。
// 这里给一个最小 provider，playerStore 只用得上 getStreamUrl；
// source 为 missing 的曲目查不到 provider，模拟插件已卸载/停用
const cloud = vi.hoisted(() => ({
  // 绑生产签名：三态里 null 是解析失败、undefined 是这次调用被取消组作废，两者在播放器里走的是完全不同的分支，推窄成单一形状就没法在用例里分别喂
  getStreamUrl: vi.fn(
    async (_id: string): Promise<StreamInfo | StreamUnavailable | null | undefined> => (
      { url: 'http://mock/song', br: 320000, type: 'mp3', size: null, level: 'exhigh' }
    ),
  ),
}))
vi.mock('@/services/cloudProviders', () => ({
  getProvider: (source: string | null) =>
    !source || source === 'local' || source === 'missing'
      ? null
      : { loggedIn: true, checkLoginStatus: async () => {}, getStreamUrl: cloud.getStreamUrl },
  selectedQuality: () => 'standard',
}))
// 灰歌轮到时 playTrack 会现场核对（走 libraryStore.verifyTrack）：默认"确认还是缺失"即跳过；
// persist 走 appData，一并打桩
vi.mock('@/services/tauriCommands', async importOriginal => {
  const original = await importOriginal<typeof import('@/services/tauriCommands')>()
  return {
    ...original,
    getTrackMetadata: vi.fn(async (paths: string[]) => ({
      tracks: [] as import('@/services/tauriCommands').RawTrackMeta[],
      missing: paths,
      unsupported: [] as string[],
    })),
  }
})
vi.mock('@/services/appData', () => ({
  loadAppData: vi.fn(async () => ({ status: 'missing' })),
  saveAppData: vi.fn(async () => true),
}))

import { useAudioPlayer } from '@/composables/useAudioPlayer'
import { usePlayerStore } from '@/stores/playerStore'
import { useNoticeStore } from '@/stores/noticeStore'
import { useLibraryStore } from '@/stores/libraryStore'
import { usePlaylistStore } from '@/stores/playlistStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { filterLibraryTracks } from '@/utils/librarySearch'
import { trackKey } from '@/utils/trackKey'
import { loadAppData, saveAppData } from '@/services/appData'
import { setFrontendFileLogging } from '@/utils/debug'
import { invoke } from '@tauri-apps/api/core'
import { AUTO_ADVANCE, type NextOrigin, type PrevOrigin } from '@/types/playOrigin'

// 这两个只表示"用户按了传输键"，具体哪个面不参与任何判据，用例不关心
const USER_NEXT: NextOrigin = { kind: 'user-transport', surface: 'main-player' }
const USER_PREV: PrevOrigin = { kind: 'user-transport', surface: 'main-player' }

/**
 * 桩和真接口有两处刻意的不一样，集中在这里说清楚，用例里就不用逐处绕：
 * hasTrack 生产是 computed(当前播放 !== null)，桩换成可写 ref，用例要能直接摆布"引擎里有没有歌"；
 * resetState 是桩专有的，负责把这个模块级单例桩的状态归零，真接口上没有。
 * 除这两个以外每个成员都还挂在真签名上，生产改 play 的参数表这里就红
 */
type AudioStub = Omit<ReturnType<typeof useAudioPlayer>, 'hasTrack'> & {
  hasTrack: Ref<boolean>
  resetState: () => void
}
const audio = useAudioPlayer() as unknown as AudioStub

/** 第 index 次 audio.play 的来源与选项，负数从后往前数。mock 的参数类型绑着生产签名 */
function playArgs(index = -1): [AudioSource, PlayOptions] {
  const call = vi.mocked(audio.play).mock.calls.at(index)
  if (!call) throw new Error(`audio.play 没有第 ${index} 次调用`)
  return call
}

/** 第 index 次 audio.play 带的失败回调。生产里每条播放路径都给，没给就是接线断了 */
function loadErrorOf(index = -1): (failure: PlaybackFailure) => void {
  const handler = playArgs(index)[1].onLoadError
  if (!handler) throw new Error('这次 play 没带 onLoadError')
  return handler
}

function startedOf(index = -1): () => void {
  const handler = playArgs(index)[1].onStarted
  if (!handler) throw new Error('这次 play 没带 onStarted')
  return handler
}

/** 没出过声的失败（加载失败、格式认不出） */
const SILENT_FAILURE: PlaybackFailure = { sounded: false, position: 0, code: 'source' }

// 每条用例换一个 Pinia，但上一条的 playerStore 不会自己消失：它的 watcher 还盯着音频桩这个模块级单例的 hasTrack、loading，
// 下一条用例一动它们，旧 store 就会按自己的队列去预载、去预排，把这条用例的调用记录搅脏。收尾时把当前那个 store 停掉
afterEach(() => {
  usePlayerStore().$dispose()
})

// 最小 Track 构造器
function t(id: string, source: string = 'local'): Track {
  return {
    id,
    title: `song-${source}-${id}`,
    artist: 'artist',
    album: 'album',
    duration: 180,
    filePath: source === 'local' ? `C:\\music\\${id}.flac` : '',
    source,
  }
}

const localSource: QueueSource = { kind: 'local-library', filter: null }
const playlistSource: QueueSource = { kind: 'cloud', pluginId: 'demo', list: 'playlist', id: 'p1' }

describe('playerStore 队列（TrackKey 身份）', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    // 音频桩是模块级单例：clearAllMocks 清调用记录，resetState 清状态（含测试经 Pinia 解包写进 ref 的）
    vi.clearAllMocks()
    audio.resetState()
  })

  it('切 shuffle 不误删跨平台同 id 曲目', async () => {
    const player = usePlayerStore()
    // local:1 与 demo:1 同 id 不同平台，是两首歌
    await player.setQueue([t('1', 'local'), t('1', 'demo'), t('2', 'local')], 1)
    expect(player.currentTrack?.source).toBe('demo')

    expect(player.playMode).toBe('sequential')
    player.changePlayMode() // → loop
    player.changePlayMode() // → single
    player.changePlayMode() // → shuffle
    expect(player.playMode).toBe('shuffle')
    // 按裸 id 过滤会把 local:1 一起滤掉（队列缩成 2）
    expect(player.shuffledQueue.length).toBe(3)
    expect(player.currentTrack?.source).toBe('demo')
    expect(player.currentIndex).toBe(0)
  })

  it('shuffle 切回顺序时按 TrackKey 恢复原位置', async () => {
    const player = usePlayerStore()
    await player.setQueue([t('1', 'local'), t('1', 'demo'), t('2', 'local')], 1)
    player.changePlayMode() // loop
    player.changePlayMode() // single
    player.changePlayMode() // shuffle
    player.changePlayMode() // → sequential
    // findIndex 按裸 id 会命中 local:1（index 0），导致错位
    expect(player.currentIndex).toBe(1)
    expect(player.currentTrack?.source).toBe('demo')
  })

  it('下一首播放始终复制插在当前项后，模式切换与单项删除不吞副本', async () => {
    const player = usePlayerStore()
    const first = t('1', 'demo')
    const second = t('2', 'demo')
    await player.setQueue([first, second], 0)

    await player.queueNext(first)
    expect(player.queue.map(track => track.id)).toEqual(['1', '1', '2'])
    expect(new Set(player.queue.map(track => track.queueEntryId)).size).toBe(3)
    expect(player.currentIndex).toBe(0)
    const currentEntryId = player.currentTrack?.queueEntryId
    expect(currentEntryId).toBe(player.queue[0].queueEntryId)

    player.changePlayMode()
    player.changePlayMode()
    player.changePlayMode()
    expect(player.shuffledQueue).toHaveLength(3)
    player.changePlayMode()
    expect(player.currentTrack?.queueEntryId).toBe(currentEntryId)

    player.removeFromQueue(1)
    expect(player.queue.map(track => track.id)).toEqual(['1', '2'])
  })

  it('下一首播放在空队列时直接播放目标曲目', async () => {
    const player = usePlayerStore()
    await player.queueNext(t('1', 'demo'))
    expect(player.queue).toHaveLength(1)
    expect(player.currentTrack?.id).toBe('1')
    expect(audio.play).toHaveBeenCalled()
  })

  it('removeFromQueue 精确删除指定条目，不连带同 id 条目', async () => {
    const player = usePlayerStore()
    await player.setQueue([t('1', 'local'), t('1', 'demo'), t('2', 'local')], 2)
    // 删除 index 0（local:1），demo:1 必须幸存
    player.removeFromQueue(0)
    expect(player.queue.length).toBe(2)
    expect(player.queue.some(x => x.id === '1' && x.source === 'demo')).toBe(true)
    // 当前歌（local:2）位置正确跟随
    expect(player.currentTrack?.id).toBe('2')
  })

  it('sequential 队尾手动下一首回到队首，自然结束暂停后再播放也从队首继续', async () => {
    const player = usePlayerStore()
    await player.setQueue([t('1'), t('2')], 1)
    vi.mocked(audio.play).mockClear()

    await player.playNext(USER_NEXT)
    expect(player.currentIndex).toBe(0)
    expect(player.desiredPlaying).toBe(true)
    expect(audio.play).toHaveBeenLastCalledWith(
      { kind: 'file', path: expect.stringContaining('1.flac') },
      // autoStart 跟着播放意图走
      expect.objectContaining({ startAt: undefined, autoStart: true }),
    )

    await player.setQueue([t('1'), t('2')], 1)
    vi.mocked(audio.play).mockClear()
    await player.playNext(AUTO_ADVANCE)
    expect(player.currentIndex).toBe(1)
    expect(player.desiredPlaying).toBe(false)
    expect(audio.play).not.toHaveBeenCalled()

    await player.togglePlay('main-player')
    expect(player.currentIndex).toBe(0)
    expect(player.desiredPlaying).toBe(true)
    expect(audio.play).toHaveBeenLastCalledWith(
      { kind: 'file', path: expect.stringContaining('1.flac') },
      // autoStart 跟着播放意图走
      expect.objectContaining({ startAt: undefined, autoStart: true }),
    )
  })

  it('loop 播到末尾回卷', async () => {
    const player = usePlayerStore()
    await player.setQueue([t('1'), t('2')], 1)
    player.playMode = 'loop'
    await player.playNext(USER_NEXT)
    expect(player.currentIndex).toBe(0)
  })

  it('single 只在自动链重播当前曲目，用户按下一曲真切歌', async () => {
    const player = usePlayerStore()
    await player.setQueue([t('1'), t('2')], 0)
    player.playMode = 'single'
    // 自动链（自然播完）：单曲循环重播当前
    await player.playNext(AUTO_ADVANCE)
    expect(player.currentIndex).toBe(0)
    expect(player.currentTrack?.id).toBe('1')
    // 用户切歌是明确意图，循环模式不拦：按队列顺序前进，与上一曲对称
    await player.playNext(USER_NEXT)
    expect(player.currentTrack?.id).toBe('2')
    await player.playPrev(USER_PREV)
    expect(player.currentTrack?.id).toBe('1')
  })

  it('shuffle 模式沿 shuffledQueue 前进', async () => {
    const player = usePlayerStore()
    await player.setQueue([t('1'), t('2'), t('3')], 0)
    player.changePlayMode() // loop
    player.changePlayMode() // single
    player.changePlayMode() // shuffle：当前歌置首
    expect(player.currentIndex).toBe(0)
    await player.playNext(USER_NEXT)
    expect(player.currentIndex).toBe(1)
    expect(player.currentTrack).toBe(player.shuffledQueue[1])
  })

  it('自定义曲绘按 TrackKey 存取，跨平台不串', async () => {
    const player = usePlayerStore()
    const local = t('9', 'local')
    const cloud = t('9', 'demo')
    await player.setQueue([local, cloud], 0)
    // 存原始路径，显示时经 convertFileSrc（mock 为 asset:// 前缀）
    player.setCustomCover(local, 'C:\\covers\\a.png')
    expect(player.currentCover).toBe('asset://C:\\covers\\a.png')
    // 切到 demo:9 → 不能串用 local:9 的曲绘
    await player.playNext(USER_NEXT)
    expect(player.currentCover).not.toBe('asset://C:\\covers\\a.png')
  })

  it('歌词偏移与自定义曲绘同存一个文件，任一方保存都带齐两个字段', async () => {
    vi.mocked(loadAppData).mockResolvedValueOnce({
      status: 'loaded',
      // 手改坏的偏移值读入时丢掉
      data: { customCovers: { 'local:1': 'C:\\a.png' }, lyricOffsets: { 'local:1': 0.5, 'local:2': 'x', 'local:3': 0 } },
    })
    const player = usePlayerStore()
    await player.hydrateCustomizations()
    expect(player.lyricOffsets).toEqual({ 'local:1': 0.5 })

    const two = t('2', 'local')
    player.setLyricOffset(two, 0.1 + 0.2) // 浮点尾巴收到百分之一秒
    expect(player.lyricOffsetFor(two)).toBe(0.3)
    expect(vi.mocked(saveAppData)).toHaveBeenLastCalledWith('customizations', {
      customCovers: { 'local:1': 'C:\\a.png' },
      lyricOffsets: { 'local:1': 0.5, 'local:2': 0.3 },
    })

    player.setCustomCover(two, 'C:\\b.png')
    expect(vi.mocked(saveAppData)).toHaveBeenLastCalledWith('customizations', {
      customCovers: { 'local:1': 'C:\\a.png', 'local:2': 'C:\\b.png' },
      lyricOffsets: { 'local:1': 0.5, 'local:2': 0.3 },
    })

    player.setLyricOffset(two, 0) // 归零即删键
    expect(player.lyricOffsets).toEqual({ 'local:1': 0.5 })
  })

  it('restoreQueue 恢复队列与进度且不自动播放，本地当前曲预载待命', async () => {
    const player = usePlayerStore()
    const tracks = [t('1'), t('2'), t('3')]
    player.restoreQueue(tracks, 1, 42)

    // 队列/当前曲目就位；本地当前曲预载（建引擎不出声，autoStart=false），按播放键走 hasTrack 分支直接出声，免掉点击后现场建实例的顿挫
    expect(player.queue.length).toBe(3)
    expect(player.currentTrack?.id).toBe('2')
    expect(player.pendingSeek).toBe(42)
    expect(player.audio.play).toHaveBeenCalledWith(
      { kind: 'file', path: 'C:\\music\\2.flac' },
      expect.objectContaining({ startAt: 42, autoStart: false }),
    )
    expect(player.audio.playing).toBe(false)
    // 进度条展示预热
    expect(player.audio.primeDisplay).toHaveBeenCalledWith(42, 180)

    // 按播放：引擎已预载在场，业务意图从暂停翻为播放，直接 resume 不再现场加载
    await player.togglePlay('main-player')
    expect(player.desiredPlaying).toBe(true)
    expect(player.audio.resume).toHaveBeenCalled()
    expect(player.audio.play).toHaveBeenCalledTimes(1)
  })

  // 预载落地后位置在引擎里了。待续播位置不清的话，之后会话进度、删文件的释放位置、上一首的回退点都读到这个旧位置（预载经 resume 出声，走不到 playTrack 的 onStarted）
  it('会话恢复的预载落地后，待续播位置作废', () => {
    const player = usePlayerStore()
    player.restoreQueue([t('1'), t('2')], 1, 42)
    startedOf()()
    expect(player.pendingSeek).toBeNull()
  })

  // 预载已经落地（待续播位置清了），之后没按播放就静默失效：位置得从失败信息里拿回来，不然下次按播放从头放
  it('预载落地后静默失效：位置留给下次播放，不起加载链', () => {
    const player = usePlayerStore()
    player.restoreQueue([t('1'), t('2')], 1, 42)
    startedOf()()
    loadErrorOf()({ sounded: false, position: 42, code: 'source' })
    expect(player.pendingSeek).toBe(42)
    expect(player.audio.primeDisplay).toHaveBeenLastCalledWith(42, 180)
    expect(player.audio.play).toHaveBeenCalledTimes(1)
  })

  it('用户按了播放、预载还没出声就失效：从失败时的位置走完整加载链重来', async () => {
    const player = usePlayerStore()
    player.restoreQueue([t('1'), t('2')], 1, 42)
    startedOf()()
    audio.hasTrack.value = true
    await player.togglePlay('main-player')
    audio.hasTrack.value = false
    loadErrorOf()({ sounded: false, position: 42, code: 'source' })
    await vi.waitFor(() => expect(player.audio.play).toHaveBeenCalledTimes(2))
    expect(playArgs()).toEqual([{ kind: 'file', path: 'C:\\music\\2.flac' }, expect.objectContaining({ startAt: 42 })])
  })

  // 预载出声之后播到一半断流：那是一条全新的失败链，向后走，不能按老位置重载（重载会把用户拉回会话恢复时的进度）
  it('预载出过声之后再失败：走失败链去下一首，不按旧位置重载', async () => {
    const player = usePlayerStore()
    player.restoreQueue([t('1'), t('2'), t('3')], 1, 42)
    startedOf()()
    audio.hasTrack.value = true
    await player.togglePlay('main-player')
    audio.hasTrack.value = false
    loadErrorOf()({ sounded: true, position: 120, code: 'source' })
    await vi.waitFor(() => expect(player.audio.play).toHaveBeenCalledTimes(2))
    expect(player.currentTrack?.id).toBe('3')
    expect(playArgs()[1].startAt).toBeUndefined()
  })

  it('restoreQueue 云端当前曲后台预载：解析流地址建引擎不出声', async () => {
    const player = usePlayerStore()
    player.restoreQueue([t('1', 'demo'), t('2', 'demo')], 0, 15)

    // 预载是异步链（登录恢复+流地址解析），落地后建引擎但不出声
    await vi.waitFor(() => expect(player.audio.play).toHaveBeenCalled())
    expect(player.audio.play).toHaveBeenCalledWith(
      { kind: 'url', url: 'http://mock/song' },
      expect.objectContaining({ startAt: 15, autoStart: false }),
    )
    expect(player.audio.playing).toBe(false)
    // 云端预载同样带落地回调，落地后待续播位置作废
    startedOf()()
    expect(player.pendingSeek).toBeNull()
    // 码率随预载提前点亮（音质标签播放前就有 Kbps 段）
    expect(player.cloudBitrate).toBe(320000)
  })

  // 预载跨着登录恢复和取流两个 await，seek 不递增 playGen，预载照样有效。入口时拍的位置快照会把等待期间拖的进度条盖掉，之后按播放走 resume 从旧位置续播
  it('云端预载等待取流期间的 seek 落到预载实例上', async () => {
    let resolveUrl!: ResolveStream
    cloud.getStreamUrl.mockReturnValueOnce(new Promise(resolve => { resolveUrl = resolve }))
    const player = usePlayerStore()
    player.restoreQueue([t('1', 'demo')], 0, 10)
    await vi.waitFor(() => expect(cloud.getStreamUrl).toHaveBeenCalled())

    player.seekPreservingPlayback(60)
    player.seekPreservingPlayback(0) // 拖回开头也要算数，0 不是"没有位置"
    resolveUrl(stream())

    await vi.waitFor(() => expect(player.audio.play).toHaveBeenCalled())
    expect(player.audio.play).toHaveBeenCalledWith(
      { kind: 'url', url: 'http://mock/song' },
      expect.objectContaining({ startAt: 0, autoStart: false }),
    )
  })

  it('暂停时拖动进度条提交 seek 后仍保持暂停（已加载态）', () => {
    const player = usePlayerStore()
    player.restoreQueue([t('1')], 0, 0)
    audio.hasTrack.value = true
    player.audio.playing = false

    player.seekPreservingPlayback(42)

    expect(player.audio.seek).toHaveBeenCalledWith(42, false)
  })

  it('播放时拖动进度条提交 seek 后继续播放（已加载态）', () => {
    const player = usePlayerStore()
    player.restoreQueue([t('1')], 0, 0)
    audio.hasTrack.value = true
    player.audio.playing = true

    player.seekPreservingPlayback(42)

    expect(player.audio.seek).toHaveBeenCalledWith(42, true)
  })

  it('未加载态 seek 更新逻辑位置和展示进度，不调 audio.seek', () => {
    const player = usePlayerStore()
    // 云端曲恢复不预载，保持真正的未加载态（本地曲恢复会预载引擎）
    player.restoreQueue([t('1', 'demo')], 0, 10)
    // restoreQueue 的 primeDisplay 是 mock（不真正设 duration），手动模拟
    player.audio.duration = 180
    vi.clearAllMocks()

    player.seekPreservingPlayback(88)

    expect(player.audio.seek).not.toHaveBeenCalled()
    expect(player.pendingSeek).toBe(88)
    expect(player.audio.primeDisplay).toHaveBeenCalledWith(88, 180)
  })

  it('拖动预览只广播时间，释放后清理预览并通知 MV 立即同步', () => {
    const player = usePlayerStore()
    player.restoreQueue([t('1')], 0, 0)
    audio.hasTrack.value = true
    const initialVersion = player.seekVersion
    player.audio.playing = false

    player.previewSeek(88)

    expect(player.seekPreviewTime).toBe(88)
    expect(player.audio.seek).not.toHaveBeenCalled()

    player.seekPreservingPlayback(88)

    expect(player.seekPreviewTime).toBeNull()
    expect(player.seekVersion).toBe(initialVersion + 1)
    expect(player.audio.seek).toHaveBeenCalledWith(88, false)
  })

  it('切歌会作废上一首尚未释放的进度预览', async () => {
    const player = usePlayerStore()
    await player.setQueue([t('1'), t('2')], 0)
    player.previewSeek(88)

    await player.playNext(USER_NEXT)

    expect(player.seekPreviewTime).toBeNull()
    expect(player.currentTrack).toMatchObject({ id: '2' })
  })

  it('删除非当前本地文件只清理对应队列项，不影响云端同 id 曲目', async () => {
    const player = usePlayerStore()
    const local = t('1', 'local')
    const cloud = t('1', 'demo')
    await player.setQueue([local, cloud, t('2', 'local')], 1)

    const released = await player.releaseLocalFile(local.filePath)
    expect(released.wasCurrent).toBe(false)
    player.purgeLocalFile(released)

    expect(player.queue).toHaveLength(2)
    expect(player.queue.some(track => track.source === 'demo' && track.id === '1')).toBe(true)
    expect(player.currentTrack).toMatchObject({ source: 'demo', id: '1' })
    expect(player.audio.stop).toHaveBeenCalledTimes(1) // 仅 setQueue 初始播放时停止旧引擎
  })

  it('删除正在播放的本地文件会切到后继曲目并保持播放意图', async () => {
    const player = usePlayerStore()
    const first = t('1', 'local')
    const second = t('2', 'local')
    await player.setQueue([first, second], 0)
    player.audio.playing = true

    const released = await player.releaseLocalFile(first.filePath)
    expect(released.wasCurrent).toBe(true)
    expect(player.desiredPlaying).toBe(true) // 释放不动意图，续播与否收尾时现读
    player.purgeLocalFile(released)

    expect(player.queue).toEqual([expect.objectContaining(second)])
    expect(player.currentTrack).toMatchObject({ source: 'local', id: '2' })
    expect(player.audio.play).toHaveBeenLastCalledWith(
      { kind: 'file', path: 'C:\\music\\2.flac' },
      expect.objectContaining({ startAt: undefined, autoStart: true }), // 删除前在播 → 续播下一首照样出声
    )
  })

  // 播放意图快照走统一采样：加载中（还没出声）的歌也是用户点了播放的意图态，手拼 playing 会让这时被删除的歌丢掉"删完续播"
  it('加载中的歌被删除时播放意图不丢', async () => {
    const player = usePlayerStore()
    const a = t('a')
    await player.setQueue([a, t('b')], 0)
    await vi.waitFor(() => expect(audio.play).toHaveBeenCalledTimes(1))
    audio.loading.value = true // 还在缓冲，未出声

    const released = await player.releaseLocalFile(a.filePath)
    expect(player.desiredPlaying).toBe(true) // 加载中被删也仍是播放意图

    player.purgeLocalFile(released) // 删除成功
    await vi.waitFor(() => expect(audio.play).toHaveBeenCalledTimes(2)) // 自动续播 b
  })

  // 等待期间用户点了同一个文件在队列里的另一份副本：filePath 照样相等，只比路径的话迟到的恢复会把旧进度扣到用户刚选的那一份上
  it('删除等待期间用户改播别的，迟到的恢复不再落地', async () => {
    const player = usePlayerStore()
    const track = t('1', 'local')
    await player.setQueue([track], 0)
    // setQueue 恒去重，同曲副本只能靠"下一首播放"造：两份 filePath 相同、身份不同
    await player.queueNext(track)
    expect(player.queue).toHaveLength(2)
    player.audio.playing = true
    player.audio.progress = 37

    const released = await player.releaseLocalFile(track.filePath)
    expect(released.wasCurrent).toBe(true)
    await player.playFromQueue(1, 'queue-panel') // 用户改播另一份副本，从头开始
    expect(player.currentIndex).toBe(1)

    player.restoreReleasedLocalFile(released) // 删除失败，迟到的恢复

    // 恢复若落地，会拿旧进度 37 秒把用户刚点的这一份重新拉起
    expect(playArgs()[1].startAt).not.toBe(37)
    expect(player.currentIndex).toBe(1)
  })

  // 引擎里没有这首时 seek 只更新 pendingSeek，不启动新加载链也就不推播放代次，光比代次挡不住这条：迟到的恢复会拿旧进度盖掉用户刚拖到的位置
  it('删除等待期间用户拖了进度条，迟到的恢复不覆盖新位置', async () => {
    const player = usePlayerStore()
    const track = t('1', 'local')
    await player.setQueue([track], 0)
    player.audio.playing = true
    player.audio.progress = 37

    const released = await player.releaseLocalFile(track.filePath)
    player.seekPreservingPlayback(120) // 音频已停，只落在 pendingSeek 上
    expect(player.pendingSeek).toBe(120)

    player.restoreReleasedLocalFile(released) // 删除失败，迟到的恢复

    expect(player.pendingSeek).toBe(120)
  })

  // togglePlay 先按 desiredPlaying 裁决再看引擎：停了音频却留着播放意图的话，用户看到暂停、按下去被解释成"暂停在途播放"，得按第二下才出声
  it('暂停中删掉当前曲，不续播且意图保持暂停', async () => {
    const player = usePlayerStore()
    const target = t('gone', 'local')
    await player.setQueue([target, t('rest', 'local')], 0)
    player.pausePlayback() // 删除时是暂停态
    const released = await player.releaseLocalFile(target.filePath)

    player.purgeLocalFile(released)

    expect(player.currentTrack?.id).toBe('rest')
    expect(player.desiredPlaying).toBe(false)
  })

  // 事务化的核心：续不续播看收尾那一刻的意图，不看删除发起时的状态。
  // 冻结出门时的 wasPlaying 会吞掉等待期间按的播放
  it('删除等待期间按了播放，删除成功后接着播下一首', async () => {
    const player = usePlayerStore()
    const target = t('gone', 'local')
    await player.setQueue([target, t('rest', 'local')], 0)
    player.pausePlayback() // 发起删除时是暂停的
    const released = await player.releaseLocalFile(target.filePath)
    vi.mocked(audio.play).mockClear()

    await player.togglePlay('main-player') // 等待期间用户按了播放
    expect(player.desiredPlaying).toBe(true)
    expect(audio.play).not.toHaveBeenCalled() // 但不去打开正在被删的那个文件

    player.purgeLocalFile(released)

    expect(player.currentTrack?.id).toBe('rest')
    expect(player.desiredPlaying).toBe(true)
    expect(audio.play).toHaveBeenCalledTimes(1) // 续播下一首
  })

  // 意图只在确定会发生播放动作时提交。放在导航入口的话，"整队都播不了直接 return"这些早退会留下"界面显示播放、实际没有声音"，用户再按一下还被当成暂停
  it('暂停中按下一首但整队都播不了，意图不许翻成播放', async () => {
    const player = usePlayerStore()
    const blocked = { ...t('blocked', 'demo'), playable: false, unplayableReason: '无版权' }
    await player.setQueue([t('a', 'local'), blocked], 0)
    player.pausePlayback()
    expect(player.desiredPlaying).toBe(false)
    vi.mocked(audio.play).mockClear()

    await player.playNext(USER_NEXT)

    expect(player.currentTrack?.id).toBe('a') // 零变更
    expect(player.desiredPlaying).toBe(false)
    expect(audio.play).not.toHaveBeenCalled()
  })

  // 后台把当前曲换成了另一首（删光之后来源自动恢复）：代按的恢复权对这首新歌不作数，否则关掉 MV 会把一首用户从没点过的歌播起来
  it('MV 开着时当前曲被后台换人，关 MV 不去播那首没点过的歌', async () => {
    const player = usePlayerStore()
    const a = t('a', 'local')
    await player.setQueue([a], 0, localSource)
    audio.playing.value = true

    player.pauseForOnlineMv() // 代按暂停
    const released = await player.releaseLocalFile(a.filePath)
    player.purgeLocalFile(released) // 删光，进入未加载态
    expect(player.currentTrack).toBeNull()

    player.updateQueueSource(localSource, [t('b', 'local')]) // 来源恢复，自动选中 b
    vi.mocked(audio.play).mockClear()
    player.onOnlineMvClosed()

    expect(player.desiredPlaying).toBe(false)
    expect(audio.play).not.toHaveBeenCalled()
  })

  // 删的不是当前曲时压根没挂令牌，那张凭据就不该有撤销权：借用当时的代次会撞上"当前曲正在删、顺手清理另一条记录"，把当前曲的保护抹掉
  it('清理非当前曲的删除记录，不撤当前曲正在进行的释放令牌', async () => {
    const player = usePlayerStore()
    const a = t('a', 'local')
    const b = t('b', 'local')
    await player.setQueue([a, b], 0)

    const releasedA = await player.releaseLocalFile(a.filePath) // 当前曲：持令牌
    const releasedB = await player.releaseLocalFile(b.filePath) // 非当前曲：不持令牌
    expect(releasedB.wasCurrent).toBe(false)

    player.purgeLocalFile(releasedB) // B 先收尾

    expect(player.resolvingStream).toBe(true) // A 的令牌还在
    void releasedA
  })

  it('非当前曲凭据恢复不碰当前曲的释放令牌', async () => {
    const player = usePlayerStore()
    const a = t('a', 'local')
    const b = t('b', 'local')
    await player.setQueue([a, b], 0)

    const releasedA = await player.releaseLocalFile(a.filePath)
    const releasedB = await player.releaseLocalFile(b.filePath)
    expect(releasedB.wasCurrent).toBe(false)

    player.restoreReleasedLocalFile(releasedB)

    expect(player.resolvingStream).toBe(true) // A 的令牌还在
    void releasedA
  })

  // 回落只该撤销"被放弃的候选"。前面全是确定播不了的时候当前曲根本没换过人，这时推代次会把出发曲自己在途的解析（乃至它的释放事务）一起作废
  it('前面全播不了时回落，不作废出发曲自己在途的解析', async () => {
    let resolveUrl!: ResolveStream
    cloud.getStreamUrl.mockReturnValueOnce(new Promise(resolve => { resolveUrl = resolve }))
    const player = usePlayerStore()
    const blocked = { ...t('blocked', 'demo'), playable: false, unplayableReason: '无版权' }
    void player.setQueue([blocked, t('origin', 'demo')], 1)
    await vi.waitFor(() => expect(player.resolvingStream).toBe(true))

    await player.playPrev(USER_PREV) // 前面只有确定播不了的

    expect(player.currentTrack?.id).toBe('origin')
    expect(player.resolvingStream).toBe(true) // 出发曲自己的解析没被作废
    expect(player.desiredPlaying).toBe(true) // 意图也不能动：没离开过出发曲

    resolveUrl(stream({ url: 'http://mock/origin' }))
    await vi.waitFor(() => expect(audio.play).toHaveBeenCalled())
    // 地址回来照常出声。只断言"play 被调用"的话，静音落地也会通过，保住了解析却把意图清成暂停，正是这条要挡的回归
    const [source, options] = playArgs()
    expect(source).toEqual({ kind: 'url', url: 'http://mock/origin' })
    expect(options.autoStart).toBe(true)
  })

  // 等待期间按上一首同样不许起加载链：它走的是"引擎里没有这首"的分支，只记位置，等收尾时按最新意图兑现
  it('删除等待期间按上一首只记位置，不去打开待删的文件', async () => {
    const player = usePlayerStore()
    const a = t('a', 'local')
    await player.setQueue([a], 0)
    const released = await player.releaseLocalFile(a.filePath)
    vi.mocked(audio.play).mockClear()

    await player.playPrev(USER_PREV) // 单曲队列从头重播

    expect(audio.play).not.toHaveBeenCalled()
    expect(player.pendingSeek).toBe(0)
    expect(player.desiredPlaying).toBe(true) // 用户动作照样提交意图
    void released
  })

  // 用户按播放 → 预载实例失效 → 后台回落。这条链不是新的用户动作：它不能把更晚的暂停重新翻成播放，否则就是自动落地冒充点播
  it('预载失效后的后台回落不反转更晚的暂停', async () => {
    const player = usePlayerStore()
    player.restoreQueue([t('a', 'local')], 0, 30)
    await vi.waitFor(() => expect(audio.play).toHaveBeenCalledTimes(1))
    audio.hasTrack.value = true

    await player.togglePlay('main-player') // 用户按播放，授权预载实例失效时回落
    expect(player.desiredPlaying).toBe(true)
    player.pausePlayback() // 随后又按了暂停
    expect(player.desiredPlaying).toBe(false)

    loadErrorOf(0)({ sounded: false, position: 30, code: 'source' }) // 预载实例这时才报失效，后台回落
    await vi.waitFor(() => expect(audio.play).toHaveBeenCalledTimes(2))

    expect(player.desiredPlaying).toBe(false) // 暂停没被翻回去
    expect(playArgs()[1]).toMatchObject({ autoStart: false, startAt: 30 }) // 也不出声，位置接着失败时的
  })

  // 释放令牌带所有权：A 的收尾不能把 B 的删除保护一起撤了，否则 B 还在删，用户按播放却能重新打开它
  it('两个文件的删除交错时，先回执的不撤后一个的令牌', async () => {
    const player = usePlayerStore()
    const a = t('a', 'local')
    const b = t('b', 'local')
    await player.setQueue([a, b], 0)

    const releasedA = await player.releaseLocalFile(a.filePath) // 删 A（当时的当前曲）
    await player.playFromQueue(1, 'queue-panel') // 用户切到 B
    expect(player.currentTrack?.id).toBe('b')
    const releasedB = await player.releaseLocalFile(b.filePath) // 再删 B：令牌换成 B 的
    expect(player.resolvingStream).toBe(true)
    if (!releasedA.wasCurrent || !releasedB.wasCurrent) throw new Error('两次冻结当前曲都应持有释放令牌')
    expect(releasedA.releaseToken).not.toBe(releasedB.releaseToken)

    player.restoreReleasedLocalFile(releasedA) // A 的失败回执迟到

    expect(player.resolvingStream).toBe(true) // B 的令牌还在
    void releasedB
  })

  it('删除失败后可恢复原本正在播放的本地曲目和进度', async () => {
    const player = usePlayerStore()
    const track = t('1', 'local')
    await player.setQueue([track], 0)
    player.audio.playing = true
    player.audio.progress = 37

    const released = await player.releaseLocalFile(track.filePath)
    player.restoreReleasedLocalFile(released)

    expect(player.currentTrack).toMatchObject({ source: 'local', id: '1' })
    expect(player.audio.play).toHaveBeenLastCalledWith(
      { kind: 'file', path: 'C:\\music\\1.flac' },
      expect.objectContaining({ startAt: 37, autoStart: true }), // 删除失败前在播 → 恢复出声
    )
  })

  it('来源重排后按 trackKey 重新锚定当前曲并采用新后续顺序', async () => {
    const player = usePlayerStore()
    const current = t('current', 'demo')
    await player.setQueue([t('old-before', 'demo'), current, t('old-next', 'demo')], 1, playlistSource)

    player.updateQueueSource(playlistSource, [t('new-before', 'demo'), { ...current, title: '新标题' }, t('new-next', 'demo')])

    expect(player.currentTrack).toMatchObject({ id: 'current', title: current.title })
    expect(player.queue.map(track => track.id)).toEqual(['new-before', 'current', 'new-next'])
    await player.playNext(USER_NEXT)
    expect(player.currentTrack?.id).toBe('new-next')
  })

  it('当前曲从更新来源消失后临时置顶，自然结束移除临时项且不自动播放新来源', async () => {
    const player = usePlayerStore()
    const current = t('current', 'demo')
    await player.setQueue([current, t('old-next', 'demo')], 0, playlistSource)
    player.updateQueueSource(playlistSource, [t('fresh-a', 'demo'), t('fresh-b', 'demo')])

    expect(player.currentDetachedFromSource).toBe(true)
    expect(player.activeQueue.map(track => track.id)).toEqual(['current', 'fresh-a', 'fresh-b'])
    const onEnd = vi.mocked(audio.onEnd).mock.calls.at(-1)?.[0] as () => void
    const playCount = vi.mocked(audio.play).mock.calls.length
    onEnd()

    expect(player.currentDetachedFromSource).toBe(false)
    expect(player.currentTrack?.id).toBe('fresh-a')
    expect(player.audio.playing).toBe(false)
    expect(player.queue.map(track => track.id)).toEqual(['fresh-a', 'fresh-b'])
    expect(audio.play).toHaveBeenCalledTimes(playCount)
  })

  // 来源更新写进队列的条目也必须带身份：整队 queueEntryId 都是 undefined 时，切随机那步的 track.queueEntryId !== current.queueEntryId 恒假，除当前曲外整队被摘空
  it('来源更新后的队列条目仍各有身份，切随机不塌成一首', async () => {
    const player = usePlayerStore()
    await player.setQueue([t('current', 'demo')], 0, playlistSource)
    player.updateQueueSource(playlistSource, [t('first', 'demo'), t('second', 'demo'), t('third', 'demo')])
    const onEnd = vi.mocked(audio.onEnd).mock.calls.at(-1)?.[0] as () => void
    onEnd() // 临时曲收尾，队列整个换成新来源

    expect(new Set(player.queue.map(track => track.queueEntryId)).size).toBe(3)

    player.changePlayMode() // loop
    player.changePlayMode() // single
    player.changePlayMode() // → shuffle
    expect(player.shuffledQueue.map(track => track.id).sort()).toEqual(['first', 'second', 'third'])
  })

  // 两个队列一开始共享同一批 Track 对象，但快照落地是逐队列 splice 新对象的：刷新过一次之后同一条目在两个队列里就是两个对象，按对象引用删只会命中其中一个
  it('快照落地后删除条目，两个队列都要摘掉，切模式不复活', async () => {
    const player = usePlayerStore()
    const current = t('current', 'demo')
    await player.setQueue([current, t('other', 'demo')], 0, playlistSource)
    // 必须走 setPlayMode 而不是直接赋值 playMode：前者把当前曲钉在随机队列首位，后者留着 setQueue 洗过的随机序，activeQueue[0] 是谁全看运气，下面锚定的就未必是 current（实测直接赋值时这条测试一半概率假绿）
    player.setPlayMode('shuffle')
    expect(player.currentTrack?.id).toBe('current')

    // 来源更新把当前曲锚住并记下待落地的新快照
    player.updateQueueSource(playlistSource, [{ ...current, title: '刷新过的标题' }, t('other', 'demo')])
    // 下一首触发待落地快照写入：两个队列各拿到一个新对象，queueEntryId 相同
    await player.playNext(USER_NEXT)

    // 先确认前置条件真的成立：两个队列里的同一条目已经是两个不同对象。
    // 不验这一步的话，setup 一旦失效测试会变成空跑还照样绿
    const inQueue = player.queue.find(track => track.id === 'current')!
    const inShuffled = player.shuffledQueue.find(track => track.id === 'current')!
    expect(inQueue.queueEntryId).toBe(inShuffled.queueEntryId)
    expect(inQueue).not.toBe(inShuffled)

    const target = player.activeQueue.findIndex(track => track.id === 'current')
    expect(target).toBeGreaterThanOrEqual(0)
    player.removeFromQueue(target)

    expect(player.queue.some(track => track.id === 'current')).toBe(false)
    expect(player.shuffledQueue.some(track => track.id === 'current')).toBe(false)
    // 切回顺序模式时 setPlayMode 不重建 queue，残留条目会在这里冒出来
    player.setPlayMode('sequential')
    expect(player.activeQueue.some(track => track.id === 'current')).toBe(false)
  })

  it('临时当前曲状态主动下一首从新来源第一首开始', async () => {
    const player = usePlayerStore()
    await player.setQueue([t('current', 'demo')], 0, playlistSource)
    player.updateQueueSource(playlistSource, [t('first', 'demo'), t('second', 'demo')])

    await player.playNext(USER_NEXT)

    expect(player.currentDetachedFromSource).toBe(false)
    expect(player.currentTrack?.id).toBe('first')
    expect(player.queue.map(track => track.id)).toEqual(['first', 'second'])
  })

  it('随机模式临时队列立即随机展示，主动下一首随机选择新来源歌曲', async () => {
    const player = usePlayerStore()
    await player.setQueue([t('current', 'demo')], 0, playlistSource)
    player.playMode = 'shuffle'
    player.updateQueueSource(playlistSource, [t('first', 'demo'), t('second', 'demo'), t('third', 'demo')])

    expect(player.activeQueue[0].id).toBe('current')
    await player.playNext(USER_NEXT)

    expect(['first', 'second', 'third']).toContain(player.currentTrack?.id)
    expect(player.activeQueue[0].id).toBe(player.currentTrack?.id)
    expect(new Set(player.activeQueue.map(track => track.id))).toEqual(new Set(['first', 'second', 'third']))
  })

  it('single 模式当前曲从来源消失后自然结束只选中新来源第一首并保持暂停', async () => {
    const player = usePlayerStore()
    await player.setQueue([t('current', 'demo')], 0, playlistSource)
    player.playMode = 'single'
    player.updateQueueSource(playlistSource, [t('first', 'demo'), t('second', 'demo')])
    const onEnd = vi.mocked(audio.onEnd).mock.calls.at(-1)?.[0] as () => void
    const playCount = vi.mocked(audio.play).mock.calls.length

    onEnd()
    expect(player.currentTrack?.id).toBe('first')
    expect(player.audio.playing).toBe(false)
    expect(audio.play).toHaveBeenCalledTimes(playCount)
  })

  it('single 模式更新来源为空时自然结束继续当前曲循环', async () => {
    const player = usePlayerStore()
    await player.setQueue([t('current', 'demo')], 0, playlistSource)
    player.playMode = 'single'
    player.updateQueueSource(playlistSource, [])
    const onEnd = vi.mocked(audio.onEnd).mock.calls.at(-1)?.[0] as () => void
    const seekCount = vi.mocked(audio.seek).mock.calls.length

    onEnd()
    await Promise.resolve()

    expect(player.currentTrack?.id).toBe('current')
    expect(audio.seek).toHaveBeenCalledTimes(seekCount + 1)
    // 自动重播继承当前意图（在播 → 继续出声），不无条件用恢复式 seek
    expect(audio.seek).toHaveBeenLastCalledWith(0, true)
  })

  // 同一条自动重播链，MV 压着的时候：迟到的 onend 不许把歌重新放起来。
  // "用户按上一首要出声"和"自动重播要静音"共用一个 seek 分支，靠意图位分流
  it('MV 压着时 single 的自动重播不出声', async () => {
    const player = usePlayerStore()
    await player.setQueue([t('current', 'demo')], 0, playlistSource)
    player.playMode = 'single'
    player.updateQueueSource(playlistSource, [])
    player.pauseForOnlineMv() // 打开 MV：代按暂停
    const onEnd = vi.mocked(audio.onEnd).mock.calls.at(-1)?.[0] as () => void

    onEnd()
    await Promise.resolve()

    expect(audio.seek).toHaveBeenLastCalledWith(0, false) // 不带恢复语义
    expect(player.desiredPlaying).toBe(false)
  })

  it('来源和初始队列里的重复 trackKey 只保留第一次', async () => {
    const player = usePlayerStore()
    const first = t('same', 'demo')
    await player.setQueue([first, { ...first, title: '重复项' }, t('tail', 'demo')], 1, playlistSource)

    expect(player.queue).toEqual([
      expect.objectContaining({ id: first.id, title: first.title }),
      expect.objectContaining({ id: 'tail' }),
    ])
    expect(player.currentTrack).toMatchObject({ id: 'same', title: first.title })

    player.updateQueueSource(playlistSource, [t('same', 'demo'), { ...t('same', 'demo'), title: '又一重复' }, t('new', 'demo')])
    expect(player.queue.map(track => track.id)).toEqual(['same', 'new'])
  })

  it('本地来源曲目被移除时通过真实 store 变化进入临时状态', async () => {
    const library = useLibraryStore()
    const player = usePlayerStore()
    const current = t('current')
    const next = t('next')
    library.tracks = [current, next]
    await player.setQueue([current, next], 0, localSource)

    library.removeTrack(current.id)
    await nextTick()

    expect(player.currentDetachedFromSource).toBe(true)
    expect(player.queue.map(track => track.id)).toEqual(['current', 'next'])
  })

  it('临时曲停止后来源继续更新，下一次播放使用最新列表', async () => {
    const player = usePlayerStore()
    await player.setQueue([t('current', 'demo')], 0, playlistSource)
    player.updateQueueSource(playlistSource, [t('old', 'demo')])
    const onEnd = vi.mocked(audio.onEnd).mock.calls.at(-1)?.[0] as () => void
    onEnd()

    player.updateQueueSource(playlistSource, [t('fresh', 'demo')])
    expect(player.currentTrack?.id).toBe('fresh')
    expect(audio.play).toHaveBeenCalledTimes(1)
    await player.togglePlay('main-player')

    expect(player.currentTrack?.id).toBe('fresh')
  })

  it('无音频实例时空来源临时曲按下一首会真正从头加载', async () => {
    const player = usePlayerStore()
    player.restoreQueue([t('current', 'demo')], 0, 12, playlistSource, true)
    vi.clearAllMocks()

    await player.playNext(USER_NEXT)

    // 第三个参数是取消组：播放解析进 stream 组，连点切歌时旧的当场作废
    expect(cloud.getStreamUrl).toHaveBeenCalledWith('current', expect.any(String), 'stream')
    expect(audio.play).toHaveBeenCalled()
  })

  it('临时曲媒体错误会通知并进入新来源候选', async () => {
    const player = usePlayerStore()
    await player.setQueue([t('current', 'demo')], 0, playlistSource)
    player.updateQueueSource(playlistSource, [t('fresh', 'demo')])
    loadErrorOf(0)(SILENT_FAILURE)
    await vi.waitFor(() => expect(player.currentTrack?.id).toBe('fresh'))

    expect(useNoticeStore().notices.some(notice => notice.text.includes('播放失败'))).toBe(true)
  })

  it('临时曲失败不占用新来源熔断预算，会尝试到最后一个候选', async () => {
    const player = usePlayerStore()
    const blocked = { ...t('blocked', 'demo'), playable: false }
    await player.setQueue([t('current', 'demo')], 0, playlistSource)
    player.updateQueueSource(playlistSource, [blocked, t('ok', 'demo')])

    loadErrorOf(0)(SILENT_FAILURE)
    await vi.waitFor(() => expect(player.currentTrack?.id).toBe('ok'))

    expect(player.playError).toBe(false)
  })

  it('真正删除 detached 本地当前文件后进入新来源并清掉临时状态', async () => {
    const player = usePlayerStore()
    const current = t('current')
    const fresh = t('fresh')
    await player.setQueue([current], 0, localSource)
    player.updateQueueSource(localSource, [fresh])
    player.audio.playing = true

    const released = await player.releaseLocalFile(current.filePath)
    player.purgeLocalFile(released)

    expect(player.currentDetachedFromSource).toBe(false)
    expect(player.currentTrack?.id).toBe('fresh')
  })

  it('空来源移除唯一临时曲后保留来源关联并进入歌曲未加载态', async () => {
    const player = usePlayerStore()
    await player.setQueue([t('current', 'demo')], 0, playlistSource)
    player.widgetState = false
    player.updateQueueSource(playlistSource, [])

    player.removeFromQueue(0)

    expect(player.queueSource).toEqual(playlistSource)
    expect(player.queue).toEqual([])
    expect(player.currentTrack).toBeNull()
    expect(player.widgetState).toBe(true)
  })

  it('歌曲未加载态来源自动恢复只选中歌曲并保持暂停不解析不出声', async () => {
    const player = usePlayerStore()
    player.restoreQueue([], -1, 0, playlistSource)
    vi.clearAllMocks()

    player.updateQueueSource(playlistSource, [t('first', 'demo'), t('second', 'demo')])

    expect(player.currentTrack?.id).toBe('first')
    expect(player.audio.playing).toBe(false)
    expect(cloud.getStreamUrl).not.toHaveBeenCalled()
    expect(audio.play).not.toHaveBeenCalled()
    expect(audio.primeDisplay).toHaveBeenCalledWith(0, 180)
  })

  it('本地同 key 元数据刷新会更新非当前曲，当前曲离开时才应用最新快照', async () => {
    const library = useLibraryStore()
    const player = usePlayerStore()
    const current = t('current')
    const next = t('next')
    library.tracks = [current, next]
    await player.setQueue([current, next], 0, localSource)

    library.tracks = [
      { ...current, title: 'current-new' },
      { ...next, title: 'next-new' },
    ]
    await nextTick()

    expect(player.currentTrack?.title).toBe(current.title)
    expect(player.queue[1].title).toBe('next-new')
    await player.playNext(USER_NEXT)
    expect(player.currentTrack?.title).toBe('next-new')
  })

  it('顺序模式单曲队列手动下一首开启新一轮并应用延迟元数据', async () => {
    const player = usePlayerStore()
    const current = t('current', 'demo')
    await player.setQueue([current], 0, playlistSource)
    player.updateQueueSource(playlistSource, [{ ...current, title: 'new-title' }])

    await player.playNext(USER_NEXT)

    expect(player.currentTrack?.title).toBe('new-title')
    expect(player.currentIndex).toBe(0)
  })

  it('自动选中暂停曲后用户按播放会正常加载播放', async () => {
    const player = usePlayerStore()
    player.restoreQueue([], -1, 0, playlistSource)
    player.updateQueueSource(playlistSource, [t('first', 'demo')])
    vi.clearAllMocks()

    await player.togglePlay('main-player')

    expect(cloud.getStreamUrl).toHaveBeenCalledWith('first', expect.any(String), 'stream')
    expect(audio.play).toHaveBeenCalled()
  })

  it('真正歌曲未加载态的播放切歌和 seek 均为空操作', async () => {
    const player = usePlayerStore()
    player.restoreQueue([], -1, 0, playlistSource)
    vi.clearAllMocks()

    await player.togglePlay('main-player')
    await player.playNext(USER_NEXT)
    await player.playPrev(USER_PREV)
    player.previewSeek(42)
    player.seekPreservingPlayback(42)

    expect(cloud.getStreamUrl).not.toHaveBeenCalled()
    expect(audio.play).not.toHaveBeenCalled()
    expect(audio.seek).not.toHaveBeenCalled()
    expect(player.seekPreviewTime).toBeNull()
  })
})

describe('playerStore 不可用曲目跳过', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    audio.resetState()
  })

  // 能不能播由插件说了算。播放器分辨不出平台给的地址是完整音频还是一段试听，所以标了不可播就根本不去要地址，否则切歌时可能放出 30 秒试听片段
  it('点播不可播的歌不发解析请求，也不建立队列', async () => {
    const player = usePlayerStore()
    const blocked = { ...t('blocked', 'demo'), playable: false, unplayableReason: '无版权' }

    await player.setQueue([blocked, t('ok', 'demo')], 0)

    // 无效点播：一次地址都没解析，队列与当前曲保持原样（这里原样就是空）
    expect(cloud.getStreamUrl).not.toHaveBeenCalled()
    expect(player.currentTrack).toBeNull()
    expect(player.queue).toHaveLength(0)
  })

  // 列表上没判出来（比如会员等级没查到），取流时插件才说放不了：原因原样告诉点歌的人，不只剩一句"无法播放"
  it('取流时插件给了放不了的原因，点播就把原因弹出来', async () => {
    const player = usePlayerStore()
    cloud.getStreamUrl.mockResolvedValueOnce({ unavailableReason: '需购买数字专辑' })

    await player.setQueue([t('paid', 'demo'), t('ok', 'demo')], 0)

    await vi.waitFor(() => expect(useNoticeStore().notices.some(n => n.text === '需购买数字专辑')).toBe(true))
    expect(useNoticeStore().notices.some(n => n.text === '当前歌曲无法播放')).toBe(false)
    // 失败照常往下走到能放的那首；等它落定，避免迟到的续播漏进下一个用例
    await vi.waitFor(() => expect(audio.play).toHaveBeenCalledTimes(1))
    expect(player.currentTrack?.id).toBe('ok')
  })

  // QQ 搜索结果里点一首数字专辑的歌，取流回空会直接跳到下一首、界面上没有任何提示；插件既没在列表上判出来、也没给原因时，点歌的人至少要看到通用文案，跳过去之后它还得在。
  // 日志要能分出这次播放是谁发起的、通知推没推，所以 play-failed 要把这两样写出来
  it('取流回空且插件没给原因，点播弹通用文案，跳到下一首之后通知还在', async () => {
    const player = usePlayerStore()
    cloud.getStreamUrl.mockResolvedValueOnce(null)
    setFrontendFileLogging(true)
    try {
      await player.setQueue([t('paid', 'demo'), t('ok', 'demo')], 0)

      await vi.waitFor(() => expect(audio.play).toHaveBeenCalledTimes(1))
      expect(player.currentTrack?.id).toBe('ok')
      expect(useNoticeStore().notices.map(n => n.text)).toEqual(['当前歌曲无法播放'])
      const logLines = vi.mocked(invoke).mock.calls
        .filter(([command]) => command === 'frontend_debug_log')
        .map(([, args]) => (args as { message: string }).message)
      expect(logLines.filter(line => line.includes('play-failed'))).toEqual([
        expect.stringMatching(/ reason=no-stream-url origin=user-pick notified=true /),
      ])
      // 失败前进那一首的请求带的是 failure-advance，与点播那一首分得开
      expect(logLines.filter(line => line.includes('play-requested')).map(line => line.match(/origin=\S+/)?.[0]))
        .toEqual(['origin=user-pick', 'origin=failure-advance'])
    } finally {
      setFrontendFileLogging(false)
    }
  })

  it('下一首连续跳过多首插件判定不可播的曲目', async () => {
    const player = usePlayerStore()
    const blockedA = { ...t('blocked-a', 'demo'), playable: false, unplayableReason: '无版权' }
    const blockedB = { ...t('blocked-b', 'demo'), playable: false, unplayableReason: '会员歌曲' }

    await player.setQueue([t('current', 'demo'), blockedA, blockedB, t('ok', 'demo')], 0)
    cloud.getStreamUrl.mockClear()
    await player.playNext(USER_NEXT)
    await vi.waitFor(() => expect(player.currentTrack?.id).toBe('ok'))

    expect(cloud.getStreamUrl).toHaveBeenCalledTimes(1)
    expect(useNoticeStore().notices).toHaveLength(0)
  })

  it('用户按上一首时连续向上跳过插件判定不可播的曲目', async () => {
    const player = usePlayerStore()
    const blockedA = { ...t('blocked-a', 'demo'), playable: false, unplayableReason: '无版权' }
    const blockedB = { ...t('blocked-b', 'demo'), playable: false, unplayableReason: '会员歌曲' }

    await player.setQueue([t('ok', 'demo'), blockedA, blockedB, t('current', 'demo')], 3)
    cloud.getStreamUrl.mockClear()
    await player.playPrev(USER_PREV)
    await vi.waitFor(() => expect(player.currentTrack?.id).toBe('ok'))

    expect(cloud.getStreamUrl).toHaveBeenCalledTimes(1)
    expect(useNoticeStore().notices).toHaveLength(0)
  })

  // single 熔断不能覆盖一切失败：用户切歌在 single 下真切队列后，落到不可播曲目的递进链刚起步就被掐死，停在灰歌上不动。熔断只该拦重播失败与用户点名失败
  it('single 模式用户按下一曲连续跳过不可播曲目', async () => {
    const player = usePlayerStore()
    const blocked = { ...t('blocked', 'demo'), playable: false, unplayableReason: '无版权' }

    await player.setQueue([t('current', 'demo'), blocked, t('ok', 'demo')], 0)
    player.playMode = 'single'
    cloud.getStreamUrl.mockClear()
    await player.playNext(USER_NEXT)
    await vi.waitFor(() => expect(player.currentTrack?.id).toBe('ok'))

    expect(player.playError).toBe(false)
    expect(cloud.getStreamUrl).toHaveBeenCalledTimes(1)
  })

  it('single 模式用户按上一曲连续向上跳过不可播曲目', async () => {
    const player = usePlayerStore()
    const blocked = { ...t('blocked', 'demo'), playable: false, unplayableReason: '会员歌曲' }

    await player.setQueue([t('ok', 'demo'), blocked, t('current', 'demo')], 2)
    player.playMode = 'single'
    cloud.getStreamUrl.mockClear()
    await player.playPrev(USER_PREV)
    await vi.waitFor(() => expect(player.currentTrack?.id).toBe('ok'))

    expect(player.playError).toBe(false)
    expect(cloud.getStreamUrl).toHaveBeenCalledTimes(1)
  })

  // 用户语义是"让音乐响起来"：会话恢复后插件被卸载，当前曲确定播不了时按播放不发起注定失败的试错链把队列位置跳走，预判顺延到可播曲；全都不可播=当没按
  it('播放键在当前曲插件缺失时顺延到下一首可播曲目', async () => {
    const player = usePlayerStore()
    player.restoreQueue([t('gone', 'missing'), t('ok', 'demo')], 0, 0)
    cloud.getStreamUrl.mockClear()
    await player.togglePlay('main-player')
    await vi.waitFor(() => expect(player.currentTrack?.id).toBe('ok'))

    expect(cloud.getStreamUrl).toHaveBeenCalledTimes(1)
    expect(player.playError).toBe(false)
  })

  // 没得换时意图必须留在暂停：先提交意图再早退的话，各显示面亮着播放态，却引擎里既没有这首也没有在途任务，resumePlayback 还会因为"已经是播放"直接早退
  it('整个队列都确定不可播时按播放：当前曲与位置零变更，意图保持暂停，播放键报错并通知原因', async () => {
    const player = usePlayerStore()
    const blocked = { ...t('blocked', 'demo'), playable: false, unplayableReason: '无版权' }
    player.restoreQueue([t('gone', 'missing'), blocked], 0, 0)
    cloud.getStreamUrl.mockClear()
    await player.togglePlay('main-player')

    expect(player.currentTrack?.id).toBe('gone')
    expect(player.currentIndex).toBe(0)
    expect(player.desiredPlaying).toBe(false)
    expect(player.playError).toBe(true)
    expect(useNoticeStore().notices.map(n => n.text)).toEqual(['插件不可用，无法播放'])
    expect(cloud.getStreamUrl).not.toHaveBeenCalled()
  })

  it('single 模式当前曲确定不可播时按播放：不换歌，意图保持暂停，播放键报错并通知原因', async () => {
    const player = usePlayerStore()
    player.restoreQueue([t('gone', 'missing'), t('ok', 'demo')], 0, 0)
    player.playMode = 'single'
    cloud.getStreamUrl.mockClear()
    await player.togglePlay('main-player')

    expect(player.currentTrack?.id).toBe('gone')
    expect(player.desiredPlaying).toBe(false)
    expect(player.playError).toBe(true)
    expect(useNoticeStore().notices).toHaveLength(1)
    expect(cloud.getStreamUrl).not.toHaveBeenCalled()
  })

  it('顺序模式当前曲在队尾且确定不可播时按播放：不绕回队首，意图保持暂停', async () => {
    const player = usePlayerStore()
    const blocked = { ...t('blocked', 'demo'), playable: false, unplayableReason: '需要会员' }
    player.restoreQueue([t('ok', 'demo'), blocked], 1, 0)
    cloud.getStreamUrl.mockClear()
    await player.togglePlay('main-player')

    expect(player.currentTrack?.id).toBe('blocked')
    expect(player.desiredPlaying).toBe(false)
    expect(player.playError).toBe(true)
    expect(useNoticeStore().notices.map(n => n.text)).toEqual(['需要会员'])
    expect(cloud.getStreamUrl).not.toHaveBeenCalled()
  })

  it('single 模式自然播完重播当前曲失败时熔断，不换歌不递进', async () => {
    const player = usePlayerStore()

    await player.setQueue([t('current', 'demo'), t('other', 'demo')], 0)
    player.playMode = 'single'
    cloud.getStreamUrl.mockClear()
    cloud.getStreamUrl.mockRejectedValueOnce(new Error('network down'))
    // 自动链（自然播完）重播当前曲，重播失败必须停：继续重播同一首是死循环
    await player.playNext(AUTO_ADVANCE)
    await vi.waitFor(() => expect(player.playError).toBe(true))

    expect(player.currentTrack?.id).toBe('current')
    expect(cloud.getStreamUrl).toHaveBeenCalledTimes(1)
  })

  it('上一首失败链在顺序模式队首停止并回到原曲目保持暂停', async () => {
    const player = usePlayerStore()
    const blocked = { ...t('blocked', 'demo'), playable: false, unplayableReason: '无版权' }

    await player.setQueue([blocked, t('current', 'demo')], 1)
    audio.progress.value = 37
    cloud.getStreamUrl.mockClear()
    await player.playPrev(USER_PREV)
    await vi.waitFor(() => expect(player.currentTrack?.id).toBe('current'))

    expect(player.currentIndex).toBe(1)
    expect(player.playError).toBe(false)
    expect(cloud.getStreamUrl).not.toHaveBeenCalled()
    expect(audio.primeDisplay).toHaveBeenLastCalledWith(37, 180)
    expect(player.pendingSeek).toBe(37)
    expect(useNoticeStore().notices.some(n => n.text === '上一首无可播放曲目')).toBe(true)
    // 引擎还在场（出发曲没被动过）：意图保持播放，不能顺手落成暂停，那就成了"界面显示暂停、歌还在响"
    expect(player.desiredPlaying).toBe(true)
  })

  // 向上找的过程中可能有一首正在解析 URL。回落到出发曲时不撤销它的提交权的话，它回来照样会加载，而当前曲显示的是出发曲
  it('候选还在解析时按上一首回落，迟到的候选不再落地', async () => {
    let resolveUrl!: ResolveStream
    const player = usePlayerStore()
    const blocked = { ...t('blocked', 'demo'), playable: false, unplayableReason: '无版权' }
    await player.setQueue([blocked, t('mid', 'demo'), t('start', 'demo')], 2)
    await vi.waitFor(() => expect(audio.play).toHaveBeenCalledTimes(1))

    cloud.getStreamUrl.mockReturnValueOnce(new Promise(resolve => { resolveUrl = resolve }))
    void player.playPrev(USER_PREV) // 选中 mid，URL 挂起
    await vi.waitFor(() => expect(player.resolvingStream).toBe(true))

    await player.playPrev(USER_PREV) // 再按一次：前面只剩不可播的，回落到出发曲

    expect(player.currentTrack?.id).toBe('start')
    expect(player.resolvingStream).toBe(false) // 候选的提交权被撤

    vi.mocked(audio.play).mockClear()
    resolveUrl(stream({ url: 'http://mock/mid' }))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(audio.play).not.toHaveBeenCalled() // 迟到的地址不再拉起 mid
  })

  // 上一首会先把 currentIndex 挪到候选身上，出发曲随即变成非当前项，而非当前项正是来源刷新整条替换的那一批。刷新若重新发一批 queueEntryId，回退候选记的身份就指向不存在的条目，回不到出发曲却还提示"上一首无可播放曲目"
  it('来源刷新要留住已有曲目的条目身份，只给新来的发号', async () => {
    const player = usePlayerStore()
    const lead = t('lead', 'demo')
    const startFrom = t('start', 'demo')

    // start 必须是非当前项：当前曲的身份是被"锚住当前曲"那段保住的，拿它验证等于没验（实测那样写改不改实现都绿）
    await player.setQueue([lead, startFrom], 0, playlistSource)
    const startedId = player.queue.find(track => track.id === 'start')!.queueEntryId
    expect(startedId).toBeTruthy()

    // 刷新期间出发曲仍在来源里，只是换了一份新对象（元数据刷新是常态）
    player.updateQueueSource(playlistSource, [lead, { ...startFrom, title: '刷新过' }])

    expect(player.queue.find(track => track.id === 'start')!.queueEntryId).toBe(startedId)
    // 新进来的曲目照常发新身份，且不与留下的任何一条撞号
    player.updateQueueSource(playlistSource, [lead, startFrom, t('added', 'demo')])
    const ids = player.queue.map(track => track.queueEntryId)
    expect(new Set(ids).size).toBe(ids.length)
    expect(player.queue.find(track => track.id === 'start')!.queueEntryId).toBe(startedId)
  })

  it('候选解析中连按上一首仍回退到第一次出发的原曲目', async () => {
    const player = usePlayerStore()
    const blockedA = { ...t('blocked-a', 'demo'), playable: false }
    const blockedB = { ...t('blocked-b', 'demo'), playable: false }
    const pendingTrack = t('pending', 'demo')

    await player.setQueue([blockedA, blockedB, pendingTrack, t('current', 'demo')], 3)
    audio.progress.value = 52
    let resolveUrl!: ResolveStream
    cloud.getStreamUrl.mockReturnValueOnce(new Promise(resolve => { resolveUrl = resolve }))

    void player.playPrev(USER_PREV) // pending 开始解析，currentIndex 已移动到 pending
    await vi.waitFor(() => expect(player.currentTrack?.id).toBe('pending'))
    await player.playPrev(USER_PREV) // 继续向上，不能把 fallback 改成 pending
    await vi.waitFor(() => expect(player.currentTrack?.id).toBe('current'))
    resolveUrl(stream({ url: 'http://mock/stale' }))
    await Promise.resolve()

    expect(player.pendingSeek).toBe(52)
    expect(audio.primeDisplay).toHaveBeenLastCalledWith(52, 180)
    expect(useNoticeStore().notices.filter(n => n.text === '上一首无可播放曲目')).toHaveLength(1)
  })

  it('队首候选解析中再次按上一首仍保留第一次出发点', async () => {
    const player = usePlayerStore()
    const pendingTrack = t('pending', 'demo')

    await player.setQueue([pendingTrack, t('current', 'demo')], 1)
    audio.progress.value = 41
    let resolveUrl!: ResolveStream
    cloud.getStreamUrl.mockReturnValueOnce(new Promise(resolve => { resolveUrl = resolve }))

    void player.playPrev(USER_PREV)
    await vi.waitFor(() => expect(player.currentTrack?.id).toBe('pending'))
    await player.playPrev(USER_PREV) // pending 已在队首，这次按键继续同一搜索链
    resolveUrl(null)
    await vi.waitFor(() => expect(player.currentTrack?.id).toBe('current'))

    expect(player.pendingSeek).toBe(41)
    expect(audio.primeDisplay).toHaveBeenLastCalledWith(41, 180)
    expect(useNoticeStore().notices.filter(n => n.text === '上一首无可播放曲目')).toHaveLength(1)
  })

  it('上一首候选解析中修改队列会作废旧回退链', async () => {
    const player = usePlayerStore()
    const pendingTrack = t('pending', 'demo')
    const original = t('current', 'demo')

    await player.setQueue([pendingTrack, original], 1)
    let resolveUrl!: ResolveStream
    cloud.getStreamUrl.mockReturnValueOnce(new Promise(resolve => { resolveUrl = resolve }))

    void player.playPrev(USER_PREV)
    await vi.waitFor(() => expect(player.currentTrack?.id).toBe('pending'))
    player.removeFromQueue(1) // 移除原回退曲目，旧候选结果不再有提交权
    resolveUrl(null)
    await Promise.resolve()
    await Promise.resolve()

    expect(player.activeQueue.map(track => track.id)).toEqual(['pending'])
    expect(useNoticeStore().notices).toHaveLength(0)
    expect(player.playError).toBe(false)
  })

  it('上一首候选已进入音频加载时修改队列会同步停止引擎', async () => {
    const player = usePlayerStore()
    const pendingTrack = t('pending', 'demo')
    const original = t('current', 'demo')

    await player.setQueue([pendingTrack, original], 1)
    await player.playPrev(USER_PREV)
    await vi.waitFor(() => expect(audio.play).toHaveBeenCalledTimes(2))
    const candidateStarted = startedOf()
    const stopCount = vi.mocked(audio.stop).mock.calls.length

    player.removeFromQueue(1)
    candidateStarted() // 迟到回调没有提交权，引擎也已停止

    expect(audio.stop).toHaveBeenCalledTimes(stopCount + 1)
    expect(player.activeQueue.map(track => track.id)).toEqual(['pending'])
    expect(player.playError).toBe(false)
  })

  it('播放键接管正在加载的上一首候选后失败方向恢复向下', async () => {
    const player = usePlayerStore()
    const pendingTrack = t('pending', 'demo')

    await player.setQueue([t('before', 'demo'), pendingTrack, t('current', 'demo')], 2)
    await player.playPrev(USER_PREV)
    await vi.waitFor(() => expect(audio.play).toHaveBeenCalledTimes(2))
    const candidateError = loadErrorOf()

    await player.togglePlay('main-player') // 用户接管 pending，旧向上搜索上下文结束
    candidateError(SILENT_FAILURE)
    await vi.waitFor(() => expect(player.currentTrack?.id).toBe('current'))

    expect(useNoticeStore().notices.some(n => n.text === '上一首无可播放曲目')).toBe(false)
  })

  it('队首按上一首重播后不把旧回退点带进下一条搜索链', async () => {
    const player = usePlayerStore()
    const blocked = { ...t('blocked', 'demo'), playable: false }

    await player.setQueue([t('old', 'demo'), t('tail', 'demo')], 0)
    await player.playPrev(USER_PREV) // 队首只重播，不能留下 old 作为后续 fallback
    await player.setQueue([blocked, t('new-current', 'demo')], 1)
    audio.progress.value = 29
    await player.playPrev(USER_PREV)
    await vi.waitFor(() => expect(player.currentTrack?.id).toBe('new-current'))

    expect(player.pendingSeek).toBe(29)
    expect(audio.primeDisplay).toHaveBeenLastCalledWith(29, 180)
  })

  // 顺延是导航，导航路过不可播曲目照旧静默。只有没得换、这一下按了等于白按时才报原因（见上面"整个队列都确定不可播"那条）
  it('播放键从不可播的当前曲顺延到可播曲时不显示单曲原因通知', async () => {
    const player = usePlayerStore()
    const blocked = { ...t('blocked', 'demo'), playable: false, unplayableReason: '无版权' }

    player.restoreQueue([blocked, t('ok', 'demo')], 0, 0)
    await player.togglePlay('main-player')
    await vi.waitFor(() => expect(player.currentTrack?.id).toBe('ok'))

    expect(useNoticeStore().notices).toHaveLength(0)
    expect(player.playError).toBe(false)
  })

  it('队列内点播不可播放曲目：显示原因且播放状态零变更', async () => {
    const player = usePlayerStore()
    const blocked = { ...t('blocked', 'demo'), playable: false, unplayableReason: '无版权' }

    await player.setQueue([t('current', 'demo'), blocked, t('ok', 'demo')], 0)
    await vi.waitFor(() => expect(player.currentTrack?.id).toBe('current'))
    useNoticeStore().notices.splice(0)
    const playCalls = vi.mocked(audio.play).mock.calls.length

    await player.playFromQueue(1, 'queue-panel')

    // 无效点播不改当前曲、不递归找下一首、不发起任何播放
    expect(player.currentTrack?.id).toBe('current')
    expect(vi.mocked(audio.play).mock.calls.length).toBe(playCalls)
    expect(useNoticeStore().notices.some(n => n.text === '无版权')).toBe(true)
  })

  it('点播其他列表里的不可播曲目不换队列', async () => {
    const player = usePlayerStore()
    const blocked = { ...t('blocked', 'demo'), playable: false, unplayableReason: '会员歌曲' }

    await player.setQueue([t('current', 'demo'), t('ok', 'demo')], 0)
    await vi.waitFor(() => expect(player.currentTrack?.id).toBe('current'))
    useNoticeStore().notices.splice(0)

    // 用户在浏览别的歌单时点了一首放不了的歌：播放列表与顺序必须原样保留
    await player.setQueue([t('other-a', 'demo'), blocked, t('other-b', 'demo')], 1)

    expect(player.currentTrack?.id).toBe('current')
    expect(player.queue.map(track => track.id)).toEqual(['current', 'ok'])
    expect(useNoticeStore().notices.some(n => n.text === '会员歌曲')).toBe(true)
  })

  it('上一首找到可播放曲目后后续媒体错误恢复向下前进', async () => {
    const player = usePlayerStore()
    const blocked = { ...t('blocked', 'demo'), playable: false }

    await player.setQueue([t('before', 'demo'), blocked, t('current', 'demo')], 2)
    await player.playPrev(USER_PREV)
    await vi.waitFor(() => expect(player.currentTrack?.id).toBe('before'))
    const onStarted = startedOf()
    const onLoadError = loadErrorOf()
    const playCount = vi.mocked(audio.play).mock.calls.length
    onStarted()
    onLoadError({ sounded: true, position: 12, code: 'source' })

    // 后续媒体故障走正常向下链，blocked 再自动跳到 current，不会继续向上撞队首
    await vi.waitFor(() => expect(audio.play).toHaveBeenCalledTimes(playCount + 1))
    await vi.waitFor(() => expect(player.currentTrack?.id).toBe('current'))
  })

  // 下面两条守的是同一件事：歌一旦真的响过，之后的失败就与"这次播放是谁发起的"无关了。
  // 媒体错误按"响没响过"降级，如果把降级并进播放来源就会当场失效，因为来源是入参、一次定死，而"响过没有"是失败发生那一刻才知道的。
  // 症状是 single 模式下歌播到一半断流就再也不往下走了，而且全套测试照样绿
  it('点名播放的歌起播成功后断流，single 不当成点名失败熔断', async () => {
    const player = usePlayerStore()
    await player.setQueue([t('1'), t('2')], 0)
    player.playMode = 'single'
    startedOf()() // 起播成功
    loadErrorOf()({ sounded: true, position: 60, code: 'source' }) // 播到一半断流

    await vi.waitFor(() => expect(player.currentTrack?.id).toBe('2'))
    expect(player.playError).toBe(false)
  })

  it('自动重播的歌起播成功后断流，不当成重播失败熔断', async () => {
    const player = usePlayerStore()
    await player.setQueue([t('1'), t('2')], 0)
    player.playMode = 'single'
    startedOf()()
    await player.playNext(AUTO_ADVANCE) // 自然播完，single 原地重播

    startedOf()() // 重播也起播成功了
    loadErrorOf()({ sounded: true, position: 60, code: 'source' }) // 然后才断流

    await vi.waitFor(() => expect(player.currentTrack?.id).toBe('2'))
    expect(player.playError).toBe(false)
  })

  it('playable 缺失按能播处理，不影响本地曲目与老数据', async () => {
    const player = usePlayerStore()

    await player.setQueue([t('local-1'), t('cloud-1', 'demo')], 1)

    expect(player.currentTrack?.id).toBe('cloud-1')
    expect(cloud.getStreamUrl).toHaveBeenCalled()
  })

  // 灰歌在 playTrack 里同步失败，前进必须让出调用栈：连续几千首灰歌（拔盘的大库）
  // 不能靠递归跑到熔断，栈先炸了。5000 首是按 V8 默认栈深留了余量的量级，同步递归实现在这个规模必炸，别为了跑得快往小调
  it('长灰歌队列自动链走到熔断不炸栈', async () => {
    const player = usePlayerStore()
    const grayQueue = Array.from({ length: 5000 }, (_, i) => ({
      ...t(String(i)),
      unavailable: 'missing' as const,
    }))

    const { getTrackMetadata } = await import('@/services/tauriCommands')
    vi.mocked(getTrackMetadata).mockClear()

    await player.setQueue(grayQueue, 0)

    await vi.waitFor(() => expect(player.playError).toBe(true), { timeout: 5000 })
    expect(audio.play).not.toHaveBeenCalled() // 全灰队列一首都放不出来
    // 失败前进跳过灰歌：只核对用户点的那一首，其余 4999 首不逐首读盘
    expect(vi.mocked(getTrackMetadata)).toHaveBeenCalledTimes(1)
  })

  // 本地喜欢 362 首全来自损坏插件时，点播触发的失败链逐首硬试会让界面冻结，实测耗时 8.5 秒
  it('点插件不在场的歌：立即拒绝并告知，队列与播放状态零变更', async () => {
    const player = usePlayerStore()
    await player.setQueue([t('keep', 'demo')], 0)
    await vi.waitFor(() => expect(audio.play).toHaveBeenCalledTimes(1))
    const queueBefore = player.queue.map(track => track.id)
    cloud.getStreamUrl.mockClear()

    await player.setQueue([t('a', 'missing'), t('b', 'missing')], 0)

    expect(useNoticeStore().notices.at(-1)?.text).toBe('插件不可用，无法播放')
    expect(player.queue.map(track => track.id)).toEqual(queueBefore)
    expect(player.currentTrack?.id).toBe('keep')
    expect(cloud.getStreamUrl).not.toHaveBeenCalled()
  })

  // 每次失败递进要等一个 timer：一步就落到 ok 才说明中间 50 首是扫过去的，不是逐首试掉的（插件不在场的歌逐首试也不会发取流请求，光数取流次数分不出两种行为）
  it('失败前进直接越过注定播不了的歌，不逐首去试', async () => {
    vi.useFakeTimers()
    try {
      const player = usePlayerStore()
      cloud.getStreamUrl.mockResolvedValueOnce(null) // 第一首解析不出地址
      const gone = Array.from({ length: 50 }, (_, i) => t(`gone-${i}`, 'missing'))

      await player.setQueue([t('first', 'demo'), ...gone, t('ok', 'demo')], 0)
      await vi.advanceTimersByTimeAsync(0)

      expect(player.currentTrack?.id).toBe('ok')
      expect(cloud.getStreamUrl).toHaveBeenCalledTimes(2)
      expect(player.playError).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('失败前进越过灰歌且不核对，灰歌只在用户点它时才读盘', async () => {
    const player = usePlayerStore()
    const { getTrackMetadata } = await import('@/services/tauriCommands')
    vi.mocked(getTrackMetadata).mockClear()
    cloud.getStreamUrl.mockResolvedValueOnce(null)

    await player.setQueue([t('first', 'demo'), { ...t('gray'), unavailable: 'missing' as const }, t('ok', 'demo')], 0)

    await vi.waitFor(() => expect(player.currentTrack?.id).toBe('ok'))
    expect(vi.mocked(getTrackMetadata)).not.toHaveBeenCalled()
  })

  it('除当前曲外全都注定播不了：失败一次即熔断', async () => {
    const player = usePlayerStore()
    cloud.getStreamUrl.mockResolvedValueOnce(null)

    await player.setQueue([t('first', 'demo'), t('a', 'missing'), t('b', 'missing')], 0)

    await vi.waitFor(() => expect(player.playError).toBe(true))
    expect(cloud.getStreamUrl).toHaveBeenCalledTimes(1)
    expect(player.currentTrack?.id).toBe('first')
  })

  // 跳过的首数计进熔断：否则只剩两首会异步失败的歌时，它们要轮流被试到凑满队列长度才停
  it('跳过的歌计入熔断，扫满一圈就停', async () => {
    const player = usePlayerStore()
    player.playMode = 'loop'
    // 只备两次失败：计数不对的话第三次会拿到默认的成功地址，playError 永远等不到
    cloud.getStreamUrl.mockResolvedValueOnce(null).mockResolvedValueOnce(null)
    const gone = Array.from({ length: 40 }, (_, i) => t(`gone-${i}`, 'missing'))

    await player.setQueue([t('x', 'demo'), ...gone, t('y', 'demo')], 0)

    await vi.waitFor(() => expect(player.playError).toBe(true))
    expect(cloud.getStreamUrl).toHaveBeenCalledTimes(2)
    expect(audio.play).not.toHaveBeenCalled()
  })

  it('上一首方向的失败链扫不到可试的：回到出发曲目并告知', async () => {
    const player = usePlayerStore()
    await player.setQueue([t('a', 'missing'), t('fail', 'demo'), t('start', 'demo')], 2)
    await vi.waitFor(() => expect(audio.play).toHaveBeenCalledTimes(1))
    cloud.getStreamUrl.mockResolvedValueOnce(null)

    await player.playPrev(USER_PREV)

    await vi.waitFor(() => expect(useNoticeStore().notices.at(-1)?.text).toBe('上一首无可播放曲目'))
    expect(player.currentTrack?.id).toBe('start')
  })

  // 失败递进让到宏任务：只清微任务不推 timer，下一首不应起步，界面在两步之间有机会画一帧
  it('失败前进让出到宏任务，不在同一次微任务清空里连跑', async () => {
    vi.useFakeTimers()
    try {
      const player = usePlayerStore()
      cloud.getStreamUrl.mockResolvedValueOnce(null)
      await player.setQueue([t('first', 'demo'), t('second', 'demo')], 0)
      for (let i = 0; i < 30; i++) await Promise.resolve()
      expect(player.currentTrack?.id).toBe('first')

      await vi.advanceTimersByTimeAsync(0)
      expect(player.currentTrack?.id).toBe('second')
    } finally {
      vi.useRealTimers()
    }
  })

  it('队列里夹着灰歌自动跳到下一首可用的', async () => {
    const player = usePlayerStore()
    const gray = { ...t('gray'), unavailable: 'broken' as const }

    await player.setQueue([gray, t('alive')], 0)

    await vi.waitFor(() => expect(audio.play).toHaveBeenCalledTimes(1))
    expect(player.currentTrack?.id).toBe('alive')
    expect(player.playError).toBe(false)
  })

  // 队列存的是入队时快照：标灰发生在入队之后（启动恢复队列+后台对账）时快照上没标记，跳过判定必须查库实时状态，不能等真实加载失败一轮
  it('入队后才标灰的歌按库实时状态核对后跳过', async () => {
    const { useLibraryStore } = await import('@/stores/libraryStore')
    const library = useLibraryStore()
    const snapshotGray = t('late-gray') // 快照没有 unavailable
    library.tracks.push({ ...snapshotGray, unavailable: 'missing' }) // 库里已标灰

    const player = usePlayerStore()
    await player.setQueue([snapshotGray, t('alive')], 0)

    await vi.waitFor(() => expect(player.currentTrack?.id).toBe('alive'))
    expect(audio.play).toHaveBeenCalledTimes(1) // 灰歌核对确认缺失，没进入真实加载
  })

  // 播放和暂停都是用户播放意图：暂停正在放的歌（hasTrack 早退分支）也要作废在途灰歌核对，不然旧核对成功会把播放拉起来反转用户刚做的暂停
  it('暂停正在播的歌会作废在途灰歌核对', async () => {
    const { useLibraryStore } = await import('@/stores/libraryStore')
    const { getTrackMetadata } = await import('@/services/tauriCommands')
    const library = useLibraryStore()
    const gray = { ...t('gray'), unavailable: 'missing' as const }
    library.tracks.push({ ...gray })
    let resolveMeta!: (r: Awaited<ReturnType<typeof getTrackMetadata>>) => void
    vi.mocked(getTrackMetadata).mockReturnValueOnce(new Promise(resolve => { resolveMeta = resolve }))

    const pending = library.resolvePlayIntent(library.tracks[0], 0) // 双击灰歌，核对挂起
    audio.hasTrack.value = true // 另一首歌已加载在放
    const player = usePlayerStore()
    await player.togglePlay('main-player') // 用户按暂停
    resolveMeta({ tracks: [], missing: [], unsupported: [] })

    expect(await pending).toEqual({ action: 'stale' }) // 旧核对整体作废，不抢回播放
  })

  it('云歌 URL 解析中再次按播放键记录暂停，不重启加载链', async () => {
    const player = usePlayerStore()
    let resolveUrl!: ResolveStream
    cloud.getStreamUrl.mockReturnValueOnce(new Promise(resolve => { resolveUrl = resolve }))

    const pending = player.setQueue([t('intent-pause', 'demo')], 0)
    await vi.waitFor(() => expect(cloud.getStreamUrl).toHaveBeenCalledTimes(1))
    expect(player.desiredPlaying).toBe(true)

    await player.togglePlay('main-player')
    expect(player.desiredPlaying).toBe(false)
    expect(cloud.getStreamUrl).toHaveBeenCalledTimes(1)

    resolveUrl(stream({ url: 'https://example.com/intent.mp3' }))
    await pending
    expect(audio.pause).toHaveBeenCalled()
  })

  // 意图只在会动作的分支提交，解析在途那支也是其中之一：翻回播放交给原任务落地兑现，不另起一条加载链
  it('云歌 URL 解析中暂停后再按播放，意图翻回播放，仍不重启加载链', async () => {
    const player = usePlayerStore()
    let resolveUrl!: ResolveStream
    cloud.getStreamUrl.mockReturnValueOnce(new Promise(resolve => { resolveUrl = resolve }))

    const pending = player.setQueue([t('intent-replay', 'demo')], 0)
    await vi.waitFor(() => expect(cloud.getStreamUrl).toHaveBeenCalledTimes(1))
    await player.togglePlay('main-player')
    expect(player.desiredPlaying).toBe(false)

    await player.togglePlay('main-player')
    expect(player.desiredPlaying).toBe(true)
    expect(cloud.getStreamUrl).toHaveBeenCalledTimes(1)

    resolveUrl(stream({ url: 'https://example.com/replay.mp3' }))
    await pending
    expect(audio.play).toHaveBeenCalledTimes(1)
    expect(audio.play).toHaveBeenLastCalledWith(
      { kind: 'url', url: 'https://example.com/replay.mp3' },
      expect.objectContaining({ startAt: undefined, autoStart: true }),
    )
  })

  it('MV 代按暂停后一次播放动作即可恢复歌曲叠加播放', async () => {
    const player = usePlayerStore()
    await player.setQueue([t('mv-resume')], 0)
    player.pauseForOnlineMv()
    expect(player.desiredPlaying).toBe(false) // 代按 = 意图落到暂停

    await player.resumePlayback('media-session')
    expect(player.desiredPlaying).toBe(true) // 按一下就回来，不需要按两次
    expect(audio.resume).toHaveBeenCalled()
  })

  // 灰歌核对等待也算加载中：期间打开在线 MV 的默认暂停要能挂上，核对通过后就绪不出声
  it('灰歌核对期间打开在线 MV 就绪后保持暂停', async () => {
    const { useLibraryStore } = await import('@/stores/libraryStore')
    const { getTrackMetadata } = await import('@/services/tauriCommands')
    const library = useLibraryStore()
    const gray = t('mv-gray')
    library.tracks.push({ ...gray, unavailable: 'broken' })
    let resolveMeta!: (r: Awaited<ReturnType<typeof getTrackMetadata>>) => void
    vi.mocked(getTrackMetadata).mockReturnValueOnce(new Promise(resolve => { resolveMeta = resolve }))

    const player = usePlayerStore()
    const pending = player.setQueue([{ ...gray, unavailable: 'broken' }], 0) // 进入核对等待
    await vi.waitFor(() => expect(vi.mocked(getTrackMetadata)).toHaveBeenCalledTimes(1))
    player.pauseForOnlineMv() // 用户此刻打开在线 MV
    resolveMeta({
      tracks: [{
        id: 'mv-gray', title: 'song', artist: 'a', album: 'al', duration: 180,
        filePath: gray.filePath, trackNumber: null, year: null,
        sampleRate: null, bitDepth: null, bitrate: null, bpm: null, format: 'flac',
      }],
      missing: [],
      unsupported: [],
    })
    await pending

    expect(audio.play).toHaveBeenCalledTimes(1) // 音频照常建立（加载不取消）
    expect(audio.pause).toHaveBeenCalled() // 就绪后兑现默认暂停，不出声
  })

  // 核对恢复后队列快照跟着刷新：显示元数据不陈旧
  it('灰歌核对恢复后队列快照刷新为新元数据', async () => {
    const { useLibraryStore } = await import('@/stores/libraryStore')
    const { getTrackMetadata } = await import('@/services/tauriCommands')
    const library = useLibraryStore()
    const gray = t('meta-gray')
    library.tracks.push({ ...gray, unavailable: 'broken' })
    vi.mocked(getTrackMetadata).mockResolvedValueOnce({
      tracks: [{
        id: 'meta-gray', title: 'fresh title', artist: 'fresh artist', album: 'al', duration: 200,
        filePath: gray.filePath, trackNumber: null, year: null,
        sampleRate: null, bitDepth: null, bitrate: null, bpm: null, format: 'flac',
      }],
      missing: [],
      unsupported: [],
    })

    const player = usePlayerStore()
    await player.setQueue([{ ...gray, unavailable: 'broken' }], 0) // 快照还是旧元数据

    await vi.waitFor(() => expect(audio.play).toHaveBeenCalledTimes(1))
    expect(player.currentTrack?.title).toBe('fresh title') // 队列快照已换成刷新记录
  })

  // 过期核对不碰共享的解析标志：期间用户播了云歌，标志已归新播放所有
  it('过期核对返回不清后发云歌的解析标志', async () => {
    const { useLibraryStore } = await import('@/stores/libraryStore')
    const { getTrackMetadata } = await import('@/services/tauriCommands')
    const library = useLibraryStore()
    const gray = t('flag-gray')
    library.tracks.push({ ...gray, unavailable: 'missing' })
    let resolveMeta!: (r: Awaited<ReturnType<typeof getTrackMetadata>>) => void
    vi.mocked(getTrackMetadata).mockReturnValueOnce(new Promise(resolve => { resolveMeta = resolve }))

    const player = usePlayerStore()
    const first = player.setQueue([{ ...gray, unavailable: 'missing' }], 0) // 灰歌核对挂起
    await vi.waitFor(() => expect(vi.mocked(getTrackMetadata)).toHaveBeenCalledTimes(1))
    let resolveUrl!: ResolveStream
    cloud.getStreamUrl.mockReturnValueOnce(new Promise(resolve => { resolveUrl = resolve }))
    const second = player.setQueue([t('cloud', 'demo')], 0) // 用户改播云歌，URL 解析中
    await vi.waitFor(() => expect(player.networkBuffering).toBe(true))
    resolveMeta({ tracks: [], missing: [gray.filePath], unsupported: [] }) // 旧核对此刻返回
    await first

    expect(player.networkBuffering).toBe(true) // 云歌的解析标志没被过期核对清掉
    resolveUrl(stream())
    await second
  })

  // 灰歌核对期间打开的 MV 默认暂停要传承到真正播出来的那首：自动跳过不算用户意图，不清位
  it('灰歌确认坏后自动前进保留在线 MV 默认暂停', async () => {
    const { useLibraryStore } = await import('@/stores/libraryStore')
    const { getTrackMetadata } = await import('@/services/tauriCommands')
    const library = useLibraryStore()
    const gray = t('mv-skip-gray')
    library.tracks.push({ ...gray, unavailable: 'missing' })
    let resolveMeta!: (r: Awaited<ReturnType<typeof getTrackMetadata>>) => void
    vi.mocked(getTrackMetadata).mockReturnValueOnce(new Promise(resolve => { resolveMeta = resolve }))

    const player = usePlayerStore()
    const pending = player.setQueue([{ ...gray, unavailable: 'missing' }, t('alive')], 0)
    await vi.waitFor(() => expect(vi.mocked(getTrackMetadata)).toHaveBeenCalledTimes(1))
    player.pauseForOnlineMv() // 核对等待中打开在线 MV
    resolveMeta({ tracks: [], missing: [gray.filePath], unsupported: [] }) // 确认还是坏的
    await pending

    await vi.waitFor(() => expect(player.currentTrack?.id).toBe('alive')) // 自动跳到下一首
    expect(audio.play).toHaveBeenCalledTimes(1)
    expect(audio.pause).toHaveBeenCalled() // 暂停意图传承到 alive 兑现，就绪不出声
  })

  // 暂停意图跨多跳失败链传承：B 媒体失败前进 C 时，意图位本来就还是暂停，每一跳的落地都读它，C 不会在 MV 打开时突然出声（不需要额外的传承机制）
  it('MV 代按的暂停在多跳媒体失败链上一路保持', async () => {
    const { useLibraryStore } = await import('@/stores/libraryStore')
    const { getTrackMetadata } = await import('@/services/tauriCommands')
    const library = useLibraryStore()
    const gray = t('hop-gray')
    library.tracks.push({ ...gray, unavailable: 'missing' })
    let resolveMeta!: (r: Awaited<ReturnType<typeof getTrackMetadata>>) => void
    vi.mocked(getTrackMetadata).mockReturnValueOnce(new Promise(resolve => { resolveMeta = resolve }))

    const player = usePlayerStore()
    const pending = player.setQueue([{ ...gray, unavailable: 'missing' }, t('b'), t('c')], 0)
    await vi.waitFor(() => expect(vi.mocked(getTrackMetadata)).toHaveBeenCalledTimes(1))
    player.pauseForOnlineMv() // 核对等待中打开在线 MV
    resolveMeta({ tracks: [], missing: [gray.filePath], unsupported: [] }) // 灰歌确认坏，自动前进 b
    await pending
    await vi.waitFor(() => expect(audio.play).toHaveBeenCalledTimes(1))
    expect(playArgs()[1].autoStart).toBe(false) // b 不起播

    loadErrorOf(0)(SILENT_FAILURE) // b 在出声前媒体失败，自动前进 c
    await vi.waitFor(() => expect(audio.play).toHaveBeenCalledTimes(2))

    expect(playArgs()[1].autoStart).toBe(false) // c 同样不起播
    expect(player.desiredPlaying).toBe(false)
  })

  // 用户删除队列条目也是播放意图动作：作废在途灰歌核对
  it('删除队列条目作废在途灰歌核对', async () => {
    const { useLibraryStore } = await import('@/stores/libraryStore')
    const { getTrackMetadata } = await import('@/services/tauriCommands')
    const library = useLibraryStore()
    const gray = { ...t('rm-gray'), unavailable: 'missing' as const }
    library.tracks.push({ ...gray })
    const player = usePlayerStore()
    await player.setQueue([t('a'), t('b')], 0)
    let resolveMeta!: (r: Awaited<ReturnType<typeof getTrackMetadata>>) => void
    vi.mocked(getTrackMetadata).mockReturnValueOnce(new Promise(resolve => { resolveMeta = resolve }))

    const pending = library.resolvePlayIntent(library.tracks[0], 0) // 双击灰歌，核对挂起
    player.removeFromQueue(1) // 用户删了队列里另一条
    resolveMeta({ tracks: [], missing: [], unsupported: [] })

    expect(await pending).toEqual({ action: 'stale' }) // 旧核对整体作废
  })

  // 云歌音频已建立但还在加载（未出声）时打开 MV：播放器层也要记位，这首歌出声前媒体失败自动前进时暂停意图照样传承，不因音频层记号被下一首 play 清掉而丢
  it('云歌加载中打开 MV 后媒体失败前进也保持暂停', async () => {
    let resolveUrl!: ResolveStream
    cloud.getStreamUrl.mockReturnValueOnce(new Promise(resolve => { resolveUrl = resolve }))

    const player = usePlayerStore()
    const pending = player.setQueue([t('cloud-a', 'demo'), t('local-b')], 0)
    resolveUrl(stream()) // URL 落地，audio.play 建立
    await pending
    await vi.waitFor(() => expect(audio.play).toHaveBeenCalledTimes(1))

    audio.loading.value = true // 引擎已在加载、缓冲中未出声
    player.pauseForOnlineMv() // 此刻打开在线 MV
    expect(audio.pause).toHaveBeenCalledTimes(1) // 音频层记就绪暂停

    loadErrorOf(0)(SILENT_FAILURE) // 云歌 a 出声前媒体失败，自动前进本地 b
    await vi.waitFor(() => expect(audio.play).toHaveBeenCalledTimes(2))

    expect(playArgs()[1].autoStart).toBe(false) // b 不出声
  })

  // 引擎的错误不只在加载期间报：已出声后被 MV 暂停的网络流中途出错照样自动前进，位必须在开 MV 时无条件记下，下一首才不会在 MV 开着时突然出声
  it('出声中开 MV 暂停后媒体失败自动前进保持暂停', async () => {
    const player = usePlayerStore()
    await player.setQueue([t('a'), t('b')], 0)
    await vi.waitFor(() => expect(audio.play).toHaveBeenCalledTimes(1))
    audio.playing.value = true // a 已出声

    player.pauseForOnlineMv() // 开 MV：代按暂停
    expect(audio.pause).toHaveBeenCalledTimes(1)
    audio.playing.value = false

    loadErrorOf(0)({ sounded: true, position: 5, code: 'source' }) // 暂停中的 a 媒体错误，自动前进 b
    await vi.waitFor(() => expect(audio.play).toHaveBeenCalledTimes(2))

    expect(playArgs()[1].autoStart).toBe(false) // b 不出声
  })

  // 上一首是用户播放动作：队首/单曲队列的 seek(0) 重播分支不经 playTrack，意图要在 playPrev 入口提交，不然用户明确按了上一首歌却不出声，一直哑到关 MV
  it('MV 压着时按上一首重播，用户动作把意图提交回播放', async () => {
    let resolveUrl!: ResolveStream
    cloud.getStreamUrl.mockReturnValueOnce(new Promise(resolve => { resolveUrl = resolve }))

    const player = usePlayerStore()
    const pending = player.setQueue([t('cloud-a', 'demo'), t('b')], 0)
    resolveUrl(stream())
    await pending
    await vi.waitFor(() => expect(audio.play).toHaveBeenCalledTimes(1))

    audio.loading.value = true // 引擎已在加载、缓冲中未出声
    player.pauseForOnlineMv() // 开 MV：代按暂停
    expect(player.desiredPlaying).toBe(false)

    await player.playPrev(USER_PREV) // 队首非 loop → seek(0) 重播分支
    expect(player.desiredPlaying).toBe(true) // 用户动作把意图提交回播放
    expect(audio.seek).toHaveBeenCalledWith(0, true)

    loadErrorOf(0)(SILENT_FAILURE) // a 此后媒体失败自动前进 b
    await vi.waitFor(() => expect(audio.play).toHaveBeenCalledTimes(2))

    // b 照常出声：意图已经是播放，autoStart 跟着它
    expect(playArgs()[1].autoStart).toBe(true)
  })

  it('单曲队列按上一首重播会广播 seekVersion', async () => {
    const player = usePlayerStore()
    await player.setQueue([t('a')], 0)
    audio.hasTrack.value = true
    const version = player.seekVersion

    await player.playPrev(USER_PREV)

    expect(audio.seek).toHaveBeenCalledWith(0, true)
    expect(player.seekVersion).toBe(version + 1)
  })

  it('顺序模式第一首按上一首重播会广播 seekVersion', async () => {
    const player = usePlayerStore()
    await player.setQueue([t('a'), t('b')], 0)
    audio.hasTrack.value = true
    const version = player.seekVersion

    await player.playPrev(USER_PREV)

    expect(audio.seek).toHaveBeenCalledWith(0, true)
    expect(player.seekVersion).toBe(version + 1)
  })

  // 暂停状态下按上一首同样是"要听"：seek 带恢复语义把歌放起来，意图位也必须跟着翻，否则六个显示面还写着暂停而歌在响
  it('暂停中按上一首重播会把意图提交回播放', async () => {
    const player = usePlayerStore()
    await player.setQueue([t('a')], 0)
    audio.hasTrack.value = true
    player.pausePlayback()
    expect(player.desiredPlaying).toBe(false)

    await player.playPrev(USER_PREV)

    expect(player.desiredPlaying).toBe(true)
    expect(audio.seek).toHaveBeenLastCalledWith(0, true)
  })

  // 代按只在"确实代按了"时才有恢复权：歌本来就是用户自己停的，打开 MV 什么也没改变，关闭时当然不能替他按下播放
  it('MV 开在用户已暂停的歌上，关闭后不自动恢复', async () => {
    const player = usePlayerStore()
    await player.setQueue([t('a'), t('b')], 0)
    await vi.waitFor(() => expect(audio.play).toHaveBeenCalledTimes(1))
    player.pausePlayback() // 用户自己暂停
    vi.mocked(audio.resume).mockClear()

    player.pauseForOnlineMv()
    player.onOnlineMvClosed()

    expect(player.desiredPlaying).toBe(false)
    expect(audio.resume).not.toHaveBeenCalled()
  })

  // 关 MV 时不能只看"打开那一刻引擎在不在动"：歌还在 loading、用户已经按过暂停，快照照样记成要恢复，开关一次 MV 就把他的暂停冲掉、歌自己响起来（UI 还显示暂停）
  it('加载中按过暂停，开关一次 MV 歌不会自己响起来', async () => {
    const player = usePlayerStore()
    await player.setQueue([t('a')], 0)
    audio.loading.value = true // 引擎已在加载、还没出声
    player.pausePlayback()
    expect(player.desiredPlaying).toBe(false)

    player.pauseForOnlineMv()
    vi.mocked(audio.resume).mockClear()
    player.onOnlineMvClosed()

    expect(player.desiredPlaying).toBe(false)
    expect(audio.resume).not.toHaveBeenCalled()
  })

  // 同一个洞的另一个入口：会话恢复的预载实例也会把 loading 置 true，而用户从头到尾没按过播放。快照若采引擎状态，这几百毫秒里开关 MV 就会凭空出声
  it('会话恢复的预载窗口里开关 MV，没按过播放的歌不出声', async () => {
    const player = usePlayerStore()
    player.restoreQueue([t('a')], 0, 30)
    audio.loading.value = true // 预载中
    expect(player.desiredPlaying).toBe(false)

    player.pauseForOnlineMv()
    vi.mocked(audio.resume).mockClear()
    player.onOnlineMvClosed()

    expect(player.desiredPlaying).toBe(false)
    expect(audio.resume).not.toHaveBeenCalled()
  })

  // 关 MV 不是"调一下 resume"：MV 开着的这段时间当前曲可能已经被删除收尾换成了只有展示、引擎里没有它的下一首，那时 resume 是空转，界面显示播放却一点声都没有
  it('MV 开着时删掉当前曲，关 MV 要把下一首真加载起来', async () => {
    const player = usePlayerStore()
    const a = t('a')
    await player.setQueue([a, t('b')], 0)
    await vi.waitFor(() => expect(audio.play).toHaveBeenCalledTimes(1))
    audio.playing.value = true

    player.pauseForOnlineMv() // 代按暂停
    const releasedForMv = await player.releaseLocalFile(a.filePath)
    player.purgeLocalFile(releasedForMv) // 意图是 MV 代按后的暂停：b 只建展示，引擎里没有它
    expect(audio.hasTrack.value).toBe(false)
    vi.mocked(audio.play).mockClear()

    player.onOnlineMvClosed()

    expect(player.desiredPlaying).toBe(true)
    expect(audio.play).toHaveBeenCalledTimes(1) // 现从逻辑位置加载，不是空转的 resume
    const [source, options] = playArgs(0)
    expect(source).toEqual({ kind: 'file', path: expect.stringContaining('b.flac') }) // 加载的确实是接上的那一首
    expect(options.autoStart).toBe(true) // 且真的出声，不是静音落地
  })

  // 反面：歌在播时开 MV（代按暂停），关掉 MV 要把它按回去
  it('MV 代按的暂停在关闭时被按回播放', async () => {
    const player = usePlayerStore()
    await player.setQueue([t('a'), t('b')], 0)
    await vi.waitFor(() => expect(audio.play).toHaveBeenCalledTimes(1))
    audio.playing.value = true

    player.pauseForOnlineMv()
    expect(player.desiredPlaying).toBe(false)
    player.onOnlineMvClosed()

    expect(player.desiredPlaying).toBe(true)
    expect(audio.resume).toHaveBeenCalled()
  })

  // 删除当前曲触发的续播是程序自动落地不是用户点播：用户表达的是"删这首"，意图位保持 MV 代按后的暂停，下一首静音落地
  it('MV 期间删除当前曲的自动续播不出声', async () => {
    const player = usePlayerStore()
    await player.setQueue([t('a'), t('b')], 0)
    await vi.waitFor(() => expect(audio.play).toHaveBeenCalledTimes(1))
    audio.playing.value = true // a 出声中

    player.pauseForOnlineMv() // 开 MV：代按暂停
    expect(player.desiredPlaying).toBe(false)
    audio.playing.value = false

    player.removeFromQueue(0) // 用户删当前曲，程序自动续播 b
    await vi.waitFor(() => expect(audio.play).toHaveBeenCalledTimes(2))

    expect(playArgs()[1].autoStart).toBe(false) // b 不起播
    expect(player.desiredPlaying).toBe(false)
  })

  // Rust 删除等待期间开 MV：意图已被代按成暂停，收尾就不该再起加载链，否则会在引擎里建一个立刻静音的播放，白加载一次
  it('MV 期间删除文件成功后停在下一首，不起加载链', async () => {
    const player = usePlayerStore()
    const a = t('a')
    await player.setQueue([a, t('b')], 0)
    await vi.waitFor(() => expect(audio.play).toHaveBeenCalledTimes(1))
    audio.playing.value = true

    const released = await player.releaseLocalFile(a.filePath) // 删除发起，音频释放
    audio.playing.value = false
    player.pauseForOnlineMv() // 删除等待期间开 MV：代按暂停

    player.purgeLocalFile(released) // 删除成功

    expect(player.currentTrack?.id).toBe('b')
    expect(player.desiredPlaying).toBe(false)
    expect(audio.play).toHaveBeenCalledTimes(1) // 没有新的加载
  })

  it('MV 期间删除文件失败后的恢复不出声', async () => {
    const player = usePlayerStore()
    const a = t('a')
    await player.setQueue([a, t('b')], 0)
    await vi.waitFor(() => expect(audio.play).toHaveBeenCalledTimes(1))
    audio.playing.value = true

    const released = await player.releaseLocalFile(a.filePath)
    audio.playing.value = false
    player.pauseForOnlineMv() // 删除等待期间开 MV

    player.restoreReleasedLocalFile(released) // 删除失败，把文件还回来

    expect(player.currentTrack?.id).toBe('a')
    expect(player.desiredPlaying).toBe(false)
    expect(audio.play).toHaveBeenCalledTimes(1) // 意图是暂停：只恢复展示，不重新加载
  })

  // 播放意图采样按约定并入播放器层信号：灰歌核对等待（resolvingStream，还没有音频实例）
  // 也是用户点了播放的意图态，这时删除该曲目不能丢掉"删完续播/失败恢复"
  it('灰歌核对等待中被删除时播放意图不丢', async () => {
    const { useLibraryStore } = await import('@/stores/libraryStore')
    const { getTrackMetadata } = await import('@/services/tauriCommands')
    const library = useLibraryStore()
    const gray = t('del-gray')
    library.tracks.push({ ...gray, unavailable: 'missing' })
    let resolveMeta!: (r: Awaited<ReturnType<typeof getTrackMetadata>>) => void
    vi.mocked(getTrackMetadata).mockReturnValueOnce(new Promise(resolve => { resolveMeta = resolve }))

    const player = usePlayerStore()
    const pending = player.setQueue([{ ...gray, unavailable: 'missing' }, t('b')], 0) // 核对等待中
    await vi.waitFor(() => expect(vi.mocked(getTrackMetadata)).toHaveBeenCalledTimes(1))

    await player.releaseLocalFile(gray.filePath) // 此刻删除该下载曲目
    expect(player.desiredPlaying).toBe(true) // 核对等待中被删，意图仍是播放

    resolveMeta({ tracks: [], missing: [gray.filePath], unsupported: [] })
    await pending // 收尾：迟到核对被 releaseLocalFile 的代次递增作废
  })

  // 自动链轮到灰歌先现场核对：文件修好了就直接播这一首并恢复彩色，不是跳过等下轮
  it('轮到灰歌核对发现修好了直接播放并恢复彩色', async () => {
    const { useLibraryStore } = await import('@/stores/libraryStore')
    const { getTrackMetadata } = await import('@/services/tauriCommands')
    const library = useLibraryStore()
    const fixed = t('fixed')
    library.tracks.push({ ...fixed, unavailable: 'broken' })
    vi.mocked(getTrackMetadata).mockResolvedValueOnce({
      tracks: [{
        id: 'fixed', title: 'song', artist: 'a', album: 'al', duration: 180,
        filePath: fixed.filePath, trackNumber: null, year: null,
        sampleRate: null, bitDepth: null, bitrate: null, bpm: null, format: 'flac',
      }],
      missing: [],
      unsupported: [],
    })

    const player = usePlayerStore()
    await player.setQueue([{ ...fixed, unavailable: 'broken' }], 0)

    await vi.waitFor(() => expect(audio.play).toHaveBeenCalledTimes(1)) // 播的就是这首
    expect(library.tracks[0].unavailable).toBeUndefined() // 顺便恢复彩色
    expect(player.playError).toBe(false)
  })
})

// ── 歌单队列来源接线：local-playlist 与另外两个本地来源走同一套响应式跟随机制 ──
describe('playerStore 歌单队列来源', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    audio.resetState()
  })

  function makePlaylist(tracks: Track[]) {
    const playlist = usePlaylistStore()
    const library = useLibraryStore()
    library.tracks = tracks
    const id = playlist.create('测试歌单')!
    // 插顶序：倒序逐首加，显示顺序与传入数组一致
    for (let i = tracks.length - 1; i >= 0; i -= 1) playlist.addTrack(id, tracks[i])
    const source: QueueSource = { kind: 'local-playlist', id, filter: null }
    return { playlist, library, id, source }
  }

  it('往正在播放的歌单加歌，新歌插顶、队列跟随、当前曲不变', async () => {
    const [a, b, c] = [t('a'), t('b'), t('c')]
    const { playlist, library, id, source } = makePlaylist([a, b])
    const player = usePlayerStore()
    await player.setQueue(playlist.tracksOf(id), 0, source)
    await nextTick()

    library.tracks = [a, b, c]
    playlist.addTrack(id, c)
    await nextTick()

    expect(player.queue.map(x => x.id)).toEqual(['c', 'a', 'b'])
    expect(player.currentTrack?.id).toBe('a')
  })

  it('从歌单移除非当前曲，队列立即更新', async () => {
    const [a, b] = [t('a'), t('b')]
    const { playlist, id, source } = makePlaylist([a, b])
    const player = usePlayerStore()
    await player.setQueue(playlist.tracksOf(id), 0, source)
    await nextTick()

    playlist.removeTrack(id, trackKey(b))
    await nextTick()

    expect(player.queue.map(x => x.id)).toEqual(['a'])
  })

  it('无关歌单的新建与排序不重建当前队列', async () => {
    const [a, b] = [t('a'), t('b')]
    const { playlist, id, source } = makePlaylist([a, b])
    const player = usePlayerStore()
    await player.setQueue(playlist.tracksOf(id), 0, source)
    await nextTick()

    const before = player.queue
    const otherId = playlist.create('别的')!
    await nextTick()
    // 数组身份没变说明 watcher 守卫命中、根本没走重建：随机模式下重建会重洗当前曲之外的队列，无关操作不允许有这个副作用
    expect(player.queue).toBe(before)

    playlist.move(otherId, 'end')
    await nextTick()
    expect(player.queue).toBe(before)
  })

  it('删除正在播放的歌单：队列保持原样继续放，只解除来源关联', async () => {
    const [a, b] = [t('a'), t('b')]
    const { playlist, id, source } = makePlaylist([a, b])
    const player = usePlayerStore()
    await player.setQueue(playlist.tracksOf(id), 0, source)
    await nextTick()
    const before = player.queue

    // 删除入口的固定顺序：先解除来源关联再删记录（集合销毁，歌都还在）
    player.releasePlaylistSource(id)
    playlist.remove(id)
    await nextTick()

    expect(player.queueSource).toBeNull()
    expect(player.queue).toBe(before)
    expect(player.queue.map(x => x.id)).toEqual(['a', 'b'])
    expect(player.currentTrack?.id).toBe('a')
    expect(player.currentDetachedFromSource).toBe(false)
  })

  it('releasePlaylistSource 只解除匹配的歌单来源，别的来源不受影响', async () => {
    const [a, b] = [t('a'), t('b')]
    const { playlist, id, source } = makePlaylist([a, b])
    const player = usePlayerStore()
    await player.setQueue(playlist.tracksOf(id), 0, source)
    await nextTick()

    player.releasePlaylistSource('别的歌单')
    expect(player.queueSource).toEqual(source)
    playlist.remove(id)
  })

  it('无过滤的本地库来源：原引用数组的原位新增照常跟随（守卫不误杀）', async () => {
    const [a, b] = [t('a'), t('b')]
    const library = useLibraryStore()
    const player = usePlayerStore()
    library.tracks = [a, b]
    // 无搜索无过滤时 filterLibraryTracks 原引用返回 library.tracks，之后的原位 push 让 watcher 的新旧值是同一个数组，守卫必须仍能识别真实变更
    await player.setQueue([a, b], 0, localSource)
    await nextTick()

    library.tracks.push(t('c'))
    await nextTick()

    expect(player.queue.map(x => x.id)).toEqual(['a', 'b', 'c'])
  })

  it('歌单来源带歌手过滤：过滤保留进建队，只有匹配的新歌进队列', async () => {
    // 本地来源身份统一带 filter（专辑/歌手过滤对任何歌单生效），来源更新的重算必须套同一过滤，不然加一首无关歌会把过滤外的内容冲进队列
    const a = { ...t('a'), artist: '甲' }
    const b = { ...t('b'), artist: '乙' }
    const playlist = usePlaylistStore()
    const library = useLibraryStore()
    library.tracks = [a, b]
    const id = playlist.create('过滤歌单')!
    playlist.addTrack(id, b)
    playlist.addTrack(id, a)
    const source: QueueSource = { kind: 'local-playlist', id, filter: { type: 'artist', artist: '甲' } }
    const player = usePlayerStore()
    await player.setQueue(
      filterLibraryTracks(playlist.tracksOf(id), '', source.filter), 0, source,
    )
    await nextTick()
    // 歌单里有 a、b，过滤后队列只有歌手甲的 a
    expect(player.queue.map(x => x.id)).toEqual(['a'])

    // 加一首匹配过滤的：插顶进队列
    const c = { ...t('c'), artist: '甲' }
    library.tracks = [a, b, c]
    playlist.addTrack(id, c)
    await nextTick()
    expect(player.queue.map(x => x.id)).toEqual(['c', 'a'])

    // 加一首不匹配过滤的：过滤后的来源内容没变，队列不重建（引用都不变）
    const before = player.queue
    const d = { ...t('d'), artist: '乙' }
    library.tracks = [a, b, c, d]
    playlist.addTrack(id, d)
    await nextTick()
    expect(player.queue).toBe(before)
  })

  it('删除歌单时 detached 状态一并清除，队列回到纯静态语义', async () => {
    const [a, b] = [t('a'), t('b')]
    const { playlist, id, source } = makePlaylist([a, b])
    const player = usePlayerStore()
    await player.setQueue(playlist.tracksOf(id), 0, source)
    await nextTick()

    // 从歌单移除正在播的 a，当前曲临时置顶进入 detached
    playlist.removeTrack(id, trackKey(a))
    await nextTick()
    expect(player.currentDetachedFromSource).toBe(true)

    player.releasePlaylistSource(id)
    playlist.remove(id)
    await nextTick()

    // detached 不清的话，当前曲自然结束会走"选中下一首但暂停"的收尾，静态队列该继续播
    expect(player.currentDetachedFromSource).toBe(false)
    expect(player.queueSource).toBeNull()
    expect(player.currentTrack?.id).toBe('a')
  })

  it('恢复的队列比实时来源旧时，首次对账立即收敛，不依赖外部抖动', async () => {
    const [a, b, c] = [t('a'), t('b'), t('c')]
    const { source } = makePlaylist([a, b, c])
    const player = usePlayerStore()
    // session 保存的是旧队列：落盘晚于集合变更的崩溃窗口，重启后真源已多了 c。
    // 恢复种的是恢复队列的指纹，watcher 首次触发发现真源不同就收敛，用户之后不碰这个歌单也不能让已变更的来源永远追不上
    player.restoreQueue([a, b], 0, 30, source)
    await nextTick()
    expect(player.queue.map(x => x.id)).toEqual(['a', 'b', 'c'])
    expect(player.currentTrack?.id).toBe('a')
  })

  it('detached 恢复不种指纹：真源重新裁决，当前曲已回到来源时 detached 清除', async () => {
    const [a, b] = [t('a'), t('b')]
    const { id } = makePlaylist([a, b])
    const player = usePlayerStore()
    // 崩溃窗口：session 存的是 detached=true 的旧现场，但保存之后 a 又被加回了歌单。
    // 指纹命中跳过会让过时的 detached 复活，a 自然结束时错误地暂停收尾
    player.restoreQueue([a, b], 0, 30, { kind: 'local-playlist', id, filter: null }, true)
    expect(player.currentDetachedFromSource).toBe(true)
    await nextTick()
    // 首次对账后由真源裁决：a 在歌单里，detached 不成立
    expect(player.currentDetachedFromSource).toBe(false)
    expect(player.currentTrack?.id).toBe('a')
  })

  it('过时的 detached=false：当前曲已不在真源时按 detached 恢复，不丢当前曲', async () => {
    const [a, b, c] = [t('a'), t('b'), t('c')]
    const { playlist, library, id, source } = makePlaylist([a, b])
    const player = usePlayerStore()
    // 反方向的崩溃窗口：歌单保存完成（a 已被移除、c 已加入）而 session 没赶上，恢复现场还是 [a,b] + detached=false。不预判的话首次对账会直接选中 b，把用户明明听到一半的 a 连进度一起丢掉
    playlist.removeTrack(id, trackKey(a))
    library.tracks = [a, b, c]
    playlist.addTrack(id, c)
    player.restoreQueue([a, b], 0, 30, source)

    expect(player.currentDetachedFromSource).toBe(true)
    expect(player.currentTrack?.id).toBe('a')
    await nextTick()
    // 首次对账真的执行且走 detached 路径：当前曲置顶保留，真源内容（含恢复队列里没有的 c）跟在后面。恢复队列与对账结果不同，能区分对账有没有跑
    expect(player.currentTrack?.id).toBe('a')
    expect(player.currentDetachedFromSource).toBe(true)
    expect(player.queue.map(x => x.id)).toEqual(['a', 'c', 'b'])
    expect(player.pendingSeek).toBe(30) // 听到一半的进度也要保住
  })

  it('歌单数据本次读取失败时不做幽灵裁决：摘来源保留静态队列', () => {
    const [a, b] = [t('a'), t('b')]
    const playlist = usePlaylistStore()
    const library = useLibraryStore()
    library.tracks = [a, b]
    playlist.loadFailed = true
    const player = usePlayerStore()
    // 'ghost' 不在（空的）歌单列表里，但空数组是"没读出来"不是"集合已销毁"：清空队列再经退出 flush 写回会把播放上下文永久弄丢
    player.restoreQueue([a, b], 0, 30, { kind: 'local-playlist', id: 'ghost', filter: null })
    expect(player.queueSource).toBeNull()
    expect(player.queue.map(x => x.id)).toEqual(['a', 'b'])
    expect(player.currentTrack?.id).toBe('a')
  })

  it('session 引用已删除的歌单时整体进未加载态，不摆旧队列不复活死来源', async () => {
    const [a, b] = [t('a'), t('b')]
    const { playlist, id, source } = makePlaylist([a, b])
    const player = usePlayerStore()
    playlist.remove(id)

    player.restoreQueue([a, b], 0, 30, source, true)
    expect(player.queueSource).toBeNull()
    expect(player.currentDetachedFromSource).toBe(false)
    expect(player.queue).toEqual([])
    expect(player.currentTrack).toBeNull()
    expect(player.widgetState).toBe(true)
  })

  it('setQueue 已应用的列表被种进指纹，紧随的来源响应跳过不重复重建', async () => {
    const [a, b] = [t('a'), t('b')]
    const { playlist, id, source } = makePlaylist([a, b])
    const player = usePlayerStore()
    await player.setQueue(playlist.tracksOf(id), 0, source)
    const before = player.queue
    await nextTick()
    expect(player.queue).toBe(before)
  })

  it('恢复队列与真源一致时首次响应指纹命中不重建，后续变化照常跟随', async () => {
    const [a, b, c] = [t('a'), t('b'), t('c')]
    const { playlist, library, id, source } = makePlaylist([a, b])
    const player = usePlayerStore()
    player.restoreQueue(playlist.tracksOf(id), 0, 30, source)
    const before = player.queue
    await nextTick()
    // 数组身份没变＝没走重建：随机模式下重建会重洗队列、清掉恢复的进度现场
    expect(player.queue).toBe(before)

    library.tracks = [a, b, c]
    playlist.addTrack(id, c)
    await nextTick()
    expect(player.queue.map(x => x.id)).toEqual(['c', 'a', 'b'])
  })
})

describe('播放预载：本地灰歌按库里的实时状态判', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    audio.resetState()
    useSettingsStore().playbackPreload = true
  })

  // 标灰发生在入队之后时，队列快照上没有标记：预载带按库里的实时状态判，灰歌不占名额（与失败前进同一口径）。
  // 无缝预排的下一首要等预载备好才排，灰歌不进预载带也就不会被预排
  it('库里刚标灰、队列快照还没标的本地歌不预载', async () => {
    const { useLibraryStore } = await import('@/stores/libraryStore')
    const [a, b, c] = [t('a'), t('b'), t('c')]
    useLibraryStore().tracks.push(a, { ...b, unavailable: 'missing' }, c)
    const player = usePlayerStore()
    await player.setQueue([a, b, c], 0)
    await vi.waitFor(() => expect(audio.prepareStandby).toHaveBeenCalledWith({ kind: 'file', path: c.filePath }, null, 0))
    expect(audio.prepareStandby).not.toHaveBeenCalledWith({ kind: 'file', path: b.filePath }, null, expect.anything())
  })
})

// 云端切歌的间隔大头是取流（插件调用在宿主那边排队，一次一两百毫秒）。预载取好的地址要真被用上，否则后台实例建好了、切歌时又取一次新地址，音频层按地址认不出它
describe('播放预载：云端切歌认领预载的地址', () => {
  const streamOf = (id: string): StreamInfo => ({ url: `http://mock/${id}`, br: 320000, type: 'mp3', size: null, level: 'exhigh' })

  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    audio.resetState()
    useSettingsStore().playbackPreload = true
  })

  it('预载取好的地址，切过去直接用，不再取一次流', async () => {
    const player = usePlayerStore()
    cloud.getStreamUrl.mockResolvedValueOnce(streamOf('a')).mockResolvedValueOnce(streamOf('b'))
    await player.setQueue([t('a', 'demo'), t('b', 'demo')], 0)
    await vi.waitFor(() => expect(audio.prepareStandby).toHaveBeenCalledWith({ kind: 'url', url: 'http://mock/b' }, 320000, 0))
    // 预载那一次不带作废组：带了会被用户切歌那次顶掉，或者顶掉它
    expect(cloud.getStreamUrl).toHaveBeenLastCalledWith('b', 'standard')

    await player.playNext({ kind: 'user-transport', surface: 'main-player' })
    expect(player.currentTrack?.id).toBe('b')
    // 切歌那条路（带作废组）没为 b 再取一次。之后多出来的那次不带组的是 b 的新预载带（下一首绕回 a）
    expect(cloud.getStreamUrl).not.toHaveBeenCalledWith('b', 'standard', 'stream')
    expect(audio.play).toHaveBeenCalledWith(
      { kind: 'url', url: 'http://mock/b' },
      expect.objectContaining({ startAt: undefined, autoStart: true }),
    )
  })

  it('切到正在预载取流的那首，接上那一次，不再排第二次队', async () => {
    const player = usePlayerStore()
    let deliver: (stream: StreamInfo) => void = () => {}
    cloud.getStreamUrl
      .mockResolvedValueOnce(streamOf('a'))
      .mockImplementationOnce(() => new Promise(resolve => { deliver = resolve }))
    await player.setQueue([t('a', 'demo'), t('b', 'demo')], 0)
    await vi.waitFor(() => expect(cloud.getStreamUrl).toHaveBeenCalledTimes(2))

    const switching = player.playNext({ kind: 'user-transport', surface: 'main-player' })
    deliver(streamOf('b'))
    await switching
    expect(cloud.getStreamUrl).not.toHaveBeenCalledWith('b', 'standard', 'stream')
    expect(audio.play).toHaveBeenCalledWith(
      { kind: 'url', url: 'http://mock/b' },
      expect.objectContaining({ startAt: undefined, autoStart: true }),
    )
  })

  // 预载只是锦上添花：它说不清的（取不到、放不了）不能替用户做决定，切过去照常取流，放不了的原因由那一次来报
  it('预载没取到地址的，切过去照常取流', async () => {
    const player = usePlayerStore()
    cloud.getStreamUrl.mockResolvedValueOnce(streamOf('a')).mockResolvedValueOnce(null)
    await player.setQueue([t('a', 'demo'), t('b', 'demo')], 0)
    await vi.waitFor(() => expect(cloud.getStreamUrl).toHaveBeenCalledTimes(2))
    // 让预载那次的 null 落账
    await new Promise(resolve => setTimeout(resolve, 0))

    cloud.getStreamUrl.mockResolvedValueOnce(streamOf('b'))
    await player.playNext({ kind: 'user-transport', surface: 'main-player' })
    expect(cloud.getStreamUrl).toHaveBeenCalledWith('b', 'standard', 'stream')
    expect(audio.play).toHaveBeenCalledWith(
      { kind: 'url', url: 'http://mock/b' },
      expect.objectContaining({ startAt: undefined, autoStart: true }),
    )
  })
})

describe('无缝预排', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    audio.resetState()
    useSettingsStore().playbackPreload = true
  })

  /** 最近一次预排：undefined 是从没排过，null 是撤销 */
  function lastArm(): ArmedNext | null | undefined {
    return vi.mocked(audio.armNext).mock.calls.at(-1)?.[0]
  }

  function armed(): ArmedNext {
    const arm = lastArm()
    if (!arm) throw new Error(`没有预排在：${String(arm)}`)
    return arm
  }

  /** 等预载器备好下一首、预排的 watcher 跟上（桩的预载当场成功） */
  async function settle() {
    for (let i = 0; i < 5; i += 1) {
      await nextTick()
      await new Promise(resolve => setTimeout(resolve, 0))
    }
  }

  const fileOf = (id: string): AudioSource => ({ kind: 'file', path: `C:\\music\\${id}.flac` })

  const CASES = (['sequential', 'loop', 'single', 'shuffle'] as const).flatMap(mode => [
    { mode, length: 1, start: 0 },
    { mode, length: 3, start: 0 },
    { mode, length: 3, start: 2 },
  ])

  // 开着预载听到的下一首，必须就是关着预载时自然播完会去的那首。两条路各算各的，这张矩阵把它们钉在一起
  it.each(CASES)('$mode 模式、$length 首、从第 $start 首起播：预排的正是自然播完会去的那首', async ({ mode, length, start }) => {
    const player = usePlayerStore()
    player.playMode = mode
    await player.setQueue(Array.from({ length }, (_, i) => t(`g${i}`)), start)
    await settle()
    const arm = lastArm()
    const armedSource = arm ? arm.source : null

    vi.mocked(audio.play).mockClear()
    await player.playNext(AUTO_ADVANCE)
    const played = vi.mocked(audio.play).mock.calls.at(-1)?.[0] ?? null
    expect(armedSource).toEqual(played)
  })

  // 预载命令到引擎之前就排的话，引擎会为同一首另开一路解码，预载那份白做
  it('下一首在引擎里备好之后才排', async () => {
    let ready: (value: boolean) => void = () => {}
    vi.mocked(audio.prepareStandby).mockImplementationOnce(() => new Promise(resolve => { ready = resolve }))
    const player = usePlayerStore()
    await player.setQueue([t('a'), t('b')], 0)
    await settle()
    expect(lastArm()).toBeUndefined()

    ready(true)
    await settle()
    expect(armed().source).toEqual(fileOf('b'))
  })

  it('越过拼接点：当前曲换成预排的那首，不再调 play，接着给再下一首预排', async () => {
    const player = usePlayerStore()
    await player.setQueue([t('a'), t('b'), t('c')], 0)
    await settle()
    const arm = armed()
    expect(arm.source).toEqual(fileOf('b'))
    vi.mocked(audio.play).mockClear()
    vi.mocked(audio.armNext).mockClear()

    arm.onAdvanced()
    expect(player.currentTrack?.id).toBe('b')
    expect(player.desiredPlaying).toBe(true)
    expect(player.pendingSeek).toBeNull()
    expect(audio.play).not.toHaveBeenCalled()
    await settle()
    expect(armed().source).toEqual(fileOf('c'))
  })

  // 越过拼接点不经过加载，目标又与越过之前一样：不重算的话第二遍放完就没有预排了
  it('single 原地重播越过之后照样再排一次', async () => {
    const player = usePlayerStore()
    player.playMode = 'single'
    await player.setQueue([t('a'), t('b')], 0)
    await settle()
    const arm = armed()
    expect(arm.source).toEqual(fileOf('a'))
    vi.mocked(audio.armNext).mockClear()

    arm.onAdvanced()
    await settle()
    expect(player.currentTrack?.id).toBe('a')
    expect(armed().source).toEqual(fileOf('a'))
  })

  // 排上之后库里才把它标灰（后台对账）：预载带按实时状态把它剔掉，预排得跟着撤，不能放完就无缝接进一首灰歌、绕过现场核对
  it('预排之后下一首被标灰：撤销预排', async () => {
    const { useLibraryStore } = await import('@/stores/libraryStore')
    const library = useLibraryStore()
    const [a, b] = [t('a'), t('b')]
    library.tracks.push(a, b)
    const player = usePlayerStore()
    await player.setQueue([a, b], 0)
    await settle()
    expect(armed().source).toEqual(fileOf('b'))

    library.tracks.splice(1, 1, { ...b, unavailable: 'missing' })
    await settle()
    expect(lastArm()).toBeNull()
  })

  it('关掉预载：撤销预排', async () => {
    const player = usePlayerStore()
    await player.setQueue([t('a'), t('b')], 0)
    await settle()
    expect(armed().source).toEqual(fileOf('b'))

    useSettingsStore().playbackPreload = false
    await settle()
    expect(lastArm()).toBeNull()
    void player
  })

  it('队尾从循环切成顺序：自然播完不再往下走，撤销预排', async () => {
    const player = usePlayerStore()
    player.playMode = 'loop'
    await player.setQueue([t('a'), t('b')], 1)
    await settle()
    expect(armed().source).toEqual(fileOf('a'))

    player.playMode = 'sequential'
    await settle()
    expect(lastArm()).toBeNull()
  })

  it('把预排的那首从队列删掉：改排新的下一首', async () => {
    const player = usePlayerStore()
    await player.setQueue([t('a'), t('b'), t('c')], 0)
    await settle()
    expect(armed().source).toEqual(fileOf('b'))

    player.removeFromQueue(1)
    await settle()
    expect(armed().source).toEqual(fileOf('c'))
  })

  // 重新预排还在路上时引擎就用旧的那份越过了：在放的歌已经不在队列里，停掉它，按上一首自然播完往下走
  it('越过的那一瞬队列刚好删了这首：停掉它，按自然播完往下走', async () => {
    const player = usePlayerStore()
    await player.setQueue([t('a'), t('b'), t('c')], 0)
    await settle()
    const arm = armed()

    player.removeFromQueue(1)
    arm.onAdvanced()
    expect(audio.stop).toHaveBeenCalled()
    await vi.waitFor(() => expect(player.currentTrack?.id).toBe('c'))
  })

  // 越过拼接点时它已经在响：之后断流是一条全新的失败链，向后走
  it('越过之后这首断流：走失败链往后', async () => {
    const player = usePlayerStore()
    await player.setQueue([t('a'), t('b'), t('c')], 0)
    await settle()
    const arm = armed()
    arm.onAdvanced()

    arm.onLoadError({ sounded: true, position: 30, code: 'source' })
    await vi.waitFor(() => expect(player.currentTrack?.id).toBe('c'))
    expect(player.playError).toBe(false)
  })

  it('还没越过就报的错不算数（那时它还不是当前曲）', async () => {
    const player = usePlayerStore()
    await player.setQueue([t('a'), t('b'), t('c')], 0)
    await settle()
    armed().onLoadError({ sounded: false, position: 0, code: 'source' })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(player.currentTrack?.id).toBe('a')
  })

  // 删除等待期间引擎已经放掉这个文件，预排得跟着撤，免得这边还以为排着
  it('删预排那首的文件：等删除的这段时间撤掉预排', async () => {
    const player = usePlayerStore()
    await player.setQueue([t('a'), t('b')], 0)
    await settle()
    expect(armed().source).toEqual(fileOf('b'))

    await player.releaseLocalFile('C:\\music\\b.flac')
    await settle()
    expect(lastArm()).toBeNull()
  })

  it('不开预载就不排，放完照常走结束事件', async () => {
    useSettingsStore().playbackPreload = false
    const player = usePlayerStore()
    await player.setQueue([t('a'), t('b')], 0)
    await settle()
    expect(lastArm()).toBeUndefined()
  })
})

describe('不可定位来源的 seek 门控', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    audio.resetState()
  })

  it('seekable=false 时拒绝用户 seek 与预览，只给一次可见提示', async () => {
    const player = usePlayerStore()
    await player.setQueue([t('a')], 0)
    audio.hasTrack.value = true
    audio.seekable.value = false
    const notice = useNoticeStore()
    player.seekPreservingPlayback(30)
    player.previewSeek(30)
    expect(audio.seek).not.toHaveBeenCalled()
    expect(player.seekPreviewTime).toBeNull()
    expect(player.seekable).toBe(false)
    const hint = notice.notices.find(n => n.text.includes('不支持拖动进度'))
    expect(hint).toBeDefined()
    player.seekPreservingPlayback(40)
    expect(notice.notices.find(n => n.text.includes('不支持拖动进度'))?.count).toBe(1)
  })

  it('引擎 SeekRejected 回调清掉待续播位置并提示', async () => {
    const player = usePlayerStore()
    player.restoreQueue([t('a', 'demo')], 0, 42)
    await player.togglePlay('main-player')
    await vi.waitFor(() => expect(audio.play).toHaveBeenCalled())
    const opts = playArgs()[1]
    audio.seekable.value = false
    opts.onSeekRejected?.({ position: 0, reason: 'unseekable' })
    expect(player.pendingSeek).toBeNull()
    expect(player.seekable).toBe(false)
    expect(useNoticeStore().notices.some(n => n.text.includes('不支持拖动进度'))).toBe(true)
  })

  it('seekable 为 null（URL 解析/等待加载）时不拦，false 才拦', async () => {
    const player = usePlayerStore()
    await player.setQueue([t('a')], 0)
    audio.hasTrack.value = true
    audio.seekable.value = null
    player.seekPreservingPlayback(12)
    expect(audio.seek).toHaveBeenCalledWith(12, expect.any(Boolean))
    vi.mocked(audio.seek).mockClear()
    player.previewSeek(15)
    expect(player.seekPreviewTime).toBe(15)
    audio.seekable.value = false
    player.previewSeek(20)
    expect(player.seekPreviewTime).toBe(15)
  })
})

describe('签名 URL 过期的一次性自动恢复', () => {
  const tick = () => new Promise(resolve => setTimeout(resolve, 0))

  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    audio.resetState()
  })

  it('url-expired 重取地址并从失败位置续播，不动队列/索引/意图', async () => {
    const player = usePlayerStore()
    cloud.getStreamUrl.mockResolvedValueOnce(stream({ url: 'http://mock/old' }))
    await player.setQueue([t('a', 'demo'), t('b', 'demo')], 0)
    await vi.waitFor(() => expect(audio.play).toHaveBeenCalledTimes(1))
    startedOf()()
    expect(player.currentTrack?.id).toBe('a')
    cloud.getStreamUrl.mockResolvedValueOnce(stream({ url: 'http://mock/new' }))
    loadErrorOf()({ sounded: true, position: 33, code: 'url-expired' })
    await vi.waitFor(() => expect(audio.play).toHaveBeenCalledTimes(2))
    expect(playArgs()[0]).toEqual({ kind: 'url', url: 'http://mock/new' })
    expect(playArgs()[1]).toMatchObject({ startAt: 33 })
    expect(player.currentTrack?.id).toBe('a')
    expect(player.currentIndex).toBe(0)
    expect(player.pendingSeek).toBe(33)
    expect(player.playError).toBe(false)
    expect(player.desiredPlaying).toBe(true)
    expect(cloud.getStreamUrl).toHaveBeenCalledTimes(2)
  })

  it('恢复后的新播放未出声又失败：不二次恢复，按正常失败链前进', async () => {
    const player = usePlayerStore()
    cloud.getStreamUrl.mockResolvedValueOnce(stream({ url: 'http://mock/old' }))
    await player.setQueue([t('a', 'demo'), t('b', 'demo')], 0)
    await vi.waitFor(() => expect(audio.play).toHaveBeenCalledTimes(1))
    startedOf()()
    cloud.getStreamUrl.mockResolvedValueOnce(stream({ url: 'http://mock/new' }))
    loadErrorOf()({ sounded: true, position: 33, code: 'url-expired' })
    await vi.waitFor(() => expect(audio.play).toHaveBeenCalledTimes(2))
    loadErrorOf()({ sounded: true, position: 34, code: 'url-expired' })
    await vi.waitFor(() => expect(player.currentTrack?.id).toBe('b'))
    expect(cloud.getStreamUrl.mock.calls.map(call => call[0])).toEqual(['a', 'a', 'b'])
  })

  it('首次就未出声的普通 source 失败不触发恢复', async () => {
    const player = usePlayerStore()
    cloud.getStreamUrl.mockResolvedValueOnce(stream({ url: 'http://mock/old' }))
    await player.setQueue([t('a', 'demo'), t('b', 'demo')], 0)
    await vi.waitFor(() => expect(audio.play).toHaveBeenCalledTimes(1))
    loadErrorOf()({ sounded: false, position: 0, code: 'source' })
    await vi.waitFor(() => expect(player.currentTrack?.id).toBe('b'))
    expect(cloud.getStreamUrl.mock.calls.map(call => call[0])).toEqual(['a', 'b'])
  })

  it('真正出声后下一次过期可再恢复；单次播放会话最多 5 次，第 6 次走失败链', async () => {
    const player = usePlayerStore()
    cloud.getStreamUrl.mockResolvedValueOnce(stream({ url: 'http://mock/initial' }))
    await player.setQueue([t('a', 'demo'), t('b', 'demo')], 0)
    await vi.waitFor(() => expect(audio.play).toHaveBeenCalledTimes(1))
    startedOf()()
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      cloud.getStreamUrl.mockResolvedValueOnce(stream({ url: `http://mock/recovered-${attempt}` }))
      loadErrorOf(-1)({ sounded: true, position: attempt, code: 'url-expired' })
      await vi.waitFor(() => expect(audio.play).toHaveBeenCalledTimes(attempt + 1))
      startedOf(-1)()
    }
    expect(cloud.getStreamUrl).toHaveBeenCalledTimes(6)
    loadErrorOf(-1)({ sounded: true, position: 20, code: 'url-expired' })
    await vi.waitFor(() => expect(player.currentTrack?.id).toBe('b'))
    expect(cloud.getStreamUrl.mock.calls.map(call => call[0])).toEqual(['a', 'a', 'a', 'a', 'a', 'a', 'b'])
  })

  it('恢复解析期间用户暂停：续播的新 play 保持暂停意图', async () => {
    const player = usePlayerStore()
    cloud.getStreamUrl.mockResolvedValueOnce(stream({ url: 'http://mock/old' }))
    await player.setQueue([t('a', 'demo')], 0)
    await vi.waitFor(() => expect(audio.play).toHaveBeenCalledTimes(1))
    startedOf()()
    let resolveFresh!: (value: StreamInfo | null | undefined) => void
    cloud.getStreamUrl.mockReturnValueOnce(new Promise(resolve => { resolveFresh = resolve }))
    loadErrorOf()({ sounded: true, position: 12, code: 'url-expired' })
    await vi.waitFor(() => expect(cloud.getStreamUrl).toHaveBeenCalledTimes(2))
    player.pausePlayback()
    expect(player.desiredPlaying).toBe(false)
    resolveFresh(stream({ url: 'http://mock/new' }))
    await vi.waitFor(() => expect(audio.play).toHaveBeenCalledTimes(2))
    expect(playArgs()[1]).toMatchObject({ startAt: 12, autoStart: false })
  })

  it('恢复解析期间用户切歌：迟到的旧解析结果直接丢弃', async () => {
    const player = usePlayerStore()
    cloud.getStreamUrl.mockResolvedValueOnce(stream({ url: 'http://mock/old' }))
    await player.setQueue([t('a', 'demo')], 0)
    await vi.waitFor(() => expect(audio.play).toHaveBeenCalledTimes(1))
    startedOf()()
    let resolveFresh!: (value: StreamInfo | null | undefined) => void
    cloud.getStreamUrl.mockReturnValueOnce(new Promise(resolve => { resolveFresh = resolve }))
    loadErrorOf()({ sounded: true, position: 8, code: 'url-expired' })
    await vi.waitFor(() => expect(cloud.getStreamUrl).toHaveBeenCalledTimes(2))
    await player.setQueue([t('b', 'demo')], 0)
    await vi.waitFor(() => expect(audio.play).toHaveBeenCalledTimes(2))
    resolveFresh(stream({ url: 'http://mock/stale' }))
    await tick()
    expect(audio.play).toHaveBeenCalledTimes(2)
    expect(player.currentTrack?.id).toBe('b')
  })

  it('手动从头重播（不经 playTrack 的 seek 0 分支）清除本轮恢复标记，可再恢复一次', async () => {
    const player = usePlayerStore()
    cloud.getStreamUrl.mockResolvedValueOnce(stream({ url: 'http://mock/initial' }))
    await player.setQueue([t('a', 'demo')], 0)
    await vi.waitFor(() => expect(audio.play).toHaveBeenCalledTimes(1))
    startedOf()()
    cloud.getStreamUrl.mockResolvedValueOnce(stream({ url: 'http://mock/recovered-1' }))
    loadErrorOf()({ sounded: true, position: 10, code: 'url-expired' })
    await vi.waitFor(() => expect(audio.play).toHaveBeenCalledTimes(2))
    // 恢复后的新播放还没出声用户就按了上一首：单曲队列走 seek 0 重播，不经 playTrack
    await player.playPrev(USER_PREV)
    expect(audio.seek).toHaveBeenCalledWith(0, true)
    cloud.getStreamUrl.mockResolvedValueOnce(stream({ url: 'http://mock/recovered-2' }))
    loadErrorOf(-1)({ sounded: true, position: 11, code: 'url-expired' })
    await vi.waitFor(() => expect(audio.play).toHaveBeenCalledTimes(3))
    expect(playArgs()[0]).toEqual({ kind: 'url', url: 'http://mock/recovered-2' })
  })
})
