// 快捷键系统的纯逻辑层：动作注册表 + 绑定串解析/匹配/冲突检测/显示格式化
//
// 绑定串格式：[Ctrl+][Shift+][Alt+]<e.code>，如 "Ctrl+Shift+ArrowRight"、"Space"。统一用 e.code（物理键位）而非 e.key，避免输入法/大小写/Shift 变形（"?" vs "/"）干扰。用户自定义只存差异项（settings.shortcuts），默认键位在这里的注册表。

export interface ShortcutActionDef {
  id: string
  label: string
  desc: string
  defaultBinding: string
  /** 固定键位不可自定义（如 ESC，编辑捕获时 Escape 被用作取消键，无法录入） */
  fixed?: boolean
}

// 动作注册表：新增快捷键动作 = 这里加一行 + useKeyboardShortcuts 里接一个 handler
export const SHORTCUT_ACTIONS: ShortcutActionDef[] = [
  { id: 'togglePlay', label: '暂停/播放', desc: '切换播放状态', defaultBinding: 'Space' },
  { id: 'nextTrack', label: '下一首', desc: '切换到下一首歌曲', defaultBinding: 'Ctrl+Shift+ArrowRight' },
  { id: 'prevTrack', label: '上一首', desc: '切换到上一首歌曲', defaultBinding: 'Ctrl+Shift+ArrowLeft' },
  { id: 'toggleFullscreen', label: '全屏', desc: '切换全屏显示', defaultBinding: 'F11' },
  { id: 'escape', label: '退出/关闭', desc: '退出播放界面', defaultBinding: 'Escape', fixed: true },
]

/** 键盘事件的最小形状（便于单测构造，不依赖 DOM KeyboardEvent） */
export interface KeyEventLike {
  code: string
  key?: string
  ctrlKey: boolean
  shiftKey: boolean
  altKey: boolean
  metaKey: boolean
}

// 单独按下的修饰键不构成绑定
const MODIFIER_CODES = new Set([
  'ControlLeft', 'ControlRight',
  'ShiftLeft', 'ShiftRight',
  'AltLeft', 'AltRight',
  'MetaLeft', 'MetaRight',
])

/** 从按键事件生成绑定串；仅修饰键或包含 Win/Meta 时返回 null（继续等待主键） */
export function bindingFromEvent(e: KeyEventLike): string | null {
  // WebView2/输入法在隐藏 input 上偶尔把空格报告为 ""、" " 或 Unidentified；统一收敛为 Space；其余空 code 不允许落盘，因为空字符串在设置中表示“停用”。
  const code = e.key === ' ' && (!e.code || e.code === ' ' || e.code === 'Unidentified')
    ? 'Space'
    : e.code === ' '
      ? 'Space'
      : e.code
  if (!code || MODIFIER_CODES.has(code) || e.metaKey) return null
  const parts: string[] = []
  if (e.ctrlKey) parts.push('Ctrl')
  if (e.shiftKey) parts.push('Shift')
  if (e.altKey) parts.push('Alt')
  parts.push(code)
  return parts.join('+')
}

/** 事件是否精确命中绑定（修饰键必须完全一致，多按/少按都不算） */
export function matchesBinding(e: KeyEventLike, binding: string): boolean {
  if (!binding || e.metaKey) return false
  const parts = binding.split('+')
  // 兼容已保存的单空格绑定，并与录入侧统一使用 Space。
  const bindingCode = parts[parts.length - 1] === ' ' ? 'Space' : parts[parts.length - 1]
  const eventCode = e.key === ' ' && (!e.code || e.code === ' ' || e.code === 'Unidentified')
    ? 'Space'
    : e.code === ' '
      ? 'Space'
      : e.code
  const needCtrl = parts.includes('Ctrl')
  const needShift = parts.includes('Shift')
  const needAlt = parts.includes('Alt')
  return eventCode === bindingCode
    && e.ctrlKey === needCtrl
    && e.shiftKey === needShift
    && e.altKey === needAlt
}

/** 合成生效键位表：默认注册表 + 用户自定义覆盖 */
export function effectiveBindings(custom: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = {}
  for (const action of SHORTCUT_ACTIONS) {
    result[action.id] = action.fixed ? action.defaultBinding : (custom[action.id] ?? action.defaultBinding)
  }
  return result
}

/** 冲突检测：candidate 若与其他动作的生效键位相同，返回冲突动作的 id，否则 null。actionId 自身除外（把键位改回原值不算冲突） */
export function findConflict(
  custom: Record<string, string>,
  actionId: string,
  candidate: string,
): string | null {
  const effective = effectiveBindings(custom)
  for (const [id, binding] of Object.entries(effective)) {
    if (id !== actionId && binding === candidate) return id
  }
  return null
}

// e.code → 显示名（未列出的 code 做通用清洗：KeyA→A、Digit1→1）
const CODE_DISPLAY: Record<string, string> = {
  ' ': '空格',
  'Space': '空格',
  'ArrowLeft': '←',
  'ArrowRight': '→',
  'ArrowUp': '↑',
  'ArrowDown': '↓',
  'Enter': '回车',
  'Backspace': '退格',
  'Delete': '删除',
  'Tab': 'Tab',
  'Escape': 'ESC',
}

/** 绑定串 → 用户可读文本（"Ctrl+Shift+ArrowRight" → "Ctrl+Shift+→"） */
export function formatBinding(binding: string): string {
  if (!binding) return '已停用'
  return binding
    .split('+')
    .map(part => {
      if (part === 'Ctrl' || part === 'Shift' || part === 'Alt') return part
      if (CODE_DISPLAY[part]) return CODE_DISPLAY[part]
      if (part.startsWith('Key') && part.length === 4) return part.slice(3)
      if (part.startsWith('Digit') && part.length === 6) return part.slice(5)
      return part
    })
    .join('+')
}
