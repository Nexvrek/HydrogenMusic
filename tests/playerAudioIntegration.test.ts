import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import { setActivePinia, createPinia } from 'pinia'
import type { Track } from '@/types/track'

// 这一层刻意不打桩 useAudioPlayer：playerStore 与音频层之间的接线只有真对真才验得出来。
// 单测里 audio 被整体 mock，像"用户暂停的否决权被换掉入口后没人再设位"这种断线是全绿的（把 audio.togglePlay() 换成 audio.resume() 却漏接暂停设位，就会静默丢掉这条保护）。
// 只把原生引擎那一侧换成假的：invoke 记下发出去的命令，listen 拿到外壳的事件路由，用例按 playbackId 手工投递引擎事件，
// 这样才能复现"引擎已经放完、结束事件还在路上"那个窗口
type Call = { cmd: string; args: Record<string, unknown> }

const bus = vi.hoisted(() => ({
  calls: [] as Array<{ cmd: string; args: Record<string, unknown> }>,
  route: null as ((event: { payload: unknown }) => void) | null,
  prepareGate: null as Promise<void> | null,
}))

vi.mock('@tauri-apps/api/core', () => ({
  convertFileSrc: (p: string) => `asset://${p}`,
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => {
    bus.calls.push({ cmd, args })
    if (cmd === 'audio_prepare') {
      if (bus.prepareGate) await bus.prepareGate
      return true
    }
    return {}
  }),
}))
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (_name: string, handler: (event: { payload: unknown }) => void) => {
    bus.route = handler
    return () => {}
  }),
}))
// 云端只给预载接线那组用：source 为 demo 的曲目有一个按 id 给地址的插件，其余一律查不到插件
const cloudStub = vi.hoisted(() => {
  const calls: string[] = []
  const extraUrls = new Map<string, string[]>()
  const extraExpiresAt = new Map<string, number>()
  return {
    calls,
    extraUrls,
    extraExpiresAt,
    resolve(id: string) {
      calls.push(id)
      const expiresAt = extraExpiresAt.get(id)
      return {
        url: extraUrls.get(id)?.shift() ?? `https://cdn/${id}`,
        br: 320000,
        type: 'mp3',
        size: null,
        level: 'standard',
        ...(expiresAt === undefined ? {} : { expiresAt }),
      }
    },
  }
})
vi.mock('@/services/cloudProviders', () => ({
  getProvider: (source: string | null) => source === 'demo'
    ? { platformId: 'demo', loggedIn: true, checkLoginStatus: async () => {}, getStreamUrl: async (id: string) => cloudStub.resolve(id) }
    : null,
  selectedQuality: () => 'standard',
}))
vi.mock('@/services/appData', () => ({
  loadAppData: vi.fn(async () => ({ status: 'missing' })),
  saveAppData: vi.fn(async () => true),
}))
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

import { useAudioPlayer, type AudioEngineEvent } from '@/composables/useAudioPlayer'
import { usePlayerStore } from '@/stores/playerStore'
import { useSettingsStore } from '@/stores/settingsStore'

const audio = useAudioPlayer()

function t(id: string): Track {
  return {
    id,
    title: `song-${id}`,
    artist: 'artist',
    album: 'album',
    duration: 180,
    filePath: `C:\\music\\${id}.flac`,
    source: 'local',
  }
}

function cloudTrack(id: string): Track {
  return { ...t(id), filePath: '', source: 'demo' }
}

/** 让排着的命令发完、void 出去的 playNext 跑完 */
const flush = () => new Promise(resolve => setTimeout(resolve, 0))

function emit(event: AudioEngineEvent) {
  if (!bus.route) throw new Error('外壳还没注册事件监听')
  bus.route({ payload: event })
}

function sent(cmd: string): Call[] {
  return bus.calls.filter(call => call.cmd === cmd)
}

/** 最近一次 audio_play 的 playbackId */
function currentId(): number {
  const id = sent('audio_play').at(-1)?.args.playbackId
  if (typeof id !== 'number') throw new Error('还没发过 audio_play')
  return id
}

/** 当前这次播放格式探出来、真正出声 */
function sound(duration = 180) {
  const id = currentId()
  emit({ kind: 'loaded', playbackId: id, duration, seekable: true })
  emit({ kind: 'started', playbackId: id, position: 0 })
  return id
}

// 上一条用例的 playerStore 不会随换 Pinia 消失，它的 watcher 盯着外壳这个模块级单例，不停掉的话会按自己的队列去预载、预排，把命令记录搅脏
afterEach(() => {
  usePlayerStore().$dispose()
})

async function reset() {
  setActivePinia(createPinia())
  audio.stop()
  audio.releaseStandbys(new Map())
  await flush()
  bus.calls.length = 0
  bus.prepareGate = null
  cloudStub.calls.length = 0
  cloudStub.extraUrls.clear()
  cloudStub.extraExpiresAt.clear()
}

describe('playerStore ↔ 音频层接线（真对真）', () => {
  beforeEach(reset)

  /**
   * 引擎放完到结束事件送到前端之间有一段路。这个窗口里界面还显示播放，用户按暂停完全合理，表态必须压过在途的自动切歌，否则按了暂停歌还是被换走了
   */
  it('结束事件在途时用户按暂停键，迟到的 ended 不再自动切歌', async () => {
    const player = usePlayerStore()
    await player.setQueue([t('a'), t('b')], 0)
    await flush()
    const id = sound()
    expect(audio.playing.value).toBe(true)

    await player.togglePlay('main-player') // 用户看着播放态按了暂停，引擎其实已经放完
    emit({ kind: 'ended', playbackId: id })
    await flush()

    expect(player.currentTrack?.id).toBe('a')
    expect(player.desiredPlaying).toBe(false)
    expect(sent('audio_pause').at(-1)?.args).toEqual({ playbackId: id, user: true })
  })

  it('结束事件在途时系统媒体键暂停，迟到的 ended 同样不切歌', async () => {
    const player = usePlayerStore()
    await player.setQueue([t('a'), t('b')], 0)
    await flush()
    const id = sound()

    player.pausePlayback() // 系统媒体控件 / 小组件 / 托盘走的入口
    emit({ kind: 'ended', playbackId: id })
    await flush()

    expect(player.currentTrack?.id).toBe('a')
  })

  /**
   * 反证：否决权只属于用户按键。在线 MV 的代按暂停走 audio.pause() 原语，同一窗口里不得吞掉自动切歌，否则关掉 MV 会发现歌停在一首早就播完的曲子上
   */
  it('同一窗口里 MV 的代按暂停不获否决权，ended 照常前进', async () => {
    const player = usePlayerStore()
    await player.setQueue([t('a'), t('b')], 0)
    await flush()
    const id = sound()

    player.pauseForOnlineMv() // 程序代按，不是用户按键
    emit({ kind: 'ended', playbackId: id })
    await flush()

    expect(player.currentTrack?.id).toBe('b')
  })

  it('没有暂停表态时自然结束照常切下一首', async () => {
    const player = usePlayerStore()
    await player.setQueue([t('a'), t('b')], 0)
    await flush()
    const id = sound()

    emit({ kind: 'ended', playbackId: id })
    await flush()

    expect(player.currentTrack?.id).toBe('b')
  })

  // 预载落地后待续播位置清掉了；之后静默失效，位置要从失败信息里拿回来，按播放才不会从头放
  it('会话恢复的预载落地后失效，按播放从原位置重新加载', async () => {
    const player = usePlayerStore()
    player.restoreQueue([t('a')], 0, 42)
    await flush()
    const id = currentId()
    emit({ kind: 'loaded', playbackId: id, duration: 180, seekable: true })
    expect(player.pendingSeek).toBeNull()

    emit({ kind: 'error', playbackId: id, code: 'source', message: '读不了' })
    expect(player.pendingSeek).toBe(42)
    expect(audio.progress.value).toBe(42)

    await player.togglePlay('main-player')
    await flush()
    expect(sent('audio_play').at(-1)?.args).toMatchObject({ source: { kind: 'file', path: 'C:\\music\\a.flac' }, startAt: 42, autoStart: true })
  })
})

// 淡入淡出的接线：淡入淡出在引擎里按采样做，这里证明 playerStore 把开关、切歌的淡出退场、用户暂停的淡出、自然衔接的不淡入真的接上了
describe('淡入淡出接线（真对真）', () => {
  beforeEach(reset)

  it('设置开关同步进引擎', async () => {
    usePlayerStore()
    const settings = useSettingsStore()
    settings.playbackFade = false
    await nextTick()
    await flush()
    expect(sent('audio_set_fade').at(-1)?.args).toEqual({ enabled: false })
    settings.playbackFade = true
    await nextTick()
    await flush()
    expect(sent('audio_set_fade').at(-1)?.args).toEqual({ enabled: true })
  })

  it('用户按下一首：先发淡出退场的 stop，再起新歌并淡入', async () => {
    const player = usePlayerStore()
    await player.setQueue([t('a'), t('b')], 0)
    await flush()
    sound()
    bus.calls.length = 0

    await player.playNext({ kind: 'user-transport', surface: 'main-player' })
    await flush()
    expect(player.currentTrack?.id).toBe('b')
    const order = bus.calls.filter(call => call.cmd === 'audio_stop' || call.cmd === 'audio_play')
    expect(order.map(call => call.cmd)).toEqual(['audio_stop', 'audio_play'])
    expect(order[0].args).toEqual({ fade: true })
    expect(order[1].args).toMatchObject({ source: { kind: 'file', path: 'C:\\music\\b.flac' } })
  })

  it('用户按暂停键：意图当场翻转，暂停命令标明是用户按的（引擎据此淡出）', async () => {
    const player = usePlayerStore()
    await player.setQueue([t('a')], 0)
    await flush()
    const id = sound()

    await player.togglePlay('main-player')
    expect(player.desiredPlaying).toBe(false)
    expect(audio.playing.value).toBe(false)
    await flush()
    expect(sent('audio_pause').at(-1)?.args).toEqual({ playbackId: id, user: true })
  })
})

// 播放预载的接线：开关打开后 playerStore 要在当前曲就绪时让引擎预载邻居，切过去时用同一个来源起播（引擎按路径或地址接管，接管本身在 Rust 测试里测）。
// 预载带怎么取、调度怎么排各有单测，这里证明的是"切歌时交给引擎的来源与预载的那份是同一个，而且中间没被放掉"
describe('播放预载接线（真对真）', () => {
  beforeEach(async () => {
    await reset()
    const settings = useSettingsStore()
    // 淡入淡出关着才是这次要消掉间隔的场景：旧歌当场断，新歌要当场接上
    settings.playbackFade = false
    settings.playbackPreload = true
    await nextTick()
  })

  it('当前曲就绪后预载下一首，切过去用的是同一个来源', async () => {
    const player = usePlayerStore()
    await player.setQueue([t('a'), t('b'), t('c')], 0)
    await flush()
    sound()
    await nextTick()
    await flush()

    const fileB = { kind: 'file', path: 'C:\\music\\b.flac' }
    expect(sent('audio_prepare').map(call => call.args.source)).toContainEqual(fileB)

    await player.playNext({ kind: 'user-transport', surface: 'main-player' })
    await flush()
    expect(sent('audio_play').at(-1)?.args.source).toEqual(fileB)
  })

  // 云端切歌时日志会变成 preloaded=true 却 standby=none：认领地址那一步多了个 await，让出去的空隙里 watcher 先同步了新的预载带，把刚认领、还没接管的预载当成离带放掉了，切过去又从头加载。
  // 本地那条路没有 await，所以只用本地歌测不出来
  it('云端：认领预载的地址后，起播之前那份预载没被放掉', async () => {
    const player = usePlayerStore()
    await player.setQueue([cloudTrack('a'), cloudTrack('b')], 0)
    await flush()
    sound()
    await nextTick()
    await flush()
    expect(sent('audio_prepare').map(call => call.args.source)).toContainEqual({ kind: 'url', url: 'https://cdn/b' })
    bus.calls.length = 0

    await player.playNext({ kind: 'user-transport', surface: 'main-player' })
    await flush()
    const playAt = bus.calls.findIndex(call => call.cmd === 'audio_play')
    expect(bus.calls[playAt].args.source).toEqual({ kind: 'url', url: 'https://cdn/b' })
    const releasedBefore = bus.calls.slice(0, playAt).some(call =>
      (call.cmd === 'audio_release_prepared' && !(call.args.keep as { key: string }[]).some(kept => kept.key === 'https://cdn/b'))
      || (call.cmd === 'audio_drop_prepared' && call.args.key === 'https://cdn/b'))
    expect(releasedBefore).toBe(false)
  })

  it('云端：带 expiresAt 且仍在安全余量之外的预载照常认领，起播前不被放掉', async () => {
    cloudStub.extraExpiresAt.set('b', Date.now() + 60_000)
    const player = usePlayerStore()
    await player.setQueue([cloudTrack('a'), cloudTrack('b')], 0)
    await flush()
    sound()
    await nextTick()
    await flush()
    expect(sent('audio_prepare').map(call => call.args.source)).toContainEqual({ kind: 'url', url: 'https://cdn/b' })
    bus.calls.length = 0

    await player.playNext({ kind: 'user-transport', surface: 'main-player' })
    await flush()
    const playAt = bus.calls.findIndex(call => call.cmd === 'audio_play')
    expect(bus.calls[playAt].args.source).toEqual({ kind: 'url', url: 'https://cdn/b' })
    expect(bus.calls.slice(0, playAt).some(call =>
      (call.cmd === 'audio_release_prepared' && !(call.args.keep as { key: string }[]).some(kept => kept.key === 'https://cdn/b'))
      || (call.cmd === 'audio_drop_prepared' && call.args.key === 'https://cdn/b'))).toBe(false)
    expect(cloudStub.calls.filter(id => id === 'b')).toHaveLength(1)
  })

  it('云端：预载地址已进过期安全余量时不认领，切歌退回正常取流', async () => {
    cloudStub.extraExpiresAt.set('b', Date.now() + 5_000)
    cloudStub.extraUrls.set('b', ['https://cdn/b-old', 'https://cdn/b-fresh'])
    const player = usePlayerStore()
    await player.setQueue([cloudTrack('a'), cloudTrack('b')], 0)
    await flush()
    sound()
    await nextTick()
    await flush()
    expect(sent('audio_prepare').map(call => call.args.source)).not.toContainEqual({ kind: 'url', url: 'https://cdn/b-old' })
    expect(cloudStub.calls.filter(id => id === 'b')).toHaveLength(1)
    bus.calls.length = 0

    await player.playNext({ kind: 'user-transport', surface: 'main-player' })
    await flush()
    expect(cloudStub.calls.filter(id => id === 'b')).toHaveLength(2)
    expect(sent('audio_play').at(-1)?.args.source).toEqual({ kind: 'url', url: 'https://cdn/b-fresh' })
  })

  it('预载就绪延后到多个微任务：预排只在备好后发一次，不重复排同一首', async () => {
    const player = usePlayerStore()
    let releasePrepare: () => void = () => {}
    bus.prepareGate = new Promise<void>(resolve => { releasePrepare = resolve })
    await player.setQueue([t('a'), t('b'), t('c')], 0)
    await flush()
    sound()
    for (let i = 0; i < 4; i += 1) {
      await nextTick()
      await flush()
    }
    expect(sent('audio_prepare').map(call => call.args.source)).toContainEqual({ kind: 'file', path: 'C:\\music\\b.flac' })
    const armedForB = () => sent('audio_arm_next').filter(call => {
      const next = call.args.next as { source?: { kind?: string; path?: string } } | null
      return next?.source?.kind === 'file' && next.source.path === 'C:\\music\\b.flac'
    })
    expect(armedForB()).toHaveLength(0)

    releasePrepare()
    for (let i = 0; i < 6; i += 1) {
      await nextTick()
      await flush()
    }
    expect(armedForB()).toHaveLength(1)
    for (let i = 0; i < 6; i += 1) {
      await nextTick()
      await flush()
    }
    expect(armedForB()).toHaveLength(1)
  })

  // 无缝衔接的全链：预载备好下一首 → 预排进引擎 → 引擎越过拼接点报 advanced → 当前曲跟过去，全程不再发 audio_play
  it('预排的下一首被引擎越过：当前曲跟过去，不再发起播放', async () => {
    const player = usePlayerStore()
    await player.setQueue([t('a'), t('b'), t('c')], 0)
    await flush()
    const first = sound()
    for (let i = 0; i < 4; i += 1) {
      await nextTick()
      await flush()
    }
    const arm = sent('audio_arm_next').at(-1)?.args.next
    expect(arm).toMatchObject({ source: { kind: 'file', path: 'C:\\music\\b.flac' } })
    if (typeof arm !== 'object' || arm === null || !('playbackId' in arm) || typeof arm.playbackId !== 'number') {
      throw new Error('预排没带 playbackId')
    }
    const plays = sent('audio_play').length

    emit({ kind: 'advanced', from: first, to: arm.playbackId, duration: 200, seekable: true })
    expect(player.currentTrack?.id).toBe('b')
    expect(audio.playing.value).toBe(true)
    expect(audio.duration.value).toBe(200)
    await flush()
    expect(sent('audio_play')).toHaveLength(plays)
  })

  // 当前曲还在加载就去拉邻居，等于拿它的起播速度换邻居的
  it('当前曲还没就绪时不预载', async () => {
    const player = usePlayerStore()
    await player.setQueue([t('a'), t('b')], 0)
    await flush()
    expect(sent('audio_prepare')).toEqual([])
  })

  it('关掉预载，引擎里的预载当场放掉', async () => {
    const player = usePlayerStore()
    await player.setQueue([t('a'), t('b')], 0)
    await flush()
    sound()
    await nextTick()
    await flush()
    expect(sent('audio_prepare').map(call => call.args.source)).toContainEqual({ kind: 'file', path: 'C:\\music\\b.flac' })

    useSettingsStore().playbackPreload = false
    await nextTick()
    await flush()
    expect(sent('audio_release_prepared').at(-1)?.args).toEqual({ keep: [] })
  })

  // 不可定位来源：外壳把 loaded.seekable=false 传给 store；用户入口被门控拦下，引擎直发 seek 被拒后进度恢复
  it('loaded.seekable=false 后 store 门控不发 audio_seek，引擎拒绝回调把进度恢复到引擎位置', async () => {
    const player = usePlayerStore()
    await player.setQueue([t('a')], 0)
    await flush()
    const id = currentId()
    emit({ kind: 'loaded', playbackId: id, duration: 180, seekable: false })
    emit({ kind: 'started', playbackId: id, position: 0 })
    expect(player.seekable).toBe(false)
    const seeks = sent('audio_seek').length
    player.seekPreservingPlayback(40)
    player.previewSeek(45)
    await flush()
    expect(sent('audio_seek')).toHaveLength(seeks)
    expect(audio.progress.value).toBe(0)
    expect(player.seekPreviewTime).toBeNull()
    // 绕过 store 直发引擎（内部路径）拿到一次 SeekRejected，进度以引擎报告的为准
    audio.seek(40, false)
    await flush()
    expect(sent('audio_seek')).toHaveLength(seeks + 1)
    emit({ kind: 'seekRejected', playbackId: id, position: 1.5, reason: 'unseekable' })
    expect(audio.progress.value).toBe(1.5)
    player.seekPreservingPlayback(50)
    await flush()
    expect(sent('audio_seek')).toHaveLength(seeks + 1)
  })

  // 签名地址过期全链：引擎报 error(url-expired) → store 重新取流 → 新 audio_play 带原位置
  it('url-expired 后自动重新取流并用新地址从原位置起播', async () => {
    const player = usePlayerStore()
    await player.setQueue([cloudTrack('a')], 0)
    await flush()
    const firstId = currentId()
    expect(sent('audio_play').at(-1)?.args.source).toEqual({ kind: 'url', url: 'https://cdn/a' })
    cloudStub.extraUrls.set('a', ['https://cdn/a-fresh'])
    emit({ kind: 'loaded', playbackId: firstId, duration: 180, seekable: true })
    emit({ kind: 'started', playbackId: firstId, position: 0 })
    emit({ kind: 'position', playbackId: firstId, position: 12, playing: true, monoMs: 100 })
    emit({ kind: 'error', playbackId: firstId, code: 'url-expired', message: 'HTTP 403' })
    await vi.waitFor(() => expect(sent('audio_play')).toHaveLength(2))
    expect(sent('audio_play').at(-1)?.args).toMatchObject({
      source: { kind: 'url', url: 'https://cdn/a-fresh' },
      startAt: 12,
    })
    expect(player.currentTrack?.id).toBe('a')
    expect(cloudStub.calls).toEqual(['a', 'a'])
  })
})
