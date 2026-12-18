import { describe, expect, it } from 'vitest'
import {
  auxActionToSettingsPatch,
  buildDesktopLyricProjection,
  buildTrayMenuProjection,
} from '@/services/overlayProjection'
import { desktopLyricOpacityLevel } from '@/overlay/desktopLyricModel'
import type { DesktopLyricDisplaySettings } from '@/overlay/protocol'
import type { Track } from '@/types/track'

const track: Track = {
  id: '1',
  title: 'song',
  artist: 'artist',
  album: 'album',
  duration: 180,
  filePath: 'C:\\music\\song.flac',
  source: 'local',
}

// 显示设置随投影传入（真源是 settingsStore），测试用固定值
const display: DesktopLyricDisplaySettings = {
  fontSize: 32,
  opacityLevel: 10,
  lineCount: 2,
  secondary: 'next',
  locked: false,
}

describe('桌面歌词投影构造', () => {
  it('当前行直接使用 lyricStore 活动索引和原始进度时间基准', () => {
    const result = buildDesktopLyricProjection({
      track,
      lines: [
        { time: 1, text: 'one', translation: '一', romanization: 'yi' },
        { time: 3, text: 'two', translation: '二', romanization: 'er' },
        { time: 8, text: 'three' },
      ],
      activeLineIndex: 1,
      position: 3.04,
      playing: true,
      buffering: false,
      bpm: 128,
      hasTranslation: true,
      hasRomanization: true,
      display,
    })

    expect(result).toMatchObject({
      trackKey: 'local:1',
      primary: 'two',
      nextPrimary: 'three',
      current: { original: 'two', translation: '二', romanization: 'er' },
      lineIndex: 1,
      alternating: true,
      start: 3,
      end: 8,
      position: 3.04,
      playing: true,
      buffering: false,
      noLyrics: false,
      bpm: 128,
      display,
    })
  })

  it('最后一行以曲目时长收尾', () => {
    const result = buildDesktopLyricProjection({
      track,
      lines: [{ time: 170, text: 'last' }],
      activeLineIndex: 0,
      position: 172,
      playing: false,
      buffering: false,
      bpm: null,
      hasTranslation: false,
      hasRomanization: false,
      display,
    })
    expect(result.start).toBe(170)
    expect(result.end).toBe(180)
  })

  it('无活动行投影为空歌词状态', () => {
    expect(buildDesktopLyricProjection({
      track: null,
      lines: [],
      activeLineIndex: -1,
      position: 0,
      playing: false,
      buffering: false,
      bpm: null,
      hasTranslation: false,
      hasRomanization: false,
      display,
    })).toMatchObject({
      trackKey: null,
      primary: '',
      nextPrimary: '',
      current: { original: '', translation: '', romanization: '' },
      lineIndex: -1,
      alternating: false,
      start: 0,
      end: 0,
      noLyrics: true,
    })
  })

  it('下一句模式下多行歌词启用交替布局，不看翻译和罗马音轨', () => {
    expect(buildDesktopLyricProjection({
      track,
      lines: [
        { time: 1, text: 'one', translation: '一', romanization: 'yi' },
        { time: 3, text: 'two', translation: '二', romanization: 'er' },
      ],
      activeLineIndex: 0,
      position: 1,
      playing: true,
      buffering: false,
      bpm: null,
      hasTranslation: true,
      hasRomanization: true,
      display,
    }).alternating).toBe(true)
  })

  it('关闭原文只留翻译或罗马音时主文本取首个非空轨道', () => {
    // displayLines 已按主播放器三轨开关裁剪：关原文后 text 为空、translation 有值
    const result = buildDesktopLyricProjection({
      track,
      lines: [
        { time: 1, text: '', translation: '一' },
        { time: 3, text: '', translation: '二' },
      ],
      activeLineIndex: 0,
      position: 1,
      playing: true,
      buffering: false,
      bpm: null,
      hasTranslation: true,
      hasRomanization: false,
      display,
    })
    expect(result.primary).toBe('一')
    expect(result.nextPrimary).toBe('二')
    expect(result.alternating).toBe(true)

    const romaOnly = buildDesktopLyricProjection({
      track,
      lines: [{ time: 1, text: '', romanization: 'yi' }],
      activeLineIndex: 0,
      position: 1,
      playing: true,
      buffering: false,
      bpm: null,
      hasTranslation: false,
      hasRomanization: true,
      display,
    })
    expect(romaOnly.primary).toBe('yi')
    expect(romaOnly.noLyrics).toBe(false)
  })

  it('托盘菜单投影：只有已选中当前曲目时可播，未加载态即使有队列也禁用', () => {
    const base = { playing: false, lyricEnabled: true, lyricLocked: false, playerAlwaysOnTop: false }
    expect(buildTrayMenuProjection({ ...base, hasCurrentTrack: false })).toMatchObject({
      canPlay: false,
      playing: false,
      lyricEnabled: true,
      lyricLocked: false,
    })
    // session 恢复后有当前曲目（引擎里还没有它）也算可播，togglePlay 会加载续播
    expect(buildTrayMenuProjection({ ...base, hasCurrentTrack: true }).canPlay).toBe(true)
    expect(buildTrayMenuProjection({ ...base, hasCurrentTrack: false }).canPlay).toBe(false)
  })

  it('次行为翻译/罗马音时不启用交替布局', () => {
    expect(buildDesktopLyricProjection({
      track,
      lines: [
        { time: 1, text: 'one', translation: '一' },
        { time: 3, text: 'two', translation: '二' },
      ],
      activeLineIndex: 0,
      position: 1,
      playing: true,
      buffering: false,
      bpm: null,
      hasTranslation: true,
      hasRomanization: false,
      display: { ...display, secondary: 'translation' },
    }).alternating).toBe(false)
  })
})

describe('桌面歌词不透明度档位', () => {
  it('档位收敛到 1..10，最低档不是 0（0 会让歌词整个看不见，也就找不回控制条）', () => {
    expect(desktopLyricOpacityLevel(10)).toBe(10)
    expect(desktopLyricOpacityLevel(1)).toBe(1)
    expect(desktopLyricOpacityLevel(0)).toBe(1)
    expect(desktopLyricOpacityLevel(-5)).toBe(1)
    expect(desktopLyricOpacityLevel(11)).toBe(10)
    expect(desktopLyricOpacityLevel(3.4)).toBe(3)
  })

  // 设置文件是用户能编辑的外部输入，坏值不能把歌词变没
  it('设置文件里的非法值回落到完全不透明', () => {
    expect(desktopLyricOpacityLevel(Number.NaN)).toBe(10)
    expect(desktopLyricOpacityLevel(Number.POSITIVE_INFINITY)).toBe(10)
  })

  it('控制条动作映射成设置 patch 时同样收敛档位', () => {
    expect(auxActionToSettingsPatch({ role: 'desktopLyric', action: 'setOpacityLevel', opacityLevel: 7 }))
      .toEqual({ desktopLyricOpacityLevel: 7 })
    expect(auxActionToSettingsPatch({ role: 'desktopLyric', action: 'setOpacityLevel', opacityLevel: 0 }))
      .toEqual({ desktopLyricOpacityLevel: 1 })
  })

  it('档位随投影原样送到歌词窗', () => {
    expect(buildDesktopLyricProjection({
      track,
      lines: [{ time: 1, text: 'one' }],
      activeLineIndex: 0,
      position: 1,
      playing: true,
      buffering: false,
      bpm: null,
      hasTranslation: false,
      hasRomanization: false,
      display: { ...display, opacityLevel: 4 },
    }).display.opacityLevel).toBe(4)
  })
})
