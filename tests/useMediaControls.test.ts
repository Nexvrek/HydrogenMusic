import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, reactive } from 'vue'

const bus = vi.hoisted(() => ({
  pushed: [] as unknown[],
  // 每次推送都挂一个手动放行的闸，用来看后面的推送是不是在等它
  releases: [] as Array<() => void>,
  // 事件监听的注册结果由测试手动放行，用来造"listen 还没回来作用域就销毁了"
  listenResolve: null as ((unlisten: () => void) => void) | null,
}))

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn((cmd: string, args: Record<string, unknown> = {}): Promise<unknown> => {
    if (cmd !== 'update_media_controls') return Promise.resolve(undefined)
    bus.pushed.push(args.state)
    return new Promise(resolve => bus.releases.push(() => resolve(undefined)))
  }),
}))

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(() => new Promise<() => void>(resolve => { bus.listenResolve = resolve })),
}))

import {
  handleMediaControlsAction,
  mediaControlsStateOf,
  useMediaControls,
  type MediaControlsInput,
  type MediaControlsPlayer,
} from '@/composables/useMediaControls'
import type { Track } from '@/types/track'

function track(over: Partial<Track> = {}): Track {
  return { id: '1', title: '歌', artist: '歌手', album: '专辑', duration: 200, filePath: 'C:\\m\\1.flac', source: 'local', ...over }
}

function input(over: Partial<MediaControlsInput> = {}): MediaControlsInput {
  return { track: track(), desiredPlaying: true, customCoverPath: null, cover: null, audioDuration: 180, progress: 30, ...over }
}

function player(): MediaControlsPlayer {
  return {
    resumePlayback: vi.fn(async () => {}),
    pausePlayback: vi.fn(),
    playPrev: vi.fn(async () => {}),
    playNext: vi.fn(async () => {}),
    seekPreservingPlayback: vi.fn(),
  }
}

describe('推给系统媒体控件的状态', () => {
  it('没有当前曲：系统控件里不出现', () => {
    expect(mediaControlsStateOf(input({ track: null }))).toEqual({
      status: 'none', title: '', artist: '', album: '', cover: null, duration: null, position: null,
    })
  })

  // 显示面跟播放意图走，不跟引擎在不在响：取流、缓冲期间意图是播放，系统控件也该显示播放
  it('状态跟播放意图走', () => {
    expect(mediaControlsStateOf(input({ desiredPlaying: true })).status).toBe('playing')
    expect(mediaControlsStateOf(input({ desiredPlaying: false })).status).toBe('paused')
  })

  it('时长优先用引擎报的，还没加载时用曲目自带的；进度不超出时长', () => {
    expect(mediaControlsStateOf(input({ audioDuration: 180, progress: 30 }))).toMatchObject({ duration: 180, position: 30 })
    expect(mediaControlsStateOf(input({ audioDuration: 0, progress: 250 }))).toMatchObject({ duration: 200, position: 200 })
    expect(mediaControlsStateOf(input({ audioDuration: 0, track: track({ duration: 0 }) }))).toMatchObject({ duration: null, position: null })
  })

  // 系统那边自己去读封面：自定义曲绘给原始路径（asset 地址它读不了），内嵌封面给 data URL，云端给网络地址
  it('封面按来处分', () => {
    expect(mediaControlsStateOf(input({ customCoverPath: 'C:\\c.png', cover: 'asset://C:\\c.png' })).cover)
      .toEqual({ kind: 'file', path: 'C:\\c.png' })
    expect(mediaControlsStateOf(input({ cover: 'data:image/png;base64,AAAA' })).cover)
      .toEqual({ kind: 'dataUrl', dataUrl: 'data:image/png;base64,AAAA' })
    expect(mediaControlsStateOf(input({ cover: 'https://p1.example/cover.jpg' })).cover)
      .toEqual({ kind: 'url', url: 'https://p1.example/cover.jpg' })
    expect(mediaControlsStateOf(input({ cover: 'asset://somewhere' })).cover).toBeNull()
  })
})

describe('系统媒体控件的命令分发', () => {
  // 在线 MV 打开与否不影响媒体键：歌曲与 MV 允许叠加播放，无门控
  it('全部歌曲命令走 playerStore 的统一入口，认领自己那个面', () => {
    const p = player()
    handleMediaControlsAction(p, { action: 'play' })
    handleMediaControlsAction(p, { action: 'pause' })
    handleMediaControlsAction(p, { action: 'previous' })
    handleMediaControlsAction(p, { action: 'next' })
    handleMediaControlsAction(p, { action: 'seek', position: 42 })
    expect(p.resumePlayback).toHaveBeenCalledWith('media-session') // play 是显式目标状态，不用 toggle 反推
    expect(p.pausePlayback).toHaveBeenCalledTimes(1) // 暂停走幂等入口，带用户否决权，不直调音频层
    // 断言的是"没有顺手复用别人的标识"，编译器管不了这件事
    expect(p.playPrev).toHaveBeenCalledWith({ kind: 'user-transport', surface: 'media-session' })
    expect(p.playNext).toHaveBeenCalledWith({ kind: 'user-transport', surface: 'media-session' })
    expect(p.seekPreservingPlayback).toHaveBeenCalledWith(42) // 拖进度保持原播放意图
  })

  it('暂停只走 pausePlayback，不反过来变成播放', () => {
    const p = player()
    handleMediaControlsAction(p, { action: 'pause' })
    expect(p.pausePlayback).toHaveBeenCalledTimes(1)
    expect(p.resumePlayback).not.toHaveBeenCalled()
  })
})

/** 假播放器：字段可写，测试里改它触发推送 */
interface FakeHost extends MediaControlsPlayer {
  currentTrack: Track | null
  desiredPlaying: boolean
  customCovers: Record<string, string>
  currentCover: string | null
  seekVersion: number
  audio: { duration: number; progress: number }
}

function host(): FakeHost {
  return reactive<FakeHost>({
    ...player(),
    currentTrack: track(),
    desiredPlaying: true,
    customCovers: {},
    currentCover: null,
    seekVersion: 0,
    audio: { duration: 180, progress: 30 },
  })
}

async function flush() {
  await new Promise(resolve => setTimeout(resolve, 0))
}

describe('useMediaControls 的推送与事件监听', () => {
  beforeEach(() => {
    bus.pushed.length = 0
    bus.releases.length = 0
    bus.listenResolve = null
    vi.stubGlobal('window', {})
  })
  afterEach(() => vi.unstubAllGlobals())

  // invoke 底下是并发请求，连着发的两份到 Rust 不保证先后：暂停那份要是被前一份赶超，系统控件就停在"播放中"，而暂停之后不会再推
  it('一次只让一份推送在路上，期间的变化合成一次、按最新状态补推', async () => {
    const h = host()
    const scope = effectScope()
    scope.run(() => useMediaControls(h))
    await flush()
    expect(bus.pushed).toHaveLength(1)
    h.desiredPlaying = false
    await nextTick()
    h.seekVersion += 1
    await nextTick()
    expect(bus.pushed).toHaveLength(1)
    bus.releases[0]()
    await flush()
    expect(bus.pushed).toHaveLength(2)
    expect(bus.pushed[1]).toMatchObject({ status: 'paused' })
    scope.stop()
  })

  it('作用域销毁之后，在路上那份回来时不再补推', async () => {
    const h = host()
    const scope = effectScope()
    scope.run(() => useMediaControls(h))
    await flush()
    h.desiredPlaying = false
    await nextTick()
    scope.stop()
    bus.releases[0]()
    await flush()
    expect(bus.pushed).toHaveLength(1)
  })

  it('listen 还没回来作用域就销毁了：回来时当场注销，不留已经销毁的实例接着收按钮', async () => {
    const scope = effectScope()
    scope.run(() => useMediaControls(host()))
    scope.stop()
    const unlisten = vi.fn()
    bus.listenResolve?.(unlisten)
    await flush()
    expect(unlisten).toHaveBeenCalledTimes(1)
  })
})
