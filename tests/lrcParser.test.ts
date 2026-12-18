import { describe, expect, it } from 'vitest'
import { extractLrcTimeline, parseLyrics } from '@/services/lrcParser'

describe('LRC 时间轴', () => {
  it('按现有 0.01 秒规则归一化、去重并忽略空正文', () => {
    expect(extractLrcTimeline([
      '[ar:Someone]',
      '[00:01.004]down',
      '[00:01.005]up',
      '[00:02.00][00:03.999]shared',
      '[00:04.00]   ',
      '[00:60.00]invalid',
    ].join('\n'))).toEqual([1, 1.01, 2, 4])
  })

  it('翻译与罗马音按归一化后的整数百分之一秒合并', () => {
    const parsed = parseLyrics(
      '[00:01.005]原文',
      '[00:01.01]translation',
      '[00:01.014]romanization',
    )
    expect(parsed.lines[0]).toMatchObject({
      time: 1.01,
      text: '原文',
      translation: 'translation',
      romanization: 'romanization',
    })
  })
})

// 歌词可能来自插件：一行写十万个时间标签会展开成十万行挂到界面上，只限原文长度挡不住这种展开
describe('LRC 展开上限', () => {
  it('一行里的时间标签展开后超过行数上限按格式错误处理', () => {
    const many = '[00:01.00]'.repeat(6_000) + 'x'
    expect(many.length).toBeLessThan(256 * 1024)
    expect(parseLyrics(many).availability).toBe('malformed')
  })

  it('展开后的总字数超过上限按格式错误处理', () => {
    const line = '[00:01.00]'.repeat(1_000) + 'y'.repeat(2_000)
    expect(parseLyrics(line).availability).toBe('malformed')
  })

  it('原文超过长度上限按格式错误处理', () => {
    const huge = '[00:01.00]' + 'z'.repeat(256 * 1024)
    expect(parseLyrics(huge).availability).toBe('malformed')
  })

  // 各轨自己都在额度内，但几千条同一时间戳的原文会各挂一份同一段长翻译，组装后交给界面的字数被放大
  it('翻译按时间戳挂到原文上之后再数一遍字数', () => {
    const original = '[00:01.00]x\n'.repeat(4_999)
    const translation = '[00:01.00]' + 'T'.repeat(250_000)
    expect(parseLyrics(original, translation).availability).toBe('malformed')
    // 同样的翻译只挂一条原文时照常
    expect(parseLyrics('[00:01.00]x', translation).availability).toBe('available')
  })

  it('原文、翻译、罗马音共用一份行数额度', () => {
    const lines = (count: number, text: string) => Array.from({ length: count }, (_, i) => `[00:${String(i % 60).padStart(2, '0')}.00]${text}`).join('\n')
    expect(parseLyrics(lines(2_000, 'a'), lines(2_000, 'b')).availability).toBe('available')
    expect(parseLyrics(lines(2_000, 'a'), lines(2_000, 'b'), lines(2_000, 'c')).availability).toBe('malformed')
  })
})
