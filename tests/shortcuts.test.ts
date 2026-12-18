import { describe, it, expect } from 'vitest'
import {
  bindingFromEvent,
  matchesBinding,
  effectiveBindings,
  findConflict,
  formatBinding,
  type KeyEventLike,
} from '@/utils/shortcuts'

function ev(code: string, mods: Partial<KeyEventLike> = {}): KeyEventLike {
  return { code, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, ...mods }
}

describe('bindingFromEvent', () => {
  it('修饰键 + 主键 → 规范绑定串', () => {
    expect(bindingFromEvent(ev('ArrowRight', { ctrlKey: true, shiftKey: true }))).toBe('Ctrl+Shift+ArrowRight')
    expect(bindingFromEvent(ev('Space'))).toBe('Space')
    expect(bindingFromEvent(ev('KeyP', { ctrlKey: true }))).toBe('Ctrl+KeyP')
  })

  it('WebView2 非标准空格事件仍规范为 Space，空 code 不会被保存成停用值', () => {
    expect(bindingFromEvent(ev('', { key: ' ' }))).toBe('Space')
    expect(bindingFromEvent(ev(' ', { key: ' ' }))).toBe('Space')
    expect(bindingFromEvent(ev('Unidentified', { key: ' ' }))).toBe('Space')
    expect(bindingFromEvent(ev(''))).toBe(null)
  })

  it('单独修饰键返回 null（继续等待主键）', () => {
    expect(bindingFromEvent(ev('ControlLeft', { ctrlKey: true }))).toBe(null)
    expect(bindingFromEvent(ev('ShiftRight', { shiftKey: true }))).toBe(null)
    expect(bindingFromEvent(ev('AltLeft', { altKey: true }))).toBe(null)
  })

  it('Win/Meta 组合不降级保存成普通键位', () => {
    expect(bindingFromEvent(ev('MetaLeft', { metaKey: true }))).toBe(null)
    expect(bindingFromEvent(ev('KeyP', { metaKey: true }))).toBe(null)
  })
})

describe('matchesBinding', () => {
  it('修饰键精确匹配，多按/少按都不命中', () => {
    expect(matchesBinding(ev('Space'), 'Space')).toBe(true)
    // 多按了 Ctrl
    expect(matchesBinding(ev('Space', { ctrlKey: true }), 'Space')).toBe(false)
    // 少按了 Shift
    expect(matchesBinding(ev('ArrowRight', { ctrlKey: true }), 'Ctrl+Shift+ArrowRight')).toBe(false)
    expect(matchesBinding(ev('ArrowRight', { ctrlKey: true, shiftKey: true }), 'Ctrl+Shift+ArrowRight')).toBe(true)
  })

  it('Win/Meta 组合不误命中普通绑定，停用项永不命中', () => {
    expect(matchesBinding(ev('KeyP', { metaKey: true }), 'KeyP')).toBe(false)
    expect(matchesBinding(ev('Space'), '')).toBe(false)
  })

  it('运行时兼容非标准空格事件和历史单空格绑定', () => {
    expect(matchesBinding(ev('', { key: ' ' }), 'Space')).toBe(true)
    expect(matchesBinding(ev('Space', { key: ' ' }), ' ')).toBe(true)
  })
})

describe('effectiveBindings / findConflict', () => {
  it('自定义覆盖默认，未自定义的用默认', () => {
    const eff = effectiveBindings({ togglePlay: 'Ctrl+KeyP' })
    expect(eff.togglePlay).toBe('Ctrl+KeyP')
    expect(eff.nextTrack).toBe('Ctrl+Shift+ArrowRight')
  })

  it('空字符串停用单项，固定 Escape 不接受持久化覆盖', () => {
    const eff = effectiveBindings({ togglePlay: '', escape: '' })
    expect(eff.togglePlay).toBe('')
    expect(eff.nextTrack).toBe('Ctrl+Shift+ArrowRight')
    expect(eff.escape).toBe('Escape')
  })

  it('与其他动作生效键位撞车 → 返回冲突动作 id', () => {
    expect(findConflict({}, 'togglePlay', 'Ctrl+Shift+ArrowRight')).toBe('nextTrack')
    // 与自定义后的键位撞车也检测
    expect(findConflict({ nextTrack: 'Ctrl+KeyN' }, 'togglePlay', 'Ctrl+KeyN')).toBe('nextTrack')
  })

  it('不冲突/改回自己原键位 → null', () => {
    expect(findConflict({}, 'togglePlay', 'Ctrl+KeyP')).toBe(null)
    expect(findConflict({}, 'togglePlay', 'Space')).toBe(null)
  })
})

describe('formatBinding', () => {
  it('code 转用户可读文本', () => {
    expect(formatBinding('Ctrl+Shift+ArrowRight')).toBe('Ctrl+Shift+→')
    expect(formatBinding('Space')).toBe('空格')
    expect(formatBinding('Escape')).toBe('ESC')
    expect(formatBinding('Ctrl+KeyP')).toBe('Ctrl+P')
    expect(formatBinding('Alt+Digit3')).toBe('Alt+3')
    expect(formatBinding('')).toBe('已停用')
  })
})
