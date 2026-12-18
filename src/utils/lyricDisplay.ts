import type { LyricData, LyricLine } from '@/types/lyrics'

export type LyricDisplayMode = 'lyrics' | 'empty'

/** 关闭歌词总开关只隐藏歌词行，装饰区域统一回退到空歌词状态。 */
export function resolveLyricDisplayMode(lineCount: number, visible = true): LyricDisplayMode {
  return visible && lineCount > 0 ? 'lyrics' : 'empty'
}

/** 原版非对称歌词景深：已唱行逐行加深，未唱行轻度模糊并封顶。 */
export function lyricLineBlurPx(
  index: number,
  activeIndex: number,
  enabled: boolean,
  userScrolling = false,
): number {
  if (!enabled || userScrolling || activeIndex < 0) return 0
  if (index < activeIndex) return (activeIndex - index) * 0.4
  return Math.min((index - activeIndex) * 0.2, 1.8)
}

/** 0.2 秒提前量让高亮跟着唱出，不等这一行唱完才切。 */
export function findActiveLineIndex(lines: LyricLine[], currentTime: number): number {
  if (lines.length === 0) return -1
  return lines.findIndex((_line, index) => {
    if (index < lines.length - 1) {
      return currentTime + 0.2 < lines[index + 1].time
    }
    return true
  })
}

// 三轨（原文/翻译/罗马音）独立开关，原文不是特权轨：可以只留罗马音看。投影后一个字都不剩的行整行滤掉：credit 行往往只有原文轨，关原文后留着它就是一条空壳行，黑底高亮扫上去变成没有白字的实心黑条。行被滤掉后时间轴仍单调，高亮和滚动照常；全部行都被滤掉=没有可显示的词，自然回退空歌词装饰态
export function projectLyricLines(
  lyricData: LyricData | null,
  showOriginal: boolean,
  showTranslation: boolean,
  showRomanization: boolean,
): LyricLine[] {
  if (!lyricData?.lines.length) return []

  const effectiveTranslation = showTranslation && lyricData.hasTranslation
  const effectiveRomanization = showRomanization && lyricData.hasRomanization
  return lyricData.lines
    .map(line => ({
      time: line.time,
      text: showOriginal ? line.text : '',
      translation: effectiveTranslation ? line.translation : undefined,
      romanization: effectiveRomanization ? line.romanization : undefined,
    }))
    .filter(line => line.text || line.translation || line.romanization)
}

// 字号角色按可用轨动态分配：主要 20 / 次级 14 / 末级 12，存在的轨按原文 > 译文 > 罗马音 的优先序依次领取角色。关掉原文时译文升主要、罗马音升次级，不会只剩一排末级小字。轨级判定（看整份歌词不看单行），个别行缺某轨不引起字号跳变
export function lyricTrackRoles(
  lines: LyricLine[],
): Record<'original' | 'translation' | 'romanization', string> {
  const present = {
    original: lines.some(line => line.text),
    translation: lines.some(line => line.translation),
    romanization: lines.some(line => line.romanization),
  }
  const roles = ['role-primary', 'role-secondary', 'role-tertiary']
  const result = { original: '', translation: '', romanization: '' }
  for (const track of ['original', 'translation', 'romanization'] as const) {
    if (present[track]) result[track] = roles.shift() ?? ''
  }
  return result
}
