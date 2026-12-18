// 主窗口背景的档位与取值。设置文件是用户能手改的外部输入，读的地方一律经这里归一，认不出的值回落默认档，不让界面因为一个坏值整块没背景。

export type BackgroundMode = 'default' | 'solid' | 'image' | 'cover'

/** 画一套背景需要的全部取值，已归一、已解析好。主窗口、大播放器、悬浮播放器三处共用同一个组件画，悬浮播放器在另一个 JS realm 里读不到 settingsStore，所以这份东西要能原样经投影协议传过去：只放可序列化的值，图片给的是解析好的 asset URL 而不是设置里的文件名 */
export interface BackgroundSpec {
  mode: BackgroundMode
  /** #RRGGBB */
  color: string
  /** 图片档的图片 URL，没选过或文件不在时为 null */
  imageUrl: string | null
  /** 图片模糊半径 px */
  imageBlur: number
  /** 白纱不透明度 0~1 */
  veil: number
}

export const BACKGROUND_MODES: ReadonlyArray<{ value: BackgroundMode; label: string }> = [
  { value: 'default', label: '默认' },
  { value: 'solid', label: '纯色' },
  { value: 'image', label: '图片' },
  { value: 'cover', label: '跟随歌曲' },
]

// 白纱浓度档（百分比）。重点放在低浓度的细分上：要的多是"稍微压一点"的感觉，再往上就是一片白
export const BACKGROUND_VEIL_OPTIONS: readonly number[] = [0, 5, 15, 25, 50]

// 背景图片的模糊档（px）。跟随歌曲那档的模糊固定跟大播放器一致，不走这个
export const BACKGROUND_IMAGE_BLUR_OPTIONS: ReadonlyArray<{ value: number; label: string }> = [
  { value: 0, label: '无' },
  { value: 8, label: '轻' },
  { value: 20, label: '中' },
  { value: 40, label: '重' },
]

export const DEFAULT_BACKGROUND_COLOR = '#b0d1d9'
export const DEFAULT_BACKGROUND_VEIL = 15
export const DEFAULT_BACKGROUND_IMAGE_BLUR = 0

const HEX_COLOR = /^#[0-9a-f]{6}$/i
const HEX_DIGITS = 6

export function isHexColor(value: string): boolean {
  return HEX_COLOR.test(value)
}

/** 输入框里敲的东西只留十六进制字符，最多六位，统一小写。井号也一并去掉，有没有都一样 */
export function sanitizeHexDraft(text: string): string {
  return text.replace(/[^0-9a-f]/gi, '').slice(0, HEX_DIGITS).toLowerCase()
}

/** 输入完成时把框里的原文变成完整颜色：井号可有可无，非十六进制字符丢掉，不足六位末尾补 0（空草稿就是 #000000） */
export function hexDraftToColor(draft: string): string {
  return `#${sanitizeHexDraft(draft).padEnd(HEX_DIGITS, '0')}`
}

export function backgroundModeOf(value: string): BackgroundMode {
  return BACKGROUND_MODES.some(mode => mode.value === value) ? value as BackgroundMode : 'default'
}

export function backgroundColorOf(value: string): string {
  return isHexColor(value) ? value : DEFAULT_BACKGROUND_COLOR
}

/** 白纱不透明度 0~1。不在档位里的值（手改文件）回落默认档 */
export function backgroundVeilOf(percent: number): number {
  return (BACKGROUND_VEIL_OPTIONS.includes(percent) ? percent : DEFAULT_BACKGROUND_VEIL) / 100
}

/** 背景图片模糊（px）。不在档位里的值回落默认档 */
export function backgroundImageBlurOf(px: number): number {
  return BACKGROUND_IMAGE_BLUR_OPTIONS.some(option => option.value === px) ? px : DEFAULT_BACKGROUND_IMAGE_BLUR
}

/** 默认档。悬浮播放器收到第一份投影之前用它，宿主自己的底色露出来 */
export const DEFAULT_BACKGROUND_SPEC: BackgroundSpec = {
  mode: 'default',
  color: DEFAULT_BACKGROUND_COLOR,
  imageUrl: null,
  imageBlur: DEFAULT_BACKGROUND_IMAGE_BLUR,
  veil: DEFAULT_BACKGROUND_VEIL / 100,
}

/** 设置里的原始取值 → 归一后的 BackgroundSpec。图片 URL 要异步解析，由调用方给 */
export function buildBackgroundSpec(
  raw: { backgroundMode: string; backgroundColor: string; backgroundImageBlur: number; backgroundVeil: number },
  imageUrl: string | null,
): BackgroundSpec {
  return {
    mode: backgroundModeOf(raw.backgroundMode),
    color: backgroundColorOf(raw.backgroundColor),
    imageUrl,
    imageBlur: backgroundImageBlurOf(raw.backgroundImageBlur),
    veil: backgroundVeilOf(raw.backgroundVeil),
  }
}
