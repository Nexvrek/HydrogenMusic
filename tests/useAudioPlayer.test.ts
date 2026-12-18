import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'

// 外壳测试：invoke 换成记录命令的假桩，listen 换成拿到路由回调的假事件总线，测试里按 playbackId 手工投递引擎事件。
// 淡入淡出的音量曲线、切歌时新歌等旧歌淡完、拼接点逐样本连续这些在 Rust 那边测（audio/render.rs、audio/engine/tests.rs），
// 这里只测外壳的同步镜像、事件认领与发出去的命令（暂停带不带 user、seek 与 stop 带不带 fade）。

type Call = { cmd: string; args: Record<string, unknown> }

const bus = vi.hoisted(() => ({
  calls: [] as Array<{ cmd: string; args: Record<string, unknown> }>,
  route: null as ((event: { payload: unknown }) => void) | null,
  fail: new Set<string>(),
  // 同步抛出（不是返回被拒的 Promise）：没有原生层时 invoke 就是这么失败的
  throwSync: new Set<string>(),
  results: new Map<string, unknown>(),
  // 给某条命令挂一个手动放行的闸，用来看后面的命令是不是在等它
  gates: new Map<string, Promise<void>>(),
}))

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn((cmd: string, args: Record<string, unknown> = {}): Promise<unknown> => {
    bus.calls.push({ cmd, args })
    if (bus.throwSync.has(cmd)) throw new Error(`${cmd} 同步抛出`)
    return (async () => {
      const gate = bus.gates.get(cmd)
      if (gate) await gate
      if (bus.fail.has(cmd)) throw new Error(`${cmd} 失败`)
      return bus.results.get(cmd)
    })()
  }),
}))

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (_name: string, handler: (event: { payload: unknown }) => void) => {
    bus.route = handler
    return () => {}
  }),
}))

import { normalizeBufferedRanges, useAudioPlayer, type AudioEngineEvent } from '@/composables/useAudioPlayer'
import type { AudioSource } from '@/types/audioSource'

const audio = useAudioPlayer()

const FILE_A: AudioSource = { kind: 'file', path: 'C:\\music\\a.flac' }
const FILE_B: AudioSource = { kind: 'file', path: 'C:\\music\\b.flac' }
const URL_C: AudioSource = { kind: 'url', url: 'https://cdn.example/c.mp3' }

/** 命令是一条接一条异步发出去的，等它们全部落地 */
async function flush() {
  await new Promise(resolve => setTimeout(resolve, 0))
}

function emit(event: AudioEngineEvent) {
  if (!bus.route) throw new Error('外壳还没注册事件监听')
  bus.route({ payload: event })
}

function sent(cmd: string): Call[] {
  return bus.calls.filter(call => call.cmd === cmd)
}

function lastSent(cmd: string): Call['args'] | undefined {
  return sent(cmd).at(-1)?.args
}

/** 发过的每次预排各占的 playbackId，按发出顺序 */
function armedIds(): number[] {
  return sent('audio_arm_next').map(call => {
    const next = call.args.next
    if (typeof next !== 'object' || next === null || !('playbackId' in next) || typeof next.playbackId !== 'number') {
      throw new Error('audio_arm_next 没带 playbackId')
    }
    return next.playbackId
  })
}

/** 起一次播放，返回它的 playbackId（外壳分配、随 audio_play 发出去） */
async function startPlay(source: AudioSource, options: Parameters<typeof audio.play>[1]): Promise<number> {
  audio.play(source, options)
  await flush()
  const id = lastSent('audio_play')?.playbackId
  if (typeof id !== 'number') throw new Error('audio_play 没发出去')
  return id
}

/** 起播并且已经在响 */
async function startSounding(onEnd = vi.fn(), onLoadError = vi.fn()): Promise<number> {
  audio.onEnd(onEnd)
  const id = await startPlay(FILE_A, { onLoadError, autoStart: true })
  emit({ kind: 'loaded', playbackId: id, duration: 180, seekable: true })
  emit({ kind: 'started', playbackId: id, position: 0 })
  return id
}

beforeEach(async () => {
  audio.stop()
  await flush()
  bus.calls.length = 0
  bus.fail.clear()
  bus.throwSync.clear()
  bus.results.clear()
  bus.gates.clear()
})

describe('缓冲区间规范化', () => {
  it('保留不连续区间，只合并重叠或相邻范围', () => {
    expect(normalizeBufferedRanges([
      { start: 100, end: 125 },
      { start: 0, end: 20 },
      { start: 19.98, end: 25 },
    ], 180)).toEqual([
      { start: 0, end: 25 },
      { start: 100, end: 125 },
    ])
  })
})

describe('播放命令与同步镜像', () => {
  it('play 当场有曲目、在加载，命令带上来源、起播位置与是否自动起播', async () => {
    audio.play(URL_C, { startAt: 12.5, autoStart: true })
    expect(audio.hasTrack.value).toBe(true)
    expect(audio.loading.value).toBe(true)
    expect(audio.playing.value).toBe(false)
    await flush()
    expect(lastSent('audio_play')).toMatchObject({ source: URL_C, startAt: 12.5, autoStart: true })
  })

  it('loaded 写时长、结束加载；started 才算在响并发 onStarted，只发一次', async () => {
    const onStarted = vi.fn()
    const id = await startPlay(FILE_A, { onStarted, autoStart: true })
    emit({ kind: 'loaded', playbackId: id, duration: 200, seekable: true })
    expect(audio.loading.value).toBe(false)
    expect(audio.duration.value).toBe(200)
    expect(onStarted).not.toHaveBeenCalled()
    emit({ kind: 'started', playbackId: id, position: 0 })
    emit({ kind: 'started', playbackId: id, position: 0 })
    expect(audio.playing.value).toBe(true)
    expect(onStarted).toHaveBeenCalledTimes(1)
  })

  it('时长未知的 loaded 不把已摆好的时长冲掉', async () => {
    audio.primeDisplay(30, 240)
    const id = await startPlay(URL_C, { autoStart: true })
    emit({ kind: 'loaded', playbackId: id, duration: null, seekable: true })
    expect(audio.duration.value).toBe(240)
    expect(audio.progress.value).toBe(30)
  })

  it('stop 默认立刻断，镜像全部归位；切歌用的 fade-out 带上淡出', async () => {
    await startSounding()
    audio.stop()
    expect(audio.hasTrack.value).toBe(false)
    expect(audio.playing.value).toBe(false)
    expect(audio.progress.value).toBe(0)
    expect(audio.duration.value).toBe(0)
    await flush()
    expect(lastSent('audio_stop')).toEqual({ fade: false })
    audio.stop('fade-out')
    await flush()
    expect(lastSent('audio_stop')).toEqual({ fade: true })
  })

  it('音量：setVolume 夹在 0~1，直接写 volume ref 也下发', async () => {
    audio.setVolume(1.7)
    await nextTick()
    await flush()
    expect(lastSent('audio_set_volume')).toEqual({ volume: 1 })
    audio.volume.value = 0.35
    await nextTick()
    await flush()
    expect(lastSent('audio_set_volume')).toEqual({ volume: 0.35 })
  })

  it('淡入淡出开关下发给引擎', async () => {
    audio.setFadeEnabled(true)
    await flush()
    expect(lastSent('audio_set_fade')).toEqual({ enabled: true })
  })

  it('命令严格按调用顺序一条接一条发：前一条没回来，后一条不发', async () => {
    const id = await startSounding()
    let release: () => void = () => {}
    bus.gates.set('audio_pause', new Promise<void>(resolve => { release = resolve }))
    bus.calls.length = 0
    audio.pauseByUser()
    audio.resume()
    await flush()
    expect(bus.calls.map(call => call.cmd)).toEqual(['audio_pause'])
    release()
    await flush()
    expect(bus.calls.map(call => call.cmd)).toEqual(['audio_pause', 'audio_resume'])
    expect(lastSent('audio_resume')).toEqual({ playbackId: id })
  })

  // 一条命令同步抛出不能把命令链弄坏：坏了之后每条命令都被跳过，播放从此静默失灵
  it('某条命令同步抛出，后面的命令照常发出', async () => {
    const id = await startSounding()
    bus.throwSync.add('audio_set_fade')
    bus.calls.length = 0
    audio.setFadeEnabled(true)
    audio.pause()
    await flush()
    expect(bus.calls.map(call => call.cmd)).toContain('audio_pause')
    expect(lastSent('audio_pause')).toEqual({ playbackId: id, user: false })
  })

  it('audio_play 没送到引擎：当成这次加载失败，没出过声', async () => {
    bus.fail.add('audio_play')
    const onLoadError = vi.fn()
    audio.primeDisplay(33, 180)
    audio.play(FILE_A, { onLoadError, autoStart: true })
    await flush()
    expect(onLoadError).toHaveBeenCalledWith({ sounded: false, position: 33, code: 'source' })
    expect(audio.hasTrack.value).toBe(false)
  })
})

describe('旧 id 的事件一律丢掉', () => {
  it('换歌之后上一首的 started、缓冲、进度都不认', async () => {
    const first = await startPlay(FILE_A, { autoStart: true })
    await startPlay(FILE_B, { autoStart: true })
    emit({ kind: 'started', playbackId: first, position: 0 })
    emit({ kind: 'buffering', playbackId: first })
    emit({ kind: 'bufferedRanges', playbackId: first, ranges: [[0, 50]] })
    expect(audio.playing.value).toBe(false)
    expect(audio.buffering.value).toBe(false)
    expect(audio.bufferedRanges.value).toEqual([])
  })

  it('上一首迟到的 ended 不触发自动切歌，迟到的 error 不报失败', async () => {
    const onEnd = vi.fn()
    const onLoadError = vi.fn()
    audio.onEnd(onEnd)
    const first = await startPlay(FILE_A, { onLoadError, autoStart: true })
    await startPlay(FILE_B, { autoStart: true })
    emit({ kind: 'ended', playbackId: first })
    emit({ kind: 'error', playbackId: first, code: 'source', message: '断了' })
    expect(onEnd).not.toHaveBeenCalled()
    expect(onLoadError).not.toHaveBeenCalled()
    expect(audio.hasTrack.value).toBe(true)
  })
})

describe('缓冲与进度', () => {
  it('缓冲事件进出，区间按时长规范化', async () => {
    const id = await startSounding()
    emit({ kind: 'buffering', playbackId: id })
    expect(audio.buffering.value).toBe(true)
    emit({ kind: 'bufferedRanges', playbackId: id, ranges: [[0, 20], [19.99, 40], [100, 999]] })
    expect(audio.bufferedRanges.value).toEqual([{ start: 0, end: 40 }, { start: 100, end: 180 }])
    emit({ kind: 'bufferingRecovered', playbackId: id })
    expect(audio.buffering.value).toBe(false)
  })

  it('等缓冲时引擎报"不在走"，界面的播放态不跟着跳', async () => {
    const id = await startSounding()
    emit({ kind: 'position', playbackId: id, position: 12, playing: false, monoMs: 1 })
    expect(audio.playing.value).toBe(true)
    expect(audio.progress.value).toBe(12)
  })

  it('seek 当场写进度，seeked 之前引擎报的旧位置一律丢', async () => {
    const id = await startSounding()
    audio.seek(95)
    expect(audio.progress.value).toBe(95)
    emit({ kind: 'position', playbackId: id, position: 3.2, playing: true, monoMs: 1 })
    expect(audio.progress.value).toBe(95)
    emit({ kind: 'seeked', playbackId: id, position: 95 })
    emit({ kind: 'position', playbackId: id, position: 95.1, playing: true, monoMs: 2 })
    expect(audio.progress.value).toBe(95.1)
  })

  it('连着两次 seek：第一次的 seeked 到了也不放行，等最后一次', async () => {
    const id = await startSounding()
    audio.seek(30)
    audio.seek(60)
    emit({ kind: 'seeked', playbackId: id, position: 30 })
    emit({ kind: 'position', playbackId: id, position: 30.1, playing: true, monoMs: 1 })
    expect(audio.progress.value).toBe(60)
    emit({ kind: 'seeked', playbackId: id, position: 60 })
    expect(audio.progress.value).toBe(60)
  })

  describe('前台按墙钟插值', () => {
    let frame: FrameRequestCallback | null = null
    let now = 1000

    beforeEach(() => {
      frame = null
      now = 1000
      vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
        frame = cb
        return 1
      })
      vi.stubGlobal('cancelAnimationFrame', () => { frame = null })
      vi.spyOn(performance, 'now').mockImplementation(() => now)
    })

    afterEach(async () => {
      audio.stop()
      await nextTick()
      vi.unstubAllGlobals()
      vi.restoreAllMocks()
    })

    function runFrame() {
      const cb = frame
      if (!cb) throw new Error('没有排着的 rAF')
      cb(now)
    }

    it('在响时按经过的时间往前推，引擎卡在缓冲上就停住', async () => {
      const id = await startSounding()
      emit({ kind: 'position', playbackId: id, position: 10, playing: true, monoMs: 1 })
      await nextTick()
      now = 1500
      runFrame()
      expect(audio.progress.value).toBeCloseTo(10.5)
      emit({ kind: 'position', playbackId: id, position: 10.6, playing: false, monoMs: 2 })
      now = 2500
      runFrame()
      expect(audio.progress.value).toBe(10.6)
    })

    it('推不过时长', async () => {
      const id = await startSounding()
      emit({ kind: 'position', playbackId: id, position: 179.9, playing: true, monoMs: 1 })
      await nextTick()
      now = 3000
      runFrame()
      expect(audio.progress.value).toBe(180)
    })
  })
})

describe('播放意图与加载解耦', () => {
  it('加载中暂停：命令照常下给引擎（就绪后不出声），就绪时按暂停落地并照发 onStarted', async () => {
    const onStarted = vi.fn()
    const id = await startPlay(FILE_A, { startAt: 42, onStarted, autoStart: true })
    audio.pause()
    await flush()
    expect(lastSent('audio_pause')).toEqual({ playbackId: id, user: false })
    emit({ kind: 'loaded', playbackId: id, duration: 180, seekable: true })
    expect(onStarted).toHaveBeenCalledTimes(1)
    expect(audio.playing.value).toBe(false)
    expect(audio.progress.value).toBe(42)
  })

  it('已就绪还没出声时暂停：当场落地', async () => {
    const onStarted = vi.fn()
    const id = await startPlay(FILE_A, { onStarted, autoStart: true })
    emit({ kind: 'loaded', playbackId: id, duration: 180, seekable: true })
    expect(onStarted).not.toHaveBeenCalled()
    audio.pause()
    expect(onStarted).toHaveBeenCalledTimes(1)
  })

  it('暂停意图被 resume 撤销后，就绪不落地，真正出声时才发 onStarted', async () => {
    const onStarted = vi.fn()
    const id = await startPlay(FILE_A, { onStarted, autoStart: true })
    audio.pause()
    audio.resume()
    emit({ kind: 'loaded', playbackId: id, duration: 180, seekable: true })
    expect(onStarted).not.toHaveBeenCalled()
    emit({ kind: 'started', playbackId: id, position: 0 })
    expect(onStarted).toHaveBeenCalledTimes(1)
    expect(audio.playing.value).toBe(true)
  })

  it('出声那一刻刚按了暂停：迟到的 started 不把界面翻回播放', async () => {
    const id = await startPlay(FILE_A, { autoStart: true })
    emit({ kind: 'loaded', playbackId: id, duration: 180, seekable: true })
    audio.pauseByUser()
    emit({ kind: 'started', playbackId: id, position: 0 })
    expect(audio.playing.value).toBe(false)
  })

  it('autoStart=false 是预载模式：不起播，格式探出来就落到起播位置并发 onStarted', async () => {
    const onStarted = vi.fn()
    audio.primeDisplay(0, 180)
    const id = await startPlay(FILE_A, { startAt: 64, onStarted, autoStart: false })
    expect(lastSent('audio_play')).toMatchObject({ autoStart: false, startAt: 64 })
    emit({ kind: 'loaded', playbackId: id, duration: 180, seekable: true })
    expect(onStarted).toHaveBeenCalledTimes(1)
    expect(audio.playing.value).toBe(false)
    expect(audio.progress.value).toBe(64)
  })

  it('预载模式之后按播放：还没出过声的不提前显示播放，等引擎真响', async () => {
    const id = await startPlay(FILE_A, { autoStart: false })
    emit({ kind: 'loaded', playbackId: id, duration: 180, seekable: true })
    audio.resume()
    expect(audio.playing.value).toBe(false)
    emit({ kind: 'started', playbackId: id, position: 0 })
    expect(audio.playing.value).toBe(true)
  })

  it('还没落地时拖了进度：落地用拖到的位置', async () => {
    const id = await startPlay(FILE_A, { startAt: 10, autoStart: false })
    audio.seek(42, false)
    emit({ kind: 'loaded', playbackId: id, duration: 180, seekable: true })
    emit({ kind: 'seeked', playbackId: id, position: 42 })
    expect(audio.progress.value).toBe(42)
  })

  it('暂停中 seek 只挪位置不恢复；默认 seek 带恢复，播完之后也能重新放', async () => {
    const id = await startSounding()
    audio.pauseByUser()
    audio.seek(20, false)
    expect(audio.playing.value).toBe(false)
    await flush()
    expect(lastSent('audio_seek')).toEqual({ playbackId: id, time: 20, resume: false })
    emit({ kind: 'ended', playbackId: id })
    audio.seek(0)
    expect(audio.playing.value).toBe(true)
    await flush()
    expect(lastSent('audio_seek')).toEqual({ playbackId: id, time: 0, resume: true })
  })

  it('暂停与继续的命令带上是不是用户按的，淡不淡由引擎判', async () => {
    const id = await startSounding()
    audio.pauseByUser()
    expect(audio.playing.value).toBe(false)
    audio.resume()
    expect(audio.playing.value).toBe(true)
    audio.pause()
    await flush()
    expect(sent('audio_pause').map(call => call.args)).toEqual([
      { playbackId: id, user: true },
      { playbackId: id, user: false },
    ])
  })

  it('暂停淡完之前又按了继续：那条迟到的 paused 不把界面翻回暂停', async () => {
    const id = await startSounding()
    audio.pauseByUser()
    audio.resume()
    emit({ kind: 'paused', playbackId: id, position: 30.3 })
    expect(audio.playing.value).toBe(true)
  })
})

describe('用户否决权', () => {
  it('结束事件在路上时用户按暂停：压过这次自动切歌', async () => {
    const onEnd = vi.fn()
    const id = await startSounding(onEnd)
    audio.pauseByUser()
    emit({ kind: 'ended', playbackId: id })
    expect(onEnd).not.toHaveBeenCalled()
  })

  it('程序化暂停不获否决权：在线 MV 代按暂停撞上结束，照常切歌', async () => {
    const onEnd = vi.fn()
    const id = await startSounding(onEnd)
    audio.pause()
    emit({ kind: 'ended', playbackId: id })
    expect(onEnd).toHaveBeenCalledTimes(1)
  })

  it('没按暂停的自然结束照常自动切歌', async () => {
    const onEnd = vi.fn()
    const id = await startSounding(onEnd)
    emit({ kind: 'ended', playbackId: id })
    expect(onEnd).toHaveBeenCalledTimes(1)
    expect(audio.playing.value).toBe(false)
    expect(audio.hasTrack.value).toBe(true)
  })

  it('错误事件在路上时用户按暂停：压过失败前进，这次播放照样拆掉', async () => {
    const onLoadError = vi.fn()
    const id = await startSounding(vi.fn(), onLoadError)
    audio.pauseByUser()
    emit({ kind: 'error', playbackId: id, code: 'source', message: '断了' })
    expect(onLoadError).not.toHaveBeenCalled()
    expect(audio.hasTrack.value).toBe(false)
  })

  it('暂停已经生效（收到 paused）之后再出错：照常前进，带上歌响过与失败时的位置', async () => {
    const onLoadError = vi.fn()
    const id = await startSounding(vi.fn(), onLoadError)
    audio.pauseByUser()
    emit({ kind: 'paused', playbackId: id, position: 31 })
    emit({ kind: 'error', playbackId: id, code: 'source', message: '断了' })
    expect(onLoadError).toHaveBeenCalledWith({ sounded: true, position: 31, code: 'source' })
    expect(audio.progress.value).toBe(0)
  })

  it('没出过声就失败：sounded 为 false，位置是落地的起播点', async () => {
    const onLoadError = vi.fn()
    const id = await startPlay(FILE_A, { startAt: 77, onLoadError, autoStart: false })
    emit({ kind: 'loaded', playbackId: id, duration: 180, seekable: true })
    emit({ kind: 'error', playbackId: id, code: 'unsupported', message: '认不出格式' })
    expect(onLoadError).toHaveBeenCalledWith({ sounded: false, position: 77, code: 'unsupported' })
  })

  it('新的 play 是新的意图，旧歌的否决表态作废', async () => {
    const onEnd = vi.fn()
    await startSounding(onEnd)
    audio.pauseByUser()
    const id = await startPlay(FILE_B, { autoStart: true })
    emit({ kind: 'ended', playbackId: id })
    expect(onEnd).toHaveBeenCalledTimes(1)
  })
})

describe('无缝预排', () => {
  it('预排占一个新 id；越过拼接点后当前换成它、通知那次预排，之后只认它的事件', async () => {
    const onEnd = vi.fn()
    const first = await startSounding(onEnd)
    const onAdvanced = vi.fn()
    const onArmedError = vi.fn()
    audio.armNext({ source: FILE_B, onAdvanced, onLoadError: onArmedError })
    await flush()
    const [next] = armedIds()
    expect(lastSent('audio_arm_next')).toEqual({ next: { playbackId: next, source: FILE_B } })
    emit({ kind: 'position', playbackId: first, position: 179, playing: true, monoMs: 1 })
    emit({ kind: 'advanced', from: first, to: next!, duration: 200, seekable: true })
    expect(onAdvanced).toHaveBeenCalledTimes(1)
    expect(audio.playing.value).toBe(true)
    expect(audio.progress.value).toBe(0)
    expect(audio.duration.value).toBe(200)
    emit({ kind: 'ended', playbackId: first })
    expect(onEnd).not.toHaveBeenCalled()
    emit({ kind: 'error', playbackId: next!, code: 'source', message: '断了' })
    expect(onArmedError).toHaveBeenCalledWith({ sounded: true, position: 0, code: 'source' })
  })

  it('重新预排还在路上时引擎越过的是前一次排的：照样认领那一次', async () => {
    const first = await startSounding()
    const earlier = vi.fn()
    const later = vi.fn()
    audio.armNext({ source: FILE_B, onAdvanced: earlier, onLoadError: vi.fn() })
    audio.armNext({ source: URL_C, onAdvanced: later, onLoadError: vi.fn() })
    await flush()
    const [b, c] = armedIds()
    emit({ kind: 'advanced', from: first, to: b!, duration: 200, seekable: true })
    expect(earlier).toHaveBeenCalledTimes(1)
    expect(later).not.toHaveBeenCalled()
    // 后一次预排到了引擎，排在新的当前曲后面，接着越过它
    emit({ kind: 'advanced', from: b!, to: c!, duration: 100, seekable: true })
    expect(later).toHaveBeenCalledTimes(1)
  })

  it('撤销预排发 null；不认识的 advanced 不动当前', async () => {
    const first = await startSounding()
    audio.armNext(null)
    await flush()
    expect(lastSent('audio_arm_next')).toEqual({ next: null })
    emit({ kind: 'advanced', from: first, to: 9999, duration: 10, seekable: true })
    emit({ kind: 'ended', playbackId: first })
    expect(audio.playing.value).toBe(false)
  })

  it('拼接那一瞬按了暂停：暂停补发给新的那首，当场停', async () => {
    const first = await startSounding()
    const onAdvanced = vi.fn()
    audio.armNext({ source: FILE_B, onAdvanced, onLoadError: vi.fn() })
    await flush()
    const [next] = armedIds()
    audio.pauseByUser()
    emit({ kind: 'advanced', from: first, to: next!, duration: 200, seekable: true })
    expect(onAdvanced).toHaveBeenCalledTimes(1)
    expect(audio.playing.value).toBe(false)
    await flush()
    expect(lastSent('audio_pause')).toEqual({ playbackId: next, user: false })
  })

  it('越过之后发给上一首的 seek 没有下文：不再挡着新那首的进度', async () => {
    const first = await startSounding()
    audio.armNext({ source: FILE_B, onAdvanced: vi.fn(), onLoadError: vi.fn() })
    await flush()
    const [next] = armedIds()
    audio.seek(170)
    emit({ kind: 'advanced', from: first, to: next!, duration: 200, seekable: true })
    emit({ kind: 'position', playbackId: next!, position: 0.4, playing: true, monoMs: 1 })
    expect(audio.progress.value).toBe(0.4)
  })

  it('没有当前播放时不预排', async () => {
    audio.armNext({ source: FILE_B, onAdvanced: vi.fn(), onLoadError: vi.fn() })
    await flush()
    expect(sent('audio_arm_next')).toEqual([])
  })
})

describe('预载与释放文件', () => {
  it('预载带上秒数、码率与在预载带里的位置，结果原样交回；命令失败按没就绪', async () => {
    bus.results.set('audio_prepare', true)
    await expect(audio.prepareStandby(URL_C, 320000, 1)).resolves.toBe(true)
    expect(lastSent('audio_prepare')).toEqual({ source: URL_C, seconds: 20, bitrate: 320000, order: 1 })
    bus.fail.add('audio_prepare')
    await expect(audio.prepareStandby(FILE_A, null, 0)).resolves.toBe(false)
  })

  it('释放预载按键发出去，留下的带上新位置', async () => {
    audio.releaseStandbys(new Map([['C:\\music\\a.flac', 2]]))
    audio.dropStandby('https://cdn.example/c.mp3')
    await flush()
    expect(lastSent('audio_release_prepared')).toEqual({ keep: [{ key: 'C:\\music\\a.flac', order: 2 }] })
    expect(lastSent('audio_drop_prepared')).toEqual({ key: 'https://cdn.example/c.mp3' })
  })

  it('释放文件等引擎回执；引擎没放掉也照样 resolve，删除那边自己处理失败', async () => {
    await audio.releaseFile('C:\\music\\a.flac')
    expect(lastSent('audio_release_file')).toEqual({ path: 'C:\\music\\a.flac' })
    bus.fail.add('audio_release_file')
    await expect(audio.releaseFile('C:\\music\\a.flac')).resolves.toBeUndefined()
  })
})

describe('来源可定位能力与定位拒绝', () => {
  it('本地文件一开始就报可定位；URL 起播时未知，loaded 后按引擎结果定型', async () => {
    const local = await startPlay(FILE_A, { autoStart: true })
    expect(audio.seekable.value).toBe(true)
    emit({ kind: 'loaded', playbackId: local, duration: 180, seekable: true })
    expect(audio.seekable.value).toBe(true)

    const remote = await startPlay(URL_C, { autoStart: true })
    expect(audio.seekable.value).toBeNull()
    emit({ kind: 'loaded', playbackId: remote, duration: 180, seekable: false })
    expect(audio.seekable.value).toBe(false)
    // 落盘/清理后没有当前曲：回到未知，不拦内部调用
    audio.stop()
    expect(audio.seekable.value).toBeNull()
  })

  it('seekRejected 把进度恢复到引擎报告的位置、置不可定位并回调 onSeekRejected', async () => {
    const onSeekRejected = vi.fn()
    const id = await startPlay(URL_C, { autoStart: true, onSeekRejected })
    emit({ kind: 'loaded', playbackId: id, duration: 180, seekable: true })
    emit({ kind: 'started', playbackId: id, position: 0 })
    audio.seek(50, true)
    expect(audio.progress.value).toBe(50)
    emit({ kind: 'seekRejected', playbackId: id, position: 0, reason: 'unseekable' })
    expect(audio.seekable.value).toBe(false)
    expect(audio.progress.value).toBe(0)
    expect(onSeekRejected).toHaveBeenCalledWith({ position: 0, reason: 'unseekable' })
    // 被拒的那次已经结束等待，之后的旧位置/正常进度照常接受
    emit({ kind: 'position', playbackId: id, position: 0.2, playing: true, monoMs: 1 })
    expect(audio.progress.value).toBe(0.2)
  })

  it('无缝越过拼接点时下一首的 seekable 跟着切换', async () => {
    const first = await startSounding()
    emit({ kind: 'loaded', playbackId: first, duration: 180, seekable: true })
    audio.armNext({ source: URL_C, onAdvanced: vi.fn(), onLoadError: vi.fn() })
    await flush()
    const next = armedIds()[0]
    emit({ kind: 'advanced', from: first, to: next, duration: 200, seekable: false })
    expect(audio.seekable.value).toBe(false)
  })
})
