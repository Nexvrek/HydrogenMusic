import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/stores/playerStore', () => ({ usePlayerStore: vi.fn() }))
vi.mock('@/stores/settingsStore', () => ({ useSettingsStore: vi.fn() }))
vi.mock('@/stores/onlineMvStore', () => ({ useOnlineMvStore: vi.fn() }))

import { handleKeyboardShortcut, isEditableShortcutTarget } from '@/composables/useKeyboardShortcuts'

function keyEvent(
  code: string,
  options: Partial<KeyboardEvent> = {},
): KeyboardEvent {
  return {
    code,
    key: code === 'Space' ? ' ' : code,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    metaKey: false,
    repeat: false,
    defaultPrevented: false,
    target: { tagName: 'DIV', isContentEditable: false, closest: () => null },
    preventDefault: vi.fn(),
    ...options,
  } as unknown as KeyboardEvent
}

function player() {
  return {
    widgetState: true,
    togglePlay: vi.fn(),
    playNext: vi.fn(),
    playPrev: vi.fn(),
  }
}

// 大多数用例不关心全屏，给个哑回调占位
const noopFs = () => {}

// 生产函数形参是 EventTarget，但它只摸 tagName、isContentEditable、closest 三个属性。
// 这里造的是鸭子类型的最小假元素，与 EventTarget 没有结构重叠，所以在声明这一处断言一次，用例里就不用逐个绕
const EDITABLE_TARGETS = [
  { tagName: 'INPUT' },
  { tagName: 'TEXTAREA' },
  { tagName: 'SELECT' },
  { tagName: 'DIV', isContentEditable: true },
  { tagName: 'SPAN', closest: () => ({ role: 'textbox' }) },
] as unknown as EventTarget[]

describe('handleKeyboardShortcut', () => {
  beforeEach(() => vi.clearAllMocks())

  it('忽略长按 repeat，普通单次按键仍触发一次', () => {
    const p = player()
    handleKeyboardShortcut(keyEvent('Space', { repeat: true }), {}, p, false, noopFs)
    expect(p.togglePlay).not.toHaveBeenCalled()

    handleKeyboardShortcut(keyEvent('Space'), {}, p, false, noopFs)
    expect(p.togglePlay).toHaveBeenCalledTimes(1)
  })

  it('设置页捕获并 preventDefault 的录入按键不会再触发全局播放动作', () => {
    const p = player()
    handleKeyboardShortcut(keyEvent('Space', { defaultPrevented: true }), {}, p, false, noopFs)
    expect(p.togglePlay).not.toHaveBeenCalled()
  })

  it('输入框、下拉框和富文本区域优先接收空格', () => {
    const p = player()
    for (const target of EDITABLE_TARGETS) {
      handleKeyboardShortcut(keyEvent('Space', { target }), {}, p, false, noopFs)
    }
    expect(p.togglePlay).not.toHaveBeenCalled()
  })

  it('在线 MV 打开时屏蔽歌曲播放和切歌快捷键', () => {
    const p = player()
    handleKeyboardShortcut(keyEvent('Space'), {}, p, true, noopFs)
    handleKeyboardShortcut(keyEvent('ArrowRight', { ctrlKey: true, shiftKey: true }), {}, p, true, noopFs)
    handleKeyboardShortcut(keyEvent('ArrowLeft', { ctrlKey: true, shiftKey: true }), {}, p, true, noopFs)
    expect(p.togglePlay).not.toHaveBeenCalled()
    expect(p.playNext).not.toHaveBeenCalled()
    expect(p.playPrev).not.toHaveBeenCalled()
  })

  it('离线 MV不占用在线播放器状态，歌曲快捷键保持正常', () => {
    const p = player()
    handleKeyboardShortcut(keyEvent('ArrowRight', { ctrlKey: true, shiftKey: true }), {}, p, false, noopFs)
    expect(p.playNext).toHaveBeenCalledTimes(1)
    // 认领自己那个面。断言的是"没有顺手复用别人的标识"，编译器管不了这件事
    expect(p.playNext).toHaveBeenCalledWith({ kind: 'user-transport', surface: 'shortcut' })
  })

  it('F11 触发全屏切换，且不落入其他动作', () => {
    const p = player()
    const fs = vi.fn()
    handleKeyboardShortcut(keyEvent('F11'), {}, p, false, fs)
    expect(fs).toHaveBeenCalledTimes(1)
    expect(p.togglePlay).not.toHaveBeenCalled()
  })

  it('全屏键位可自定义，改绑后 F11 失效新键生效', () => {
    const p = player()
    const fs = vi.fn()
    const custom = { toggleFullscreen: 'Ctrl+Enter' }
    handleKeyboardShortcut(keyEvent('F11'), custom, p, false, fs)
    expect(fs).not.toHaveBeenCalled()
    handleKeyboardShortcut(keyEvent('Enter', { ctrlKey: true }), custom, p, false, fs)
    expect(fs).toHaveBeenCalledTimes(1)
  })

  it('在线 MV 打开时全屏快捷键同样停用', () => {
    const p = player()
    const fs = vi.fn()
    handleKeyboardShortcut(keyEvent('F11'), {}, p, true, fs)
    expect(fs).not.toHaveBeenCalled()
  })

  it('单项停用后只禁用目标动作', () => {
    const p = player()
    handleKeyboardShortcut(keyEvent('Space'), { togglePlay: '' }, p, false, noopFs)
    handleKeyboardShortcut(
      keyEvent('ArrowRight', { ctrlKey: true, shiftKey: true }),
      { togglePlay: '' },
      p,
      false,
      noopFs,
    )
    expect(p.togglePlay).not.toHaveBeenCalled()
    expect(p.playNext).toHaveBeenCalledTimes(1)
  })

  // 窗口在前台时 WebView 把键盘媒体键当普通按键收下、到不了系统媒体控件，只能在这里接。
  // 程序模拟或没有扫描码的按键 code 是空的，所以按 key 认
  it('键盘媒体键按 key 认，code 为空也照样分发，认领系统媒体键那个面', () => {
    const p = player()
    const playPause = keyEvent('', { key: 'MediaPlayPause' })
    handleKeyboardShortcut(playPause, {}, p, false, noopFs)
    handleKeyboardShortcut(keyEvent('', { key: 'MediaTrackNext' }), {}, p, false, noopFs)
    handleKeyboardShortcut(keyEvent('', { key: 'MediaTrackPrevious' }), {}, p, false, noopFs)
    expect(p.togglePlay).toHaveBeenCalledWith('media-session')
    expect(p.playNext).toHaveBeenCalledWith({ kind: 'user-transport', surface: 'media-session' })
    expect(p.playPrev).toHaveBeenCalledWith({ kind: 'user-transport', surface: 'media-session' })
    expect(playPause.preventDefault).toHaveBeenCalled()
  })

  // 媒体键只归歌曲：输入框里、在线 MV 开着时都照样控制歌曲；长按的 repeat 不连发
  it('媒体键不让位给输入框与在线 MV，repeat 不连发', () => {
    const p = player()
    for (const target of EDITABLE_TARGETS) {
      handleKeyboardShortcut(keyEvent('', { key: 'MediaPlayPause', target }), {}, p, false, noopFs)
    }
    handleKeyboardShortcut(keyEvent('', { key: 'MediaPlayPause' }), {}, p, true, noopFs)
    handleKeyboardShortcut(keyEvent('', { key: 'MediaPlayPause', repeat: true }), {}, p, false, noopFs)
    expect(p.togglePlay).toHaveBeenCalledTimes(EDITABLE_TARGETS.length + 1)
  })
})

describe('isEditableShortcutTarget', () => {
  it('普通应用表面不被误判为编辑区域', () => {
    expect(isEditableShortcutTarget({
      tagName: 'DIV',
      isContentEditable: false,
      closest: () => null,
    } as unknown as EventTarget)).toBe(false)
  })
})
