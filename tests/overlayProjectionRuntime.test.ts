import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { nextTick, reactive, ref } from 'vue'
import type { Event } from '@tauri-apps/api/event'
import type { Track } from '@/types/track'
import type { OverlayProjectionTransport } from '@/services/overlayProjection'

const player = reactive({
  currentTrack: null as Track | null,
  currentCover: null as string | null,
  audio: { progress: 0, duration: 0, playing: false, buffering: false, volume: 0.8, setVolume: vi.fn() },
  desiredPlaying: false,
  playMode: 'sequential' as const,
  networkBuffering: false,
  networkBufferedRanges: [] as Array<{ start: number; end: number }>,
  playError: false,
  pausePlayback: vi.fn(),
  seekVersion: 0,
  queue: [] as Track[],
  resumePlayback: vi.fn(async () => undefined),
  playPrev: vi.fn(async () => undefined),
  playNext: vi.fn(async () => undefined),
  setPlayMode: vi.fn(),
  seekPreservingPlayback: vi.fn(),
})
const lyric = reactive({
  displayLines: [] as Array<{ time: number; text: string }>,
  activeLineIndex: -1,
  lyricData: null as { hasTranslation: boolean; hasRomanization: boolean } | null,
  showTranslation: true,
  showRomanization: true,
  lyricOffset: 0,
  // 与真 store 同一条派生关系：歌词时钟 = 播放进度 − 偏移
  get lyricClock(): number {
    return player.audio.progress - this.lyricOffset
  },
})
const like = reactive({
  likedKeys: new Set<string>(),
  isLiked: vi.fn(() => false),
  like: vi.fn(),
  unlike: vi.fn(),
})
const detectedBpm = ref<number | null>(null)
const settings = reactive({
  desktopLyricEnabled: true,
  desktopLyricLocked: false,
  desktopLyricLineCount: 2,
  desktopLyricSecondary: 'next',
  desktopLyricFontSize: 32,
  desktopLyricWidth: null as number | null,
  playerAlwaysOnTop: false,
  backgroundMode: 'default',
  backgroundColor: '#b0d1d9',
  backgroundImage: null as string | null,
  backgroundImageBlur: 0,
  backgroundVeil: 15,
  update: vi.fn(async () => undefined),
})

vi.mock('@/stores/playerStore', () => ({ usePlayerStore: () => player }))
vi.mock('@/stores/likeStore', () => ({ useLikeStore: () => like }))
vi.mock('@/stores/lyricStore', () => ({ useLyricStore: () => lyric }))
vi.mock('@/stores/settingsStore', () => ({ useSettingsStore: () => settings }))
vi.mock('@/composables/useBpmDetector', () => ({ useBpmDetector: () => ({ detectedBpm }) }))
vi.mock('@/utils/debug', () => ({ errorFileLog: vi.fn(), debugFileLog: vi.fn() }))

import { startOverlayProjection } from '@/services/overlayProjection'

const runtime: {
  __overlay_projection_gen?: number
  __overlay_projection_seq?: number
  __overlay_projection_cleanup?: () => void
} = {}

type Handler = (event: Event<unknown>) => void

function makeTransport() {
  const handlers = new Map<string, Handler>()
  const emitted: Array<{ target: unknown; event: string; payload: unknown }> = []
  return {
    handlers,
    emitted,
    transport: {
      listen: vi.fn(async (event: string, handler: Handler) => {
        handlers.set(event, handler)
        return vi.fn()
      }),
      invoke: vi.fn(async () => undefined),
      emitTo: vi.fn(async (target: unknown, event: string, payload?: unknown) => {
        emitted.push({ target, event, payload })
      }),
      // Tauri 那三个函数的泛型签名 vi.fn 满足不了，越界收在这一处。
      // 收窄到真契约之后，生产改 transport 的形状这里就会红，十一个调用点不用各自绕
    } as unknown as OverlayProjectionTransport,
  }
}

beforeEach(() => {
  setActivePinia(createPinia())
  player.currentTrack = null
  player.currentCover = null
  player.audio.progress = 0
  player.audio.duration = 0
  player.audio.playing = false
  player.audio.buffering = false
  player.audio.volume = 0.8
  player.audio.setVolume = vi.fn()
  player.desiredPlaying = false
  player.networkBuffering = false
  player.networkBufferedRanges = []
  player.playError = false
  player.pausePlayback = vi.fn()
  player.seekVersion = 0
  player.queue = []
  player.resumePlayback = vi.fn(async () => undefined)
  player.playPrev = vi.fn(async () => undefined)
  player.playNext = vi.fn(async () => undefined)
  player.setPlayMode = vi.fn()
  player.seekPreservingPlayback = vi.fn()
  like.likedKeys = new Set<string>()
  like.isLiked = vi.fn(() => false)
  like.like = vi.fn()
  like.unlike = vi.fn()
  lyric.displayLines = []
  lyric.activeLineIndex = -1
  lyric.lyricData = null
  lyric.showTranslation = true
  lyric.showRomanization = true
  lyric.lyricOffset = 0
  detectedBpm.value = null
  settings.desktopLyricFontSize = 32
  settings.desktopLyricLineCount = 2
  settings.desktopLyricSecondary = 'next'
  settings.backgroundMode = 'default'
  settings.backgroundColor = '#b0d1d9'
  settings.backgroundVeil = 15
  settings.update = vi.fn(async () => undefined)
  runtime.__overlay_projection_cleanup?.()
  delete runtime.__overlay_projection_gen
  delete runtime.__overlay_projection_seq
  delete runtime.__overlay_projection_cleanup
})

describe('overlayProjection ready/bootstrap', () => {
  it('启动即补发三窗 bootstrap 兜底（窗口生命周期归 Rust，不在这建窗）', async () => {
    const { transport, emitted } = makeTransport()
    await startOverlayProjection(transport, runtime)

    expect(transport.invoke).not.toHaveBeenCalled()
    expect(emitted.map(item => item.event)).toEqual(['aux:bootstrap', 'aux:bootstrap', 'aux:bootstrap'])
    expect(emitted.map(item => item.target)).toEqual(['desktop-lyric', 'tray-menu', 'mini-player'])
  })

  it('ready 按 role 回对应窗口的完整 bootstrap', async () => {
    const { transport, handlers, emitted } = makeTransport()
    await startOverlayProjection(transport, runtime)

    handlers.get('aux:ready')!({ payload: { role: 'desktopLyric' } } as Event<unknown>)
    expect(emitted.at(-1)).toMatchObject({ target: 'desktop-lyric', event: 'aux:bootstrap' })

    handlers.get('aux:ready')!({ payload: { role: 'trayMenu' } } as Event<unknown>)
    expect(emitted.at(-1)).toMatchObject({ target: 'tray-menu', event: 'aux:bootstrap' })
  })

  it('action 按 seq 丢乱序后串行映射为 settings patch', async () => {
    const { transport, handlers } = makeTransport()
    await startOverlayProjection(transport, runtime)
    const action = handlers.get('aux:action')!
    // 落库走串行 chain（微任务），断言前让链走完
    const flushChain = () => new Promise(resolve => setTimeout(resolve, 0))

    action({ payload: { source: 'desktop-lyric', seq: 5, payload: { role: 'desktopLyric', action: 'setFontSize', fontSize: 36 } } } as Event<unknown>)
    await flushChain()
    expect(settings.update).toHaveBeenCalledWith({ desktopLyricFontSize: 36 })

    // 乱序旧消息（seq 3 < 5）被丢弃
    action({ payload: { source: 'desktop-lyric', seq: 3, payload: { role: 'desktopLyric', action: 'setLocked', locked: true } } } as Event<unknown>)
    await flushChain()
    expect(settings.update).toHaveBeenCalledTimes(1)

    action({ payload: { source: 'desktop-lyric', seq: 6, payload: { role: 'desktopLyric', action: 'setWidth', width: 900.6 } } } as Event<unknown>)
    await flushChain()
    expect(settings.update).toHaveBeenCalledWith({ desktopLyricWidth: 901 })
  })

  it('seq 按 source 分桶，跨窗口计数互不干扰', async () => {
    const { transport, handlers } = makeTransport()
    await startOverlayProjection(transport, runtime)
    const action = handlers.get('aux:action')!

    action({ payload: { source: 'desktop-lyric', seq: 5, payload: { role: 'desktopLyric', action: 'setFontSize', fontSize: 36 } } } as Event<unknown>)
    // 菜单窗自己的计数才起步（seq 1 < 歌词窗的 5），不能被别窗计数吞掉
    action({ payload: { source: 'tray-menu', seq: 1, payload: { role: 'trayMenu', action: 'playNext' } } } as Event<unknown>)
    expect(player.playNext).toHaveBeenCalledTimes(1)
  })

  it('托盘菜单播放动作走 playerStore 统一入口，setPlaying 已在目标态不动', async () => {
    const { transport, handlers } = makeTransport()
    await startOverlayProjection(transport, runtime)
    const action = handlers.get('aux:action')!

    action({ payload: { source: 'tray-menu', seq: 1, payload: { role: 'trayMenu', action: 'setPlaying', playing: true } } } as Event<unknown>)
    expect(player.resumePlayback).toHaveBeenCalledTimes(1)

    // 模拟播放入口已把业务意图置 true；目标 false 必须走幂等暂停入口，不用 toggle 反推
    player.desiredPlaying = true
    action({ payload: { source: 'tray-menu', seq: 2, payload: { role: 'trayMenu', action: 'setPlaying', playing: false } } } as Event<unknown>)
    expect(player.pausePlayback).toHaveBeenCalledTimes(1)
    expect(player.resumePlayback).toHaveBeenCalledTimes(1)

    action({ payload: { source: 'tray-menu', seq: 3, payload: { role: 'trayMenu', action: 'playPrev' } } } as Event<unknown>)
    expect(player.playPrev).toHaveBeenCalledTimes(1)
    // role 是窗口身份，播放来源要的是"从哪个界面按的"，投影层负责翻译。
    // 这条断言的是翻译发生了，而不是把 role 原样丢给 playerStore
    expect(player.playPrev).toHaveBeenCalledWith({ kind: 'user-transport', surface: 'tray-menu' })
  })

  // 两个窗口各走各的分支，翻译表却长得几乎一样，复制粘贴时最容易把迷你那条写成托盘。
  // 只测托盘的话这种错不会被发现，所以两条都得断言到具体的面
  it('迷你播放器的切歌翻译成自己的面，不跟托盘串', async () => {
    const { transport, handlers } = makeTransport()
    await startOverlayProjection(transport, runtime)
    const action = handlers.get('aux:action')!

    action({ payload: { source: 'mini-player', seq: 1, payload: { role: 'miniPlayer', action: 'playNext' } } } as Event<unknown>)
    expect(player.playNext).toHaveBeenCalledWith({ kind: 'user-transport', surface: 'mini-player' })

    action({ payload: { source: 'mini-player', seq: 2, payload: { role: 'miniPlayer', action: 'playPrev' } } } as Event<unknown>)
    expect(player.playPrev).toHaveBeenCalledWith({ kind: 'user-transport', surface: 'mini-player' })
  })

  // 幂等只对"要播"那一侧成立。在线 MV 代按暂停期间意图本来就是 false，这时用户在托盘按下的暂停如果因为"目标态相同"被过滤掉，播放器就不知道他表过态，关掉 MV 又会自动把歌恢复出来
  it('意图已经是暂停时，托盘的显式暂停仍要送到播放器', async () => {
    const { transport, handlers } = makeTransport()
    await startOverlayProjection(transport, runtime)
    const action = handlers.get('aux:action')!

    player.desiredPlaying = false
    action({ payload: { source: 'tray-menu', seq: 1, payload: { role: 'trayMenu', action: 'setPlaying', playing: false } } } as Event<unknown>)

    expect(player.pausePlayback).toHaveBeenCalledTimes(1)
  })

  it('投影轨道能力按主播放器开关裁剪', async () => {
    // 数据里有翻译轨但主播放器关了翻译：能力必须报 false，否则歌词窗"次"循环会进入被关掉的轨道、实际却兜底显示下一句
    lyric.lyricData = { hasTranslation: true, hasRomanization: true }
    lyric.showTranslation = false
    const { transport, emitted } = makeTransport()
    await startOverlayProjection(transport, runtime)

    const bootstrap = emitted[0] as { payload: { payload: { hasTranslation: boolean; hasRomanization: boolean } } }
    expect(bootstrap.payload.payload.hasTranslation).toBe(false)
    expect(bootstrap.payload.payload.hasRomanization).toBe(true)
  })

  it('播放态与歌词设置变化推送托盘投影', async () => {
    const { transport, emitted } = makeTransport()
    await startOverlayProjection(transport, runtime)

    player.desiredPlaying = true
    await nextTick()
    const last = [...emitted].reverse().find(item => item.target === 'tray-menu') as { target: string; event: string; payload: { payload: { playing: boolean; canPlay: boolean } } }
    expect(last.target).toBe('tray-menu')
    expect(last.event).toBe('aux:state')
    expect(last.payload.payload.playing).toBe(true)
    // 无曲目无队列：完全无数据不可播
    expect(last.payload.payload.canPlay).toBe(false)

    player.currentTrack = { id: '1', title: 't', artist: 'a', album: 'b', duration: 1, filePath: '', source: 'local' }
    await nextTick()
    const next = [...emitted].reverse().find(item => item.target === 'tray-menu') as { target: string; payload: { payload: { canPlay: boolean } } }
    expect(next.target).toBe('tray-menu')
    expect(next.payload.payload.canPlay).toBe(true)
  })

  it('悬浮播放器投影带归一后的背景，改背景设置立即补发', async () => {
    const { transport, emitted } = makeTransport()
    await startOverlayProjection(transport, runtime)
    type MiniEmit = { target: string; payload: { payload: { background: { mode: string; color: string; veil: number } } } }
    const lastMini = () => emitted.filter(item => item.target === 'mini-player').at(-1) as MiniEmit

    expect(lastMini().payload.payload.background).toMatchObject({ mode: 'default', veil: 0.15 })

    settings.backgroundMode = 'solid'
    settings.backgroundColor = '#123456'
    await nextTick()
    expect(lastMini().payload.payload.background).toMatchObject({ mode: 'solid', color: '#123456' })

    // 手改设置文件留下的坏值在主窗口侧就归一掉，悬浮播放器收到的永远是能直接画的值
    settings.backgroundMode = 'video'
    await nextTick()
    expect(lastMini().payload.payload.background.mode).toBe('default')
  })

  it('显示设置变化推送新投影', async () => {
    const { transport, emitted } = makeTransport()
    await startOverlayProjection(transport, runtime)

    settings.desktopLyricFontSize = 40
    await nextTick()
    const last = emitted.at(-1) as { event: string; payload: { payload: { display: { fontSize: number } } } }
    expect(last.event).toBe('aux:state')
    expect(last.payload.payload.display.fontSize).toBe(40)
  })

  it('跨过行起点和缓冲状态变化按媒体时钟推送最新投影', async () => {
    player.currentTrack = {
      id: '1',
      title: 'song',
      artist: 'artist',
      album: 'album',
      duration: 180,
      filePath: 'C:\\music\\song.flac',
      source: 'local',
    }
    player.audio.playing = true
    player.audio.progress = 0
    lyric.displayLines = [{ time: 10, text: 'first' }]
    lyric.activeLineIndex = 0
    const { transport, emitted } = makeTransport()
    await startOverlayProjection(transport, runtime)
    expect(emitted.map(item => item.event)).toEqual(['aux:bootstrap', 'aux:bootstrap', 'aux:bootstrap'])

    player.audio.progress = 9.9
    await nextTick()
    expect(emitted).toHaveLength(3)

    player.audio.progress = 10
    await nextTick()
    expect(emitted.at(-1)).toMatchObject({
      event: 'aux:state',
      payload: { payload: { position: 10, buffering: false } },
    })

    player.audio.buffering = true
    await nextTick()
    expect(emitted.at(-1)).toMatchObject({
      payload: { payload: { position: 10, buffering: true } },
    })

    player.audio.progress = 12
    player.audio.buffering = false
    await nextTick()
    expect(emitted.at(-1)).toMatchObject({
      payload: { payload: { position: 12, buffering: false } },
    })
  })

  it('歌词偏移平移行起点判定与投影位置，改偏移本身也补发', async () => {
    player.currentTrack = {
      id: '1',
      title: 'song',
      artist: 'artist',
      album: 'album',
      duration: 180,
      filePath: 'C:\\music\\song.flac',
      source: 'local',
    }
    player.audio.playing = true
    player.audio.progress = 11
    lyric.lyricOffset = 2 // 歌词延后 2 秒：第 10 秒那行要到进度 12 才开始
    lyric.displayLines = [{ time: 10, text: 'first' }]
    lyric.activeLineIndex = 0
    const { transport, emitted } = makeTransport()
    await startOverlayProjection(transport, runtime)
    const count = emitted.length

    player.audio.progress = 11.9
    await nextTick()
    expect(emitted).toHaveLength(count)

    player.audio.progress = 12
    await nextTick()
    expect(emitted.at(-1)).toMatchObject({
      event: 'aux:state',
      payload: { payload: { position: 10 } },
    })

    lyric.lyricOffset = 1
    await nextTick()
    expect(emitted.at(-1)).toMatchObject({
      payload: { payload: { position: 11 } },
    })
  })
})
