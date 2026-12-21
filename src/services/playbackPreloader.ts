// 播放预载调度（实例型，由 playerStore 建一份）：按预载带的顺序一首一首准备，云端先取流，再让引擎打开来源、把开头解好放着。
// 只管准备哪些、按什么顺序、什么时候放手，不碰播放状态。切歌时 playerStore 来这里认领取好的流地址，引擎按路径或地址接管预载；无缝预排也从这里拿"已经备好的下一首"
import type { Track } from '@/types/track'
import type { StreamInfo } from '@/types/cloudProvider'
import type { AudioSource } from '@/types/audioSource'
import { debugFileLog, errorFileLog } from '@/utils/debug'

/**
 * 云端预载的地址多久之后不再接管。插件给了 expiresAt 时按真实过期时间判，这里只是插件不回报时的兜底假设值：
 * 接管一个已经失效的地址，开头缓冲的那段放得出来，往后要数据时才断，比切歌时多等一下难受得多
 */
export const PRELOAD_STREAM_TTL_MS = 10 * 60 * 1000

/** 认领到起播、再到引擎建立连接期间的余量：离过期不足这么多就当作已经过期 */
export const PRELOAD_EXPIRY_SAFETY_MS = 30_000

/** 一份预载迟迟不就绪（网络慢）时最多等多久就去准备下一首。它本身留着继续加载，只是不再挡着后面的 */
export const PRELOAD_SETTLE_TIMEOUT_MS = 15_000

export interface PreloaderDeps {
  /** 预载条目的身份。云端要带上音质档位：换了档位就是另一个地址，旧的不能拿来用 */
  entryKey: (track: Track) => string
  /** 本地曲目的文件路径，没有时 null */
  localPath: (track: Track) => string | null
  /** 云端取流。放不了、说不清、出错一律给 null 且不抛：预载不报错，交给真正播放时那条路去报 */
  resolveCloud: (track: Track) => Promise<StreamInfo | null>
  /** 让引擎预载一个来源，bitrate 是每秒比特数（插件给的 br），不知道就 null；order 是它在预载带里的位置，网络歌的下载优先级按它排 */
  prepareStandby: (source: AudioSource, bitrate: number | null, order: number) => Promise<boolean>
  /** 引擎里的预载按来源键（本地路径或网络地址）认，值是它在预载带里的新位置 */
  releaseStandbys: (keep: ReadonlyMap<string, number>) => void
  dropStandby: (sourceKey: string) => void
  /** 备好的那几首变了：有一首在引擎里解好了开头，或者备好的被放掉、作废了。无缝预排只认备好的，靠它重算（排上新的、撤掉已经不在的） */
  onPreparedChange: () => void
  now: () => number
}

type ResolvingEntry = { status: 'resolving'; promise: Promise<StreamInfo | null> }
/**
 * 来源定下来了。sourceKey 是引擎认预载用的键（本地路径或网络地址），建条目时算一次存下；stream 为 null 的是本地曲目，不过期。
 * prepared 是引擎回过"开头解好了"：之后的 sync 不再重发预载命令，无缝预排也只认它
 */
type ReadyEntry = {
  status: 'ready'
  source: AudioSource
  sourceKey: string
  stream: StreamInfo | null
  preparedAt: number
  prepared: boolean
}
/** 这一轮不再试：取不到流、引擎预载失败、文件正在交出去删除 */
type FailedEntry = { status: 'failed' }
type Entry = ResolvingEntry | ReadyEntry | FailedEntry

/**
 * 切歌时认领到的预载结果。取好的同步交出去：认领到引擎接管之间不能有 await，让出去的空隙里 watcher 会先按新的预载带同步，把刚认领、还没接管的预载当成离开预载带放掉，切过去又从头加载（真机踩过）
 */
export type PreloadClaim =
  | { kind: 'ready'; stream: StreamInfo }
  /** 还在取：给的就是那一次取流本身。这时引擎那边本来就还没开始预载，等它不会丢任何东西 */
  | { kind: 'pending'; promise: Promise<StreamInfo | null> }

/** 已经备好的一首：引擎那边开头解好了，预排它的话越过拼接点时第一帧就在 */
export interface PreparedEntry {
  source: AudioSource
  /** 云端的流信息（码率、实际档位），本地为 null */
  stream: StreamInfo | null
}

export interface PlaybackPreloader {
  /**
   * 预载带变了（换歌、队列变、开关或档位变）。不在带里的条目连同引擎里的预载当场放掉；fill 为 true 时按带的顺序补齐，为 false 时只放不补（当前曲还没就绪、或用户暂停着，别跟它抢带宽）
   */
  sync: (band: readonly Track[], fill: boolean) => void
  /**
   * 切歌时认领这首云端曲目的预载结果：取好的地址同步给，正在取的给那次取流本身，别再排一次队。
   * 没预载过、过了保质期、预载失败的给 null，走正常取流
   */
  takeStream: (track: Track) => PreloadClaim | null
  /** 只看不拿：这首已经备好就给出它的来源与流信息（没过保质期），给无缝预排用 */
  peekPrepared: (track: Track) => PreparedEntry | null
  /** 某个来源不许再用（本地文件要交出去删除，键是文件路径）：放掉引擎里的预载，这一轮也不再重建 */
  discard: (sourceKey: string) => void
}

function settleWithin(ready: Promise<boolean>, ms: number): Promise<boolean | 'timeout'> {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve('timeout'), ms)
    void ready.then(value => {
      clearTimeout(timer)
      resolve(value)
    })
  })
}

export function createPlaybackPreloader(deps: PreloaderDeps): PlaybackPreloader {
  const entries = new Map<string, Entry>()
  // 每次 sync 递增。准备循环每过一个 await 都比对（等预载结果那一下在下一圈开头比），带变了就让位给新的一轮。
  // 等预载结果之后那几行只按条目身份记账：引擎说这个来源打不开，这一轮不再试，带变了也照样成立
  let syncGen = 0
  // 准备循环串成一条：插件调用在宿主那边是逐个排队执行的，这里并发只会把用户切歌时那次取流挤得更靠后
  let worker: Promise<void> = Promise.resolve()

  function isFresh(entry: ReadyEntry): boolean {
    if (entry.stream === null) return true
    const expiresAt = entry.stream.expiresAt
    if (typeof expiresAt === 'number' && Number.isFinite(expiresAt) && expiresAt > 0) {
      return deps.now() < expiresAt - PRELOAD_EXPIRY_SAFETY_MS
    }
    return deps.now() - entry.preparedAt < PRELOAD_STREAM_TTL_MS
  }

  function startEntry(track: Track, key: string): Entry {
    if (track.source === 'local') {
      const path = deps.localPath(track)
      const entry: Entry = path === null
        ? { status: 'failed' }
        : { status: 'ready', source: { kind: 'file', path }, sourceKey: path, stream: null, preparedAt: deps.now(), prepared: false }
      entries.set(key, entry)
      return entry
    }
    const promise = deps.resolveCloud(track)
    const entry: ResolvingEntry = { status: 'resolving', promise }
    entries.set(key, entry)
    // 先于任何等待方登记，所以等这次取流的人醒来时条目已经落定
    void promise.then(stream => {
      // 取流期间离开了预载带、或被别的结果顶掉：这个结果不再记账
      if (entries.get(key) !== entry) return
      entries.set(key, stream === null
        ? { status: 'failed' }
        : {
            status: 'ready',
            source: { kind: 'url', url: stream.url },
            sourceKey: stream.url,
            stream,
            preparedAt: deps.now(),
            prepared: false,
          })
    })
    return entry
  }

  async function fillBand(band: readonly Track[], gen: number) {
    for (const [order, track] of band.entries()) {
      // 代次只在 await 之后会变。这里挡的是两种：上一首等完回来带已经换了；这一轮排在链上还没开跑就已经过时
      if (gen !== syncGen) return
      const key = deps.entryKey(track)
      let entry = entries.get(key) ?? startEntry(track, key)
      if (entry.status === 'resolving') {
        await entry.promise
        if (gen !== syncGen) return
        const settled = entries.get(key)
        if (settled === undefined) continue
        entry = settled
      }
      // 已经备好的不再发：引擎那份还在（无缝预排另开一路，不拿它），重发只是多一趟命令
      if (entry.status !== 'ready' || entry.prepared) continue
      // 取流回来就已经过期（或排队等到过期）：别拿失效地址去排引擎，下次 sync 会按过期删掉重取
      if (!isFresh(entry)) continue
      const preparing = deps.prepareStandby(entry.source, entry.stream?.br ?? null, order)
      // 就绪的记账挂在预载本身上而不是下面的等待上：等超时了去准备下一首，这一首晚些就绪照样算数
      const target: ReadyEntry = entry
      void preparing.then(ok => {
        if (!ok || entries.get(key) !== target) return
        target.prepared = true
        deps.onPreparedChange()
      })
      const ready = await settleWithin(preparing, PRELOAD_SETTLE_TIMEOUT_MS)
      if (ready === false && entries.get(key) === entry) {
        // 引擎预载失败（文件读不了、地址拿不到数据）：这一轮不再试，免得每次 sync 都重建一个注定失败的
        entries.set(key, { status: 'failed' })
        void debugFileLog('preload', 'standby-failed', { source: track.source, order })
        continue
      }
      void debugFileLog('preload', ready === 'timeout' ? 'standby-slow' : 'standby-ready', { source: track.source, order })
    }
  }

  function sync(band: readonly Track[], fill: boolean) {
    const gen = ++syncGen
    // 带里每首的位置，也是它在引擎里的下载优先级（0 是下一首）：换了歌，留下来的也要按新位置重排
    const positions = new Map(band.map((track, index) => [deps.entryKey(track), index]))
    const keep = new Map<string, number>()
    let droppedPrepared = false
    for (const [key, entry] of entries) {
      const position = positions.get(key)
      const expired = entry.status === 'ready' && !isFresh(entry)
      if (position === undefined || expired) {
        // 备好的离开了预载带（比如库里刚把它标灰），它若正被预排着，预排得跟着撤
        if (entry.status === 'ready' && entry.prepared) droppedPrepared = true
        entries.delete(key)
        continue
      }
      if (entry.status === 'ready') keep.set(entry.sourceKey, position)
    }
    deps.releaseStandbys(keep)
    if (droppedPrepared) deps.onPreparedChange()
    if (!fill || band.length === 0) return
    const targets = [...band]
    // 链上唯一的兜底：依赖都承诺不抛，真抛了是 bug。不接住的话这条链从此一直是 rejected，之后每一轮都静默不跑
    worker = worker
      .then(() => fillBand(targets, gen))
      .catch(error => {
        void errorFileLog('preload', 'fill-crashed', { error: String(error) })
      })
  }

  function takeStream(track: Track): PreloadClaim | null {
    const key = deps.entryKey(track)
    const entry = entries.get(key)
    // 本地条目（stream 为 null）没有地址可认领，播放时引擎按文件路径自己接管
    if (entry === undefined || entry.status === 'failed') return null
    if (entry.status === 'resolving') return { kind: 'pending', promise: entry.promise }
    if (entry.stream === null) return null
    entries.delete(key)
    if (!isFresh(entry)) {
      deps.dropStandby(entry.sourceKey)
      return null
    }
    return { kind: 'ready', stream: entry.stream }
  }

  function peekPrepared(track: Track): PreparedEntry | null {
    const entry = entries.get(deps.entryKey(track))
    if (entry?.status !== 'ready' || !entry.prepared || !isFresh(entry)) return null
    return { source: entry.source, stream: entry.stream }
  }

  function discard(sourceKey: string) {
    let droppedPrepared = false
    for (const [key, entry] of entries) {
      if (entry.status === 'ready' && entry.sourceKey === sourceKey) {
        if (entry.prepared) droppedPrepared = true
        entries.set(key, { status: 'failed' })
      }
    }
    deps.dropStandby(sourceKey)
    if (droppedPrepared) deps.onPreparedChange()
  }

  return { sync, takeStream, peekPrepared, discard }
}
