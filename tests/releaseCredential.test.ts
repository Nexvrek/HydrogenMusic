// 释放凭据收口后的源码边界：-1 哨兵与手写无令牌凭据字面量不得回潮
import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const SRC_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'src')

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) walk(full, out)
    else if (/\.(ts|vue)$/.test(name)) out.push(full)
  }
  return out
}

describe('释放凭据类型边界', () => {
  it('src 里没有 -1 释放令牌哨兵与手写无令牌凭据字面量', () => {
    const offenders: string[] = []
    for (const file of walk(SRC_DIR)) {
      const rel = relative(SRC_DIR, file).replace(/\\/g, '/')
      const text = readFileSync(file, 'utf8')
      if (text.includes('NO_RELEASE_TOKEN')) offenders.push(`${rel}: NO_RELEASE_TOKEN`)
      if (rel === 'stores/downloadStore.ts' && /gen\s*:\s*-1/.test(text)) offenders.push(`${rel}: gen: -1`)
      if (rel === 'stores/playerStore.ts' && /wasCurrent:\s*false,\s*gen/.test(text)) {
        offenders.push(`${rel}: 手写无令牌凭据`)
      }
    }
    expect(offenders, offenders.join('\n')).toEqual([])
  })
})
