import { describe, expect, it } from 'vitest'
import { nextSettingsMatch } from '@/utils/settingsSearch'

const rows = ['最小化到托盘', '淡入淡出 暂停、继续播放和切歌时音量渐变', 'Logo 首页', '调试日志输出', '背景封面模糊']

describe('设置页搜索命中推进', () => {
  it('首次搜索取第一个匹配项，不区分大小写', () => {
    expect(nextSettingsMatch(rows, 'logo', null)).toBe(2)
    expect(nextSettingsMatch(rows, '  托盘 ', null)).toBe(0)
  })

  it('同一个词再回车跳下一项，到末尾绕回第一项', () => {
    // 含"出"的行：1（淡出）、3（输出）
    expect(nextSettingsMatch(rows, '出', null)).toBe(1)
    expect(nextSettingsMatch(rows, '出', { query: '出', index: 1 })).toBe(3)
    expect(nextSettingsMatch(rows, '出', { query: '出', index: 3 })).toBe(1)
  })

  it('只有一个匹配项时反复回车停在它身上', () => {
    expect(nextSettingsMatch(rows, '模糊', { query: '模糊', index: 4 })).toBe(4)
  })

  it('换了词从头开始，不沿用上次的位置', () => {
    expect(nextSettingsMatch(rows, '淡', { query: '出', index: 3 })).toBe(1)
  })

  it('没有匹配项返回 null', () => {
    expect(nextSettingsMatch(rows, '不存在的设置', null)).toBeNull()
    expect(nextSettingsMatch([], '托盘', null)).toBeNull()
  })
})
