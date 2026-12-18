import { describe, expect, it } from 'vitest'

import { stableStringify } from '@/utils/stableJson'

describe('stableStringify', () => {
  it('键序不同的语义相同对象得到相同串（Rust serde 往返会重排键序）', () => {
    const codeOrder = { id: '1', source: 'demo', title: 'A', artists: [{ id: 'a', name: 'x' }] }
    const alphaOrder = { artists: [{ name: 'x', id: 'a' }], id: '1', source: 'demo', title: 'A' }
    expect(stableStringify(codeOrder)).toBe(stableStringify(alphaOrder))
  })

  it('值不同的对象不相等，数组顺序仍然显著', () => {
    expect(stableStringify({ a: 1 })).not.toBe(stableStringify({ a: 2 }))
    expect(stableStringify([1, 2])).not.toBe(stableStringify([2, 1]))
  })

  it('undefined 值的键不输出，与 JSON.stringify 行为对齐', () => {
    expect(stableStringify({ a: 1, b: undefined })).toBe(stableStringify({ a: 1 }))
  })

  it('标量与 null 走原生序列化', () => {
    expect(stableStringify(null)).toBe('null')
    expect(stableStringify('x')).toBe('"x"')
    expect(stableStringify(3)).toBe('3')
  })
})
