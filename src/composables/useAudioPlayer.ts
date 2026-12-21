// 单例服务型 composable：播放状态的前端镜像与对原生引擎的命令出口，模块级状态，全应用一份
//
// 声音由 Rust 原生引擎出（src-tauri/src/audio），这一层只做三件事：
// 把 playerStore 的调用翻成 audio_* 命令按顺序发过去；
// 收 audio:event，按 playbackId 认领，迟到的旧事件一律丢掉；
// 维护一份同步可见的镜像（hasTrack、playing、progress 这些），playerStore 调完原语马上就要读，不能等引擎回事件。
//
// 每次 play 分配一个新的 playbackId，引擎只认不发明。预排的无缝下一首也提前占一个 id，越过拼接点时引擎报 advanced，这边把当前换成它。
// 进度在前台按 rAF 用墙钟插值（引擎约每 100 毫秒报一次位置），后台 rAF 停了就只靠引擎的推送。
import { ref, shallowRef, computed, watch } from 'vue'
import {
  audioArmNext,
  audioDropPrepared,
  audioPause,
  audioPlay,
  audioPrepare,
  audioReleaseFile,
  audioReleasePrepared,
  audioResume,
  audioSeek,
  audioSetFade,
  audioSetVolume,
  audioStop,
} from '@/services/tauriCommands'
import { AUDIO_EVENT, listenTauri } from '@/services/tauriEvents'
import type { AudioSource } from '@/types/audioSource'
import { DEFAULT_PRELOAD_SECONDS } from '@/utils/playbackPreload'
import { debugFileLog, errorFileLog } from '@/utils/debug'

/** 淡入淡出时长，与 Rust audio/engine.rs 的 FADE_MS 一致。淡入淡出本身在引擎里按采样做，这里只用来判断"离结尾够不够一次淡出"这类事 */
export const FADE_MS = 300

export interface BufferedRange {
  start: number
  end: number
}

/** 一次播放失败时的情形 */
export interface PlaybackFailure {
  /** 失败前出过声没有：歌响过之后再断流是一条全新的失败链，处理不一样 */
  sounded: boolean
  /** 失败那一刻的进度。镜像随即清零，想从这里重试或者把位置留给下次播放的，只能从这里拿 */
  position: number
  /** 引擎错误码：source / unsupported / corrupt / output / url-expired / source-changed / source-interrupted / unseekable */
  code: string
}

/** 不可定位来源上的定位被引擎拒绝 */
export interface SeekRejection {
  /** 引擎当前实际位置（通常是从 0 开始或原位置，不是用户试图拖到的时间） */
  position: number
  reason: string
}

export interface PlayOptions {
  /** 起播位置（秒），会话恢复"从上次进度继续"用。0 或不给就是从头 */
  startAt?: number
  /** 当前这次播放失败 */
  onLoadError?: (failure: PlaybackFailure) => void
  /** 每次 play 最多一次：真正出声、就绪时按暂停落地、或者预载模式就绪（这两种都在格式探出来时发） */
  onStarted?: () => void
  /** 引擎拒绝了这次播放里的定位（来源不可定位）；位置已恢复到 rejection.position */
  onSeekRejected?: (rejection: SeekRejection) => void
  /** false 是预载模式：建好、解好开头，但不出声，等 resume。必填：调用点多，每处都得说清楚 */
  autoStart: boolean
}

/** 预排的无缝下一首。两个回调是这一次预排专属的，越过拼接点、或者之后这首出错时调 */
export interface ArmedNext {
  source: AudioSource
  onAdvanced: () => void
  onLoadError: (failure: PlaybackFailure) => void
}

/** 引擎发来的事件，形状与 Rust audio/events.rs 的 AudioEvent 一致（kind 标签、camelCase） */
export type AudioEngineEvent =
  | { kind: 'loaded'; playbackId: number; duration: number | null; seekable: boolean }
  | { kind: 'started'; playbackId: number; position: number }
  | { kind: 'position'; playbackId: number; position: number; playing: boolean; monoMs: number }
  | { kind: 'buffering'; playbackId: number }
  | { kind: 'bufferingRecovered'; playbackId: number }
  | { kind: 'bufferedRanges'; playbackId: number; ranges: Array<[number, number]> }
  | { kind: 'ended'; playbackId: number }
  | { kind: 'advanced'; from: number; to: number; duration: number | null; seekable: boolean }
  | { kind: 'error'; playbackId: number; code: string; message: string }
  | { kind: 'seeked'; playbackId: number; position: number }
  | { kind: 'seekRejected'; playbackId: number; position: number; reason: string }
  | { kind: 'paused'; playbackId: number; position: number }
  | { kind: 'deviceChanged' }

/** 当前这次播放在前端这边记的东西 */
interface Playback {
  readonly id: number
  readonly autoStart: boolean
  readonly onLoadError?: (failure: PlaybackFailure) => void
  readonly onStarted?: () => void
  readonly onSeekRejected?: (rejection: SeekRejection) => void
  /** 起播位置。还没落地前用户拖了进度的话跟着改，就绪落地时用最新的 */
  startAt: number
  /** 格式探出来了（收到过 loaded） */
  loaded: boolean
  /** 来源是否支持随机定位：null=URL 加载中还不知道，本地文件一开始就是 true，loaded.seekable 到了之后定值 */
  seekable: boolean | null
  startedFired: boolean
  /** 真正出过声 */
  sounded: boolean
  /**
   * 最后一次下给引擎的是暂停（pause、pauseByUser）而不是继续（resume、带恢复的 seek）。
   * 两个用处：就绪时要不要按暂停落地；引擎报上来的 paused 算不算数，暂停淡完之前用户又按了继续的话，那条 paused 是过期的，引擎随后就会接着放
   */
  intentPaused: boolean
}

const playing = ref(false)
const progress = ref(0)
const duration = ref(0)
const volume = ref(0.8)
const loading = ref(false)
const buffering = ref(false)
const bufferedRanges = ref<BufferedRange[]>([])
/** 当前播放来源是否支持随机定位：null=未知（加载中），false=不可拖；没有当前曲时也是 null */
const seekable = ref<boolean | null>(null)
// 只追踪替换，记录里的字段变化不需要响应式
const current = shallowRef<Playback | null>(null)
// 有一次播放挂在引擎上（加载中、在响、暂停、播完停在结尾都算）。会话恢复后还没加载时为 false，播放键要走"先加载再播"那条路
const hasTrack = computed(() => current.value !== null)

let nextId = 0

// 发出去还没被认领的预排。引擎同一时刻只排一首，但"新的预排"与"越过拼接点"可能在路上交错：越过的那首也许是前一次排的，所以发过的都记着，越过时按 id 认领，比它早的一并扔掉
const armed = new Map<number, ArmedNext>()

// 用户暂停与在途的结束/错误事件赛跑：引擎已经放完或出错、事件还没到，这时界面还是播放态，用户按暂停完全合理。记下这次表态，随后到的结束/错误不再自动前进。
// 消费即清；引擎报 paused 也清（暂停赶在结束之前生效了，就不会有在途的结束）；新的 play、resume 是新的播放意图，也清。带恢复的 seek 刻意不清，见 seek
let suppressPendingAutoAdvance = false

// 发出去、还没收到 seeked 的定位个数。期间引擎报的进度可能是定位之前的，一律丢掉
let seekPending = 0

// 插值基准：引擎最近一次报的位置、收到它的时刻、那时引擎是不是真在往前走（在响而且没卡在缓冲上）
let lastSample = { position: 0, at: 0, advancing: false }

let onEndCallback: (() => void) | null = null
let rafId: number | null = null

// ── 命令出口 ──
//
// 命令一条接一条发：上一条的 invoke 回来了才发下一条。invoke 底下是并发的请求，连着发的两条到 Rust 那边不保证先后，而暂停、继续、定位的顺序反了就是另一个意思。
// 同步命令在 Rust 里只是往引擎线程的通道里塞一条消息，往返一次一两毫秒。
// 起点是事件监听注册好的那一刻，第一条命令之前就能收事件，不会漏掉早到的 loaded
let chain: Promise<void> = Promise.resolve()
let bridged = false

declare global {
  interface Window {
    __audio_event_unlisten?: () => void
    __audio_event_gen?: number
  }
}

function send(run: () => Promise<void>, cmd: string, onFail?: () => void) {
  // 失败的接住要挂在最外层：run 同步抛出的话异常出现在 then 的回调里，只接它返回的 Promise 接不住，这条链就一直是 rejected，之后的每一条命令都被跳过，播放从此静默失灵
  chain = chain
    .then(run)
    .then(
      () => undefined,
      (error: unknown) => {
        void errorFileLog('audio', 'command-failed', { cmd, error: String(error) })
        onFail?.()
      },
    )
}

/** 要回执的命令（预载、释放文件）：排在已经发出的命令后面发，但后面的命令不等它，预载可能要好几秒 */
function request<T>(run: () => Promise<T>): Promise<T> {
  return chain.then(run)
}

function ensureBridge() {
  if (bridged) return
  bridged = true
  const w = typeof window === 'undefined' ? null : window
  // HMR 防叠加：模块重载先撤掉旧模块的监听。listen 是异步的，旧代次晚到的注销句柄当场用掉，不入表
  w?.__audio_event_unlisten?.()
  const gen = w ? (w.__audio_event_gen = (w.__audio_event_gen ?? 0) + 1) : 0
  // 包一层再调 listen：它同步抛出的话也落进下面的失败分支，链照样是好的
  chain = Promise.resolve().then(() => listenTauri<AudioEngineEvent>(AUDIO_EVENT, event => route(event.payload))).then(
    unlisten => {
      if (!w) return
      if (w.__audio_event_gen !== gen) {
        unlisten()
        return
      }
      w.__audio_event_unlisten = unlisten
    },
    (error: unknown) => {
      void errorFileLog('audio', 'listen-failed', { error: String(error) })
    },
  )
  // 引擎默认满音量，这边默认 0.8，一启动就对齐。之后直接写 volume ref（不经 setVolume）也会下发
  watch(volume, value => send(() => audioSetVolume(value), 'audio_set_volume'), { immediate: true })
  watch(playing, on => (on ? startTicker() : stopTicker()))
}

// ── 进度插值 ──

function tick() {
  if (playing.value && lastSample.advancing && seekPending === 0) {
    const value = lastSample.position + (performance.now() - lastSample.at) / 1000
    progress.value = duration.value > 0 ? Math.min(duration.value, value) : value
  }
  rafId = requestAnimationFrame(tick)
}

function startTicker() {
  if (rafId !== null || typeof requestAnimationFrame !== 'function') return
  rafId = requestAnimationFrame(tick)
}

function stopTicker() {
  if (rafId === null) return
  cancelAnimationFrame(rafId)
  rafId = null
}

function setSample(position: number, advancing: boolean) {
  lastSample = { position, at: performance.now(), advancing }
  progress.value = position
}

// ── 镜像维护 ──

export function normalizeBufferedRanges(ranges: BufferedRange[], mediaDuration: number): BufferedRange[] {
  if (!Number.isFinite(mediaDuration) || mediaDuration <= 0) return []
  const normalized = ranges
    .filter(range => Number.isFinite(range.start) && Number.isFinite(range.end))
    .map(range => ({
      start: Math.max(0, Math.min(mediaDuration, range.start)),
      end: Math.max(0, Math.min(mediaDuration, range.end)),
    }))
    .filter(range => range.end > range.start)
    .sort((a, b) => a.start - b.start)

  const merged: BufferedRange[] = []
  for (const range of normalized) {
    const previous = merged[merged.length - 1]
    if (previous && range.start <= previous.end + 0.05) {
      previous.end = Math.max(previous.end, range.end)
    } else {
      merged.push({ ...range })
    }
  }
  return merged
}

function resetBufferState() {
  buffering.value = false
  bufferedRanges.value = []
}

/** 这次播放没了（停止或出错）：镜像全部归位 */
function clearPlayback() {
  current.value = null
  armed.clear()
  seekPending = 0
  playing.value = false
  loading.value = false
  seekable.value = null
  resetBufferState()
  setSample(0, false)
  duration.value = 0
}

/**
 * 不出声的就绪：预载模式（autoStart=false）或加载期间被暂停的，格式一探出来就算落地，位置落到起播点并发 onStarted。
 * playerStore 靠 onStarted 消费待定位、复位熔断计数，静音落地这条路缺了它，旧的待定位会一直挂着
 */
function landIfReady(p: Playback) {
  if (p.startedFired || !p.loaded || (p.autoStart && !p.intentPaused)) return
  p.startedFired = true
  if (p.startAt > 0 && seekPending === 0) setSample(p.startAt, false)
  p.onStarted?.()
}

/** 用户否决权：在途的结束/错误赶上用户刚按了暂停，这次不自动前进 */
function consumeUserVeto(): boolean {
  if (!suppressPendingAutoAdvance) return false
  suppressPendingAutoAdvance = false
  void debugFileLog('audio', 'auto-advance-suppressed-by-pause')
  return true
}

function route(event: AudioEngineEvent) {
  if (event.kind === 'deviceChanged') {
    void debugFileLog('audio', 'device-changed')
    return
  }
  if (event.kind === 'advanced') {
    onAdvanced(event.from, event.to, event.duration, event.seekable)
    return
  }
  const p = current.value
  // 不是当前这次播放的一律丢：换歌之后旧的那次还会陆续报上来
  if (!p || event.playbackId !== p.id) return
  switch (event.kind) {
    case 'loaded':
      p.loaded = true
      p.seekable = event.seekable
      seekable.value = event.seekable
      loading.value = false
      if (event.duration !== null) duration.value = event.duration
      void debugFileLog('audio', 'loaded', { duration: event.duration, seekable: event.seekable })
      landIfReady(p)
      return
    case 'started':
      p.sounded = true
      buffering.value = false
      // 出声的那一刻用户也许刚按了暂停，暂停命令随后就到引擎，界面别跳回播放
      playing.value = !p.intentPaused
      if (seekPending === 0) setSample(event.position, true)
      if (!p.startedFired) {
        p.startedFired = true
        void debugFileLog('audio', 'started', { progress: event.position })
        p.onStarted?.()
      }
      return
    case 'position':
      // 只管进度。playing 不跟它走：等缓冲时引擎会报不在走，那不等于暂停，界面不该来回跳
      if (seekPending === 0) setSample(event.position, event.playing)
      return
    case 'paused':
      // 暂停在结束、出错之前生效了：不会再有在途的结束，否决位作废，之后出错照常前进
      suppressPendingAutoAdvance = false
      if (p.intentPaused) {
        playing.value = false
        buffering.value = false
      }
      if (seekPending === 0) setSample(event.position, false)
      return
    case 'seeked':
      seekPending = Math.max(0, seekPending - 1)
      if (seekPending === 0) setSample(event.position, false)
      return
    case 'seekRejected': {
      // 引擎没接下这次定位（来源不可定位）：进度回到引擎实际位置，能力置 false，通知 playerStore
      seekPending = Math.max(0, seekPending - 1)
      if (event.reason === 'unseekable') {
        p.seekable = false
        seekable.value = false
      }
      setSample(event.position, p.startedFired && !p.intentPaused)
      void debugFileLog('audio', 'seek-rejected', { position: event.position, reason: event.reason })
      p.onSeekRejected?.({ position: event.position, reason: event.reason })
      return
    }
    case 'buffering':
      buffering.value = true
      void debugFileLog('audio', 'buffering', { position: progress.value.toFixed(2) })
      return
    case 'bufferingRecovered':
      buffering.value = false
      void debugFileLog('audio', 'buffering-recovered', { ranges: bufferedRanges.value.length })
      return
    case 'bufferedRanges':
      bufferedRanges.value = normalizeBufferedRanges(
        event.ranges.map(([start, end]) => ({ start, end })),
        duration.value,
      )
      return
    case 'ended':
      // 顺序模式放到队尾的话这次播放留着：之后按播放由引擎从头放
      playing.value = false
      buffering.value = false
      setSample(0, false)
      void debugFileLog('audio', 'ended')
      if (consumeUserVeto()) return
      onEndCallback?.()
      return
    case 'error': {
      const failure: PlaybackFailure = { sounded: p.sounded, position: progress.value, code: event.code }
      clearPlayback()
      void debugFileLog('audio', 'error', { code: event.code, sounded: failure.sounded })
      if (consumeUserVeto()) return
      p.onLoadError?.(failure)
      return
    }
    default: {
      const exhaustive: never = event
      return exhaustive
    }
  }
}

/** 无缝越过拼接点：预排的那首已经在响，当前换成它，再通知那次预排的主人 */
function onAdvanced(from: number, to: number, nextDuration: number | null, nextSeekable: boolean) {
  const p = current.value
  const next = armed.get(to)
  if (!p || p.id !== from || !next) return
  for (const id of armed.keys()) {
    if (id <= to) armed.delete(id)
  }
  current.value = {
    id: to,
    autoStart: true,
    onLoadError: next.onLoadError,
    startAt: 0,
    loaded: true,
    seekable: nextSeekable,
    startedFired: true,
    sounded: true,
    intentPaused: p.intentPaused,
  }
  seekable.value = nextSeekable
  // 发给上一首的定位，引擎越过之后按 id 丢了，不会再有对应的 seeked
  seekPending = 0
  loading.value = false
  resetBufferState()
  duration.value = nextDuration ?? 0
  setSample(0, !p.intentPaused)
  // 拼接那一瞬用户按了暂停：命令是发给上一首的，引擎已经换到这首、按 id 丢了。补发给这首，当场停
  if (p.intentPaused) {
    playing.value = false
    send(() => audioPause(to, false), 'audio_pause')
  } else {
    playing.value = true
  }
  void debugFileLog('audio', 'advanced', { duration: nextDuration })
  next.onAdvanced()
}

export function useAudioPlayer() {
  ensureBridge()

  /** 加载并播放。挂着同一来源的预载就直接接管它解好的开头（引擎那边按路径或地址认） */
  function play(source: AudioSource, options: PlayOptions) {
    const id = ++nextId
    const startAt = options.startAt !== undefined && options.startAt > 0 ? options.startAt : 0
    current.value = {
      id,
      autoStart: options.autoStart,
      onLoadError: options.onLoadError,
      onStarted: options.onStarted,
      onSeekRejected: options.onSeekRejected,
      startAt,
      loaded: false,
      seekable: source.kind === 'file' ? true : null,
      startedFired: false,
      sounded: false,
      intentPaused: false,
    }
    seekable.value = current.value.seekable
    armed.clear()
    seekPending = 0
    // 旧歌的暂停表态随旧歌作废
    suppressPendingAutoAdvance = false
    playing.value = false
    loading.value = true
    resetBufferState()
    // 进度不动：会话恢复时 playerStore 先摆好了显示值
    setSample(progress.value, false)
    void debugFileLog('audio', 'load-start', { kind: source.kind, startAt, autoStart: options.autoStart })
    send(() => audioPlay(id, source, startAt, options.autoStart), 'audio_play', () => {
      // 命令没送到引擎（引擎线程没了这类）：当成这次加载失败
      const p = current.value
      if (p?.id !== id) return
      const failure: PlaybackFailure = { sounded: false, position: progress.value, code: 'source' }
      clearPlayback()
      p.onLoadError?.(failure)
    })
  }

  /**
   * 程序化暂停（在线 MV 代按、落地兑现静音），没有用户否决权，开着淡入淡出也是当场停。
   * 还没出声的也照样下给引擎：引擎记住"就绪后不出声"，加载照常静默进行，一声都不会漏
   */
  function pause() {
    const p = current.value
    if (!p) return
    playing.value = false
    buffering.value = false
    p.intentPaused = true
    landIfReady(p)
    send(() => audioPause(p.id, false), 'audio_pause')
  }

  /**
   * 用户按下的暂停：playerStore 的 togglePlay 暂停分支与 pausePlayback 专用入口。
   *
   * 与 pause() 的区别有两条。一是带用户否决权：界面还在播放态时按的，就可能撞上引擎已经放完或出错、事件还在路上，表态压过那次自动前进。
   * 做成独立入口而不是 pause() 的参数：pause() 还被程序化调用，程序化暂停只负责静音、不拥有否决权，否则在线 MV 在这个窗口打开会吞掉自动切歌。
   * 二是开着淡入淡出时淡出再停，淡不淡由引擎判（在响、离结尾够一次淡出）。界面当场按已暂停处理
   */
  function pauseByUser() {
    const p = current.value
    if (!p) return
    if (playing.value) suppressPendingAutoAdvance = true
    playing.value = false
    buffering.value = false
    p.intentPaused = true
    landIfReady(p)
    send(() => audioPause(p.id, true), 'audio_pause')
  }

  /** 继续播放。暂停淡出到一半就撤回淡出、停在结尾就从头放、已经在响不重复，这些由引擎判 */
  function resume() {
    // 用户又要播放：自动前进恢复正常
    suppressPendingAutoAdvance = false
    const p = current.value
    if (!p) return
    p.intentPaused = false
    // 出过声的直接显示播放；还没出过声的等 started，那时才真的有声音
    if (p.sounded) playing.value = true
    send(() => audioResume(p.id), 'audio_resume')
  }

  /**
   * 定位。resumePlayback 为真时顺带继续播放（播完之后定位回开头重播这类），从无声到出声的话开着淡入淡出就淡入。
   *
   * 进度当场写成目标值，之后到 seeked 之前引擎报的进度一律丢掉，所以紧接着同步读 progress 的地方（上一首的回退点、删文件的释放位置、会话进度）读到的就是目标值，不必另存备份。
   * 带恢复的 seek 不清 suppressPendingAutoAdvance：那个位挡的是这一首在途的结束/错误，对重播来说是过期事件，清了等于让迟到的结束把刚重播的歌又切走
   */
  function seek(time: number, resumePlayback = true) {
    const p = current.value
    if (!p) return
    seekPending += 1
    setSample(time, false)
    if (!p.startedFired) p.startAt = time
    if (resumePlayback) {
      p.intentPaused = false
      if (p.sounded) playing.value = true
    }
    send(() => audioSeek(p.id, time, resumePlayback), 'audio_seek')
  }

  function setVolume(v: number) {
    volume.value = Math.max(0, Math.min(1, v))
  }

  /** 淡入淡出开关，playerStore 按设置同步。关掉时引擎把正在走的渐变当场走到头 */
  function setFadeEnabled(enabled: boolean) {
    send(() => audioSetFade(enabled), 'audio_set_fade')
  }

  /**
   * mode = 'fade-out' 只给切歌用（playerStore.playTrack 入口）：正在响的那首淡出后退场，新歌等它淡完再起播，两首不重叠。
   * 其余调用点一律立刻断（默认）：删文件前的释放必须当场放掉句柄，清空队列、出错收尾也没有"淡出"这回事。立刻断的同时连还在淡出的上一首一并掐掉
   */
  function stop(mode: 'cut' | 'fade-out' = 'cut') {
    send(() => audioStop(mode === 'fade-out'), 'audio_stop')
    clearPlayback()
  }

  function onEnd(callback: () => void) {
    onEndCallback = callback
  }

  /** 显示预热：只摆进度与时长的展示值，不碰引擎。会话恢复后进度条能显示上次位置 */
  function primeDisplay(progressSec: number, durationSec: number) {
    resetBufferState()
    setSample(progressSec, false)
    duration.value = durationSec
  }

  /**
   * 预载一个来源：引擎打开它、网络歌按"秒数 × 码率"下开头、解好第一块放着，之后 play 同一来源时直接接管。
   * bitrate 是每秒比特数（插件给的 br），不知道就 null。order 是这首在预载带里的位置（0 是下一首、1 是上一首，往后按距离），网络歌在引擎里的下载优先级按它排：当前这首先下完，余下的带宽按位置分。就绪时为 true；失败、被释放、就绪前被接管时为 false
   */
  function prepareStandby(source: AudioSource, bitrate: number | null, order: number): Promise<boolean> {
    return request<boolean>(() => audioPrepare(source, DEFAULT_PRELOAD_SECONDS, bitrate, order)).catch((error: unknown) => {
      void errorFileLog('audio', 'prepare-failed', { error: String(error) })
      return false
    })
  }

  /** 只留 keep 里的预载（键是本地路径或网络地址，值是它在预载带里的新位置），其余放掉，留下的按新位置重排下载优先级。预载范围移动、开关关掉时调 */
  function releaseStandbys(keep: ReadonlyMap<string, number>) {
    send(() => audioReleasePrepared([...keep].map(([key, order]) => ({ key, order }))), 'audio_release_prepared')
  }

  /** 单独放掉一份预载 */
  function dropStandby(key: string) {
    send(() => audioDropPrepared(key), 'audio_drop_prepared')
  }

  /**
   * 删本地文件前调：引擎里所有打开过这个文件的解码线程都退出、句柄放掉之后才 resolve。
   * 引擎没在时限内放掉的话记错误日志后照样 resolve，删除照常去试，删不掉走那边的恢复
   */
  async function releaseFile(path: string): Promise<void> {
    try {
      await request<void>(() => audioReleaseFile(path))
    } catch (error) {
      void errorFileLog('audio', 'release-file-failed', { error: String(error) })
    }
  }

  /** 预排无缝下一首，传 null 撤销。只在开着播放预载时排，由 playerStore 判 */
  function armNext(next: ArmedNext | null) {
    if (!current.value) return
    if (next === null) {
      send(() => audioArmNext(null), 'audio_arm_next')
      return
    }
    const id = ++nextId
    armed.set(id, next)
    send(() => audioArmNext({ playbackId: id, source: next.source }), 'audio_arm_next')
    void debugFileLog('audio', 'arm-next', { kind: next.source.kind })
  }

  return {
    playing,
    progress,
    duration,
    volume,
    loading,
    buffering,
    bufferedRanges,
    seekable,
    hasTrack,
    play,
    pause,
    pauseByUser,
    resume,
    seek,
    setVolume,
    setFadeEnabled,
    stop,
    onEnd,
    primeDisplay,
    prepareStandby,
    releaseStandbys,
    dropStandby,
    releaseFile,
    armNext,
  }
}
