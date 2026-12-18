// 设置页搜索的命中推进：纯函数，DOM 收集在 Settings.vue。

/** 上一次搜索停在哪：同一个词再回车时从它的下一项接着找 */
export interface SettingsSearchCursor {
  query: string
  index: number
}

/** 在各行文本里找下一个匹配项的下标，找不到返回 null。不区分大小写的子串匹配；词与上次相同就从上次命中的下一行开始找，到末尾绕回开头，换了词从第一行开始 */
export function nextSettingsMatch(
  texts: readonly string[],
  query: string,
  previous: SettingsSearchCursor | null,
): number | null {
  const needle = query.trim().toLowerCase()
  if (needle === '' || texts.length === 0) return null
  const start = previous !== null && previous.query.trim().toLowerCase() === needle
    ? previous.index + 1
    : 0
  for (let step = 0; step < texts.length; step++) {
    const index = (start + step) % texts.length
    if (texts[index].toLowerCase().includes(needle)) return index
  }
  return null
}
