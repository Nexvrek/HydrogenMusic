import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
// 类型注解在运行前就被抹掉，所以 vi.hoisted 提升到 import 之上也拿得到
import type { AppDataLoad } from '@/services/appData'
import type { PlaylistData as PlaylistDataType } from '@/types/playlist'

// 三个 mock 的签名都绑在生产上，不按默认返回值推。推窄了的话四态里除 missing 之外全要靠断言才喂得进来，而那些断言会把"合法的另一态"和"故意的坏数据"写成同一个样子
const mocks = vi.hoisted(() => ({
  loadAppData: vi.fn(async (): Promise<AppDataLoad<PlaylistDataType>> => ({ status: 'missing' })),
  saveAppData: vi.fn(async (_name: string, _data: unknown): Promise<boolean> => true),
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
vi.mock('@/stores/libraryStore', () => ({
  useLibraryStore: () => ({ tracks: [] }),
}))
vi.mock('@tauri-apps/api/core', () => ({
  convertFileSrc: (p: string) => `asset://${p}`,
}))

import { usePlaylistStore } from '@/stores/playlistStore'
import { LIBRARY_PLAYLIST_ID, LIKED_PLAYLIST_ID } from '@/types/playlist'
import type { PlaylistData } from '@/types/playlist'
import type { Track } from '@/types/track'
import { trackKey } from '@/utils/trackKey'

function cloudTrack(id: string): Track {
  return {
    id,
    title: `曲目${id}`,
    artist: '歌手',
    album: '专辑',
    duration: 100,
    filePath: '',
    source: 'demo',
  }
}

/** 合法的云端快照 fixture（sanitize 逐字段校验，缺一不可） */
function snapshot(id: string) {
  return {
    id,
    source: 'demo',
    title: `曲目${id}`,
    artist: '歌手',
    album: '专辑',
    duration: 100,
    coverUrl: '',
    artists: [],
    albumInfo: null,
  }
}

/** 构造一份合法的落盘数据，测试按需改坏其中一部分 */
/**
 * 喂一份"磁盘上读到的"原始数据。读入边界的职责就是拒绝坏结构、忽略多余字段，所以这里必然越过 loadAppData 的名义类型。越界只在这个函数里发生一次，调用点读起来是"盘上是这么一份东西"，而不是每处随手一个断言，那样"合法但类型表达不出"和"故意的坏数据"会长成同一个样子
 */
function loadsRaw(data: unknown) {
  mocks.loadAppData.mockResolvedValue({ status: 'loaded', data } as AppDataLoad<PlaylistDataType>)
}

function diskData(partial: Partial<PlaylistData> = {}): PlaylistData {
  return {
    version: 1,
    playlists: [
      { id: 'p1', name: '甲', coverPath: null, keys: ['demo:1'], createdAt: '2026-01-01T00:00:00.000Z' },
    ],
    cloudTracks: { 'demo:1': snapshot('1') },
    ...partial,
  }
}

beforeEach(() => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
  // 防抖计时器不真跑：改动排出的 600ms persist 不能漏进后面的用例污染调用计数
  vi.useFakeTimers()
  mocks.loadAppData.mockResolvedValue({ status: 'missing' as const })
  mocks.saveAppData.mockResolvedValue(true)
  mocks.backupAppData.mockImplementation(async (name: string, label: string) => `${name}.${label}.bak`)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('歌单持久化：排队目标去重', () => {
  it('A→B→A 时序下回到 A 仍会回写，磁盘最终与内存一致', async () => {
    const store = usePlaylistStore()
    await store.hydrate()
    await store.flush() // 空状态 A 先落一版

    const payloads: string[] = []
    let releaseB!: (ok: boolean) => void
    const gateB = new Promise<boolean>(resolve => { releaseB = resolve })
    // B 的写入卡在途中：真实 appData 是按文件名排队的，这里模拟前一笔尚未完成
    mocks.saveAppData.mockImplementation((_name: string, data: unknown) => {
      payloads.push(JSON.stringify(data))
      return gateB
    })
    const id = store.create('测试')!
    const flushB = store.flush()

    store.remove(id) // 内存回到 A
    mocks.saveAppData.mockImplementation(async (_name: string, data: unknown) => {
      payloads.push(JSON.stringify(data))
      return true
    })
    // 若去重只比对"最后已完成的写入"（还是 A），这里会被跳过，B 最后落盘、磁盘与内存分家
    const flushA = store.flush()
    releaseB(true)
    await Promise.all([flushB, flushA])

    expect(payloads.length).toBe(2)
    const finalPayload = JSON.parse(payloads[payloads.length - 1]) as PlaylistData
    expect(finalPayload.playlists).toEqual([])
  })

  it('排队 payload 是提交时刻的拷贝，在途期间的修改不进这份数据', async () => {
    const store = usePlaylistStore()
    await store.hydrate()
    const id = store.create('列表')!
    store.addTrack(id, cloudTrack('x'))
    await store.flush()

    const refs: unknown[] = []
    let release!: (ok: boolean) => void
    const gate = new Promise<boolean>(resolve => { release = resolve })
    mocks.saveAppData.mockImplementation((_name: string, data: unknown) => {
      refs.push(data)
      return gate
    })
    store.addTrack(id, cloudTrack('y'))
    const pending = store.flush()
    // 写入还没完成，又改了一次；真实序列化发生在排队之后，传活引用会把这次也带进去
    store.addTrack(id, cloudTrack('z'))
    release(true)
    await pending

    const written = JSON.stringify(refs[0])
    expect(written).toContain('demo:y')
    expect(written).not.toContain('demo:z')
  })

  it('保存失败置 saveFailed 并写错误日志，下次强制重写不被去重跳过', async () => {
    const store = usePlaylistStore()
    await store.hydrate()
    store.create('测试')
    mocks.saveAppData.mockResolvedValue(false)
    expect(await store.flush()).toBe(false)
    expect(store.saveFailed).toBe(true)
    expect(mocks.errorFileLog).toHaveBeenCalledWith('playlist', 'save-failed', expect.anything())

    mocks.saveAppData.mockResolvedValue(true)
    expect(await store.flush()).toBe(true)
    expect(store.saveFailed).toBe(false)
    expect(mocks.saveAppData).toHaveBeenCalledTimes(2)
  })
})

describe('歌单启动加载：结构校验', () => {
  it('正常数据原样载入，老文件的 activeId 字段被忽略不判损坏', async () => {
    // 选中态归 session，老文件带该字段只是多余，不能整体判损坏
    loadsRaw({ ...diskData(), activeId: 'p1' })
    const store = usePlaylistStore()
    await store.hydrate()
    expect(store.playlists.map(p => p.id)).toEqual(['p1'])
    expect(mocks.backupAppData).not.toHaveBeenCalled()
  })

  it('结构损坏：原文件改名备份、弹告知、重置后正常可写', async () => {
    loadsRaw({ version: 1, playlists: 'junk', cloudTracks: {}, activeId: null })
    const store = usePlaylistStore()
    await store.hydrate()
    expect(store.playlists).toEqual([])
    expect(mocks.backupAppData).toHaveBeenCalledWith('playlists', 'invalid')
    expect(store.recoveryNotice).toContain('playlists.invalid.bak')
    expect(mocks.errorFileLog).toHaveBeenCalledWith('playlist', 'malformed-backed-up', expect.anything())

    store.create('新建')
    expect(await store.flush()).toBe(true)
    expect(mocks.saveAppData).toHaveBeenCalled()
  })

  it('记录字段类型不对同样按损坏备份重置', async () => {
    loadsRaw({
      ...diskData(),
      // keys 里混了个数字：整条记录按损坏处理
      playlists: [{ id: 'p1', name: '甲', coverPath: null, keys: ['ok', 42], createdAt: 'now' }],
    })
    const store = usePlaylistStore()
    await store.hydrate()
    expect(store.playlists).toEqual([])
    expect(mocks.backupAppData).toHaveBeenCalledWith('playlists', 'invalid')
  })

  it('顶层是数字这类合法 JSON 也按结构损坏处理，不静默当首次启动', async () => {
    loadsRaw(42)
    const store = usePlaylistStore()
    await store.hydrate()
    expect(mocks.backupAppData).toHaveBeenCalledWith('playlists', 'invalid')
    expect(store.recoveryNotice).not.toBeNull()
  })

  it('云端快照缺字段（伪快照）按结构损坏处理', async () => {
    loadsRaw({ ...diskData(), cloudTracks: { 'demo:1': [] } })
    const store = usePlaylistStore()
    await store.hydrate()
    expect(store.playlists).toEqual([])
    expect(mocks.backupAppData).toHaveBeenCalledWith('playlists', 'invalid')
  })

  it('快照自述身份与池键不一致按损坏处理（防删不掉的分裂条目）', async () => {
    loadsRaw({ ...diskData(), cloudTracks: { 'demo:1': { ...snapshot('2'), source: 'other' } } })
    const store = usePlaylistStore()
    await store.hydrate()
    expect(mocks.backupAppData).toHaveBeenCalledWith('playlists', 'invalid')
  })

  it('顶层 null 也按结构损坏备份，不静默当首次启动被空数据覆盖', async () => {
    loadsRaw(null)
    const store = usePlaylistStore()
    await store.hydrate()
    expect(mocks.backupAppData).toHaveBeenCalledWith('playlists', 'invalid')
    expect(store.recoveryNotice).not.toBeNull()
  })

  it('version 数字字面不合法（如 1e21）时标签退到 unknown-version', async () => {
    loadsRaw({ ...diskData(), version: 1e21 })
    const store = usePlaylistStore()
    await store.hydrate()
    expect(mocks.backupAppData).toHaveBeenCalledWith('playlists', 'unknown-version')
  })

  it('更高 version：按版本号备份后重置，恢复正常可写', async () => {
    loadsRaw({ ...diskData(), version: 2 })
    const store = usePlaylistStore()
    await store.hydrate()
    expect(mocks.backupAppData).toHaveBeenCalledWith('playlists', 'v2')
    expect(store.recoveryNotice).toContain('更新的程序版本')
    expect(store.saveFailed).toBe(false)

    store.create('新建')
    expect(await store.flush()).toBe(true)
  })

  it('备份失败时不动原文件：只读会话，绝不拿空数据覆盖', async () => {
    mocks.backupAppData.mockResolvedValue(null)
    loadsRaw({ ...diskData(), version: 2 })
    const store = usePlaylistStore()
    await store.hydrate()
    expect(store.saveFailed).toBe(true)
    // 只读会话的空数组不是可信真源：session 恢复不得据此把引用的歌单判成已删除
    expect(store.loadFailed).toBe(true)
    expect(store.recoveryNotice).toBeNull()

    store.create('内存里能建')
    expect(await store.flush()).toBe(false)
    expect(mocks.saveAppData).not.toHaveBeenCalled()
  })

  it('Rust 侧 corrupt 隔离后弹告知（含备份文件名）并正常可写', async () => {
    mocks.loadAppData.mockResolvedValue({ status: 'corrupt', backup: 'playlists.json-1786469613.corrupt' })
    const store = usePlaylistStore()
    await store.hydrate()
    expect(store.recoveryNotice).toContain('playlists.json-1786469613.corrupt')
    store.create('新建')
    expect(await store.flush()).toBe(true)
  })

  it('corrupt 重置后立即写回一版规范文件，不等用户操作或退出', async () => {
    mocks.loadAppData.mockResolvedValue({ status: 'corrupt', backup: 'x.corrupt' })
    const store = usePlaylistStore()
    await store.hydrate()

    // 原文件已被 Rust 改名隔离、原位置空着，而空状态不触发 watcher：hydrate 必须主动补写，否则崩溃后下次启动静默当成首次使用
    expect(mocks.saveAppData).toHaveBeenCalledTimes(1)
    // 写回的必须是规范空快照，不是残缺或旧数据
    const [name, payload] = mocks.saveAppData.mock.calls[0] as unknown as [string, PlaylistData]
    expect(name).toBe('playlists')
    expect(payload).toEqual({ version: 1, playlists: [], cloudTracks: {} })
  })

  // 墓碑没有读取方，老文件里那份要能被安静丢掉而不是判损坏
  it('老文件带的 removed 墓碑读入时丢弃，歌单本身照常读出来', async () => {
    loadsRaw({
      ...diskData(),
      playlists: [
        { id: 'p1', name: '甲', coverPath: null, keys: ['demo:1'], removed: ['demo:2'], createdAt: 'x' },
        { id: 'p2', name: '乙', coverPath: null, keys: [], removed: 'junk', createdAt: 'x' },
      ],
    })
    const store = usePlaylistStore()
    await store.hydrate()
    expect(store.playlists.map(p => p.id)).toEqual(['p1', 'p2'])
    expect(store.playlists[0].keys).toEqual(['demo:1'])
    expect(store.playlists[0]).not.toHaveProperty('removed')
  })

  it('保留 id 与重复 id 的记录被丢弃，其余保留', async () => {
    loadsRaw(diskData({
      playlists: [
        { id: LIKED_PLAYLIST_ID, name: '假喜欢', coverPath: null, keys: [], createdAt: 'x' },
        { id: LIBRARY_PLAYLIST_ID, name: '假本地歌曲', coverPath: null, keys: [], createdAt: 'x' },
        { id: 'p1', name: '甲', coverPath: null, keys: [], createdAt: 'x' },
        { id: 'p1', name: '甲副本', coverPath: null, keys: [], createdAt: 'x' },
        { id: 'p2', name: '乙', coverPath: null, keys: [], createdAt: 'x' },
      ],
    }))
    const store = usePlaylistStore()
    await store.hydrate()
    expect(store.playlists.map(p => p.id)).toEqual(['p1', 'p2'])
    expect(store.playlists.map(p => p.name)).toEqual(['甲', '乙'])
  })

  it('keys 重复与孤儿云端 key 收敛，伪本地快照被丢弃', async () => {
    loadsRaw({
      ...diskData(),
      playlists: [
        // demo:1 重复（外部改坏会撞 Vue key）；demo:orphan 无快照撑着（条目不可见且 addTrack 报 exists，UI 修不掉）；local:x 是本地键，显隐由音乐库真源裁决照常保留；
        // toString（原型属性名，会从字面量对象原型链读出函数）与 local:（空 id）形状非法滤掉
        { id: 'p1', name: '甲', coverPath: null, keys: ['demo:1', 'demo:1', 'demo:orphan', 'local:x', 'toString', 'local:'], createdAt: 'x' },
      ],
      cloudTracks: {
        'demo:1': snapshot('1'),
        // source='local' 的伪本地快照：库缺席时会产出 filePath 为空的假本地曲目
        'local:x': { ...snapshot('x'), source: 'local' },
      },
    })
    const store = usePlaylistStore()
    await store.hydrate()
    expect(store.playlists[0].keys).toEqual(['demo:1', 'local:x'])
    // 伪本地快照被丢：库里没有 local:x 时它不可见，而不是变成假曲目
    expect(store.tracksOf('p1').map(t => trackKey(t))).toEqual(['demo:1'])
  })

  it('原型属性名 id 的歌单被丢弃', async () => {
    loadsRaw(diskData({
      playlists: [
        // 收藏面板 draft[id]/snapshot[id] 的赋值语法会打到原型 setter 上，读还会从 Object.prototype 拿到真值把没加入的歌单显示成已勾选
        { id: '__proto__', name: '坏', coverPath: null, keys: [], createdAt: 'x' },
        { id: 'constructor', name: '也坏', coverPath: null, keys: [], createdAt: 'x' },
        { id: 'p1', name: '甲', coverPath: null, keys: [], createdAt: 'x' },
      ],
      cloudTracks: {},
    }))
    const store = usePlaylistStore()
    await store.hydrate()
    expect(store.playlists.map(p => p.id)).toEqual(['p1'])
  })

  it('老格式读入后由启动后的首个防抖周期写回规范化结果，用户零操作也落盘', async () => {
    // 带 removed 墓碑的老歌单：sanitize 把它丢掉，这个迁移结果必须真的落盘。
    // 把清洗结果登记成"已落盘"会让写回被内容去重跳过，磁盘永远停在旧格式
    loadsRaw({
      ...diskData(),
      playlists: [{ id: 'p1', name: '甲', coverPath: null, keys: [], removed: ['demo:9'], createdAt: 'x' }],
      cloudTracks: {},
    })
    const store = usePlaylistStore()
    await store.hydrate()

    // hydrate 的赋值已把 watcher 排进微任务队列，回调跑时 hydrated 已置位，防抖窗口走完迁移结果就该落盘
    await vi.advanceTimersByTimeAsync(600)
    expect(mocks.saveAppData).toHaveBeenCalledTimes(1)
    const [, payload] = mocks.saveAppData.mock.calls[0] as unknown as [string, PlaylistData]
    expect(payload.playlists[0]).not.toHaveProperty('removed')
    // 写回后基线已建立，退出 flush 不再重复写
    expect(await store.flush()).toBe(true)
    expect(mocks.saveAppData).toHaveBeenCalledTimes(1)
  })

  // 选中态（activeId）的恢复与悬空回退归 sessionStore，hydrate 不碰它：默认值就是本地歌曲，session 恢复阶段再按有效性裁决

  it('只切换选中歌单不触发歌单文件写入', async () => {
    mocks.loadAppData.mockResolvedValue({ status: 'loaded', data: diskData() })
    const store = usePlaylistStore()
    await store.hydrate()
    await vi.advanceTimersByTimeAsync(600) // 排空 hydrate 迁移写回，隔离本用例的观察面
    mocks.saveAppData.mockClear()

    // 切 chip 是高频浏览动作，activeId 若回到歌单 watch 触发源，每次切换都会重写整个 playlists.json（选中态归 session 的全部意义）
    store.activeId = LIKED_PLAYLIST_ID
    store.activeId = 'p1'
    await vi.advanceTimersByTimeAsync(1200)

    expect(mocks.saveAppData).not.toHaveBeenCalled()
  })
})

describe('歌单操作', () => {
  it('新歌插顶，重复添加不改状态', async () => {
    const store = usePlaylistStore()
    await store.hydrate()
    const id = store.create('列表')!
    store.addTrack(id, cloudTrack('1'))
    store.addTrack(id, cloudTrack('2'))
    expect(store.playlists[0].keys).toEqual(['demo:2', 'demo:1'])

    expect(store.addTrack(id, cloudTrack('1'))).toBe('exists')
    expect(store.playlists[0].keys).toEqual(['demo:2', 'demo:1'])
  })

  it('批量导入的歌单显示顺序与来源一致', async () => {
    const store = usePlaylistStore()
    await store.hydrate()
    const id = store.importTracks('导入', [cloudTrack('1'), cloudTrack('2'), cloudTrack('3')])!
    expect(store.playlists.find(p => p.id === id)!.keys).toEqual(['demo:1', 'demo:2', 'demo:3'])
  })

  it('自定义封面优先于歌内封面并转 asset URL，清除后回退', async () => {
    const store = usePlaylistStore()
    await store.hydrate()
    const id = store.create('列表')!
    store.addTrack(id, { ...cloudTrack('1'), coverUrl: 'http://song-cover' })
    const record = store.playlists.find(p => p.id === id)!
    expect(store.coverOf(record)).toBe('http://song-cover')

    // coverPath 存原始路径，img 只认 asset URL，显示必须经 convertFileSrc
    store.setCover(id, 'C:\\covers\\a.png')
    expect(store.coverOf(record)).toBe('asset://C:\\covers\\a.png')

    store.setCover(id, null)
    expect(store.coverOf(record)).toBe('http://song-cover')
  })

  it('重命名裁掉首尾空白，空名视为取消不落改动', async () => {
    const store = usePlaylistStore()
    await store.hydrate()
    const id = store.create('原名')!
    store.rename(id, '  新名  ')
    expect(store.playlists[0].name).toBe('新名')
    store.rename(id, '   ')
    expect(store.playlists[0].name).toBe('新名')
  })

  it('收藏面板新建歌单可不改变当前选中态', async () => {
    const store = usePlaylistStore()
    await store.hydrate()
    store.activeId = LIKED_PLAYLIST_ID
    const id = store.create('后台新建', { activate: false })
    expect(id).not.toBeNull()
    expect(store.playlists[0].name).toBe('后台新建')
    expect(store.activeId).toBe(LIKED_PLAYLIST_ID)
  })

  it('删除当前选中的歌单后回到喜欢，即使还有其他歌单', async () => {
    const store = usePlaylistStore()
    await store.hydrate()
    const first = store.create('甲')!
    const second = store.create('乙')!
    expect(store.activeId).toBe(second)

    store.remove(second)
    expect(store.activeId).toBe(LIKED_PLAYLIST_ID)
    expect(store.playlists.map(p => p.id)).toEqual([first])
  })

  it('移除后手动加回就是重新加入，落在插顶位置', async () => {
    const store = usePlaylistStore()
    await store.hydrate()
    const id = store.create('列表')!
    store.addTrack(id, cloudTrack('1'))
    store.addTrack(id, cloudTrack('2'))

    store.removeTrack(id, 'demo:1')
    expect(store.playlists[0].keys).toEqual(['demo:2'])

    // 移除不在歌单里的 key 是无效操作
    store.removeTrack(id, 'demo:99')
    expect(store.playlists[0].keys).toEqual(['demo:2'])

    store.addTrack(id, cloudTrack('1'))
    expect(store.playlists[0].keys).toEqual(['demo:1', 'demo:2'])
  })

  it('批量导入含重复条目时按首次出现稳定去重，顺序与来源一致', async () => {
    const store = usePlaylistStore()
    await store.hydrate()
    const id = store.importTracks('导入', [cloudTrack('1'), cloudTrack('2'), cloudTrack('1'), cloudTrack('3')])!
    expect(store.playlists.find(p => p.id === id)!.keys).toEqual(['demo:1', 'demo:2', 'demo:3'])
  })

  it('批量加入整体插顶，已有项不移动', async () => {
    const store = usePlaylistStore()
    await store.hydrate()
    const id = store.create('列表')!
    store.addTrack(id, cloudTrack('old1'))
    store.addTrack(id, cloudTrack('old2'))
    store.removeTrack(id, 'demo:old1')

    const result = store.addTracks(id, [cloudTrack('new1'), cloudTrack('old2'), cloudTrack('new1'), cloudTrack('old1')])

    expect(result).toEqual({ status: 'ok', added: 2 })
    expect(store.playlists[0].keys).toEqual(['demo:new1', 'demo:old1', 'demo:old2'])
  })

  it('批量加入目标缺失时零修改', async () => {
    const store = usePlaylistStore()
    await store.hydrate()
    const id = store.create('列表')!
    store.addTrack(id, cloudTrack('old'))
    const before = JSON.stringify(store.playlists)

    expect(store.addTracks('missing', [cloudTrack('new')])).toEqual({ status: 'missing', added: 0 })
    expect(JSON.stringify(store.playlists)).toBe(before)
  })

  it('内容相同但代次更早的写入失败，不作废最新在途写入的去重基线', async () => {
    const store = usePlaylistStore()
    await store.hydrate()
    // A₁：空状态排队，写入挂起且最终失败
    let failA1!: (ok: boolean) => void
    mocks.saveAppData.mockImplementationOnce(() => new Promise<boolean>(resolve => { failA1 = resolve }))
    const writeA1 = store.flush()

    // B：建一个歌单
    const id = store.create('临时')!
    let okB!: (ok: boolean) => void
    mocks.saveAppData.mockImplementationOnce(() => new Promise<boolean>(resolve => { okB = resolve }))
    const writeB = store.flush()

    // A₂：删掉回到空状态，内容与 A₁ 相同但代次更新
    store.remove(id)
    let okA2!: (ok: boolean) => void
    mocks.saveAppData.mockImplementationOnce(() => new Promise<boolean>(resolve => { okA2 = resolve }))
    const writeA2 = store.flush()

    failA1(false)
    okB(true)
    okA2(true)
    await Promise.all([writeA1, writeB, writeA2])
    expect(store.saveFailed).toBe(false)

    // A₂ 成功后基线应仍然有效：再 flush 相同内容不产生第四次写入
    expect(await store.flush()).toBe(true)
    expect(mocks.saveAppData).toHaveBeenCalledTimes(3)
  })
})
