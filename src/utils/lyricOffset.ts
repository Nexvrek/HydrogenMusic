// 歌词偏移的取值规则：±10 秒以内，精确到 0.01 秒；输入框的上下箭头一次走 0.5 秒

export const MAX_LYRIC_OFFSET = 10
export const LYRIC_OFFSET_STEP = 0.5

// 可带正负号，最多两位小数；"1." 这类没输完的算认不出
const OFFSET_TEXT = /^[+-]?(\d+(\.\d{1,2})?|\.\d{1,2})$/

/**
 * 输入框里的文字换成偏移秒数。认不出的、超过两位小数的、超出 ±10 秒的一律返回 null：调用方按"没输入"处理，不生效也不能保存。末尾的单位 s 可带可不带
 */
export function parseLyricOffset(text: string): number | null {
  const body = text.trim().replace(/s$/i, '').trim()
  if (!OFFSET_TEXT.test(body)) return null
  const value = Number(body)
  if (!Number.isFinite(value) || Math.abs(value) > MAX_LYRIC_OFFSET) return null
  // -0 也是 0，免得界面上显示成 "-0"
  return value === 0 ? 0 : Math.round(value * 100) / 100
}

/** 上下箭头走一步：结果收到百分之一秒，到 ±10 秒就停在边上 */
export function stepLyricOffset(base: number, direction: 1 | -1): number {
  const next = Math.round((base + direction * LYRIC_OFFSET_STEP) * 100) / 100
  return Math.min(MAX_LYRIC_OFFSET, Math.max(-MAX_LYRIC_OFFSET, next))
}

/** 输入框里显示的文字：只有数字，浮点尾巴收到百分之一秒 */
export function formatLyricOffset(seconds: number): string {
  const rounded = Math.round(seconds * 100) / 100
  return String(rounded === 0 ? 0 : rounded)
}
