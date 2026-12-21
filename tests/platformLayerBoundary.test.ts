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

// IPC 收口：invoke 只允许网关、前端日志、overlay 命令壳与 setup 协议模块直接持有
const INVOKE_ALLOWED = new Set([
  'services/tauriCommands.ts',
  'utils/debug.ts',
  'overlay/commands.ts',
  'setup/protocol.ts',
])
// 事件 API 只允许事件注册表模块直接引用（含其 listenWindow 的窗口定向封装）
const EVENT_API_ALLOWED = new Set(['services/tauriEvents.ts'])

const INVOKE_RULES: ReadonlyArray<readonly [rule: string, re: RegExp]> = [
  ['invoke 导入绑定', /\bimport\s*\{[^}]*\binvoke\b[^}]*\}\s*from\s*['"]@tauri-apps\/api\/core['"]/],
  ['invoke 调用', /\binvoke\s*(?:<[^>]*>)?\s*\(/],
  ['@tauri-apps/api/core 动态导入', /import\s*\(\s*['"]@tauri-apps\/api\/core['"]\s*\)/],
]

const EVENT_RULES: ReadonlyArray<readonly [rule: string, re: RegExp]> = [
  ['@tauri-apps/api/event 导入', /from\s+['"]@tauri-apps\/api\/event['"]|import\s*\(\s*['"]@tauri-apps\/api\/event['"]\s*\)/],
  ['listen 直调', /(?:^|[^\w.])listen\s*(?:<[^>]*>)?\s*\(|(?<!transport)\.listen\s*(?:<[^>]*>)?\s*\(/],
  ['emitTo 直调', /(?:^|[^\w.])emitTo\s*(?:<[^>]*>)?\s*\(/],
  ['事件名首参字面量', /(?:listenTauri|listenWindow|listen)\s*(?:<[^>]*>)?\(\s*['"]|(?<!transport)\.listen\s*(?:<[^>]*>)?\(\s*['"]|(?:emitToWindow|emitTo)\s*(?:<[^>]*>)?\(\s*[^,]+,\s*['"]/],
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

function findIpcViolations(rel: string, text: string): Array<{ line: number; rule: string }> {
  const hits: Array<{ line: number; rule: string }> = []
  const rules = [
    ...(INVOKE_ALLOWED.has(rel) ? [] : INVOKE_RULES),
    ...(EVENT_API_ALLOWED.has(rel) ? [] : EVENT_RULES),
  ]
  text.split(/\r?\n/).forEach((line, idx) => {
    for (const [rule, re] of rules) {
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

describe('Tauri IPC 收口红线', () => {
  it('规则能检出 invoke/listen/emitTo 直调与事件名字面量，且不误伤包装函数', () => {
    expect(findIpcViolations('stores/foo.ts', "import { invoke } from '@tauri-apps/api/core'")).not.toHaveLength(0)
    expect(findIpcViolations('stores/foo.ts', "const x = await invoke<number>('get_settings')")).not.toHaveLength(0)
    expect(findIpcViolations('stores/foo.ts', "await listen('settings-changed', handler)")).not.toHaveLength(0)
    expect(findIpcViolations('stores/foo.ts', "appWindow.listen('aux:shown', handler)")).not.toHaveLength(0)
    expect(findIpcViolations('stores/foo.ts', "emitTo('main', 'aux:ready', {})")).not.toHaveLength(0)
    expect(findIpcViolations('stores/foo.ts', "listenTauri('settings-changed', handler)")).not.toHaveLength(0)
    expect(findIpcViolations('stores/foo.ts', "listenTauri(SETTINGS_CHANGED_EVENT, handler)")).toEqual([])
    expect(findIpcViolations('services/tauriCommands.ts', "await invoke('get_settings')")).toEqual([])
    expect(findIpcViolations('services/tauriEvents.ts', "listenTauri('x', handler)")).toEqual([])
    expect(findIpcViolations('components/Foo.vue', "import { convertFileSrc } from '@tauri-apps/api/core'")).toEqual([])
  })

  it('src/ 里除白名单模块与 src/platform/ 外没有 invoke/listen/emitTo 直调与事件名字面量', () => {
    const offenders: string[] = []
    for (const file of walk(SRC_DIR)) {
      if (file.startsWith(PLATFORM_DIR + sep)) continue
      const rel = relative(SRC_DIR, file).replace(/\\/g, '/')
      for (const { line, rule } of findIpcViolations(rel, readFileSync(file, 'utf8'))) {
        offenders.push(`${rel}:${line} ${rule}`)
      }
    }
    expect(offenders, offenders.join('\n')).toEqual([])
  })
})
