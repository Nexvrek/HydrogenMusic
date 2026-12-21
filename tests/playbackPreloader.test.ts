import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Track } from '@/types/track'
import type { StreamInfo } from '@/types/cloudProvider'
import type { AudioSource } from '@/types/audioSource'
import {
  createPlaybackPreloader,
  PRELOAD_EXPIRY_SAFETY_MS,
  PRELOAD_SETTLE_TIMEOUT_MS,
  PRELOAD_STREAM_TTL_MS,
  type PreloaderDeps,
} from '@/services/playbackPreloader'

function local(id: string): Track {
  return { id, title: id, artist: 'x', album: 'x', duration: 180, filePath: `C:\\m\\${id}.flac`, source: 'local' }
}

function cloud(id: string): Track {
  return { id, title: id, artist: 'x', album: 'x', duration: 180, filePath: '', source: 'demo' }
}

function stream(id: string, expiresAt?: number | null): StreamInfo {
  return {
    url: `https://cdn/${id}`,
    br: 320000,
    type: 'mp3',
    size: null,
    level: 'exhigh',
    ...(expiresAt === undefined ? {} : { expiresAt }),
  }
}

/** 引擎认预载用的键：本地是路径，网络是地址 */
function keyOf(source: AudioSource): string {
  return source.kind === 'file' ? source.path : source.url
}

/** 手动控制的 Promise：测试决定它什么时候、以什么结果落地 */
function deferred<T>() {
  let resolve: (value: T) => void = () => {}
  const promise = new Promise<T>(r => { resolve = r })
  return { promise, resolve }
}

/** 让排在微任务里的调度链跑完 */
const flush = async () => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve()
}

let clock = 0
let standbyReady: Map<string, ReturnType<typeof deferred<boolean>>>
let cloudResults: Map<string, ReturnType<typeof deferred<StreamInfo | null>>>

const deps = {
  entryKey: vi.fn((track: Track) => `${track.source}:${track.id}`),
  localPath: vi.fn((track: Track) => (track.filePath === '' ? null : track.filePath)),
  resolveCloud: vi.fn((track: Track) => {
    const pending = deferred<StreamInfo | null>()
    cloudResults.set(track.id, pending)
    return pending.promise
  }),
  prepareStandby: vi.fn((source: AudioSource, _bitrate: number | null, _order: number) => {
    const key = keyOf(source)
    const existing = standbyReady.get(key)
    if (existing) return existing.promise
    const pending = deferred<boolean>()
    standbyReady.set(key, pending)
    return pending.promise
  }),
  // 与引擎同一个契约：被释放的预载，等它就绪的那一方当场拿到 false
  releaseStandbys: vi.fn((keep: ReadonlyMap<string, number>) => {
    for (const [key, pending] of standbyReady) {
      if (keep.has(key)) continue
      pending.resolve(false)
      standbyReady.delete(key)
    }
  }),
  dropStandby: vi.fn((key: string) => {
    standbyReady.get(key)?.resolve(false)
    standbyReady.delete(key)
  }),
  onPreparedChange: vi.fn(),
  now: () => clock,
} satisfies PreloaderDeps

const prepared = () => deps.prepareStandby.mock.calls.map(([source]) => keyOf(source))

describe('播放预载调度', () => {
  beforeEach(() => {
    clock = 0
    standbyReady = new Map()
    cloudResults = new Map()
    vi.clearAllMocks()
  })

  // 插件调用在宿主那边逐个排队，这里并发只会把用户切歌时那次取流挤得更靠后；本地也一样一首一首来，别同时抢带宽
  it('按预载带的顺序一首一首准备，上一首就绪了才动下一首', async () => {
    const preloader = createPlaybackPreloader(deps)
    preloader.sync([local('b'), local('c')], true)
    await flush()
    expect(prepared()).toEqual(['C:\\m\\b.flac'])

    standbyReady.get('C:\\m\\b.flac')?.resolve(true)
    await flush()
    expect(prepared()).toEqual(['C:\\m\\b.flac', 'C:\\m\\c.flac'])
  })

  it('本地歌交给引擎的是文件路径，不带码率；云端带上插件给的码率；都带上在预载带里的位置', async () => {
    const preloader = createPlaybackPreloader(deps)
    preloader.sync([local('b'), cloud('y')], true)
    await flush()
    standbyReady.get('C:\\m\\b.flac')?.resolve(true)
    await flush()
    cloudResults.get('y')?.resolve(stream('y'))
    await flush()
    expect(deps.prepareStandby.mock.calls).toEqual([
      [{ kind: 'file', path: 'C:\\m\\b.flac' }, null, 0],
      [{ kind: 'url', url: 'https://cdn/y' }, 320000, 1],
    ])
  })

  // 引擎按位置定下载优先级（下一首最先）：换了歌，留下来的预载在新带里的位置变了，要跟着重排
  it('留下的预载按在新带里的位置交给引擎', async () => {
    const preloader = createPlaybackPreloader(deps)
    preloader.sync([local('b'), local('c')], true)
    await flush()
    standbyReady.get('C:\\m\\b.flac')?.resolve(true)
    await flush()
    standbyReady.get('C:\\m\\c.flac')?.resolve(true)
    await flush()
    preloader.sync([local('c'), local('d'), local('b')], false)
    expect(deps.releaseStandbys).toHaveBeenLastCalledWith(new Map([['C:\\m\\b.flac', 2], ['C:\\m\\c.flac', 0]]))
  })

  it('云端先取流，拿到地址再预载；取不到的这一轮不再试', async () => {
    const preloader = createPlaybackPreloader(deps)
    preloader.sync([cloud('x'), cloud('y')], true)
    await flush()
    expect(deps.resolveCloud).toHaveBeenCalledTimes(1)
    expect(prepared()).toEqual([])

    cloudResults.get('x')?.resolve(null) // 放不了 / 说不清
    await flush()
    expect(deps.resolveCloud).toHaveBeenCalledTimes(2)
    cloudResults.get('y')?.resolve(stream('y'))
    await flush()
    expect(prepared()).toEqual(['https://cdn/y'])

    // 同一个带再同步一次（比如暂停又继续）：x 不再去取，y 已经有了、复用
    preloader.sync([cloud('x'), cloud('y')], true)
    await flush()
    expect(deps.resolveCloud).toHaveBeenCalledTimes(2)
  })

  it('引擎预载失败的，这一轮不再重建', async () => {
    const preloader = createPlaybackPreloader(deps)
    preloader.sync([local('b')], true)
    await flush()
    standbyReady.get('C:\\m\\b.flac')?.resolve(false)
    await flush()
    standbyReady.clear()

    preloader.sync([local('b')], true)
    await flush()
    expect(deps.prepareStandby).toHaveBeenCalledTimes(1)
    expect(deps.onPreparedChange).not.toHaveBeenCalled()
  })

  // 已经备好的那份可能被无缝预排接管走了，再发一次预载就是同一首在引擎里开两遍
  it('备好之后再同步不再重发预载', async () => {
    const preloader = createPlaybackPreloader(deps)
    preloader.sync([local('b')], true)
    await flush()
    standbyReady.get('C:\\m\\b.flac')?.resolve(true)
    await flush()

    preloader.sync([local('b')], true)
    await flush()
    expect(deps.prepareStandby).toHaveBeenCalledTimes(1)
  })

  it('备好了才报就绪、才给预排看；之前只有地址不算', async () => {
    const preloader = createPlaybackPreloader(deps)
    preloader.sync([cloud('x')], true)
    await flush()
    cloudResults.get('x')?.resolve(stream('x'))
    await flush()
    expect(preloader.peekPrepared(cloud('x'))).toBeNull()
    expect(deps.onPreparedChange).not.toHaveBeenCalled()

    standbyReady.get('https://cdn/x')?.resolve(true)
    await flush()
    expect(deps.onPreparedChange).toHaveBeenCalledTimes(1)
    expect(preloader.peekPrepared(cloud('x'))).toEqual({ source: { kind: 'url', url: 'https://cdn/x' }, stream: stream('x') })
    // 只看不拿：切歌认领照样拿得到
    expect(preloader.takeStream(cloud('x'))).toEqual({ kind: 'ready', stream: stream('x') })
  })

  // 备好的离开预载带（换了歌、库里刚把它标灰）：它若正被预排着，预排得跟着撤，所以放掉时也要通知
  it('备好的被放掉时通知预排重算，没备好的放掉不通知', async () => {
    const preloader = createPlaybackPreloader(deps)
    preloader.sync([local('b'), local('c')], true)
    await flush()
    standbyReady.get('C:\\m\\b.flac')?.resolve(true)
    await flush()
    expect(deps.onPreparedChange).toHaveBeenCalledTimes(1)

    // b 已备好、c 还在准备：带里只剩 c，b 被放掉
    preloader.sync([local('c')], false)
    expect(deps.onPreparedChange).toHaveBeenCalledTimes(2)
    expect(preloader.peekPrepared(local('b'))).toBeNull()

    preloader.sync([], false)
    await flush()
    expect(deps.onPreparedChange).toHaveBeenCalledTimes(2)
  })

  it('备好的那份被作废（文件要交出去删除）也通知', async () => {
    const preloader = createPlaybackPreloader(deps)
    preloader.sync([local('b')], true)
    await flush()
    standbyReady.get('C:\\m\\b.flac')?.resolve(true)
    await flush()
    preloader.discard('C:\\m\\b.flac')
    expect(deps.onPreparedChange).toHaveBeenCalledTimes(2)
    expect(preloader.peekPrepared(local('b'))).toBeNull()
  })

  it('过了保质期的不给预排', async () => {
    const preloader = createPlaybackPreloader(deps)
    preloader.sync([cloud('x')], true)
    await flush()
    cloudResults.get('x')?.resolve(stream('x'))
    await flush()
    standbyReady.get('https://cdn/x')?.resolve(true)
    await flush()

    clock += PRELOAD_STREAM_TTL_MS
    expect(preloader.peekPrepared(cloud('x'))).toBeNull()
  })

  it('按插件给的 expiresAt 判新鲜度：安全余量外可认领，进了余量就作废并放掉预载', async () => {
    const preloader = createPlaybackPreloader(deps)
    const expiresAt = clock + PRELOAD_EXPIRY_SAFETY_MS + 1000
    preloader.sync([cloud('x')], true)
    await flush()
    cloudResults.get('x')?.resolve(stream('x', expiresAt))
    await flush()
    standbyReady.get('https://cdn/x')?.resolve(true)
    await flush()

    clock = expiresAt - PRELOAD_EXPIRY_SAFETY_MS - 1
    expect(preloader.peekPrepared(cloud('x'))).not.toBeNull()
    expect(preloader.takeStream(cloud('x'))).toEqual({ kind: 'ready', stream: stream('x', expiresAt) })
  })

  it('expiresAt 进入安全余量即过期：takeStream 返回 null 并 dropStandby，peekPrepared 不给', async () => {
    const preloader = createPlaybackPreloader(deps)
    const expiresAt = clock + PRELOAD_EXPIRY_SAFETY_MS + 1000
    preloader.sync([cloud('x')], true)
    await flush()
    cloudResults.get('x')?.resolve(stream('x', expiresAt))
    await flush()
    standbyReady.get('https://cdn/x')?.resolve(true)
    await flush()

    clock = expiresAt - PRELOAD_EXPIRY_SAFETY_MS
    expect(preloader.peekPrepared(cloud('x'))).toBeNull()
    expect(preloader.takeStream(cloud('x'))).toBeNull()
    expect(deps.dropStandby).toHaveBeenCalledWith('https://cdn/x')
  })

  it('按 expiresAt 过期的条目在 sync 时放掉并重新取流', async () => {
    const preloader = createPlaybackPreloader(deps)
    const expiresAt = clock + PRELOAD_EXPIRY_SAFETY_MS + 1000
    preloader.sync([cloud('x')], true)
    await flush()
    cloudResults.get('x')?.resolve(stream('x', expiresAt))
    await flush()

    clock = expiresAt - PRELOAD_EXPIRY_SAFETY_MS
    preloader.sync([cloud('x')], true)
    expect(deps.releaseStandbys).toHaveBeenLastCalledWith(new Map())
    await flush()
    expect(deps.resolveCloud).toHaveBeenCalledTimes(2)
  })

  it('expiresAt 缺失或 null 时回退 PRELOAD_STREAM_TTL_MS', async () => {
    const preloader = createPlaybackPreloader(deps)
    preloader.sync([cloud('x')], true)
    await flush()
    cloudResults.get('x')?.resolve(stream('x', null))
    await flush()
    standbyReady.get('https://cdn/x')?.resolve(true)
    await flush()

    clock = PRELOAD_STREAM_TTL_MS - 1
    expect(preloader.peekPrepared(cloud('x'))).not.toBeNull()
    expect(preloader.takeStream(cloud('x'))).toEqual({ kind: 'ready', stream: stream('x', null) })
  })

  it('取流返回时就已经过期：fillBand 不拿失效地址去排引擎预载', async () => {
    clock = 100_000
    const preloader = createPlaybackPreloader(deps)
    preloader.sync([cloud('x')], true)
    await flush()
    cloudResults.get('x')?.resolve(stream('x', clock + PRELOAD_EXPIRY_SAFETY_MS - 1))
    await flush()
    expect(deps.prepareStandby).not.toHaveBeenCalled()
    expect(deps.onPreparedChange).not.toHaveBeenCalled()
  })

  // 换了歌，原来的邻居不再是邻居：它缓冲的数据当场放掉，正在跑的那一轮也让位，不再接着准备旧带里剩下的
  it('预载带变了：不在新带里的放掉，旧的那一轮不再往下走', async () => {
    const preloader = createPlaybackPreloader(deps)
    preloader.sync([local('b'), local('c'), local('e')], true)
    await flush()
    standbyReady.get('C:\\m\\b.flac')?.resolve(true)
    await flush()

    // 旧的一轮正等着 c 就绪时带换成了 d
    preloader.sync([local('d')], true)
    expect(deps.releaseStandbys).toHaveBeenLastCalledWith(new Map())
    standbyReady.get('C:\\m\\c.flac')?.resolve(true)
    await flush()
    // e 是旧带里的，不再准备；新带的 d 接着来
    expect(prepared()).toEqual(['C:\\m\\b.flac', 'C:\\m\\c.flac', 'C:\\m\\d.flac'])

    // 还在带里的留着
    standbyReady.get('C:\\m\\d.flac')?.resolve(true)
    await flush()
    preloader.sync([local('d'), local('e')], false)
    expect(deps.releaseStandbys).toHaveBeenLastCalledWith(new Map([['C:\\m\\d.flac', 0]]))
  })

  // 连按下一首时带一次次地换，排在链上还没开跑的旧轮次一首都不该碰
  it('连着两次同步，只准备后一次的带', async () => {
    const preloader = createPlaybackPreloader(deps)
    preloader.sync([local('b')], true)
    preloader.sync([local('c')], true)
    await flush()
    expect(prepared()).toEqual(['C:\\m\\c.flac'])
  })

  // 当前曲还没就绪、或用户暂停着：不去抢带宽，但离开带的照样放掉
  it('fill 为 false 时只放不补', async () => {
    const preloader = createPlaybackPreloader(deps)
    preloader.sync([local('b')], false)
    await flush()
    expect(deps.prepareStandby).not.toHaveBeenCalled()
    expect(deps.releaseStandbys).toHaveBeenCalledWith(new Map())
  })

  it('切歌认领：取好的地址直接给，认领过就从账上划掉', async () => {
    const preloader = createPlaybackPreloader(deps)
    preloader.sync([cloud('x')], true)
    await flush()
    cloudResults.get('x')?.resolve(stream('x'))
    await flush()

    // 同步给，不是 Promise：认领到接管之间不能让出去
    expect(preloader.takeStream(cloud('x'))).toEqual({ kind: 'ready', stream: stream('x') })
    expect(preloader.takeStream(cloud('x'))).toBeNull()
  })

  // 用户切到的正好是正在预载取流的那首：接上那一次，不再排第二次队
  it('正在取的，认领到的就是那一次取流本身', async () => {
    const preloader = createPlaybackPreloader(deps)
    preloader.sync([cloud('x')], true)
    await flush()

    const claimed = preloader.takeStream(cloud('x'))
    if (claimed?.kind !== 'pending') throw new Error(`应认领到正在进行的取流，实际 ${JSON.stringify(claimed)}`)
    cloudResults.get('x')?.resolve(stream('x'))
    await expect(claimed.promise).resolves.toEqual(stream('x'))
    expect(deps.resolveCloud).toHaveBeenCalledTimes(1)
  })

  // 平台播放地址会过期：接管一个失效的地址，开头那段放得出来，往后要数据时才断
  it('过了保质期的地址不给，引擎里的预载一并放掉', async () => {
    const preloader = createPlaybackPreloader(deps)
    preloader.sync([cloud('x')], true)
    await flush()
    cloudResults.get('x')?.resolve(stream('x'))
    await flush()

    clock += PRELOAD_STREAM_TTL_MS
    expect(preloader.takeStream(cloud('x'))).toBeNull()
    expect(deps.dropStandby).toHaveBeenCalledWith('https://cdn/x')
  })

  // 暂停了很久再继续：带没变，但备着的地址已经过了保质期，丢掉重新取一份，切过去时才接得上
  it('同步时过了保质期的放掉重取', async () => {
    const preloader = createPlaybackPreloader(deps)
    preloader.sync([cloud('x')], true)
    await flush()
    cloudResults.get('x')?.resolve(stream('x'))
    await flush()

    clock += PRELOAD_STREAM_TTL_MS
    preloader.sync([cloud('x')], true)
    expect(deps.releaseStandbys).toHaveBeenLastCalledWith(new Map())
    await flush()
    expect(deps.resolveCloud).toHaveBeenCalledTimes(2)
  })

  it('没预载过的、预载失败的认领不到', async () => {
    const preloader = createPlaybackPreloader(deps)
    expect(preloader.takeStream(cloud('x'))).toBeNull()
    preloader.sync([cloud('x')], true)
    await flush()
    cloudResults.get('x')?.resolve(null)
    await flush()
    expect(preloader.takeStream(cloud('x'))).toBeNull()
  })

  // 本地文件要交出去删除：引擎里的预载放掉，删除等待期间带再同步也不许重建去开那个文件
  it('discard 之后放掉且这一轮不再重建，也不再给预排', async () => {
    const preloader = createPlaybackPreloader(deps)
    preloader.sync([local('b')], true)
    await flush()
    standbyReady.get('C:\\m\\b.flac')?.resolve(true)
    await flush()

    preloader.discard('C:\\m\\b.flac')
    expect(deps.dropStandby).toHaveBeenCalledWith('C:\\m\\b.flac')
    expect(preloader.peekPrepared(local('b'))).toBeNull()
    standbyReady.clear()
    preloader.sync([local('b')], true)
    await flush()
    expect(deps.prepareStandby).toHaveBeenCalledTimes(1)
  })

  describe('迟迟不就绪', () => {
    beforeEach(() => vi.useFakeTimers())
    afterEach(() => vi.useRealTimers())

    // 网络慢的那首别挡着后面的：它自己留着继续加载，调度先去准备下一首
    it('等满时限就去准备下一首', async () => {
      const preloader = createPlaybackPreloader(deps)
      preloader.sync([local('b'), local('c')], true)
      await flush()
      expect(prepared()).toEqual(['C:\\m\\b.flac'])

      await vi.advanceTimersByTimeAsync(PRELOAD_SETTLE_TIMEOUT_MS - 1)
      expect(prepared()).toEqual(['C:\\m\\b.flac'])
      await vi.advanceTimersByTimeAsync(1)
      expect(prepared()).toEqual(['C:\\m\\b.flac', 'C:\\m\\c.flac'])
    })

    it('等超时了才就绪的那首照样算备好', async () => {
      const preloader = createPlaybackPreloader(deps)
      preloader.sync([local('b'), local('c')], true)
      await flush()
      await vi.advanceTimersByTimeAsync(PRELOAD_SETTLE_TIMEOUT_MS)
      standbyReady.get('C:\\m\\b.flac')?.resolve(true)
      await flush()
      expect(deps.onPreparedChange).toHaveBeenCalledTimes(1)
      expect(preloader.peekPrepared(local('b'))).toEqual({ source: { kind: 'file', path: 'C:\\m\\b.flac' }, stream: null })
    })
  })
})
