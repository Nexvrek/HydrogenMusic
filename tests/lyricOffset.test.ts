import { describe, expect, it } from 'vitest'
import { formatLyricOffset, parseLyricOffset, stepLyricOffset } from '@/utils/lyricOffset'

// 歌词偏移规则：±10 秒以内，精确到 0.01 秒，上下箭头一次 0.5 秒；认不出和越界都当没输入
describe('parseLyricOffset', () => {
  it('合法输入：正负号、两位以内小数、带不带单位 s、首尾空白', () => {
    expect(parseLyricOffset('1.5')).toBe(1.5)
    expect(parseLyricOffset('+0.25')).toBe(0.25)
    expect(parseLyricOffset('-10')).toBe(-10)
    expect(parseLyricOffset('10.00')).toBe(10)
    expect(parseLyricOffset('.5')).toBe(0.5)
    expect(parseLyricOffset('-0.01')).toBe(-0.01)
    expect(parseLyricOffset(' 2s ')).toBe(2)
    expect(parseLyricOffset('3S')).toBe(3)
    expect(parseLyricOffset('0')).toBe(0)
  })

  it('-0 当作 0，不显示成负零', () => {
    expect(Object.is(parseLyricOffset('-0'), 0)).toBe(true)
    expect(Object.is(parseLyricOffset('-0.00'), 0)).toBe(true)
  })

  it('越界：超过 ±10 秒', () => {
    expect(parseLyricOffset('10.01')).toBeNull()
    expect(parseLyricOffset('-10.5')).toBeNull()
    expect(parseLyricOffset('100')).toBeNull()
  })

  it('比 0.01 秒还细的、没输完的、认不出的都是非法', () => {
    for (const text of ['0.005', '1.234', '', ' ', '-', '+', '1.', '.', 'abc', '1e1', '0x10', '1,5', '--1', '1..2', 'Infinity', 'NaN', '１']) {
      expect(parseLyricOffset(text), JSON.stringify(text)).toBeNull()
    }
  })
})

describe('stepLyricOffset', () => {
  it('一次走 0.5 秒，结果收到百分之一秒', () => {
    expect(stepLyricOffset(0, 1)).toBe(0.5)
    expect(stepLyricOffset(0, -1)).toBe(-0.5)
    expect(stepLyricOffset(1.23, 1)).toBe(1.73)
    expect(stepLyricOffset(0.1, -1)).toBe(-0.4)
  })

  it('到 ±10 秒就停在边上', () => {
    expect(stepLyricOffset(9.8, 1)).toBe(10)
    expect(stepLyricOffset(10, 1)).toBe(10)
    expect(stepLyricOffset(-9.9, -1)).toBe(-10)
  })
})

describe('formatLyricOffset', () => {
  it('只有数字，浮点尾巴收掉，负零写成 0', () => {
    expect(formatLyricOffset(0.1 + 0.2)).toBe('0.3')
    expect(formatLyricOffset(-1.5)).toBe('-1.5')
    expect(formatLyricOffset(-0)).toBe('0')
    expect(formatLyricOffset(10)).toBe('10')
  })
})
