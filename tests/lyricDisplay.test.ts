import { describe, expect, it } from 'vitest'
import { findActiveLineIndex, lyricLineBlurPx, lyricTrackRoles, projectLyricLines, resolveLyricDisplayMode } from '@/utils/lyricDisplay'
import type { LyricData } from '@/types/lyrics'

const lyrics: LyricData = {
  availability: 'available',
  hasTranslation: true,
  hasRomanization: true,
  lines: [{
    time: 1,
    text: 'original',
    translation: 'translation',
    romanization: 'romanization',
  }],
}

describe('歌词显示投影', () => {
  it('三轨独立开关各自控制自己的内容', () => {
    expect(projectLyricLines(lyrics, true, false, false)).toEqual([{
      time: 1,
      text: 'original',
      translation: undefined,
      romanization: undefined,
    }])
    expect(projectLyricLines(lyrics, true, true, false)[0]).toMatchObject({
      text: 'original',
      translation: 'translation',
      romanization: undefined,
    })
  })

  it('原文不是特权轨：可以关掉原文只留罗马音', () => {
    expect(projectLyricLines(lyrics, false, false, true)).toEqual([{
      time: 1,
      text: '',
      translation: undefined,
      romanization: 'romanization',
    }])
  })

  it('开着的轨全都没内容时按无歌词投影，回退空装饰态', () => {
    // 三轨全关
    expect(projectLyricLines(lyrics, false, false, false)).toEqual([])
    // 只开翻译但歌词没有翻译轨：等效没有可显示内容
    const noTrans: LyricData = { ...lyrics, hasTranslation: false, hasRomanization: false }
    expect(projectLyricLines(noTrans, false, true, true)).toEqual([])
  })

  // credit 行（作词/作曲）往往只有原文轨：关原文后它一个字不剩，留着就是黑底高亮扫上去的实心黑条，整行滤掉；有内容的行照常保留
  it('投影后没有任何内容的行整行过滤', () => {
    const withCredit: LyricData = {
      availability: 'available',
      hasTranslation: true,
      hasRomanization: true,
      lines: [
        { time: 0, text: '作词 : someone' },
        { time: 1, text: 'original', translation: 'translation', romanization: 'romanization' },
      ],
    }
    const projected = projectLyricLines(withCredit, false, true, true)
    expect(projected).toHaveLength(1)
    expect(projected[0]).toMatchObject({ time: 1, text: '' })
  })

  it('总开关不参与数据投影，隐藏后可按原子项状态直接恢复', () => {
    const projected = projectLyricLines(lyrics, true, true, true)
    expect(projected[0]).toMatchObject({
      text: 'original',
      translation: 'translation',
      romanization: 'romanization',
    })
  })

  it('无歌词或关闭歌词行时统一显示空歌词装饰区域', () => {
    expect(resolveLyricDisplayMode(0, true)).toBe('empty')
    expect(resolveLyricDisplayMode(1, false)).toBe('empty')
    expect(resolveLyricDisplayMode(1, true)).toBe('lyrics')
  })
})

describe('字号角色分配', () => {
  const projectedAll = projectLyricLines(lyrics, true, true, true)

  it('三轨全在：原文主要、译文次级、罗马音末级', () => {
    expect(lyricTrackRoles(projectedAll)).toEqual({
      original: 'role-primary',
      translation: 'role-secondary',
      romanization: 'role-tertiary',
    })
  })

  it('关掉原文：译文升主要、罗马音升次级', () => {
    const projected = projectLyricLines(lyrics, false, true, true)
    expect(lyricTrackRoles(projected)).toEqual({
      original: '',
      translation: 'role-primary',
      romanization: 'role-secondary',
    })
  })

  it('只留罗马音：罗马音用主要字号', () => {
    const projected = projectLyricLines(lyrics, false, false, true)
    expect(lyricTrackRoles(projected)).toEqual({
      original: '',
      translation: '',
      romanization: 'role-primary',
    })
  })
})

describe('歌词模糊景深', () => {
  it('当前行清晰，已唱歌词逐行加深，未唱歌词轻度模糊并封顶', () => {
    expect(lyricLineBlurPx(4, 4, true)).toBe(0)
    expect(lyricLineBlurPx(3, 4, true)).toBeCloseTo(0.4)
    expect(lyricLineBlurPx(0, 4, true)).toBeCloseTo(1.6)
    expect(lyricLineBlurPx(5, 4, true)).toBeCloseTo(0.2)
    expect(lyricLineBlurPx(20, 4, true)).toBe(1.8)
  })

  it('关闭设置、尚无活动行或手动浏览时保持清晰', () => {
    expect(lyricLineBlurPx(0, 4, false)).toBe(0)
    expect(lyricLineBlurPx(0, -1, true)).toBe(0)
    expect(lyricLineBlurPx(0, 4, true, true)).toBe(0)
  })
})

describe('当前歌词行', () => {
  const lines = [
    { time: 1, text: 'one' },
    { time: 3, text: 'two' },
    { time: 5, text: 'three' },
  ]

  it('沿用 0.2 秒提前量并让最后一行持续到结尾', () => {
    expect(findActiveLineIndex(lines, 0)).toBe(0)
    expect(findActiveLineIndex(lines, 2.79)).toBe(0)
    expect(findActiveLineIndex(lines, 2.8)).toBe(1)
    expect(findActiveLineIndex(lines, 99)).toBe(2)
  })

  it('空歌词没有活动行', () => {
    expect(findActiveLineIndex([], 10)).toBe(-1)
  })
})
