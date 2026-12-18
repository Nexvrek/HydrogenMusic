import type { BackgroundSpec } from '@/utils/appBackground'

export const AUX_EVENTS = {
  ready: 'aux:ready',
  bootstrap: 'aux:bootstrap',
  state: 'aux:state',
  action: 'aux:action',
  // Rust show 窗口后发给该窗口：瞬态窗（托盘菜单）hide 不销毁，靠它重放入场动画
  shown: 'aux:shown',
} as const

export type AuxRole = 'desktopLyric' | 'miniPlayer' | 'trayMenu'

export interface AuxReadyMessage {
  role: AuxRole
}

// source = 发送窗口的 label：多个辅助窗口各自维护独立递增 seq 发同一事件，接收端必须按 source 分桶比较，混在一个计数器里会互相吞消息
export interface AuxEnvelope<T> {
  source: string
  seq: number
  payload: T
}

/** 控制条按钮选的东西，两种行数下语义不同（刻意复用一个设置字段，切回去还能记住）：双行是次行显示什么，next=下一句（并触发左右交替布局）/ translation / romanization；单行是唯一那行显示哪一轨，original=按主播放器的轨道优先级 / translation / romanization。所以 'original' 只在单行有意义、'next' 只在双行有意义，各自档位的循环表里不含对方，投影层还会把双行下的 'original' 折成 'next'（见 overlayProjection） */
export type DesktopLyricSecondary = 'next' | 'original' | 'translation' | 'romanization'

export interface DesktopLyricDisplaySettings {
  fontSize: number
  // 档位 1..10 而不是 0..1 的小数：控制条按档增减，换算成 CSS 的 opacity 在显示层做
  opacityLevel: number
  lineCount: 1 | 2
  secondary: DesktopLyricSecondary
  locked: boolean
}

export interface DesktopLyricProjection {
  trackKey: string | null
  // 当前行与下一行的显示主文本：displayLines 已按主播放器三轨开关裁剪，取首个非空轨道；布局层不能假设原文轨存在，关闭原文只留翻译/罗马音是合法配置
  primary: string
  nextPrimary: string
  // 三轨原值只给次行内容选择用
  current: {
    original: string
    translation: string
    romanization: string
  }
  lineIndex: number
  alternating: boolean
  // 曲目级轨道存在性，控制条"次行内容"循环跳过没有的轨道用；按行判断会让按钮行为随行跳变
  hasTranslation: boolean
  hasRomanization: boolean
  start: number
  end: number
  // 只在投影消息发出时采样原始播放进度，供横向滚动从正确位置起步，不做逐帧同步。
  position: number
  playing: boolean
  buffering: boolean
  noLyrics: boolean
  bpm: number | null
  display: DesktopLyricDisplaySettings
}

// 托盘菜单窗投影：播放态 + 歌词窗设置镜像，菜单 UI 全由它驱动
export interface TrayMenuProjection {
  playing: boolean
  // 只有已选中当前曲目时可点；歌曲未加载态即使保留来源队列也暗禁
  canPlay: boolean
  lyricEnabled: boolean
  lyricLocked: boolean
  playerAlwaysOnTop: boolean
}

export type PlayerWindowMode = 'main' | 'mini'

export interface PlayerWindowModeSnapshot {
  revision: number
  mode: PlayerWindowMode
  playerAlwaysOnTop: boolean
}

export interface MiniPlayerProjection {
  track: {
    key: string
    title: string
    artist: string
    cover: string | null
  } | null
  position: number
  duration: number
  desiredPlaying: boolean
  volume: number
  playMode: 'sequential' | 'loop' | 'single' | 'shuffle'
  liked: boolean
  buffering: boolean
  bufferedRanges: Array<{ start: number; end: number }>
  /** 当前来源是否可拖动定位（主窗口 playerStore.seekable） */
  seekable: boolean
  playError: boolean
  // 悬浮播放器套用主窗口那套背景；取值在主窗口侧已归一、图片已解析成 URL
  background: BackgroundSpec
}

// 反向动作都表达目标状态，不发 toggle，延迟或重复投递也不会把用户意图反转。发送时套 AuxEnvelope（seq 由 overlay 端单调递增）：目标状态动作防得了重复投递，防不了乱序覆盖（旧"锁定"晚到盖掉新"解锁"），接收端按 source 分桶、桶内按 seq 丢弃旧消息；例外：playPrev/playNext 是导航动作，没有目标状态形态，seq 防重复投递即可
export type AuxActionMessage =
  | { role: 'desktopLyric'; action: 'setEnabled'; enabled: boolean }
  | { role: 'desktopLyric'; action: 'setLocked'; locked: boolean }
  | { role: 'desktopLyric'; action: 'setLineCount'; lineCount: 1 | 2 }
  | { role: 'desktopLyric'; action: 'setSecondary'; secondary: DesktopLyricSecondary }
  | { role: 'desktopLyric'; action: 'setFontSize'; fontSize: number }
  | { role: 'desktopLyric'; action: 'setOpacityLevel'; opacityLevel: number }
  | { role: 'desktopLyric'; action: 'setWidth'; width: number }
  | { role: 'trayMenu'; action: 'setPlaying'; playing: boolean }
  | { role: 'trayMenu'; action: 'playPrev' }
  | { role: 'trayMenu'; action: 'playNext' }
  | { role: 'miniPlayer'; action: 'setPlaying'; playing: boolean }
  | { role: 'miniPlayer'; action: 'setVolume'; volume: number }
  | { role: 'miniPlayer'; action: 'seek'; position: number }
  | { role: 'miniPlayer'; action: 'setLiked'; liked: boolean }
  | { role: 'miniPlayer'; action: 'setPlayMode'; mode: MiniPlayerProjection['playMode'] }
  | { role: 'miniPlayer'; action: 'playPrev' }
  | { role: 'miniPlayer'; action: 'playNext' }

export function acceptsAuxEnvelope(lastSeqBySource: Map<string, number>, message: AuxEnvelope<unknown>): boolean {
  const lastSeq = lastSeqBySource.get(message.source) ?? -1
  return Number.isSafeInteger(message.seq) && message.seq >= 0 && message.seq > lastSeq
}
