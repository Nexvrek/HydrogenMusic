import { describe, expect, it } from 'vitest'
import {
  acceptsAuxEnvelope,
  type DesktopLyricDisplaySettings,
  type DesktopLyricProjection,
  type DesktopLyricSecondary,
} from '@/overlay/protocol'
import {
  desktopLyricAlternatingSlots,
  desktopLyricCycleSeconds,
  desktopLyricClockRunning,
  desktopLyricLineDurationMs,
  desktopLyricNextSecondary,
  desktopLyricPrimaryText,
  desktopLyricScrollTiming,
  desktopLyricSecondaryFor,
  desktopLyricSecondaryText,
} from '@/overlay/desktopLyricModel'

/**
 * 显示设置。用例只写自己关心的那一两项，其余取默认。
 * 十处用例共用这个工厂，生产给这个设置加一个字段只要改这一处，各写完整字面量就得补十遍
 */
function display(over: Partial<DesktopLyricDisplaySettings> = {}): DesktopLyricDisplaySettings {
  return { fontSize: 32, opacityLevel: 10, lineCount: 2, secondary: 'next', locked: false, ...over }
}

function projection(overrides: Partial<DesktopLyricProjection> = {}): DesktopLyricProjection {
  return {
    trackKey: 'local:1',
    primary: '原文',
    nextPrimary: '下一句',
    current: {
      original: '原文',
      translation: '翻译',
      romanization: 'luo ma yin',
    },
    lineIndex: 1,
    alternating: false,
    hasTranslation: true,
    hasRomanization: true,
    start: 10,
    end: 15,
    position: 12,
    playing: true,
    buffering: false,
    noLyrics: false,
    bpm: 120,
    display: display(),
    ...overrides,
  }
}

describe('overlay 投影协议', () => {
  it('只接受严格递增且安全的 seq', () => {
    const last = new Map([['main', 10]])
    expect(acceptsAuxEnvelope(last, { source: 'main', seq: 11, payload: null })).toBe(true)
    expect(acceptsAuxEnvelope(last, { source: 'main', seq: 10, payload: null })).toBe(false)
    expect(acceptsAuxEnvelope(last, { source: 'main', seq: 9, payload: null })).toBe(false)
    expect(acceptsAuxEnvelope(last, { source: 'main', seq: Number.MAX_SAFE_INTEGER + 1, payload: null })).toBe(false)
  })

  it('seq 按 source 分桶，各窗口计数独立', () => {
    const last = new Map([['desktop-lyric', 10]])
    // 别的窗口刚起步的 seq 1 不被歌词窗的大计数吞掉
    expect(acceptsAuxEnvelope(last, { source: 'tray-menu', seq: 1, payload: null })).toBe(true)
    // 没见过的 source 从 -1 起步，seq 0 也接受
    expect(acceptsAuxEnvelope(last, { source: 'fresh', seq: 0, payload: null })).toBe(true)
  })
})

describe('桌面歌词显示模型', () => {
  it('次行按设置选择，目标轨缺失时自然回退下一句', () => {
    expect(desktopLyricSecondaryText(projection())).toBe('下一句')
    expect(desktopLyricSecondaryText(projection({
      display: display({ secondary: 'translation' }),
    }))).toBe('翻译')
    expect(desktopLyricSecondaryText(projection({
      current: { original: '原文', translation: '', romanization: '' },
      display: display({ secondary: 'romanization' }),
    }))).toBe('下一句')
    expect(desktopLyricSecondaryText(projection({
      display: display({ lineCount: 1 }),
    }))).toBe('')
  })

  it('次行目标轨与主文本相同时兜底下一句，主次不重复', () => {
    // 关原文后翻译已当主文本：次行选"译"不能再显示同一句
    expect(desktopLyricSecondaryText(projection({
      primary: '翻译',
      current: { original: '', translation: '翻译', romanization: '' },
      display: display({ secondary: 'translation' }),
    }))).toBe('下一句')
    expect(desktopLyricSecondaryText(projection({
      primary: 'luo ma yin',
      current: { original: '', translation: '', romanization: 'luo ma yin' },
      display: display({ secondary: 'romanization' }),
    }))).toBe('下一句')
  })

  it('横向滚动按歌词行区间换算并夹在合法范围内', () => {
    expect(desktopLyricLineDurationMs(10, 15)).toBe(5000)
    expect(desktopLyricLineDurationMs(15, 10)).toBe(0)
    expect(desktopLyricScrollTiming(10, 15, 8).currentTimeMs).toBe(0)
    expect(desktopLyricScrollTiming(10, 15, 12).currentTimeMs).toBe(2000)
    expect(desktopLyricScrollTiming(10, 15, 20).currentTimeMs).toBe(5000)
  })

  it('滚动时间轴按行时长自适应头尾停留', () => {
    expect(desktopLyricScrollTiming(0, 6, 0)).toMatchObject({
      durationMs: 6000,
      pauseMs: 1000,
      headEnd: 1 / 6,
      tailStart: 5 / 6,
    })
    const short = desktopLyricScrollTiming(0, 1.5, 0)
    expect(short.durationMs).toBe(1500)
    expect(short.pauseMs).toBe(500)
    expect(short.headEnd).toBeCloseTo(1 / 3)
    expect(short.tailStart).toBeCloseTo(2 / 3)
  })

  it('横向滚动只在媒体时钟实际推进时运行', () => {
    expect(desktopLyricClockRunning(projection({ position: 9.9 }))).toBe(false)
    expect(desktopLyricClockRunning(projection({ position: 10 }))).toBe(true)
    expect(desktopLyricClockRunning(projection({ buffering: true }))).toBe(false)
    expect(desktopLyricClockRunning(projection({ playing: false }))).toBe(false)
  })

  it('交替布局按索引奇偶固定左上右下槽位，槽位吃显示主文本', () => {
    expect(desktopLyricAlternatingSlots(projection({
      lineIndex: 0,
      alternating: true,
    }))).toEqual({
      left: { text: '原文', active: true },
      right: { text: '下一句', active: false },
    })
    expect(desktopLyricAlternatingSlots(projection({
      lineIndex: 1,
      alternating: true,
    }))).toEqual({
      left: { text: '下一句', active: false },
      right: { text: '原文', active: true },
    })
    expect(desktopLyricAlternatingSlots(projection({
      lineIndex: 1,
      nextPrimary: '',
      alternating: true,
    }))?.left.text).toBe('')
    // 关原文时 primary 已是首个可见轨道文本（如翻译），槽位照常有内容
    expect(desktopLyricAlternatingSlots(projection({
      lineIndex: 0,
      primary: '仅翻译主文本',
      alternating: true,
    }))?.left.text).toBe('仅翻译主文本')
    expect(desktopLyricAlternatingSlots(projection({
      alternating: true,
      display: display({ lineCount: 1 }),
    }))).toBeNull()
  })

  it('次行内容循环跳过曲目没有的轨道', () => {
    const full = { hasTranslation: true, hasRomanization: true }
    expect(desktopLyricNextSecondary('next', full)).toBe('translation')
    expect(desktopLyricNextSecondary('translation', full)).toBe('romanization')
    expect(desktopLyricNextSecondary('romanization', full)).toBe('next')

    const noRoma = { hasTranslation: true, hasRomanization: false }
    expect(desktopLyricNextSecondary('next', noRoma)).toBe('translation')
    expect(desktopLyricNextSecondary('translation', noRoma)).toBe('next')

    const noTrans = { hasTranslation: false, hasRomanization: true }
    expect(desktopLyricNextSecondary('next', noTrans)).toBe('romanization')

    const originalOnly = { hasTranslation: false, hasRomanization: false }
    expect(desktopLyricNextSecondary('next', originalOnly)).toBe('next')
    // 设置里残留的不可用模式也能循环回 next（切歌后轨道消失的场景）
    expect(desktopLyricNextSecondary('romanization', originalOnly)).toBe('next')
  })

  // 单行只有一行，那一行显示哪一轨就是那个按钮唯一还能表达的事
  it('单行时主行按设置选轨，双行时恒为主文本', () => {
    const single = (secondary: DesktopLyricSecondary) => desktopLyricPrimaryText(projection({
      display: display({ lineCount: 1, secondary }),
    }))
    expect(single('original')).toBe('原文')
    expect(single('translation')).toBe('翻译')
    expect(single('romanization')).toBe('luo ma yin')
    // 'next' 是双行档位的取值，落到单行按原文处理，不至于显示下一句
    expect(single('next')).toBe('原文')

    // 选中的轨为空时落回主文本，宁可显示别的轨也不留一行空白
    expect(desktopLyricPrimaryText(projection({
      current: { original: '原文', translation: '', romanization: '' },
      display: display({ lineCount: 1, secondary: 'translation' }),
    }))).toBe('原文')

    for (const secondary of ['translation', 'romanization', 'original'] as DesktopLyricSecondary[]) {
      expect(desktopLyricPrimaryText(projection({
        display: display({ secondary }),
      })), secondary).toBe('原文')
    }
  })

  it('单行的循环表用原文替代下一句', () => {
    const full = { hasTranslation: true, hasRomanization: true }
    expect(desktopLyricNextSecondary('original', full, 1)).toBe('translation')
    expect(desktopLyricNextSecondary('translation', full, 1)).toBe('romanization')
    expect(desktopLyricNextSecondary('romanization', full, 1)).toBe('original')
    // 单行的循环里不该出现 next
    const onlyOriginal = { hasTranslation: false, hasRomanization: false }
    expect(desktopLyricNextSecondary('original', onlyOriginal, 1)).toBe('original')
    // 从另一档位的残留取值进来也能循环（切行数之后按钮第一下不该没反应）
    expect(desktopLyricNextSecondary('next', full, 1)).toBe('original')
  })

  // 一个设置字段两套语义，靠这层折叠保证各档位只看见自己的取值
  it('取值按行数收敛，另一档位的专属取值折回头一项', () => {
    expect(desktopLyricSecondaryFor('original', 2)).toBe('next')
    expect(desktopLyricSecondaryFor('next', 1)).toBe('original')
    expect(desktopLyricSecondaryFor('translation', 1)).toBe('translation')
    expect(desktopLyricSecondaryFor('translation', 2)).toBe('translation')
    // 设置文件是用户能编的外部输入
    expect(desktopLyricSecondaryFor('banana', 2)).toBe('next')
    expect(desktopLyricSecondaryFor('', 1)).toBe('original')
  })

  it('菱形周期按 120/bpm 秒，无 BPM 回退 1.6 秒', () => {
    expect(desktopLyricCycleSeconds(120)).toBe(1)
    expect(desktopLyricCycleSeconds(60)).toBe(2)
    expect(desktopLyricCycleSeconds(null)).toBe(1.6)
    expect(desktopLyricCycleSeconds(0)).toBe(1.6)
  })
})
