import type { LyricAvailability, LyricLine, LyricData } from '@/types/lyrics'

const TIME_TAG_REG = /^\[(\d{2}):(\d{2})\.(\d{2,3})\]/
const INSTRUMENTAL_PLACEHOLDER = /^(?:纯音乐(?:[，, ]*请欣赏)?|instrumental(?:[,. ]*(?:please enjoy|enjoy))?|インストゥルメンタル|연주곡)[。.!！]?$/i
const CREDIT_LINE = /^(?:作词|作曲|编曲|制作人|监制|出品|企划|录音|混音|母带|lyricist|composer|arranger|producer|mixed by|mastered by)\s*[:：]/i

function parseTimestamp(match: RegExpMatchArray): number | null {
  const minutes = parseInt(match[1])
  const seconds = parseInt(match[2])
  if (seconds >= 60) return null
  const centiseconds = match[3].length === 2
    ? parseInt(match[3])
    : Math.round(parseInt(match[3]) / 10)
  return (minutes * 60 + seconds) * 100 + centiseconds
}

// 歌词文本可能来自插件，长度与时间标签个数都不受控。一行写多个时间标签会展开成多行，十万个标签就是十万行歌词挂到界面上，而同一段长文本挂在许多标签上，展开后每一行都要单独处理一遍，所以行数与展开后的总字数都要数，在展开之前判
/** 一轨原文最多多少字符。最长的歌词带上时间标签也就几十 KB */
const MAX_LRC_CHARS = 256 * 1024
/** 三轨展开后合计最多多少行 */
const MAX_LRC_LINES = 5_000
/** 三轨展开后全部行文本合计最多多少字符。解析时数一遍，组装成交给界面的行之后再数一遍 */
const MAX_LRC_EXPANDED_CHARS = 1024 * 1024

class LrcTooLargeError extends Error {}

/** 原文、翻译、罗马音三轨共用一份额度 */
interface LrcBudget {
  lines: number
  chars: number
}

function newBudget(): LrcBudget {
  return { lines: MAX_LRC_LINES, chars: MAX_LRC_EXPANDED_CHARS }
}

function parseSingleLrc(raw: string, budget: LrcBudget): { time: number; centiseconds: number; text: string }[] {
  if (!raw) return []
  if (raw.length > MAX_LRC_CHARS) throw new LrcTooLargeError(`歌词超过 ${MAX_LRC_CHARS} 字符`)
  return raw.split('\n').flatMap(rawLine => {
    let rest = rawLine.trim()
    const timestamps: number[] = []
    while (true) {
      const match = rest.match(TIME_TAG_REG)
      if (!match) break
      const timestamp = parseTimestamp(match)
      if (timestamp === null) break
      timestamps.push(timestamp)
      rest = rest.slice(match[0].length)
    }
    const text = rest.trim()
    if (timestamps.length === 0 || text.length === 0) return []
    budget.lines -= timestamps.length
    budget.chars -= timestamps.length * text.length
    if (budget.lines < 0 || budget.chars < 0) throw new LrcTooLargeError('歌词展开后超过上限')
    return timestamps.map(centiseconds => ({
      time: centiseconds / 100,
      centiseconds,
      text,
    }))
  })
    .sort((a, b) => a.time - b.time)
}

/** 返回去重、有序且按 0.01 秒归一化的非空 LRC 时间轴（单位：秒）。超过展开上限时抛错 */
export function extractLrcTimeline(raw: string): number[] {
  return [...new Set(parseSingleLrc(raw, newBudget()).map(line => line.centiseconds))]
    .sort((a, b) => a - b)
    .map(centiseconds => centiseconds / 100)
}

export function emptyLyricData(
  availability: Exclude<LyricAvailability, 'available'>,
): LyricData {
  return { availability, lines: [], hasTranslation: false, hasRomanization: false }
}

export function parseLyrics(
  original: string,
  translation?: string,
  romanization?: string,
): LyricData {
  const budget = newBudget()
  let origLines: ReturnType<typeof parseSingleLrc>
  let transLines: ReturnType<typeof parseSingleLrc>
  let romaLines: ReturnType<typeof parseSingleLrc>
  try {
    origLines = parseSingleLrc(original, budget)
    transLines = parseSingleLrc(translation || '', budget)
    romaLines = parseSingleLrc(romanization || '', budget)
  } catch (error) {
    // 超了按格式错误处理，不截一半拿去显示
    if (error instanceof LrcTooLargeError) return emptyLyricData('malformed')
    throw error
  }

  if (origLines.length === 0) {
    return emptyLyricData('unavailable')
  }

  const contentLines = origLines.filter(l => !l.text.startsWith('作词') && !l.text.startsWith('作曲'))
  const meaningfulLines = contentLines.filter(l => !CREDIT_LINE.test(l.text))

  if (meaningfulLines.length === 0) {
    return emptyLyricData('unavailable')
  }

  // 纯音乐占位文本视为无歌词，UI 走无歌词空状态方块；仅当除署名外的全部正文都是占位文本时命中，避免正常歌词提到占位词被整首误判
  if (
    meaningfulLines.every(l => INSTRUMENTAL_PLACEHOLDER.test(l.text))
  ) {
    return emptyLyricData('instrumental')
  }

  const transMap = new Map<string, string>()
  for (const t of transLines) {
    const key = String(t.centiseconds)
    transMap.set(key, t.text)
  }

  const romaMap = new Map<string, string>()
  for (const r of romaLines) {
    const key = String(r.centiseconds)
    romaMap.set(key, r.text)
  }

  // 交给界面的是组装后的行：翻译、罗马音按时间戳挂到每一条原文上，几千条同一时间戳的原文会各挂一份同一段长翻译，所以按组装结果再数一遍字数
  let outputChars = MAX_LRC_EXPANDED_CHARS
  const lines: LyricLine[] = []
  for (const l of contentLines) {
    const key = String(l.centiseconds)
    const line: LyricLine = {
      time: l.time,
      text: l.text,
      translation: transMap.get(key),
      romanization: romaMap.get(key),
    }
    outputChars -= line.text.length + (line.translation?.length ?? 0) + (line.romanization?.length ?? 0)
    if (outputChars < 0) return emptyLyricData('malformed')
    lines.push(line)
  }

  return {
    availability: 'available',
    lines,
    hasTranslation: transLines.length > 0,
    hasRomanization: romaLines.length > 0,
  }
}

export function parseLocalLrc(raw: string): LyricData {
  return parseLyrics(raw)
}
