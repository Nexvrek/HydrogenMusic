// 离线 MV 导入 service：校验管道 / 快照防错写 / 取消 / 轴生命周期
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
  convertFileSrc: (path: string) => `asset://${path}`,
}))
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(),
}))
vi.mock('@tauri-apps/plugin-dialog', () => ({
  open: vi.fn(),
}))
vi.mock('@/utils/offlineMvScan', () => ({
  scanOfflineMvVideo: vi.fn(),
}))
// 成功链会立即 flush 落盘：mock 持久化通道让 hydrate/保存可控
vi.mock('@/services/appData', () => ({
  loadAppData: vi.fn(async () => ({ status: 'loaded', data: {} })),
  saveAppData: vi.fn(async () => true),
}))

import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { scanOfflineMvVideo } from '@/utils/offlineMvScan'
import { importOfflineMvVideo } from '@/services/offlineMvImport'
import { useOfflineMvStore } from '@/stores/offlineMvStore'
import { useOfflineMvImportStore } from '@/stores/offlineMvImportStore'
import { useNoticeStore } from '@/stores/noticeStore'

const invokeMock = vi.mocked(invoke)
const listenMock = vi.mocked(listen)
const scanMock = vi.mocked(scanOfflineMvVideo)

const targetLocal = { id: '42', source: 'local', title: '本地歌' }
const targetCloud = { id: '42', source: 'demo', title: '云歌' } // 同数字 id 不同平台

/** 按 command 名分派 mock 行为 */
function mockCommands(overrides: Record<string, (args?: unknown) => unknown> = {}) {
  invokeMock.mockImplementation(async (cmd: string, args?: unknown) => {
    if (cmd in overrides) return overrides[cmd](args)
    switch (cmd) {
      case 'mv_video_digest': return 'sha-fake'
      case 'mv_video_is_verified': return false
      case 'mv_video_mark_verified': return undefined
      case 'mv_video_digest_cancel': return undefined
      case 'frontend_error_log': return undefined
      case 'frontend_debug_log': return undefined
      default: return undefined
    }
  })
}

beforeEach(() => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
  listenMock.mockResolvedValue(() => {})
  scanMock.mockResolvedValue({ ok: true })
  mockCommands()
})

describe('offlineMvImport service', () => {
  it('成功链：白名单未命中 → 扫描 → 落库快照身份 + 空轴（更换不继承旧轴）', async () => {
    const offlineMv = useOfflineMvStore()
    await offlineMv.hydrate() // 进入可保存态（落盘成功才算导入完成）
    const notice = useNoticeStore()
    // 预置旧配置（含旧轴），验证更换成功后轴被清空
    offlineMv.saveForTrack(targetLocal, 'C:/old.mp4', [{ start: 1, end: 2, videoTiming: 0 }])

    await importOfflineMvVideo(targetLocal, 'C:/new.mp4')

    const saved = offlineMv.getForTrack(targetLocal)
    expect(saved?.videoPath).toBe('C:/new.mp4')
    expect(saved?.timing).toEqual([]) // 轴生命周期跟随视频
    // 同数字 id 的云歌未被误写（快照含平台 source）
    expect(offlineMv.getForTrack(targetCloud)).toBeNull()
    expect(useOfflineMvImportStore().getTask(targetLocal)).toBeNull() // 成功即清记录
    expect(notice.notices.some(n => n.text.includes('导入完成'))).toBe(true)
  })

  it('白名单命中免扫描直接保存', async () => {
    const offlineMv = useOfflineMvStore()
    await offlineMv.hydrate()
    mockCommands({ mv_video_is_verified: () => true })
    await importOfflineMvVideo(targetLocal, 'C:/hit.mp4')
    expect(scanMock).not.toHaveBeenCalled()
    expect(offlineMv.getForTrack(targetLocal)?.videoPath).toBe('C:/hit.mp4')
  })

  // 落盘成功才算导入完成：mv.json 不可保存（启动 unavailable）时校验全过也必须转失败态+错误通知，"完成"通知不说谎
  it('持久化不可用时导入转失败，不弹完成通知', async () => {
    const { loadAppData } = await import('@/services/appData')
    vi.mocked(loadAppData).mockResolvedValueOnce({ status: 'unavailable', error: 'IO' })
    const offlineMv = useOfflineMvStore()
    await offlineMv.hydrate() // unavailable：hydrated=false，flush 必然 false

    await importOfflineMvVideo(targetLocal, 'C:/x.mp4')

    const task = useOfflineMvImportStore().getTask(targetLocal)
    expect(task?.status).toBe('failed')
    expect(task?.error).toContain('保存失败')
    const notice = useNoticeStore()
    expect(notice.notices.some(n => n.text.includes('导入完成'))).toBe(false)
    expect(notice.notices.some(n => n.type === 'error')).toBe(true)
  })

  it('扫描失败：失败态入表 + 旧配置原样保留 + 失败通知', async () => {
    scanMock.mockResolvedValue({ ok: false, error: '解码停滞' })
    const offlineMv = useOfflineMvStore()
    offlineMv.saveForTrack(targetLocal, 'C:/old.mp4', [{ start: 1, end: 2, videoTiming: 0 }])

    await importOfflineMvVideo(targetLocal, 'C:/broken.mp4')

    const task = useOfflineMvImportStore().getTask(targetLocal)
    expect(task?.status).toBe('failed')
    expect(task?.error).toContain('解码停滞')
    // 失败不动数据：旧视频+旧轴完好
    const kept = offlineMv.getForTrack(targetLocal)
    expect(kept?.videoPath).toBe('C:/old.mp4')
    expect(kept?.timing).toHaveLength(1)
    expect(useNoticeStore().notices.some(n => n.type === 'error')).toBe(true)
  })

  it('hashing 中取消：Rust cancel 被调、迟到结果不落库不弹通知', async () => {
    const importStore = useOfflineMvImportStore()
    let resolveDigest: (value: string) => void = () => {}
    mockCommands({
      mv_video_digest: () => new Promise<string>(resolve => { resolveDigest = resolve }),
    })

    const run = importOfflineMvVideo(targetLocal, 'C:/big.mp4')
    await vi.waitFor(() => {
      expect(importStore.getTask(targetLocal)?.status).toBe('running')
    })
    importStore.cancelTask(targetLocal)
    expect(invokeMock).toHaveBeenCalledWith('mv_video_digest_cancel', expect.anything())
    expect(importStore.getTask(targetLocal)).toBeNull() // UI 立即恢复

    resolveDigest('sha-late') // 迟到结果
    await run
    expect(useOfflineMvStore().getForTrack(targetLocal)).toBeNull()
    expect(useNoticeStore().notices).toHaveLength(0)
  })

  it('listen 注册失败：转失败态可重试，不永久卡 hashing（#20）', async () => {
    listenMock.mockRejectedValue(new Error('ipc broken'))
    await importOfflineMvVideo(targetLocal, 'C:/x.mp4')
    const task = useOfflineMvImportStore().getTask(targetLocal)
    expect(task?.status).toBe('failed')
    expect(task?.stage).toBeNull()
  })

  it('同曲已有进行中任务时拒绝重复发起；不同歌可并发', async () => {
    const importStore = useOfflineMvImportStore()
    mockCommands({
      mv_video_digest: () => new Promise<string>(() => {}), // 永不返回，保持 running
    })
    const first = importOfflineMvVideo(targetLocal, 'C:/a.mp4')
    await vi.waitFor(() => {
      expect(importStore.getTask(targetLocal)?.status).toBe('running')
    })
    const before = importStore.getTask(targetLocal)?.taskId
    void importOfflineMvVideo(targetLocal, 'C:/b.mp4') // 同曲拒绝
    expect(importStore.getTask(targetLocal)?.taskId).toBe(before)

    void importOfflineMvVideo(targetCloud, 'C:/c.mp4') // 不同歌并发
    await vi.waitFor(() => {
      expect(importStore.getTask(targetCloud)?.status).toBe('running')
    })
    void first
  })
})
