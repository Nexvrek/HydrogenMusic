import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { LyricData } from '@/types/lyrics'

// ── 依赖打桩 ──
const getLyricMock = vi.fn<(id: string) => Promise<LyricData | null>>()
vi.mock('@/services/cloudProviders', () => ({
  getProvider: (source: string) =>
    source === 'demo'
      ? { capabilities: { lyric: true }, getLyric: getLyricMock }
      : null,
}))
const readLyricFilesMock = vi.fn()
const readManagedLyricBundleMock = vi.fn()
vi.mock('@/services/tauriCommands', () => ({
  readLyricFiles: (p: string) => readLyricFilesMock(p),
  readManagedLyricBundle: (key: string) => readManagedLyricBundleMock(key),
  importManagedLyric: vi.fn(),
  deleteManagedLyric: vi.fn(),
}))

import { loadLyricForTrack, networkFallbackForTrack } from '@/services/lyricService'
import type { Track } from '@/types/track'

function t(over: Partial<Track>): Track {
  return {
    id: '1',
    title: 'song',
    artist: 'artist',
    album: 'album',
    duration: 180,
    filePath: '',
    source: 'local',
    ...over,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  readManagedLyricBundleMock.mockResolvedValue({
    lyricKey: 'missing',
    usable: false,
    original: { content: null, exists: false, unreadable: false, error: null },
    translation: { content: null, exists: false, unreadable: false, error: null },
    romanization: { content: null, exists: false, unreadable: false, error: null },
  })
})

describe('lyricService 统一入口', () => {
  it('按曲目来源和网络开关生成回退策略', () => {
    expect(networkFallbackForTrack(t({ source: 'demo' }), true)).toBe('default')
    expect(networkFallbackForTrack(t({ source: 'demo' }), false)).toBe('never')
    expect(networkFallbackForTrack(t({ filePath: 'C:\\music\\plain.flac' }), true)).toBe('never')
    expect(networkFallbackForTrack(t({
      filePath: 'C:\\music\\download.flac',
      originSource: 'demo',
      originTrackId: '99',
    }), true)).toBe('include-origin')
  })

  it('云端曲目走 provider.getLyric，返回已解析 LyricData', async () => {
    const parsed: LyricData = {
      availability: 'available',
      lines: [{ time: 0, text: 'hello' }],
      hasTranslation: false,
      hasRomanization: false,
    }
    getLyricMock.mockResolvedValueOnce(parsed)
    const result = await loadLyricForTrack(t({ id: '99', source: 'demo' }))
    // 第二个参数是取消组：歌词进 lyric 组，切歌时旧的那份当场作废
    expect(getLyricMock).toHaveBeenCalledWith('99', 'lyric')
    expect(result).toBe(parsed)
    expect(readLyricFilesMock).not.toHaveBeenCalled()
  })

  it('有效 managed bundle 整组优先，不读取 sidecar 或网络歌词', async () => {
    readManagedLyricBundleMock.mockResolvedValueOnce({
      lyricKey: 'demo_99',
      usable: true,
      original: { content: '[00:01.00]本地原文', exists: true, unreadable: false, error: null },
      translation: { content: '[00:01.00]local translation', exists: true, unreadable: false, error: null },
      romanization: { content: '[00:01.00]roma', exists: true, unreadable: false, error: null },
    })
    const result = await loadLyricForTrack(t({ id: '99', source: 'demo' }))
    expect(result?.lines[0]).toMatchObject({
      text: '本地原文',
      translation: 'local translation',
      romanization: 'roma',
    })
    expect(getLyricMock).not.toHaveBeenCalled()
    expect(readLyricFilesMock).not.toHaveBeenCalled()
  })

  it('本地曲目走歌词文件 + 共享 parser', async () => {
    readLyricFilesMock.mockResolvedValueOnce({
      original: '[00:01.00]第一行\n[00:02.00]第二行',
      translation: '[00:01.00]line one',
      romanization: '[00:02.00]di er hang',
      originalUnreadable: false,
    })
    const result = await loadLyricForTrack(t({ filePath: 'C:\\music\\a.flac' }))
    expect(readLyricFilesMock).toHaveBeenCalledWith('C:\\music\\a.flac')
    expect(result?.lines.length).toBe(2)
    expect(result?.availability).toBe('available')
    expect(result?.hasTranslation).toBe(true)
    expect(result?.hasRomanization).toBe(true)
    expect(result?.lines[0].translation).toBe('line one')
    expect(result?.lines[1].romanization).toBe('di er hang')
  })

  it('纯音乐视为无歌词（parser 内检测返回空行集，UI 走空状态占位）', async () => {
    readLyricFilesMock.mockResolvedValueOnce({
      original: '[00:00.00]作曲：Someone\n[00:01.00]纯音乐，请欣赏\n[03:00.00]制作人：Someone',
      translation: null,
      originalUnreadable: false,
    })
    const result = await loadLyricForTrack(t({ filePath: 'C:\\music\\inst.flac' }))
    expect(result?.lines).toEqual([])
    expect(result?.availability).toBe('instrumental')
  })

  it('正常歌词提到“纯音乐”时不误判为无歌词', async () => {
    readLyricFilesMock.mockResolvedValueOnce({
      original: '[00:01.00]这不是纯音乐\n[00:02.00]纯音乐，请欣赏\n[00:03.00]请继续听下去',
      translation: null,
      originalUnreadable: false,
    })
    const result = await loadLyricForTrack(t({ filePath: 'C:\\music\\song.flac' }))
    expect(result?.lines.map(line => line.text)).toEqual(['这不是纯音乐', '纯音乐，请欣赏', '请继续听下去'])
  })

  it('国际化纯音乐占位文本也走 instrumental 状态', async () => {
    for (const placeholder of ['Instrumental', 'Instrumental, please enjoy', 'インストゥルメンタル', '연주곡']) {
      readLyricFilesMock.mockResolvedValueOnce({
        original: `[00:00.00]${placeholder}`,
        translation: null,
        originalUnreadable: false,
      })
      const result = await loadLyricForTrack(t({ filePath: 'C:\\music\\inst.flac' }))
      expect(result?.availability).toBe('instrumental')
    }
  })

  it('空文件与仅元数据文件返回 unavailable，不冒充文件不存在', async () => {
    readLyricFilesMock.mockResolvedValueOnce({
      original: '',
      translation: null,
      originalUnreadable: false,
    })
    expect((await loadLyricForTrack(t({ filePath: 'C:\\music\\empty.flac' })))?.availability).toBe('unavailable')

    readLyricFilesMock.mockResolvedValueOnce({
      original: '[00:00.00]作词：Someone\n[00:01.00]制作人：Someone',
      translation: null,
      originalUnreadable: false,
    })
    expect((await loadLyricForTrack(t({ filePath: 'C:\\music\\meta.flac' })))?.availability).toBe('unavailable')
  })

  it('未知平台 / 无歌词文件返回 null', async () => {
    expect(await loadLyricForTrack(t({ source: 'qq' as Track['source'] }))).toBeNull()
    readLyricFilesMock.mockResolvedValueOnce({
      original: null,
      translation: null,
      romanization: null,
      originalUnreadable: false,
    })
    expect(await loadLyricForTrack(t({ filePath: 'C:\\music\\b.flac' }))).toBeNull()
  })

  // 托管原文存在却读不了，后面的来源又都没有：这是没读成，不能交 null 装成"没有歌词"
  it('托管原文读不了且没有别的来源时返回 malformed；有别的来源就用别的', async () => {
    const unreadableBundle = {
      lyricKey: 'local:1',
      usable: false,
      original: { content: null, exists: true, unreadable: true, error: 'sharing violation' },
      translation: { content: null, exists: false, unreadable: false, error: null },
      romanization: { content: null, exists: false, unreadable: false, error: null },
    }
    readManagedLyricBundleMock.mockResolvedValueOnce(unreadableBundle)
    readLyricFilesMock.mockResolvedValueOnce({
      original: null,
      translation: null,
      romanization: null,
      originalUnreadable: false,
    })
    const failed = await loadLyricForTrack(t({ filePath: 'C:\\music\\locked.flac' }))
    expect(failed?.availability).toBe('malformed')

    readManagedLyricBundleMock.mockResolvedValueOnce(unreadableBundle)
    readLyricFilesMock.mockResolvedValueOnce({
      original: '[00:01.00]sidecar',
      translation: null,
      romanization: null,
      originalUnreadable: false,
    })
    const recovered = await loadLyricForTrack(t({ filePath: 'C:\\music\\locked.flac' }))
    expect(recovered?.availability).toBe('available')
    expect(recovered?.lines.map(line => line.text)).toEqual(['sidecar'])
  })

  // 插件对没词的歌给的是空状态对象而不是 null，用户往往正是因为平台没词才导入托管歌词，这时托管那份读不了得亮失败
  it('托管原文读不了、网络歌词只给空状态时同样返回 malformed', async () => {
    const unreadableBundle = {
      lyricKey: 'demo_99',
      usable: false,
      original: { content: null, exists: true, unreadable: true, error: 'sharing violation' },
      translation: { content: null, exists: false, unreadable: false, error: null },
      romanization: { content: null, exists: false, unreadable: false, error: null },
    }
    for (const availability of ['uncollected', 'unavailable', 'instrumental'] as const) {
      readManagedLyricBundleMock.mockResolvedValueOnce(unreadableBundle)
      getLyricMock.mockResolvedValueOnce({ availability, lines: [], hasTranslation: false, hasRomanization: false })
      const result = await loadLyricForTrack(t({ id: '99', source: 'demo' }))
      expect(result?.availability, availability).toBe('malformed')
    }

    // 网络那边真给了歌词就用它
    const parsed: LyricData = {
      availability: 'available',
      lines: [{ time: 0, text: 'net' }],
      hasTranslation: false,
      hasRomanization: false,
    }
    readManagedLyricBundleMock.mockResolvedValueOnce(unreadableBundle)
    getLyricMock.mockResolvedValueOnce(parsed)
    expect(await loadLyricForTrack(t({ id: '99', source: 'demo' }))).toBe(parsed)
  })

  it('歌词文件存在但无法解码时返回 malformed 状态', async () => {
    readLyricFilesMock.mockResolvedValueOnce({
      original: null,
      translation: null,
      originalUnreadable: true,
    })
    const result = await loadLyricForTrack(t({ filePath: 'C:\\music\\broken.flac' }))
    expect(result?.availability).toBe('malformed')
    expect(result?.lines).toEqual([])
  })

  it('下载入库曲目仅在显式策略下回退原平台网络歌词', async () => {
    const parsed: LyricData = {
      availability: 'available',
      lines: [{ time: 1, text: 'network' }],
      hasTranslation: false,
      hasRomanization: false,
    }
    getLyricMock.mockResolvedValue(parsed)
    readLyricFilesMock.mockResolvedValue({
      original: null,
      translation: null,
      romanization: null,
      originalUnreadable: false,
    })
    const downloaded = t({
      id: 'local-id',
      filePath: 'C:\\music\\download.flac',
      originSource: 'demo',
      originTrackId: '99',
    })
    expect(await loadLyricForTrack(downloaded)).toBeNull()
    expect(getLyricMock).not.toHaveBeenCalled()
    expect(await loadLyricForTrack(downloaded, { networkFallback: 'include-origin' })).toBe(parsed)
    expect(getLyricMock).toHaveBeenCalledWith('99', 'lyric')
  })
})
