// 平台兼容层的边界机械验收：src/ 里除 src/platform/ 之外不得出现 OS 嗅探、平台 command 直调与平台事件名字面量。只查"当前形态"，等价改写（拼接字符串）不在覆盖内，这是 grep 级验收的已知边界。
// Rust 侧对应的检查在 src-tauri/src/platform/mod.rs 的 #[test]
import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const SRC_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'src')
const PLATFORM_DIR = join(SRC_DIR, 'platform')

const RULES: ReadonlyArray<readonly [rule: string, re: RegExp]> = [
  ['navigator 平台嗅探', /navigator\.(platform|userAgent|userAgentData)/],
  ['@tauri-apps/plugin-os', /@tauri-apps\/plugin-os/],
  ['平台 command 直调', /invoke(<[^>]*>)?\(\s*['"`](needs_frame_pump|update_thumbbar_playing)/],
  ['thumbbar 事件名字面量', /['"`]thumbbar-/],
]

function findViolations(text: string): Array<{ line: number; rule: string }> {
  const hits: Array<{ line: number; rule: string }> = []
  text.split(/\r?\n/).forEach((line, idx) => {
    for (const [rule, re] of RULES) {
      if (re.test(line)) hits.push({ line: idx + 1, rule })
    }
  })
  return hits
}

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) walk(full, out)
    else if (/\.(ts|vue)$/.test(name)) out.push(full)
  }
  return out
}

describe('平台兼容层边界', () => {
  // 规则要有检出能力：单引号、双引号、泛型形态、事件名都得抓到；能力探测不算平台嗅探
  it('规则能检出各种写法的平台字面量', () => {
    expect(findViolations("invoke('needs_frame_pump')")).not.toHaveLength(0)
    expect(findViolations('invoke<boolean>("update_thumbbar_playing", { playing })')).not.toHaveLength(0)
    expect(findViolations("listen('thumbbar-prev', close)")).not.toHaveLength(0)
    expect(findViolations('if (navigator.userAgent.includes("Windows")) {}')).not.toHaveLength(0)
    expect(findViolations("if (!('mediaSession' in navigator)) return")).toHaveLength(0)
  })

  it('src/ 里除 src/platform/ 外没有平台代码', () => {
    const offenders: string[] = []
    for (const file of walk(SRC_DIR)) {
      if (file.startsWith(PLATFORM_DIR + sep)) continue
      for (const { line, rule } of findViolations(readFileSync(file, 'utf8'))) {
        offenders.push(`${relative(SRC_DIR, file)}:${line} ${rule}`)
      }
    }
    expect(offenders, offenders.join('\n')).toEqual([])
  })
})
