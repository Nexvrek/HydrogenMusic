// 测试自己的类型纪律，机械验收。照 platformLayerBoundary 那套写法：扫源码、进 verify。
//
// tests/ 必须接进类型检查，否则类型错误容易被 as never 这样的断言盖住。
// 编辑器的 tsserver 会检查打开的文件（不管 tsconfig 的 include），编辑器能报错，不代表 CI 也能发现：tests 不在 include 里，CI 就检查不到，糊断言的问题也容易被漏掉。
//
// include 覆盖 tests 还不够，绕过类型的断言也需要棘轮限制：禁用的几种一律为零，允许的那种锁在当前值上。删断言不会让它红，只有想加才会，新增时必须说清这处越界为什么必要。
import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const TESTS_DIR = dirname(fileURLToPath(import.meta.url))

/**
 * 一律为零的几种。
 *
 * as never 单独说：它比断到目标类型更坏。never 顺带把形状检查也关掉了，于是"合法但当前类型表达不出"（比如读取结果的另一种状态被过窄的 mock 类型挡住）与"故意喂契约外的输入"（比如给清洗层喂一份垃圾测它拒不拒）长成同一个样子，读代码的人无从分辨。要越界就断到目标类型，让读的人看见你想变成什么。
 */
const BANNED: ReadonlyArray<readonly [rule: string, re: RegExp]> = [
  ['as any', /\bas\s+any\b/],
  ['as never', /\bas\s+never\b/],
  ['@ts-ignore', /@ts-ignore/],
  ['@ts-nocheck', /@ts-nocheck/],
]

/**
 * as unknown as 是允许的，但要锁住数量。它有三种正当形态，每种都必须在声明点发生：
 * 桩比生产多东西或某个成员故意可写（在取回桩的那一处断一次，逐条注释生产里它是什么、桩为什么改）；
 * 故意喂契约外的输入（收口到具名 helper，参数写 unknown，函数体里断一次）；
 * 第三方泛型签名满足不了（在造那个假对象的工厂内部断一次）。
 * 禁止出现在使用点，禁止在断言里顺手改语义（比如把可空断成非空省掉空分支）。
 */
const UNKNOWN_CAST_CAP = 17

function violationsOf(text: string): Array<{ line: number; rule: string }> {
  const hits: Array<{ line: number; rule: string }> = []
  text.split(/\r?\n/).forEach((line, idx) => {
    for (const [rule, re] of BANNED) {
      if (re.test(line)) hits.push({ line: idx + 1, rule })
    }
  })
  return hits
}

function countUnknownCasts(text: string): number {
  return text.split(/\r?\n/).filter(line => /\bas\s+unknown\s+as\b/.test(line)).length
}

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) walk(full, out)
    else if (name.endsWith('.ts')) out.push(full)
  }
  return out
}

// 这个文件自己会命中那几条规则（上面的正则字面量里就写着），扫的时候跳过
const SELF = fileURLToPath(import.meta.url)

describe('测试的类型纪律', () => {
  // 规则先得有检出能力，不然就是个哑的绿灯。照 platformLayerBoundary 的规矩来
  it('规则能检出各种写法', () => {
    expect(violationsOf('const x = foo as any')).not.toHaveLength(0)
    expect(violationsOf('player as never,')).not.toHaveLength(0)
    expect(violationsOf('  // @ts-ignore')).not.toHaveLength(0)
    expect(violationsOf('mock as unknown as AudioStub')).toHaveLength(0) // 允许的那种不算违规
    expect(countUnknownCasts('const a = x as unknown as Y')).toBe(1)
    expect(countUnknownCasts('const a = x as Y')).toBe(0)
  })

  it('禁用的几种类型逃生一处都没有', () => {
    const offenders: string[] = []
    for (const file of walk(TESTS_DIR)) {
      if (file === SELF) continue
      for (const { line, rule } of violationsOf(readFileSync(file, 'utf8'))) {
        offenders.push(`${relative(TESTS_DIR, file)}:${line} ${rule}`)
      }
    }
    expect(offenders, offenders.join('\n')).toEqual([])
  })

  // 棘轮：只减不增。要加就得先来改这个数字，那一刻正好回答一句"这处越界为什么必要"
  it('as unknown as 的数量不超过上限', () => {
    let total = 0
    const perFile: string[] = []
    for (const file of walk(TESTS_DIR)) {
      if (file === SELF) continue
      const n = countUnknownCasts(readFileSync(file, 'utf8'))
      if (n > 0) perFile.push(`${relative(TESTS_DIR, file)}: ${n}`)
      total += n
    }
    expect(total, perFile.join('\n')).toBeLessThanOrEqual(UNKNOWN_CAST_CAP)
  })
})
