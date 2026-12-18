import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { Ref } from 'vue'
import { setActivePinia, createPinia } from 'pinia'
import type { Track } from '@/types/track'
import type { StreamInfo } from '@/types/cloudProvider'
import type { AudioSource } from '@/types/audioSource'
import type { ArmedNext, PlayOptions } from '@/composables/useAudioPlayer'

// ── 依赖打桩 ──（骨架同 playerStore.test.ts）
vi.mock('@/composables/useAudioPlayer', async () => {
  const { ref } = await import('vue')
  const hasTrack = ref(false)
  const playing = ref(false)
  const loading = ref(false)
  // 与生产一致：pauseByUser 内部调 pause，断言 pause 次数的用例不因入口拆分失真
  const pause = vi.fn()
  const stub = {
    playing,
    progress: ref(0),
    duration: ref(0),
    volume: ref(0.8),
    loading,
    buffering: ref(false),
    bufferedRanges: ref([]),
    seekable: ref<boolean | null>(null),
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
  }
  return { useAudioPlayer: () => stub }
})
vi.mock('@tauri-apps/api/core', () => ({
  convertFileSrc: (p: string) => `asset://${p}`,
  invoke: vi.fn(async () => ({})),
}))
// 云端播放：本体不含平台实现，provider 由已启用插件提供。
// 每首歌的 URL 解析可控 resolve：键为歌曲 id，用来精确制造快速切歌的在途竞态
const cloud = vi.hoisted(() => {
  const urlDeferreds = new Map<string, { resolve: (v: unknown) => void }>()
  const getStreamUrl = vi.fn(
    (id: string) => new Promise(resolve => { urlDeferreds.set(id, { resolve }) }),
  )
  return { urlDeferreds, getStreamUrl }
})
vi.mock('@/services/cloudProviders', () => ({
  getProvider: (source: string | null) =>
    !source || source === 'local' ? null : { getStreamUrl: cloud.getStreamUrl },
  selectedQuality: () => 'standard',
}))

import { useAudioPlayer } from '@/composables/useAudioPlayer'
import { usePlayerStore } from '@/stores/playerStore'
import { useOnlineMvStore } from '@/stores/onlineMvStore'
import type { NextOrigin } from '@/types/playOrigin'

/** 用户按传输键。这些用例只关心"是不是用户动作"，具体哪个面不影响任何判据 */
const USER_NEXT: NextOrigin = { kind: 'user-transport', surface: 'main-player' }

const { urlDeferreds, getStreamUrl: streamUrlMock } = cloud
/**
 * 桩和真接口只有一处刻意的不一样：当前曲是否在场那个位生产是 computed，桩换成可写 ref，用例要能直接摆布。
 * 其余成员仍挂在真签名上
 */
type AudioStub = Omit<ReturnType<typeof useAudioPlayer>, 'hasTrack'> & {
  hasTrack: Ref<boolean>
}
const audio = useAudioPlayer() as unknown as AudioStub

/** 最近一次 audio.play 的来源与选项 */
function lastPlay(): [AudioSource, PlayOptions] {
  const call = vi.mocked(audio.play).mock.calls.at(-1)
  if (!call) throw new Error('audio.play 没被调用过')
  return call
}

/** 没出过声的失败 */
const SILENT_FAILURE = { sounded: false, position: 0, code: 'source' }

/** 第 n 首的播放地址交给引擎时的样子 */
function sourceOf(id: string): AudioSource {
  return { kind: 'url', url: `http://mock/song-${id}` }
}

function ct(id: string): Track {
  return {
    id,
    title: `cloud-${id}`,
    artist: 'artist',
    album: 'album',
    duration: 180,
    filePath: '',
    source: 'demo',
  }
}

function ok(id: string): StreamInfo {
  // level 是服务端实际给出的档位，与请求档位可能不同（权限不够会静默降级）
  return { url: `http://mock/song-${id}`, br: Number(id) * 1000, size: 1, type: 'mp3', level: 'exhigh' }
}

/** 解析不出可播地址：provider 内部已捕获异常，对外统一是 null */
function fail(_id: string): null {
  return null
}

async function flush() {
  for (let i = 0; i < 30; i++) await Promise.resolve()
}

/** 失败前进让到了宏任务（不冻界面），跨过一次失败递进要多等一个 timer */
async function flushChain() {
  await flush()
  await new Promise(resolve => setTimeout(resolve, 0))
  await flush()
}

beforeEach(() => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
  urlDeferreds.clear()
  audio.hasTrack.value = false
  audio.playing.value = false
  audio.loading.value = false
})

describe('播放代次守卫', () => {
  it('快速切歌：A 的 URL 后返回不覆盖 B', async () => {
    const player = usePlayerStore()
    void player.setQueue([ct('1'), ct('2')], 0) // 播 A（URL 挂起）
    await flush()
    void player.playNext(USER_NEXT) // 立即切 B（URL 挂起）
    await flush()

    // B 先返回 → 播 B
    urlDeferreds.get('2')!.resolve(ok('2'))
    await flush()
    expect(audio.play).toHaveBeenCalledTimes(1)
    // autoStart：意图为播放时才起播（"先播再 pause" 会漏声）
    expect(audio.play).toHaveBeenCalledWith(sourceOf('2'), expect.objectContaining({ startAt: undefined, autoStart: true }))

    // A 后返回 → 旧代次，静默丢弃：不 play、不改码率
    urlDeferreds.get('1')!.resolve(ok('1'))
    await flush()
    expect(audio.play).toHaveBeenCalledTimes(1)
    expect(player.cloudBitrate).toBe(2000)
  })

  it('旧请求失败不越权跳歌：A 失败晚返回，B 不被 playNext 跳掉', async () => {
    const player = usePlayerStore()
    void player.setQueue([ct('1'), ct('2')], 0)
    await flush()
    void player.playNext(USER_NEXT) // 切 B
    await flush()

    urlDeferreds.get('2')!.resolve(ok('2')) // B 正常播放
    await flush()
    urlDeferreds.get('1')!.resolve(fail('1')) // A 的旧请求失败返回
    await flush()

    // 旧失败不触发 playNext：还停在 B（index 1），无第三次 URL 请求
    expect(player.currentIndex).toBe(1)
    expect(streamUrlMock).toHaveBeenCalledTimes(2)
    expect(audio.play).toHaveBeenCalledTimes(1)
  })
})

describe('失败熔断', () => {
  it('loop 模式整队列失败：尝试次数=队列长度后停止，不无限递归', async () => {
    const player = usePlayerStore()
    player.playMode = 'loop'
    void player.setQueue([ct('1'), ct('2'), ct('3')], 0)
    // 依次让每个请求失败（失败链自动前进）
    for (const id of ['1', '2', '3']) {
      await flushChain()
      urlDeferreds.get(id)?.resolve(fail(id))
    }
    await flushChain()

    expect(player.playError).toBe(true)
    // 整队列各试一次即熔断（不熔断就会 1→2→3→1→… 无限循环）
    expect(streamUrlMock).toHaveBeenCalledTimes(3)
    expect(audio.play).not.toHaveBeenCalled()
  })

  it('single 模式失败只试一次，不对同一首反复重试', async () => {
    const player = usePlayerStore()
    player.playMode = 'single'
    void player.setQueue([ct('1')], 0)
    await flush()
    urlDeferreds.get('1')!.resolve(fail('1'))
    await flush()

    expect(player.playError).toBe(true)
    expect(streamUrlMock).toHaveBeenCalledTimes(1)
  })

  it('用户主动重试（togglePlay）重置熔断，队列重新获得一轮机会', async () => {
    const player = usePlayerStore()
    player.playMode = 'loop'
    void player.setQueue([ct('1'), ct('2')], 0)
    for (const id of ['1', '2']) {
      await flushChain()
      urlDeferreds.get(id)?.resolve(fail(id))
    }
    await flushChain()
    expect(player.playError).toBe(true)
    expect(streamUrlMock).toHaveBeenCalledTimes(2)

    // 手动播放：熔断计数清零，当前曲（熔断时停在第二首）重新请求并成功
    void player.togglePlay('main-player')
    await flush()
    urlDeferreds.get('2')!.resolve(ok('2'))
    await flush()
    expect(streamUrlMock).toHaveBeenCalledTimes(3)
    expect(audio.play).toHaveBeenCalledWith(sourceOf('2'), expect.objectContaining({ startAt: undefined, autoStart: true }))
    lastPlay()[1].onStarted?.()
    expect(player.playError).toBe(false)
  })

  it('媒体加载失败进入失败链，而不是把拿到 URL 当作播放成功', async () => {
    const player = usePlayerStore()
    player.playMode = 'loop'
    void player.setQueue([ct('1'), ct('2')], 0)
    await flush()
    urlDeferreds.get('1')!.resolve(ok('1'))
    await flush()

    lastPlay()[1].onLoadError?.(SILENT_FAILURE)
    await flushChain()

    expect(player.currentTrack?.id).toBe('2')
    expect(urlDeferreds.has('2')).toBe(true)
  })

  it('删除唯一当前曲会作废在途 URL，旧响应不能触发幽灵播放', async () => {
    const player = usePlayerStore()
    void player.setQueue([ct('1')], 0)
    await flush()

    player.removeFromQueue(0)
    urlDeferreds.get('1')!.resolve(ok('1'))
    await flush()

    expect(player.currentTrack).toBeNull()
    expect(audio.play).not.toHaveBeenCalled()
    expect(audio.stop).toHaveBeenCalled()
  })

  // single 自动重播不能把"这次是重播"记在模块级变量上，它活得比那次调用久。
  // 重播的解析还在途时删掉当前曲，续播推了播放代次，旧解析回来在代次门就 return 了，而清除那个标记的地方在门后面。于是下一首失败时读到的是上一次重播留下的标记，single 判成"重播失败"直接熔断，正确行为是按方向递进跳过。
  // 同一条链在删本地文件、释放句柄、清空队列、上一首回落上都成立。
  // "这次播放是谁发起的"随调用传递，标记跟着栈帧走，才能从结构上避开这一整族问题。
  // 用例守住这条约束，防止引入同类错误
  it('重播解析期间删歌，下一首失败不该被当成重播失败熔断', async () => {
    const player = usePlayerStore()
    player.playMode = 'single'
    void player.setQueue([ct('1'), ct('2'), ct('3')], 0)
    await flush()
    urlDeferreds.get('1')!.resolve(ok('1'))
    await flush()
    // 起播成功：熔断计数清零，此刻还没有任何重播标记
    lastPlay()[1].onStarted?.()

    // 自然播完触发 single 自动重播，第二次解析挂在途中，这次调用带着重播身份
    const onEnd = vi.mocked(audio.onEnd).mock.calls.at(-1)?.[0] as () => void
    onEnd()
    await flush()
    expect(urlDeferreds.has('1')).toBe(true)

    // 重播还没落地，用户把当前曲删了：续播下一首，播放代次推进
    player.removeFromQueue(0)
    await flush()
    expect(player.currentTrack?.id).toBe('2')

    // 旧代次的重播解析回来，在代次门被丢弃，若用模块级标记就会把它留下来
    urlDeferreds.get('1')!.resolve(ok('1'))
    await flush()

    // 续播的这首也放不出来。这是一次普通的失败递进，队列还有第三首可试
    urlDeferreds.get('2')!.resolve(fail('2'))
    await flushChain()

    // 先断行为再断状态位：失败信息里"当前曲还停在 2"比"playError 是 true"更直指症状。
    // 队列删剩两首、计数只到 1，总熔断那一项不成立，所以熔断只可能来自陈旧的重播标记
    expect(player.currentTrack?.id).toBe('3')
    expect(player.playError).toBe(false)
  })

  /**
   * 用户在重播解析途中按了一次不产生新播放请求的导航键（队首按上一首、非循环模式，只记位置就返回），随后那次重播的解析失败。
   *
   * 导航函数的用户分支不能顺手把"正在重播"的标记抹掉，否则这次失败会被当成普通递进、single 模式下擅自换到下一首，这与"single 不擅自换歌"是冲突的，而且用户按的明明是上一首。按键不能撤销在途请求的身份：它确实还是那次自动重播，重播失败就停下报错。
   */
  it('重播解析途中按了不发起新播放的导航键，那次重播失败仍按重播处理', async () => {
    const player = usePlayerStore()
    player.playMode = 'single'
    void player.setQueue([ct('1'), ct('2')], 0)
    await flush()
    urlDeferreds.get('1')!.resolve(ok('1'))
    await flush()
    lastPlay()[1].onStarted?.()

    const onEnd = vi.mocked(audio.onEnd).mock.calls.at(-1)?.[0] as () => void
    onEnd() // 自然播完，single 原地重播，解析挂起
    await flush()

    // 队首 + 非循环：这一步只记位置，不发起播放也不推代次
    await player.playPrev({ kind: 'user-transport', surface: 'main-player' })
    await flush()

    urlDeferreds.get('1')!.resolve(fail('1'))
    await flush()

    expect(player.currentTrack?.id).toBe('1') // 没有擅自换歌
    expect(player.playError).toBe(true)
  })
})

describe('在线 MV 打开时的默认暂停与叠加播放', () => {
  const mvSummary = { id: 'mv1', name: 'MV', coverSmall: null, byline: null }
  const mvPlayback = {
    title: 'MV',
    poster: null,
    sources: [{ url: 'https://example.com/mv.mp4', quality: 1080 }],
  }

  it('URL 解析期间打开 MV：加载不取消，落地不起播，关 MV 代按回播放', async () => {
    const player = usePlayerStore()
    const onlineMv = useOnlineMvStore()
    void player.setQueue([ct('1')], 0)
    await flush() // URL 解析挂起（意图仍是播放）

    await onlineMv.play('demo', mvSummary, async () => mvPlayback)
    expect(player.desiredPlaying).toBe(false) // 打开 MV = 程序代按一次暂停

    urlDeferreds.get('1')!.resolve(ok('1'))
    await flush()
    expect(audio.play).toHaveBeenCalled() // 客户端静默加载继续，不作废
    // 落地时按意图决定起不起播，而不是"先播再 pause"，后者暂停命令到引擎之前已经响出去一截
    expect(lastPlay()[1].autoStart).toBe(false)

    onlineMv.close()
    expect(player.desiredPlaying).toBe(true) // 代按被按回去
    expect(audio.resume).toHaveBeenCalled()
  })

  // 格式探出来到真正出声之间的窗口：响应式 playing/loading 都是 false 但引擎已受理播放。
  // 靠引擎状态采恢复快照时，漏采会让关 MV 不恢复、歌永久哑掉；意图位本身就是真源，不受这个窗口影响，用例守住这条约束
  it('就绪后、出声前的窗口里开关 MV 照样恢复播放', async () => {
    const player = usePlayerStore()
    const onlineMv = useOnlineMvStore()
    void player.setQueue([ct('1')], 0)
    await flush()
    urlDeferreds.get('1')!.resolve(ok('1'))
    await flush() // 音频已建立，playing/loading 都是 false：还没出声

    await onlineMv.play('demo', mvSummary, async () => mvPlayback)
    expect(player.desiredPlaying).toBe(false)

    onlineMv.close()
    expect(player.desiredPlaying).toBe(true)
    expect(audio.resume).toHaveBeenCalled() // 歌不哑
  })

  // 用户在 MV 压着的时候按暂停：意图位本来就已经是 false，如果因为"状态没变"把这次表态吞掉，关 MV 时就会自动恢复，用户明明自己按过暂停
  it('MV 代按暂停后用户又显式暂停，关闭 MV 不再自动恢复', async () => {
    const player = usePlayerStore()
    const onlineMv = useOnlineMvStore()
    void player.setQueue([ct('1')], 0)
    await flush()
    await onlineMv.play('demo', mvSummary, async () => mvPlayback)
    expect(player.desiredPlaying).toBe(false)

    player.pausePlayback()
    expect(player.desiredPlaying).toBe(false)

    vi.mocked(audio.resume).mockClear()
    onlineMv.close()
    expect(player.desiredPlaying).toBe(false)
    expect(audio.resume).not.toHaveBeenCalled()
  })

  it('MV 期间页面播放入口照常播放，MV 保持打开（允许叠加）', async () => {
    const player = usePlayerStore()
    const onlineMv = useOnlineMvStore()
    await onlineMv.play('demo', mvSummary, async () => mvPlayback)
    expect(onlineMv.open).toBe(true)

    void player.setQueue([ct('2')], 0)
    await flush()
    expect(onlineMv.open).toBe(true) // 无互斥门控，MV 不被关闭

    urlDeferreds.get('2')!.resolve(ok('2'))
    await flush()
    expect(audio.play).toHaveBeenCalled() // 歌与 MV 叠加播放是用户自由
  })
})
