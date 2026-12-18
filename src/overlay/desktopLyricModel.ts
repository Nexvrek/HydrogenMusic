import type { DesktopLyricProjection, DesktopLyricSecondary } from '@/overlay/protocol'

// 字号边界与步长，歌词窗控制条和主窗口右键面板共用同一组值
export const DESKTOP_LYRIC_FONT_MIN = 16
export const DESKTOP_LYRIC_FONT_MAX = 64
export const DESKTOP_LYRIC_FONT_STEP = 2

// 不透明度档位：一档 10%，10 档 = 完全不透明；下界是 1 不是 0，0 档等于把歌词整个藏起来，用户看不见就找不回控制条了，而"不想显示"已经有开关了，不需要再用透明度表达一次
export const DESKTOP_LYRIC_OPACITY_MIN = 1
export const DESKTOP_LYRIC_OPACITY_MAX = 10
export const DESKTOP_LYRIC_OPACITY_STEP = 1

/** 档位收敛到 1..10 的整数。设置文件是用户能编辑的外部输入，越界值在这里归一化 */
export function desktopLyricOpacityLevel(value: number): number {
  if (!Number.isFinite(value)) return DESKTOP_LYRIC_OPACITY_MAX
  const level = Math.round(value)
  return Math.min(DESKTOP_LYRIC_OPACITY_MAX, Math.max(DESKTOP_LYRIC_OPACITY_MIN, level))
}

// 两个档位各有各的循环表，表里不含对方的专属取值：双行选的是"次行显示什么"，下一句只有在有第二行时才谈得上；单行选的是"唯一那行显示哪一轨"，此时没有次行，能选的就是三轨本身
const SECONDARY_ORDER_TWO_LINE: DesktopLyricSecondary[] = ['next', 'translation', 'romanization']
const SECONDARY_ORDER_ONE_LINE: DesktopLyricSecondary[] = ['original', 'translation', 'romanization']

function secondaryOrder(lineCount: 1 | 2): DesktopLyricSecondary[] {
  return lineCount === 1 ? SECONDARY_ORDER_ONE_LINE : SECONDARY_ORDER_TWO_LINE
}

/** 收敛设置里的取值。认不出的（设置文件是用户能编辑的外部输入）回落到当前档位的头一项，另一个档位的专属取值也一样：双行拿到 'original'、单行拿到 'next' 都属于"这个档位没有对应渲染"，折回头一项之后布局与按钮标签都回到该档位该有的样子 */
export function desktopLyricSecondaryFor(
  value: string,
  lineCount: 1 | 2,
): DesktopLyricSecondary {
  const order = secondaryOrder(lineCount)
  return order.includes(value as DesktopLyricSecondary)
    ? value as DesktopLyricSecondary
    : order[0]
}

// 循环切换，跳过曲目没有的轨道；每个档位的头一项恒可用，兜底不会死循环
export function desktopLyricNextSecondary(
  current: DesktopLyricSecondary,
  state: Pick<DesktopLyricProjection, 'hasTranslation' | 'hasRomanization'>,
  lineCount: 1 | 2 = 2,
): DesktopLyricSecondary {
  const order = secondaryOrder(lineCount)
  // 当前值可能是另一档位的取值，indexOf 给 -1，从头一项开始正好
  const from = order.indexOf(current)
  for (let step = 1; step <= order.length; step++) {
    const candidate = order[(from + step) % order.length]
    if (candidate === 'translation' && !state.hasTranslation) continue
    if (candidate === 'romanization' && !state.hasRomanization) continue
    return candidate
  }
  return order[0]
}

/** 唯一那行显示什么。只有单行才按设置选轨：双行的主行恒为 primary，选轨是次行的事。primary 是主播放器三轨开关裁剪后的首个非空轨道，所以 'original' 的准确含义是"跟着主播放器的轨道优先级走"而不是"一定显示原文"，原文轨被关掉时它就是翻译；选中的轨为空时也落回 primary，宁可显示别的轨也不留一行空白 */
export function desktopLyricPrimaryText(state: DesktopLyricProjection): string {
  if (state.display.lineCount !== 1) return state.primary
  if (state.display.secondary === 'translation' && state.current.translation) {
    return state.current.translation
  }
  if (state.display.secondary === 'romanization' && state.current.romanization) {
    return state.current.romanization
  }
  return state.primary
}

export function desktopLyricSecondaryText(state: DesktopLyricProjection): string {
  if (state.display.lineCount === 1) return ''
  // 目标轨与主文本相同（如关原文后翻译已当主文本）时兜底下一句，主次两行不重复
  if (state.display.secondary === 'translation'
    && state.current.translation && state.current.translation !== state.primary) {
    return state.current.translation
  }
  if (state.display.secondary === 'romanization'
    && state.current.romanization && state.current.romanization !== state.primary) {
    return state.current.romanization
  }
  return state.nextPrimary
}

export function desktopLyricCycleSeconds(bpm: number | null): number {
  return bpm !== null && bpm > 0 ? 120 / bpm : 1.6
}

export function desktopLyricLineDurationMs(start: number, end: number): number {
  return Math.max(0, end - start) * 1000
}

export interface DesktopLyricScrollTiming {
  durationMs: number
  pauseMs: number
  headEnd: number
  tailStart: number
  currentTimeMs: number
}

export function desktopLyricScrollTiming(
  start: number,
  end: number,
  position: number,
): DesktopLyricScrollTiming {
  const duration = desktopLyricLineDurationMs(start, end)
  const pauseMs = Math.min(1000, duration / 3)
  const pauseRatio = duration > 0 ? pauseMs / duration : 0
  return {
    durationMs: duration,
    pauseMs,
    headEnd: pauseRatio,
    tailStart: 1 - pauseRatio,
    currentTimeMs: Math.max(0, Math.min(duration, (position - start) * 1000)),
  }
}

export function desktopLyricClockRunning(state: DesktopLyricProjection): boolean {
  return state.playing && !state.buffering && state.position >= state.start
}

export interface DesktopLyricAlternatingSlot {
  text: string
  active: boolean
}

export interface DesktopLyricAlternatingSlots {
  left: DesktopLyricAlternatingSlot
  right: DesktopLyricAlternatingSlot
}

export function desktopLyricAlternatingSlots(
  state: DesktopLyricProjection,
): DesktopLyricAlternatingSlots | null {
  if (!state.alternating || state.display.lineCount !== 2 || state.lineIndex < 0) return null
  if (state.lineIndex % 2 === 0) {
    return {
      left: { text: state.primary, active: true },
      right: { text: state.nextPrimary, active: false },
    }
  }
  return {
    left: { text: state.nextPrimary, active: false },
    right: { text: state.primary, active: true },
  }
}
