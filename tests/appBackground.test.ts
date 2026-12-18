import { describe, expect, it } from 'vitest'
import {
  DEFAULT_BACKGROUND_COLOR,
  backgroundColorOf,
  backgroundImageBlurOf,
  backgroundModeOf,
  backgroundVeilOf,
  hexDraftToColor,
  isHexColor,
  sanitizeHexDraft,
} from '@/utils/appBackground'

describe('主窗口背景取值归一', () => {
  it('认得的档位原样返回，手改文件的坏值回落默认档', () => {
    expect(backgroundModeOf('cover')).toBe('cover')
    expect(backgroundModeOf('image')).toBe('image')
    expect(backgroundModeOf('video')).toBe('default')
    expect(backgroundModeOf('')).toBe('default')
  })

  it('设置里的颜色只收 #RRGGBB', () => {
    expect(isHexColor('#A1b2C3')).toBe(true)
    expect(isHexColor('a1b2c3')).toBe(false)
    expect(isHexColor('#abc')).toBe(false)
    expect(isHexColor('#gggggg')).toBe(false)
    expect(backgroundColorOf('red')).toBe(DEFAULT_BACKGROUND_COLOR)
  })

  it('白纱浓度按档位换算成不透明度，档位外的值回落默认档', () => {
    expect(backgroundVeilOf(0)).toBe(0)
    expect(backgroundVeilOf(5)).toBe(0.05)
    expect(backgroundVeilOf(50)).toBe(0.5)
    // 旧档位（30/70）与手改的值回落默认档 15
    expect(backgroundVeilOf(30)).toBe(0.15)
    expect(backgroundVeilOf(70)).toBe(0.15)
    expect(backgroundVeilOf(Number.NaN)).toBe(0.15)
  })

  it('图片模糊只认档位，档位外回落不模糊', () => {
    expect(backgroundImageBlurOf(20)).toBe(20)
    expect(backgroundImageBlurOf(13)).toBe(0)
  })
})

describe('颜色输入框', () => {
  it('只留十六进制字符，最多六位，统一小写', () => {
    expect(sanitizeHexDraft('#FF-cc 0Gz9')).toBe('ffcc09')
    expect(sanitizeHexDraft('1234567890')).toBe('123456')
    expect(sanitizeHexDraft('中文')).toBe('')
  })

  it('不足六位末尾补 0', () => {
    expect(hexDraftToColor('ffc')).toBe('#ffc000')
    expect(hexDraftToColor('')).toBe('#000000')
    expect(hexDraftToColor('A1B2C3')).toBe('#a1b2c3')
  })

  // 输入框里井号是可编辑的原文的一部分：有就认，没有就补，结果一样
  it('井号可有可无', () => {
    expect(hexDraftToColor('#abc')).toBe('#abc000')
    expect(hexDraftToColor('abc')).toBe('#abc000')
    expect(hexDraftToColor('#A1B2C3')).toBe('#a1b2c3')
    expect(hexDraftToColor('#')).toBe('#000000')
  })
})
