import { beforeEach, describe, expect, it, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
// 类型注解在运行前就被抹掉，所以 vi.hoisted 提升到 import 之上也拿得到，用 import type 保证擦除
import type { AppDataLoad } from '@/services/appData'
import type { LegacyLikeData, LikeData } from '@/types/like'

// loadAppData 的返回类型绑在生产签名上，不让它按默认返回值推成单一状态。
// 推窄了的话四态里除 missing 之外全要靠断言才喂得进来，而那些断言会把"合法的另一态"和"故意的坏数据"写成同一个样子，读的人分不出来。
// 生产侧是 loadAppData<LikeData>，这里跟着写 LikeData
const mocks = vi.hoisted(() => ({
  loadAppData: vi.fn(async (): Promise<AppDataLoad<LikeData>> => ({ status: 'missing' })),
  saveAppData: vi.fn(async () => true),
  // 真签名的返回是 string | null，null 表示备份本身也失败了，那是个合法结果不是异常
  backupAppData: vi.fn(
    async (name: string, label: string): Promise<string | null> => `${name}.${label}.bak`,
  ),
  registerFlush: vi.fn(),
  errorFileLog: vi.fn(),
  usable: [] as { id: string }[],
}))

vi.mock('@/services/appData', () => ({
  loadAppData: mocks.loadAppData,
  saveAppData: mocks.saveAppData,
  backupAppData: mocks.backupAppData,
}))
vi.mock('@/services/flushRegistry', () => ({ registerFlush: mocks.registerFlush }))
vi.mock('@/utils/debug', () => ({
  DEBUG: false,
  errorFileLog: mocks.errorFileLog,
  debugFileLog: vi.fn(),
}))
vi.mock('@/stores/pluginRegistryStore', () => ({
  usePluginRegistryStore: () => ({ usable: mocks.usable }),
}))

import { useLikeStore } from '@/stores/likeStore'
import type { CloudProvider } from '@/types/cloudProvider'
import type { CloudTrackVM } from '@/types/cloudTrack'
import type { CloudTrackSnapshot } from '@/types/track'

// 造数据的工厂一律写返回类型标注：生产类型加字段时失败点钉在这一处，不写就散到二十多个调用点上，而且是以"缺字段"的形式一处处报
function cloudTrack(id: string, source = 'demo'): CloudTrackVM {
  return {
    id,
    source,
    title: `曲目${id}`,
    artist: '歌手',
    album: '专辑',
    duration: 100,
    coverUrl: 'http://cover',
    artists: [{ id: 'a1', name: '歌手' }],
    albumInfo: { id: 'al1', name: '专辑' },
    qualitySr: {},
    // 能不能播由插件说了算，这两个字段是插件返回时带的。默认给能播，与生产侧"缺字段即可播"那条 fail-open 规则同向
    playable: true,
    unplayableReason: null,
  }
}

/**
 * 喂一份"磁盘上读到的"原始数据。读入边界的职责就是迁移旧格式、丢掉坏数据，所以这里必然越过 loadAppData 的名义类型：老版本结构、缺字段的快照、纯垃圾都得能喂进来。
 * 越界只在这个函数里发生一次，用例读起来就是"盘上是这么一份东西"，而不是每处随手一个断言，那样"合法的另一态"和"故意的坏数据"会长成同一个样子
 */
function loadsRaw(data: unknown) {
  mocks.loadAppData.mockResolvedValue({ status: 'loaded', data } as AppDataLoad<LikeData>)
}

/**
 * 喂一份结构合法的旧版本数据。旧格式有具名类型，所以这里能被完整检查。
 * 与 loadsRaw 的区别就是这个：那个是"盘上可能是任何东西"，这个是"盘上是一份规规矩矩的老文件"。
 * 两者分开，读用例的人一眼能看出这条测的是迁移还是容错
 */
function loadsLegacy(data: LegacyLikeData) {
  mocks.loadAppData.mockResolvedValue({ status: 'loaded', data } as unknown as AppDataLoad<LikeData>)
}

/** 落盘形状的云端快照。云端键必须有它撑着才会被读入边界收下（孤儿键一律丢） */
function snap(key: string): CloudTrackSnapshot {
  const [source, id] = key.split(':')
  return {
    id,
    source,
    title: `曲目${id}`,
    artist: '歌手',
    album: '专辑',
    duration: 100,
    coverUrl: '',
    artists: [],
    albumInfo: null,
  }
}

/** 一批键的快照池，省得每条迁移用例手写 */
function snaps(...keys: string[]) {
  return Object.fromEntries(keys.map(key => [key, snap(key)]))
}

/** 只实现 importFrom 用得上的那几个字段 */
function provider(id: string, accountId: string, tracks: ReturnType<typeof cloudTrack>[]) {
  return {
    platformId: id,
    loggedIn: true,
    userProfile: { id: accountId, nickname: 'u', avatarUrl: '' },
    capabilities: { likeImport: true },
    getLikedTracks: vi.fn(async () => tracks),
  } as unknown as CloudProvider
}

beforeEach(() => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
  mocks.loadAppData.mockResolvedValue({ status: 'missing' as const })
  mocks.saveAppData.mockResolvedValue(true)
  mocks.usable = [{ id: 'demo' }]
})

describe('喜欢名单', () => {
  it('导入进来的歌在本地取消就是取消', async () => {
    const like = useLikeStore()
    await like.hydrate()
    await like.importFrom(provider('demo', 'u1', [cloudTrack('1'), cloudTrack('2')]))

    expect(like.isLiked({ id: '1', source: 'demo' })).toBe(true)
    like.toggle({ id: '1', source: 'demo' })

    expect(like.isLiked({ id: '1', source: 'demo' })).toBe(false)
    expect(like.isLiked({ id: '2', source: 'demo' })).toBe(true)
  })

  // 喜欢列表里的"从列表移除"走这条。用户在那个位置的意图是确定的，不能用 toggle，状态被别处改过时它会反过来把歌加回去
  it('unlike 是确定取消，重复调用幂等', async () => {
    const like = useLikeStore()
    await like.hydrate()
    like.toggle({ id: 'a', source: 'local' })

    like.unlike({ id: 'a', source: 'local' })
    expect(like.isLiked({ id: 'a', source: 'local' })).toBe(false)

    like.unlike({ id: 'a', source: 'local' })
    expect(like.isLiked({ id: 'a', source: 'local' })).toBe(false)
  })

  // 用户按下导入表达的就是"把云端那份并进来"，他知道那首歌在里面，复活是他要的
  it('取消过的歌重新导入会回来', async () => {
    const like = useLikeStore()
    await like.hydrate()
    const tracks = [cloudTrack('1')]
    await like.importFrom(provider('demo', 'u1', tracks))

    like.unlike({ id: '1', source: 'demo' })
    await like.importFrom(provider('demo', 'u1', tracks))

    expect(like.isLiked({ id: '1', source: 'demo' })).toBe(true)
  })

  it('本地曲目不需要任何云端参与', async () => {
    const like = useLikeStore()
    await like.hydrate()

    like.toggle({ id: 'a', source: 'local' })
    expect(like.isLiked({ id: 'a', source: 'local' })).toBe(true)
    like.toggle({ id: 'a', source: 'local' })
    expect(like.isLiked({ id: 'a', source: 'local' })).toBe(false)
  })

  it('批量喜欢稳定去重，已有项不挪位', async () => {
    const like = useLikeStore()
    await like.hydrate()
    like.like(cloudTrack('old'))

    const count = like.likeMany([cloudTrack('new1'), cloudTrack('old'), cloudTrack('new1'), cloudTrack('new2')])

    expect(count).toBe(2)
    expect([...like.likedKeys]).toEqual(['demo:old', 'demo:new1', 'demo:new2'])
  })
})

describe('本地名单说了算', () => {
  it('取消后再喜欢就是喜欢', async () => {
    const like = useLikeStore()
    await like.hydrate()
    await like.importFrom(provider('demo', 'u1', [cloudTrack('1')]))

    like.toggle({ id: '1', source: 'demo' })
    like.toggle({ id: '1', source: 'demo' })

    expect(like.isLiked({ id: '1', source: 'demo' })).toBe(true)
  })

  it('重新喜欢把曲目挪到最近端，不停在最早的导入位置', async () => {
    const like = useLikeStore()
    await like.hydrate()
    await like.importFrom(provider('demo', 'u1', [cloudTrack('1'), cloudTrack('2')]))

    like.unlike({ id: '1', source: 'demo' })
    like.like(cloudTrack('1'))

    // 取消是真删，重新喜欢就是一次新加入，落在末端；展示反转后回到顶部
    expect([...like.likedKeys]).toEqual(['demo:2', 'demo:1'])
  })

  it('本地喜欢过的歌不会因为云端列表里没有它而消失', async () => {
    const like = useLikeStore()
    await like.hydrate()

    like.toggle(cloudTrack('99'))
    // 云端列表压根没有 99
    await like.importFrom(provider('demo', 'u1', [cloudTrack('1')]))

    expect(like.isLiked({ id: '99', source: 'demo' })).toBe(true)
  })
})

// 导入只合并不删，这是"读进来然后本地说了算"的实现方式
describe('导入', () => {
  it('多个账号的喜欢并进同一份名单', async () => {
    const like = useLikeStore()
    await like.hydrate()
    await like.importFrom(provider('demo', 'u1', [cloudTrack('1')]))
    await like.importFrom(provider('demo', 'u2', [cloudTrack('2')]))

    // 转到本地了就以歌曲唯一性为准，从哪个账号导进来的不再是本地要记的事
    expect([...like.likedKeys]).toEqual(['demo:1', 'demo:2'])
  })

  it('云端删掉的歌本地照样留着', async () => {
    const like = useLikeStore()
    await like.hydrate()
    await like.importFrom(provider('demo', 'u1', [cloudTrack('1'), cloudTrack('2')]))
    await like.importFrom(provider('demo', 'u1', [cloudTrack('2')]))

    expect(like.isLiked({ id: '1', source: 'demo' })).toBe(true)
    expect(like.isLiked({ id: '2', source: 'demo' })).toBe(true)
  })

  it('已有成员不挪位，新歌追加到末端', async () => {
    const like = useLikeStore()
    await like.hydrate()
    await like.importFrom(provider('demo', 'u1', [cloudTrack('1'), cloudTrack('2')]))
    await like.importFrom(provider('demo', 'u1', [cloudTrack('2'), cloudTrack('3')]))

    expect([...like.likedKeys]).toEqual(['demo:1', 'demo:2', 'demo:3'])
  })

  it('报的是真正新增的条数，不是这次拿回来多少', async () => {
    const like = useLikeStore()
    await like.hydrate()
    const tracks = [cloudTrack('1'), cloudTrack('2')]

    expect(await like.importFrom(provider('demo', 'u1', tracks))).toEqual({ status: 'merged', count: 2 })
    expect(await like.importFrom(provider('demo', 'u1', [...tracks, cloudTrack('3')])))
      .toEqual({ status: 'merged', count: 1 })
  })

  // 整桶覆盖会让这首歌静默消失：批量收藏对"已经在桶里"的歌不留任何本地记号，桶一换它就两头落空
  it('批量收藏过的歌不会在下次导入时消失', async () => {
    const like = useLikeStore()
    await like.hydrate()
    await like.importFrom(provider('demo', 'u1', [cloudTrack('1')]))
    like.likeMany([cloudTrack('1'), cloudTrack('2')])

    await like.importFrom(provider('demo', 'u1', []))

    expect(like.isLiked({ id: '1', source: 'demo' })).toBe(true)
    expect(like.isLiked({ id: '2', source: 'demo' })).toBe(true)
  })

  it('未登录或不支持导入的插件直接拒绝，名单不动', async () => {
    const like = useLikeStore()
    await like.hydrate()
    like.like(cloudTrack('1'))
    const offline = { ...provider('demo', 'u1', []), loggedIn: false } as CloudProvider

    const result = await like.importFrom(offline)

    expect(result).toEqual({ status: 'failed' })
    expect([...like.likedKeys]).toEqual(['demo:1'])
  })

  it('插件抛错时名单不动，并留下可排查的日志', async () => {
    const like = useLikeStore()
    await like.hydrate()
    like.like(cloudTrack('1'))
    const broken = provider('demo', 'u1', [])
    vi.mocked(broken.getLikedTracks!).mockRejectedValue(new Error('boom'))

    const result = await like.importFrom(broken)

    expect(result).toEqual({ status: 'failed' })
    expect([...like.likedKeys]).toEqual(['demo:1'])
    expect(mocks.errorFileLog).toHaveBeenCalled()
  })

  // 作废与"读到了一份没有新歌的列表"必须分开：混成一个会让读取中断被报成"都已存在"
  it('provider 生命周期作废报 voided，不是空列表', async () => {
    const like = useLikeStore()
    await like.hydrate()
    await like.importFrom(provider('demo', 'u1', [cloudTrack('1')]))
    const stale = provider('demo', 'u1', [])
    vi.mocked(stale.getLikedTracks!).mockResolvedValue(null)

    expect(await like.importFrom(stale)).toEqual({ status: 'voided' })
    expect([...like.likedKeys]).toEqual(['demo:1'])
    // 真的读到一份空列表是另一回事，那是 merged
    expect(await like.importFrom(provider('demo', 'u1', []))).toEqual({ status: 'merged', count: 0 })
  })

  // 请求发出时还没有这次取消，回来时不能拿旧结果盖掉更晚的用户意图
  it('导入在途时取消的歌，那次导入不把它并回来', async () => {
    const like = useLikeStore()
    await like.hydrate()
    const track = cloudTrack('1')
    let release: (() => void) | null = null
    const slow = provider('demo', 'u1', [track])
    vi.mocked(slow.getLikedTracks!).mockImplementation(
      () => new Promise(resolve => { release = () => resolve([track]) }),
    )

    const pending = like.importFrom(slow)
    like.like(track)
    like.unlike(track) // 导入还没返回，用户先取消了
    release!()
    expect(await pending).toEqual({ status: 'merged', count: 0 })
    expect(like.isLiked(track)).toBe(false)

    // 这不是墓碑：导入全部结束后用户再点一次导入，照样能把它带回来
    expect(await like.importFrom(provider('demo', 'u1', [track]))).toEqual({ status: 'merged', count: 1 })
    expect(like.isLiked(track)).toBe(true)
  })

  // 多插件是串行 await 的：拿"在途请求数"当边界会在插件之间归零，用户在 A 在途时的取消就挡不住随后才发出的 B。取消意图该盖住的是"这一次导入"整个用户动作
  it('多插件串行导入时，取消意图盖住整轮而不是单次请求', async () => {
    const like = useLikeStore()
    await like.hydrate()
    const track = cloudTrack('1')
    let releaseA: (() => void) | null = null
    const slowA = provider('plugA', 'u1', [])
    vi.mocked(slowA.getLikedTracks!).mockImplementation(
      () => new Promise(resolve => { releaseA = () => resolve([]) }),
    )
    const laterB = provider('demo', 'u1', [track])

    const done = like.withImportSession(async () => {
      const a = like.importFrom(slowA)
      like.like(track)
      like.unlike(track) // A 还在途，用户先取消
      releaseA!()
      await a
      // B 的请求到这一刻才发出：它比取消更晚，但属于同一次导入动作
      return like.importFrom(laterB)
    })

    expect(await done).toEqual({ status: 'merged', count: 0 })
    expect(like.isLiked(track)).toBe(false)

    // 会话结束即失效，下一次导入照常把它带回来
    expect(await like.importFrom(provider('demo', 'u1', [track]))).toEqual({ status: 'merged', count: 1 })
    expect(like.isLiked(track)).toBe(true)
  })
})

// 插件不在场时列表还得看得见，这是"喜欢是本地数据"的直接体现。
// 两种插件状态分开建 store：mock 出来的 usable 是普通数组不具响应性，同一个 computed 内改它不会重算（真实环境那是 pinia computed，会）
describe('云端曲目的展示快照', () => {
  async function seeded() {
    const like = useLikeStore()
    await like.hydrate()
    await like.importFrom(provider('demo', 'u1', [cloudTrack('1')]))
    return like
  }

  it('插件在场时条目可用', async () => {
    mocks.usable = [{ id: 'demo' }]
    const like = await seeded()

    expect(like.likedCloudTracks).toHaveLength(1)
    expect(like.likedCloudTracks[0].unavailable).toBeUndefined()
  })

  it('插件停用后条目保留并标成不可用', async () => {
    mocks.usable = []
    const like = await seeded()

    expect(like.likedCloudTracks).toHaveLength(1)
    expect(like.likedCloudTracks[0].unavailable).toBe('missing')
    // 元数据来自本地快照，不需要插件在场也能显示
    expect(like.likedCloudTracks[0].title).toBe('曲目1')
  })

  // 快照要留结构化 id，不然喜欢列表里的歌手和专辑就是两列死文本
  it('留下结构化歌手与专辑供跳转用', async () => {
    const like = useLikeStore()
    await like.hydrate()
    await like.importFrom(provider('demo', 'u1', [cloudTrack('1')]))

    const [vm] = like.likedCloudTracks
    expect(vm.artists).toEqual([{ id: 'a1', name: '歌手' }])
    expect(vm.albumInfo).toEqual({ id: 'al1', name: '专辑' })
  })

  it('老快照缺这两个字段时退化成跳不动，不炸', async () => {
    loadsRaw({
      version: 1,
      cloudBases: { 'demo:u1': { keys: ['demo:9'], syncedAt: '2026-07-31T00:00:00Z' } },
      added: [],
      removed: [],
      // 旧快照的形状：没有 artists / albumInfo
      cloudTracks: {
        'demo:9': {
          id: '9',
          source: 'demo',
          title: '老歌',
          artist: '歌手',
          album: '专辑',
          duration: 100,
          coverUrl: '',
        },
      },
    })
    const like = useLikeStore()
    await like.hydrate()

    const [vm] = like.likedCloudTracks
    expect(vm.title).toBe('老歌')
    expect(vm.artists).toEqual([])
    expect(vm.albumInfo).toBeNull()
  })

  it('本地曲目不进云端快照', async () => {
    const like = useLikeStore()
    await like.hydrate()

    like.toggle({ id: 'a', source: 'local' })

    expect(like.likedCloudTracks).toHaveLength(0)
  })
})

describe('持久化', () => {
  it('读取失败时不进入可保存态，flush 不会拿空数据覆盖原文件', async () => {
    // 临时 IO 错误那一态带着原因，不是空壳
    mocks.loadAppData.mockResolvedValue({ status: 'unavailable', error: '磁盘读取失败' })
    const like = useLikeStore()
    await like.hydrate()

    expect(like.saveFailed).toBe(true)
    expect(await like.flush()).toBe(false)
    expect(mocks.saveAppData).not.toHaveBeenCalled()
  })

  it('内容没变不重复写盘', async () => {
    const like = useLikeStore()
    await like.hydrate()
    like.toggle({ id: 'a', source: 'local' })

    await like.flush()
    expect(mocks.saveAppData).toHaveBeenCalledTimes(1)
    await like.flush()
    expect(mocks.saveAppData).toHaveBeenCalledTimes(1)
  })

  it('落盘失败置位可见状态', async () => {
    const like = useLikeStore()
    await like.hydrate()
    mocks.saveAppData.mockResolvedValue(false)

    like.toggle({ id: 'a', source: 'local' })
    await like.flush()

    expect(like.saveFailed).toBe(true)
  })

  it('结构损坏（keys 为 null）备份后重置，可正常保存', async () => {
    // likedKeys 迭代 null 会直接抛不可迭代异常，导致本地库首屏渲染失败
    loadsRaw({
      version: 1,
      cloudBases: { 'demo:u1': { keys: null, syncedAt: 'x' } },
      added: [],
      removed: [],
      cloudTracks: {},
    })
    const like = useLikeStore()
    await like.hydrate()

    expect(mocks.backupAppData).toHaveBeenCalledWith('like', 'invalid')
    expect(like.recoveryNotice).toContain('已重置')
    expect(like.likedCount).toBe(0)
    like.toggle({ id: 'a', source: 'local' })
    expect(await like.flush()).toBe(true)
  })

  it('备份重置后立即写回一版规范文件，崩溃也不会让下次启动静默当首次使用', async () => {
    loadsRaw({ version: 1, cloudBases: {}, added: 'junk', removed: [], cloudTracks: {} })
    const like = useLikeStore()
    await like.hydrate()

    // 原文件已改名备份、原位置空着，而空状态不触发 watcher：hydrate 必须主动补写，否则正常退出前崩溃会让下次启动读到 missing、本次的恢复现场无从谈起
    expect(mocks.saveAppData).toHaveBeenCalledTimes(1)
    // 写回的必须是规范空快照，不是残缺或旧数据
    const [name, payload] = mocks.saveAppData.mock.calls[0] as unknown as [string, {
      version: number; keys: string[]; cloudTracks: object
    }]
    expect(name).toBe('like')
    expect(payload).toEqual({ version: 2, keys: [], cloudTracks: {} })
  })

  it('更高版本数据备份后重置，不静默降写', async () => {
    // 来自更高版本的文件：结构我们不认识，字段也可能多出来
    loadsRaw({ version: 3, keys: [], cloudTracks: {}, futureField: 1 })
    const like = useLikeStore()
    await like.hydrate()

    expect(mocks.backupAppData).toHaveBeenCalledWith('like', 'v3')
    expect(like.recoveryNotice).toContain('更新的程序版本')
  })

  it('备份失败转只读且真源不可信，不动原文件', async () => {
    loadsRaw({ version: 1, cloudBases: {}, added: 'junk', removed: [], cloudTracks: {} })
    mocks.backupAppData.mockResolvedValue(null)
    const like = useLikeStore()
    await like.hydrate()

    expect(like.saveFailed).toBe(true)
    expect(like.loadFailed).toBe(true)
    expect(await like.flush()).toBe(false)
    expect(mocks.saveAppData).not.toHaveBeenCalled()
  })

  it('原型属性名与非法形状的 trackKey 在读入边界被滤掉', async () => {
    loadsLegacy({
      version: 1,
      cloudBases: { 'demo:u1': { keys: ['toString', 'demo:1'], syncedAt: 'x' } },
      added: ['constructor', 'local:a'],
      removed: ['local:'],
      cloudTracks: snaps('demo:1'),
    })
    const like = useLikeStore()
    await like.hydrate()

    // toString/constructor（无冒号）与 local:（空 id）都不是合法 trackKey，留着会让 likedCloudTracks 从对象原型链上读出函数造出假曲目
    expect(like.isLiked({ id: 'a', source: 'local' })).toBe(true)
    expect(like.likedCount).toBe(2) // demo:1 + local:a
  })

  // 名单里的云端键没有快照撑着就画不出条目，却照样计进 likedCount、让心形显示已喜欢，而正常 UI 里根本找不到它去取消。歌单与喜欢都要拒掉这种孤儿键
  it('没有快照撑着的云端成员键在读入边界被丢掉', async () => {
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded' as const,
      data: { version: 2, keys: ['demo:1', 'demo:ghost', 'local:a'], cloudTracks: snaps('demo:1') },
    })
    const like = useLikeStore()
    await like.hydrate()

    expect([...like.likedKeys]).toEqual(['demo:1', 'local:a'])
    // 计数与列表长度必须对得上，否则界面自相矛盾
    expect(like.likedCount).toBe(2)
    expect(like.likedCloudTracks).toHaveLength(1)
  })

  it('原型属性名桶键整桶丢弃，不打到对象原型上', async () => {
    // JSON.parse 造名为 __proto__ 的自有属性（字面量写法会走 setter），贴近真实读入路径；
    // constructor 的危险在读取端（未 shadow 时读出 Function 真值），同一守卫拒掉
    loadsRaw(
      JSON.parse(
        '{"version":1,"cloudBases":{"__proto__":{"keys":["demo:1"],"syncedAt":"x"},'
        + '"constructor":{"keys":["demo:3"],"syncedAt":"x"},'
        + '"demo:u1":{"keys":["demo:2"],"syncedAt":"y"}},"added":[],"removed":[],'
        + '"cloudTracks":{"demo:1":{"id":"1","source":"demo","title":"a","artist":"b","album":"c",'
        + '"duration":1,"coverUrl":"","artists":[],"albumInfo":null},'
        + '"demo:2":{"id":"2","source":"demo","title":"a","artist":"b","album":"c",'
        + '"duration":1,"coverUrl":"","artists":[],"albumInfo":null},'
        + '"demo:3":{"id":"3","source":"demo","title":"a","artist":"b","album":"c",'
        + '"duration":1,"coverUrl":"","artists":[],"albumInfo":null}}}',
      ),
    )
    const like = useLikeStore()
    await like.hydrate()

    // 危险桶整个丢掉（bases[bucket] 的赋值会打到原型 setter 让它静默消失），正常桶不受影响
    expect(like.isLiked({ id: '2', source: 'demo' })).toBe(true)
    expect(like.isLiked({ id: '1', source: 'demo' })).toBe(false)
    expect(like.isLiked({ id: '3', source: 'demo' })).toBe(false)
    expect(({} as Record<string, unknown>).keys).toBeUndefined() // 原型未被污染
  })

  it('老格式读入后由启动后的首个防抖周期写回规范化结果，用户零操作也落盘', async () => {
    loadsRaw({
      version: 1,
      cloudBases: { 'demo:u1': { keys: ['demo:9'], syncedAt: 'x' } },
      added: [],
      removed: [],
      // 旧快照的形状：没有 artists / albumInfo，所以这份数据连旧格式的类型都不满足
      cloudTracks: {
        'demo:9': { id: '9', source: 'demo', title: '老歌', artist: '歌手', album: '专辑', duration: 100, coverUrl: '' },
      },
    })
    vi.useFakeTimers()
    try {
      const like = useLikeStore()
      await like.hydrate()

      // hydrate 的赋值已把 watcher 排进微任务队列，回调跑时 hydrated 已置位，防抖窗口走完迁移结果就该落盘：把清洗结果登记成"已落盘"会让这次写被内容去重跳过，磁盘永远停在旧格式、每次启动重复清洗
      await vi.advanceTimersByTimeAsync(600)
      expect(mocks.saveAppData).toHaveBeenCalledTimes(1)
      const [, payload] = mocks.saveAppData.mock.calls[0] as unknown as [string, {
        version: number
        keys: string[]
        cloudTracks: Record<string, { artists: unknown; albumInfo: unknown }>
      }]
      // 落盘的必须已经是折好的名单，否则每次启动都重新迁移一遍
      expect(payload.version).toBe(2)
      expect(payload.keys).toEqual(['demo:9'])
      expect(payload.cloudTracks['demo:9'].artists).toEqual([])
      expect(payload.cloudTracks['demo:9'].albumInfo).toBeNull()
      // 写回后基线已建立，退出 flush 不再重复写
      expect(await like.flush()).toBe(true)
      expect(mocks.saveAppData).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('playable 与原因的矛盾组合在读入边界归一（可播带原因、不可播空原因）', async () => {
    loadsLegacy({
      version: 1,
      cloudBases: { 'demo:u1': { keys: ['demo:9', 'demo:8', 'demo:7'], syncedAt: 'x' } },
      added: [],
      removed: [],
      cloudTracks: {
        // 插件入口只保留 playable===false 且非空的原因，前两个组合只能是外部改出来的：可播带原因让列表不压暗却显示不可播文案，空原因穿过下游 ?? 兜底弹无正文通知。
        // 第三条是合法组合，归一不能把真实原因也扫掉
        'demo:9': {
          id: '9', source: 'demo', title: '歌', artist: 'a', album: 'b', duration: 1, coverUrl: '',
          artists: [], albumInfo: null,
          playable: true, unplayableReason: '仅限会员',
        },
        'demo:8': {
          id: '8', source: 'demo', title: '歌八', artist: 'a', album: 'b', duration: 1, coverUrl: '',
          artists: [], albumInfo: null,
          playable: false, unplayableReason: '',
        },
        'demo:7': {
          id: '7', source: 'demo', title: '歌七', artist: 'a', album: 'b', duration: 1, coverUrl: '',
          artists: [], albumInfo: null,
          playable: false, unplayableReason: '无版权',
        },
      },
    })
    const like = useLikeStore()
    await like.hydrate()

    const nine = like.likedCloudTracks.find(t => t.id === '9')!
    expect(nine.playable).toBe(true)
    expect(nine.unplayableReason).toBeNull()
    const eight = like.likedCloudTracks.find(t => t.id === '8')!
    expect(eight.playable).toBe(false)
    expect(eight.unplayableReason).toBeNull()
    const seven = like.likedCloudTracks.find(t => t.id === '7')!
    expect(seven.playable).toBe(false)
    expect(seven.unplayableReason).toBe('无版权')
  })

  it('老格式折成名单时按桶同步时间排，不依赖对象键序', async () => {
    // 键名字母序在前的桶 syncedAt 更晚：Rust JSON 往返会按键名重排对象属性，迁移出来的顺序必须能从数据本身推出来，不然用户现有的排布会被打乱
    loadsLegacy({
      version: 1,
      cloudBases: {
        'aplug:u': { keys: ['aplug:1'], syncedAt: '2026-08-02T00:00:00Z' },
        'zplug:u': { keys: ['zplug:1'], syncedAt: '2026-08-01T00:00:00Z' },
      },
      added: [],
      removed: [],
      cloudTracks: snaps('aplug:1', 'zplug:1'),
    })
    const like = useLikeStore()
    await like.hydrate()

    expect([...like.likedKeys]).toEqual(['zplug:1', 'aplug:1'])
  })

  it('老格式折成名单：桶与 added 取并集，墓碑减掉', async () => {
    loadsRaw({
      version: 1,
      cloudBases: { 'demo:u1': { keys: ['demo:1', 'demo:2'], syncedAt: '2026-07-29T00:00:00Z' } },
      added: ['local:a'],
      removed: ['demo:1'],
      cloudTracks: snaps('demo:1', 'demo:2'),
    })
    const like = useLikeStore()
    await like.hydrate()

    expect([...like.likedKeys]).toEqual(['demo:2', 'local:a'])
  })

  // 旧的有效集对重复键是"最后出现的位置赢"，折算必须照搬：一首早年导入过、后来用户又显式喜欢过的歌，在旧列表里显示在顶部（自然序末端），折完不能掉回底部
  it('老格式折成名单时重复键取最后出现的位置', async () => {
    loadsLegacy({
      version: 1,
      cloudBases: {
        'demo:u1': { keys: ['demo:1', 'demo:2', 'demo:3'], syncedAt: '2026-07-29T00:00:00Z' },
        'demo:u2': { keys: ['demo:1'], syncedAt: '2026-07-30T00:00:00Z' },
      },
      // 跨桶重复要跟到较近同步的那个桶，桶与 added 重复要跟到 added
      added: ['demo:2'],
      removed: [],
      cloudTracks: snaps('demo:1', 'demo:2', 'demo:3'),
    })
    const like = useLikeStore()
    await like.hydrate()

    // 只 add 不先 delete 的话 Set 对已有键是无操作，顺序会停在 1、2、3
    expect([...like.likedKeys]).toEqual(['demo:3', 'demo:1', 'demo:2'])
  })

  // 迁移是一次性的：折完之后墓碑不存在了，重新导入会把当年取消过的歌带回来
  it('迁移后重新导入会把老墓碑挡过的歌带回来', async () => {
    loadsRaw({
      version: 1,
      cloudBases: { 'demo:u1': { keys: ['demo:1'], syncedAt: '2026-07-29T00:00:00Z' } },
      added: [],
      removed: ['demo:1'],
      cloudTracks: snaps('demo:1'),
    })
    const like = useLikeStore()
    await like.hydrate()
    expect(like.isLiked({ id: '1', source: 'demo' })).toBe(false)

    await like.importFrom(provider('demo', 'u1', [cloudTrack('1')]))
    expect(like.isLiked({ id: '1', source: 'demo' })).toBe(true)
  })

  it('新格式 hydrate 后能读出来', async () => {
    mocks.loadAppData.mockResolvedValue({
      status: 'loaded' as const,
      data: { version: 2, keys: ['demo:1', 'local:a'], cloudTracks: snaps('demo:1') },
    })
    const like = useLikeStore()
    await like.hydrate()

    expect([...like.likedKeys]).toEqual(['demo:1', 'local:a'])
  })
})
