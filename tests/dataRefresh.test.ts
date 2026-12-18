import { beforeEach, describe, expect, it, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'

const mocks = vi.hoisted(() => ({
  loadAppData: vi.fn(async () => ({ status: 'missing' as const })),
  saveAppData: vi.fn(async () => true),
  backupAppData: vi.fn(async (name: string, label: string) => `${name}.${label}.bak`),
  registerFlush: vi.fn(),
  errorFileLog: vi.fn(),
  usable: [] as { id: string; displayName: string; requiresAuth: boolean }[],
  providers: new Map<string, unknown>(),
  libraryTracks: [] as unknown[],
  rescanAll: vi.fn(async () => {}),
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
vi.mock('@/stores/libraryStore', () => ({
  useLibraryStore: () => ({ tracks: mocks.libraryTracks, rescanAll: mocks.rescanAll }),
}))
vi.mock('@/services/cloudProviders', () => ({
  getProvider: (id: string) => mocks.providers.get(id) ?? null,
}))
vi.mock('@tauri-apps/api/core', () => ({
  convertFileSrc: (p: string) => `asset://${p}`,
}))

import {
  BATCH_SIZE,
  refreshAllData,
  STALL_HINT_MS,
  type RefreshProgress,
  type RefreshReport,
} from '@/services/dataRefresh'
import { useLikeStore } from '@/stores/likeStore'
import { usePlaylistStore } from '@/stores/playlistStore'
import type { Track } from '@/types/track'

function cloudTrack(id: string, source = 'demo', extra: Partial<Track> = {}): Track {
  return {
    id,
    title: `曲目${id}`,
    artist: '歌手',
    album: '专辑',
    duration: 100,
    filePath: '',
    source,
    ...extra,
  }
}

interface FakeOptions {
  requiresAuth?: boolean
  loggedIn?: boolean
  /** 每批返回什么。null=这次调用作废；不给就原样回一份改了标题的。
   *  给 Promise 可以把这一批挂住，用来测卡住提示 */
  respond?: (ids: string[], batchIndex: number) => Track[] | null | Promise<Track[] | null>
  /** false=插件没声明 trackDetail，provider 上不该有这个方法 */
  trackDetail?: boolean
}

/** 注册一个假插件，返回它收到的每批 id */
function registerProvider(id: string, displayName: string, options: FakeOptions = {}) {
  const calls: string[][] = []
  const provider: Record<string, unknown> = {
    platformId: id,
    displayName,
    loggedIn: options.loggedIn ?? true,
    toPlayerTrack: (track: Track) => track,
    checkLoginStatus: vi.fn(async () => {}),
  }
  if (options.trackDetail !== false) {
    provider.getTracksByIds = vi.fn(async (ids: string[]) => {
      const index = calls.length
      calls.push(ids)
      if (options.respond) return options.respond(ids, index)
      return ids.map(one => cloudTrack(one, id, { title: `新曲目${one}` }))
    })
  }
  mocks.usable.push({ id, displayName, requiresAuth: options.requiresAuth === true })
  mocks.providers.set(id, provider)
  return calls
}

async function stores() {
  const playlist = usePlaylistStore()
  const like = useLikeStore()
  await playlist.hydrate()
  await like.hydrate()
  return { playlist, like }
}

/** 有没有这么一条点名的报告：说明匹配，且（给了 title 的话）点到了这首 */
function namedReport(reports: RefreshReport[], what: string, title?: string): boolean {
  return reports.some(r => r.kind === 'tracks'
    && r.what.includes(what)
    && (title === undefined || r.tracks.some(t => t.title === title)))
}

/** 有没有整段跳过某个来源的报告 */
function skipReport(reports: RefreshReport[], reason: string): boolean {
  return reports.some(r => r.kind === 'skipped' && r.reason.includes(reason))
}

/** 报告里有没有点到这首歌（不问是哪一条） */
function mentionsTrack(reports: RefreshReport[], title: string): boolean {
  return reports.some(r => r.kind === 'tracks' && r.tracks.some(t => t.title === title))
}

/** 收集进度回调，供"进度必须走满"这类断言用 */
function run() {
  const progress: RefreshProgress[] = []
  return refreshAllData(p => progress.push({ ...p })).then(result => ({ result, progress }))
}

beforeEach(() => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
  mocks.loadAppData.mockResolvedValue({ status: 'missing' as const })
  mocks.saveAppData.mockResolvedValue(true)
  mocks.usable = []
  mocks.providers = new Map()
  mocks.libraryTracks = []
})

describe('刷新集合', () => {
  it('同一首歌在歌单和喜欢里都有，也只查一次', async () => {
    const { playlist, like } = await stores()
    const id = playlist.create('测试')!
    playlist.addTrack(id, cloudTrack('1'))
    playlist.addTrack(id, cloudTrack('2'))
    like.like(cloudTrack('1'))
    const calls = registerProvider('demo', '演示')

    await run()

    expect(calls).toHaveLength(1)
    expect([...calls[0]].sort()).toEqual(['1', '2'])
  })

  it('取消喜欢之后留下的孤儿快照不参与刷新', async () => {
    const { like } = await stores()
    like.like(cloudTrack('1'))
    like.like(cloudTrack('2'))
    // 取消只动 added/removed，快照还留在池里。拿池当集合的话这首会被查回来，然后可能被报进"这几首不可播"，而用户界面上早就看不到它了
    like.unlike(cloudTrack('2'))
    const calls = registerProvider('demo', '演示')

    await run()

    expect(calls).toEqual([['1']])
  })

  it('本地曲目不进集合', async () => {
    const { playlist } = await stores()
    const id = playlist.create('测试')!
    playlist.addTrack(id, { ...cloudTrack('9'), source: 'local', filePath: 'C:/a.flac' })
    playlist.addTrack(id, cloudTrack('1'))
    const calls = registerProvider('demo', '演示')

    await run()

    expect(calls).toEqual([['1']])
  })

  it('按来源分组，各插件各查各的', async () => {
    const { playlist } = await stores()
    const id = playlist.create('测试')!
    playlist.addTrack(id, cloudTrack('1', 'alpha'))
    playlist.addTrack(id, cloudTrack('2', 'beta'))
    const alpha = registerProvider('alpha', '甲')
    const beta = registerProvider('beta', '乙')

    await run()

    expect(alpha).toEqual([['1']])
    expect(beta).toEqual([['2']])
  })
})

describe('分批', () => {
  // 跟着常量走，调批次大小时不用回来改断言
  it('多出一首就多发一批', async () => {
    const { playlist } = await stores()
    const id = playlist.create('测试')!
    for (let i = 0; i < BATCH_SIZE + 1; i += 1) playlist.addTrack(id, cloudTrack(String(i)))
    const calls = registerProvider('demo', '演示')

    await run()

    expect(calls.map(batch => batch.length)).toEqual([BATCH_SIZE, 1])
  })

  it('正好一批不多发', async () => {
    const { playlist } = await stores()
    const id = playlist.create('测试')!
    for (let i = 0; i < BATCH_SIZE; i += 1) playlist.addTrack(id, cloudTrack(String(i)))
    const calls = registerProvider('demo', '演示')

    await run()

    expect(calls.map(batch => batch.length)).toEqual([BATCH_SIZE])
  })
})

describe('结果落地', () => {
  it('取回的信息覆盖快照，两个池都刷到', async () => {
    const { playlist, like } = await stores()
    const id = playlist.create('测试')!
    playlist.addTrack(id, cloudTrack('1'))
    like.like(cloudTrack('1'))
    registerProvider('demo', '演示')

    const { result } = await run()

    expect(result.refreshedTracks).toBe(1)
    expect(playlist.tracksOf(id)[0].title).toBe('新曲目1')
    expect(like.likedCloudTracks[0].title).toBe('新曲目1')
  })

  it('查不到的那几首只进报告，快照一个字不动', async () => {
    const { playlist } = await stores()
    const id = playlist.create('测试')!
    playlist.addTrack(id, cloudTrack('1'))
    playlist.addTrack(id, cloudTrack('2'))
    // 只回 1，2 查不到
    registerProvider('demo', '演示', {
      respond: ids => ids.filter(one => one === '1').map(one => cloudTrack(one, 'demo', { title: `新曲目${one}` })),
    })

    const { result } = await run()

    const titles = playlist.tracksOf(id).map(t => t.title)
    expect(titles).toContain('新曲目1')
    expect(titles).toContain('曲目2')
    expect(namedReport(result.reports, '没能取到信息', '曲目2')).toBe(true)
  })

  it('不可播的写进快照，报告按插件给的原因分组点名', async () => {
    const { playlist } = await stores()
    const id = playlist.create('测试')!
    playlist.addTrack(id, cloudTrack('1'))
    playlist.addTrack(id, cloudTrack('2'))
    playlist.addTrack(id, cloudTrack('3'))
    registerProvider('demo', '演示', {
      respond: ids => ids.map(one => cloudTrack(one, 'demo', {
        playable: one === '1',
        unplayableReason: one === '2' ? '需要会员' : one === '3' ? '无版权' : null,
      })),
    })

    const { result } = await run()

    const byKey = new Map(playlist.tracksOf(id).map(t => [t.id, t]))
    expect(byKey.get('2')!.playable).toBe(false)
    expect(byKey.get('2')!.unplayableReason).toBe('需要会员')
    // 两个原因各一行，不许压成一个笼统的说法
    expect(namedReport(result.reports, '需要会员', '曲目2')).toBe(true)
    expect(namedReport(result.reports, '无版权', '曲目3')).toBe(true)
    expect(mentionsTrack(result.reports, '曲目1')).toBe(false)
  })
})

// 报告一行一首带歌手，同名不同版本的歌才分得出来。两种来源的歌手不是一个地方来的：不可播的读刚取回的曲目，查不到的只能读本地快照
describe('报告点名', () => {
  it('不可播的带歌手，取自刚查回来的那份', async () => {
    const { playlist } = await stores()
    const id = playlist.create('测试')!
    playlist.addTrack(id, cloudTrack('1'))
    registerProvider('demo', '演示', {
      respond: ids => ids.map(one => cloudTrack(one, 'demo', {
        artist: '新歌手',
        playable: false,
        unplayableReason: '需要会员',
      })),
    })

    const { result } = await run()

    const report = result.reports.find(r => r.kind === 'tracks')
    if (report?.kind !== 'tracks') throw new Error('应当有一条点名报告')
    expect(report.tracks).toEqual([{ title: '曲目1', artist: '新歌手' }])
  })

  it('详情只给空白标题时保留成员快照名称', async () => {
    const { playlist } = await stores()
    const id = playlist.create('测试')!
    playlist.addTrack(id, cloudTrack('1', 'demo', { title: '原曲名', artist: '原歌手' }))
    registerProvider('demo', '演示', {
      respond: ids => ids.map(one => cloudTrack(one, 'demo', {
        title: ' \t ',
        artist: '',
        playable: false,
        unplayableReason: '已下架',
      })),
    })

    const { result } = await run()

    const report = result.reports.find(r => r.kind === 'tracks' && r.what === '已下架')
    if (report?.kind !== 'tracks') throw new Error('应当有一条已下架报告')
    expect(report.tracks).toEqual([{ title: '原曲名', artist: '原歌手' }])
    expect(playlist.tracksOf(id)[0]).toMatchObject({
      title: '原曲名',
      artist: '原歌手',
      playable: false,
      unplayableReason: '已下架',
    })
  })

  it('查不到的带歌手，取自本地快照', async () => {
    const { playlist } = await stores()
    const id = playlist.create('测试')!
    playlist.addTrack(id, cloudTrack('1', 'demo', { artist: '快照歌手' }))
    // 一条都不返回，这首就落进"没能取到信息"
    registerProvider('demo', '演示', { respond: () => [] })

    const { result } = await run()

    const report = result.reports.find(r => r.kind === 'tracks')
    if (report?.kind !== 'tracks') throw new Error('应当有一条点名报告')
    expect(report.tracks).toEqual([{ title: '曲目1', artist: '快照歌手' }])
  })
})

describe('进度文字', () => {
  // 一秒内跑完的小歌单还没结算出速度，那个零不该是用户看到的唯一数字
  it('还没测到速度时不报数', async () => {
    const { playlist } = await stores()
    const id = playlist.create('测试')!
    playlist.addTrack(id, cloudTrack('1'))
    registerProvider('demo', '演示')

    const { progress } = await run()

    expect(progress.some(p => p.detail.includes('0 首/秒'))).toBe(false)
    expect(progress.some(p => p.detail.includes('已完成'))).toBe(false)
  })

  // 速度按真实的秒结算，卡住时它一直是零，光看这个分不出是慢还是死了
  it('连续十秒一首都没落地就改报已完成数', async () => {
    const { playlist } = await stores()
    const id = playlist.create('测试')!
    for (let i = 0; i < BATCH_SIZE + 1; i += 1) playlist.addTrack(id, cloudTrack(String(i)))
    let release: ((tracks: Track[]) => void) | undefined
    registerProvider('demo', '演示', {
      // 头一批正常回，第二批挂住不返回
      respond: (ids, index) => index === 0
        ? ids.map(one => cloudTrack(one))
        : new Promise<Track[]>(resolve => { release = resolve }),
    })

    vi.useFakeTimers()
    try {
      const progress: RefreshProgress[] = []
      const done = refreshAllData(p => progress.push({ ...p }))
      // 头一秒结算的是第一批，零速度得从第二秒才开始累计
      await vi.advanceTimersByTimeAsync(STALL_HINT_MS + 3000)

      const last = progress[progress.length - 1]
      expect(last.detail).toContain('已完成')
      expect(last.detail).toContain(String(BATCH_SIZE))

      release!([])
      await done
    } finally {
      vi.useRealTimers()
    }
  })

  it('卡住之后恢复推进，换回速度显示', async () => {
    const { playlist } = await stores()
    const id = playlist.create('测试')!
    for (let i = 0; i < BATCH_SIZE + 1; i += 1) playlist.addTrack(id, cloudTrack(String(i)))
    let release: ((tracks: Track[]) => void) | undefined
    registerProvider('demo', '演示', {
      respond: (ids, index) => index === 0
        ? ids.map(one => cloudTrack(one))
        : new Promise<Track[]>(resolve => { release = resolve }),
    })

    vi.useFakeTimers()
    try {
      const progress: RefreshProgress[] = []
      const done = refreshAllData(p => progress.push({ ...p }))
      await vi.advanceTimersByTimeAsync(STALL_HINT_MS + 3000)
      expect(progress[progress.length - 1].detail).toContain('已完成')

      release!([cloudTrack(String(BATCH_SIZE))])
      await vi.advanceTimersByTimeAsync(1200)
      await done

      // 恢复后具体数值要跟着藏起来，别又变成那个整批跳的累计数
      const afterRecovery = progress[progress.length - 1]
      expect(afterRecovery.detail).not.toContain('已完成')
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('跳过与中断', () => {
  it('要登录的插件没登录就整段跳过，不拿匿名权限覆盖快照', async () => {
    const { playlist } = await stores()
    const id = playlist.create('测试')!
    playlist.addTrack(id, cloudTrack('1'))
    const calls = registerProvider('demo', '演示', { requiresAuth: true, loggedIn: false })

    const { result, progress } = await run()

    expect(calls).toEqual([])
    expect(skipReport(result.reports, '未登录')).toBe(true)
    expect(playlist.tracksOf(id)[0].title).toBe('曲目1')
    // 跳过的那批也要计进进度，否则条卡在中途被完成态硬拉到头
    const last = progress[progress.length - 1]
    expect(last.current).toBe(last.total)
  })

  it('纯匿名插件没有登录这一步，照刷', async () => {
    const { playlist } = await stores()
    const id = playlist.create('测试')!
    playlist.addTrack(id, cloudTrack('1'))
    const calls = registerProvider('demo', '演示', { requiresAuth: false, loggedIn: false })

    await run()

    expect(calls).toEqual([['1']])
  })

  it('插件不在场就跳过，进度照样走满', async () => {
    const { playlist } = await stores()
    const id = playlist.create('测试')!
    playlist.addTrack(id, cloudTrack('1', 'gone'))

    const { result, progress } = await run()

    expect(skipReport(result.reports, '插件不可用')).toBe(true)
    const last = progress[progress.length - 1]
    expect(last.current).toBe(last.total)
  })

  it('插件没声明 trackDetail 就跳过', async () => {
    const { playlist } = await stores()
    const id = playlist.create('测试')!
    playlist.addTrack(id, cloudTrack('1'))
    registerProvider('demo', '演示', { trackDetail: false })

    const { result } = await run()

    expect(skipReport(result.reports, '不支持刷新曲目信息')).toBe(true)
  })

  it('调用作废时中断该插件，不把剩下的报成查不到', async () => {
    const { playlist } = await stores()
    const id = playlist.create('测试')!
    for (let i = 0; i < 250; i += 1) playlist.addTrack(id, cloudTrack(String(i)))
    // 第一批正常，第二批返回 null（插件中途被停用）
    const calls = registerProvider('demo', '演示', {
      respond: (ids, index) => index === 0
        ? ids.map(one => cloudTrack(one, 'demo', { title: `新曲目${one}` }))
        : null,
    })

    const { result, progress } = await run()

    expect(calls).toHaveLength(2)
    expect(result.failures.some(line => line.includes('中断'))).toBe(true)
    // 这是关键：作废不等于"这 50 首查不到"，报出去就是一份假清单
    expect(namedReport(result.reports, '没能取到信息')).toBe(false)
    const last = progress[progress.length - 1]
    expect(last.current).toBe(last.total)
  })

  it('插件抛错记为失败，不影响别的插件', async () => {
    const { playlist } = await stores()
    const id = playlist.create('测试')!
    playlist.addTrack(id, cloudTrack('1', 'alpha'))
    playlist.addTrack(id, cloudTrack('2', 'beta'))
    registerProvider('alpha', '甲', {
      respond: () => { throw new Error('网络炸了') },
    })
    const beta = registerProvider('beta', '乙')

    const { result } = await run()

    expect(result.failures.some(line => line.includes('甲'))).toBe(true)
    expect(beta).toEqual([['2']])
    expect(result.refreshedTracks).toBe(1)
  })
})

describe('本地库', () => {
  it('重扫失败记入失败清单，云端照刷', async () => {
    const { playlist } = await stores()
    const id = playlist.create('测试')!
    playlist.addTrack(id, cloudTrack('1'))
    const calls = registerProvider('demo', '演示')
    mocks.rescanAll.mockRejectedValueOnce(new Error('盘没了'))

    const { result } = await run()

    expect(result.failures.some(line => line.includes('本地音乐库'))).toBe(true)
    expect(calls).toEqual([['1']])
  })

  it('本地曲目数计进进度总量', async () => {
    const { playlist } = await stores()
    const id = playlist.create('测试')!
    playlist.addTrack(id, cloudTrack('1'))
    mocks.libraryTracks = new Array(40).fill(null)
    registerProvider('demo', '演示')

    const { progress } = await run()

    // 40 首本地 + 1 首云端，本地那段不该被压成看不见的一格
    expect(progress[progress.length - 1].total).toBe(41)
  })
})
