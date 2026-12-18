import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'

// ── 依赖打桩 ──（playerStore 链同 playerStore.test.ts）
vi.mock('@/composables/useAudioPlayer', async () => {
  const { ref } = await import('vue')
  const stub = {
    playing: ref(false),
    progress: ref(0),
    duration: ref(0),
    volume: ref(0.8),
    loading: ref(false),
    buffering: ref(false),
    bufferedRanges: ref([]),
    hasTrack: ref(false),
    play: vi.fn(),
    pause: vi.fn(),
    pauseByUser: vi.fn(),
    resume: vi.fn(),
    seek: vi.fn(),
    setVolume: vi.fn(),
    setFadeEnabled: vi.fn(),
    stop: vi.fn(),
    onEnd: vi.fn(),
    primeDisplay: vi.fn(),
    prepareStandby: vi.fn(async () => true),
    releaseStandbys: vi.fn(),
    dropStandby: vi.fn(),
  }
  return { useAudioPlayer: () => stub }
})
vi.mock('@tauri-apps/api/core', () => ({
  convertFileSrc: (p: string) => `asset://${p}`,
  invoke: vi.fn(async () => ({})),
}))
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({
    outerSize: async () => ({ width: 1280, height: 720 }),
    onResized: async () => () => {},
  }),
}))

import { invoke } from '@tauri-apps/api/core'
import { useSessionStore } from '@/stores/sessionStore'
import { usePlayerStore } from '@/stores/playerStore'
import { useLibraryStore } from '@/stores/libraryStore'
import { usePlaylistStore } from '@/stores/playlistStore'
import type { Track } from '@/types/track'
import { LIBRARY_PLAYLIST_ID, LIKED_PLAYLIST_ID } from '@/types/playlist'

const invokeMock = vi.mocked(invoke)

describe('sessionStore flush', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('flush 取消防抖 timer 并立即保存', async () => {
    const session = useSessionStore()
    // 防抖窗口内 flush：不等 1s，立即落一版
    session.scheduleSave()
    await session.flush()

    const saves = invokeMock.mock.calls.filter(c => c[0] === 'save_session')
    expect(saves.length).toBe(1)

    // 防抖 timer 已被取消，时间推进后不再补一次保存
    await vi.advanceTimersByTimeAsync(2000)
    const savesAfter = invokeMock.mock.calls.filter(c => c[0] === 'save_session')
    expect(savesAfter.length).toBe(1)
  })

  it('并发 flush 串行不交叠', async () => {
    const session = useSessionStore()
    // save 串行链：两次 flush 同时发起，save_session 调用一前一后各一次，无 reject
    await Promise.all([session.flush(), session.flush()])
    const saves = invokeMock.mock.calls.filter(c => c[0] === 'save_session')
    expect(saves.length).toBe(2)
  })

  it('恢复空队列时保留有效来源关联并保持歌曲未加载态', async () => {
    invokeMock.mockImplementation(async command => {
      if (command === 'get_session') {
        return {
          queue: [],
          queueSource: { kind: 'cloud', pluginId: 'demo', list: 'playlist', id: 'p1' },
          currentTrackKey: null,
          currentDetachedFromSource: false,
        }
      }
      return {}
    })
    const session = useSessionStore()

    await session.restore()

    const player = usePlayerStore()
    expect(player.queueSource).toEqual({ kind: 'cloud', pluginId: 'demo', list: 'playlist', id: 'p1' })
    expect(player.currentTrack).toBeNull()
  })

  it('重复曲目按 queueEntryId 恢复到精确条目', async () => {
    const first = { id: '1', source: 'demo', title: 'A', artist: 'B', album: 'C', duration: 180, filePath: '', queueEntryId: 'entry-a' }
    const second = { ...first, queueEntryId: 'entry-b' }
    invokeMock.mockImplementation(async command => {
      if (command === 'get_session') {
        return {
          queue: [first, second],
          queueSource: null,
          currentQueueEntryId: 'entry-b',
          currentTrackKey: 'demo:1',
          progress: 12,
        }
      }
      return {}
    })

    await useSessionStore().restore()

    const player = usePlayerStore()
    expect(player.queue).toHaveLength(2)
    expect(player.currentTrack?.queueEntryId).toBe('entry-b')
    expect(player.currentIndex).toBe(1)
  })

  it('损坏的来源元数据只丢来源跟踪，不影响有效队列恢复', async () => {
    invokeMock.mockImplementation(async command => {
      if (command === 'get_session') {
        return {
          queue: [{ id: '1', source: 'local', title: 'A', artist: 'B', album: 'C', duration: 1, filePath: 'C:\\a.mp3' }],
          queueSource: { kind: 'local-library', filter: 'junk' },
          currentTrackKey: 'local:1',
          currentDetachedFromSource: true,
        }
      }
      return {}
    })
    const session = useSessionStore()

    await session.restore()

    const player = usePlayerStore()
    expect(player.currentTrack?.id).toBe('1')
    expect(player.queueSource).toBeNull()
    expect(player.currentDetachedFromSource).toBe(false)
  })

  it('有效本地来源恢复后保留续播进度，不被首次来源 watch 清零', async () => {
    const saved: Track = { id: '1', source: 'local', title: 'A', artist: 'B', album: 'C', duration: 180, filePath: 'C:\\a.mp3' }
    // 真实启动时序里 library.restore 先于 session 恢复：真源与恢复队列一致时首次对账指纹命中跳过，进度现场保住
    useLibraryStore().tracks = [saved]
    invokeMock.mockImplementation(async command => {
      if (command === 'get_session') {
        return {
          queue: [saved],
          queueSource: { kind: 'local-library', filter: null },
          currentTrackKey: 'local:1',
          currentDetachedFromSource: false,
          progress: 42,
        }
      }
      return {}
    })
    const session = useSessionStore()

    await session.restore()
    await Promise.resolve()

    const player = usePlayerStore()
    expect(player.pendingSeek).toBe(42)
    expect(player.audio.primeDisplay).toHaveBeenLastCalledWith(42, 180)
  })

  // 横条选中态归 session（放歌单文件里会让切 chip 重写整个 playlists.json），收集与恢复都在这层：恢复要校验有效性，悬空 id 回默认本地歌曲
  it('横条选中的歌单进 session 快照，恢复按有效性裁决', async () => {
    const playlist = usePlaylistStore()
    const id = playlist.create('测试')!

    // 收集：flush 的整包快照带当前选中
    const session = useSessionStore()
    await session.flush()
    const saveCall = invokeMock.mock.calls.find(c => c[0] === 'save_session')!
    expect((saveCall[1] as { data: Record<string, unknown> }).data.activePlaylistId).toBe(id)

    // 恢复：session 存的是仍然存在的歌单 → 选中回到它
    playlist.activeId = LIBRARY_PLAYLIST_ID
    invokeMock.mockImplementation(async command =>
      command === 'get_session' ? { activePlaylistId: id } : {})
    await session.restore()
    expect(playlist.activeId).toBe(id)
  })

  it('session 里的选中歌单已不存在时恢复回默认本地歌曲', async () => {
    const playlist = usePlaylistStore()
    playlist.activeId = LIKED_PLAYLIST_ID // 恢复前的脏状态，不能被保留
    invokeMock.mockImplementation(async command =>
      command === 'get_session' ? { activePlaylistId: 'ghost' } : {})
    const session = useSessionStore()

    await session.restore()

    expect(playlist.activeId).toBe(LIBRARY_PLAYLIST_ID)
  })

  it('restore 装上监听后切换选中歌单经防抖写进 session', async () => {
    const playlist = usePlaylistStore()
    invokeMock.mockImplementation(async () => ({}))
    const session = useSessionStore()
    await session.restore()
    invokeMock.mockClear()

    // 删掉 activeId 的 session watcher 的话这里不会有任何保存，切 chip 的选中态就跨重启丢失（它已不在歌单文件里，session 是唯一的持久化路由）
    playlist.activeId = LIKED_PLAYLIST_ID
    await vi.advanceTimersByTimeAsync(1100)

    const saveCall = invokeMock.mock.calls.filter(c => c[0] === 'save_session').pop()!
    expect(saveCall).toBeDefined()
    expect((saveCall[1] as { data: Record<string, unknown> }).data.activePlaylistId).toBe(LIKED_PLAYLIST_ID)
  })
})
