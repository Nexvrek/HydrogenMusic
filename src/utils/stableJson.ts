/** 键序无关的 JSON 序列化，专供内容指纹比较。普通 JSON.stringify 按对象键的插入序输出：session 数据经 Rust serde_json 往返后键被重排（字母序），而真源列表是前端代码字面量构造（代码序），同一首歌两边的字符串就不相等，"真源一致不重建"的指纹守卫会被键序差异击穿。这里递归按键排序后输出，语义相同的对象保证得到相同的串 */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`
  }
  const entries = Object.entries(value as Record<string, unknown>)
    // undefined 值与 JSON.stringify 行为对齐：整个键不输出
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`)
  return `{${entries.join(',')}}`
}
