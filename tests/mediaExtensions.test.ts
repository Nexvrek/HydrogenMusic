// 媒体扩展名唯一真相源验收：清单在 Rust（metadata.rs / background.rs），经 get_media_extensions 下发；前端不再保存第二份硬编码清单
import { describe, expect, it, vi } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..')
const SRC_DIR = join(ROOT_DIR, 'src')
const RUST_SRC_DIR = join(ROOT_DIR, 'src-tauri', 'src')

const AUDIO_EXTENSIONS = [
  'mp3', 'flac', 'wav', 'm4a', 'ogg', 'opus', 'aac', 'aiff', 'wma', 'ape', 'webm',
]
const IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp', 'bmp']

function parseRustStrArray(source: string, name: string): string[] | null {
  const decl = new RegExp(
    `(?:pub(?:\\([^)]*\\))?\\s+)?const\\s+${name}\\s*:[^=]+=\\s*&?\\s*\\[([\\s\\S]*?)\\];`,
  ).exec(source)
  if (!decl) return null
  return [...decl[1].matchAll(/"([^"]*)"/g)].map(match => match[1])
}

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) walk(full, out)
    else if (/\.(ts|vue)$/.test(name)) out.push(full)
  }
  return out
}

describe('媒体扩展名唯一真相源', () => {
  it('规则能解析两种声明形态并拒绝缺失声明', () => {
    expect(parseRustStrArray('const DEMO: &[&str] = &["a", "b",];', 'DEMO')).toEqual(['a', 'b'])
    expect(parseRustStrArray('pub(crate) const IMG: [&str; 2] = ["x", "y"];', 'IMG')).toEqual(['x', 'y'])
    expect(parseRustStrArray('const OTHER: &[&str] = &["a"];', 'DEMO')).toBeNull()
  })

  it('Rust 侧音频与图片清单等于约定集合（含 webm/jpeg），全小写无重复', () => {
    const metadataSource = readFileSync(join(RUST_SRC_DIR, 'music', 'metadata.rs'), 'utf8')
    const backgroundSource = readFileSync(join(RUST_SRC_DIR, 'commands', 'background.rs'), 'utf8')
    const audio = parseRustStrArray(metadataSource, 'AUDIO_EXTENSIONS')
    const image = parseRustStrArray(backgroundSource, 'IMAGE_EXTENSIONS')
    expect(audio).toEqual(AUDIO_EXTENSIONS)
    expect(image).toEqual(IMAGE_EXTENSIONS)
    for (const list of [audio, image]) {
      expect(list).not.toBeNull()
      const values = list ?? []
      expect(new Set(values).size).toBe(values.length)
      for (const ext of values) expect(ext).toBe(ext.toLowerCase())
    }
  })

  it('command 直接引用两份 Rust 常量且已注册，不在命令层另抄扩展名', () => {
    const mediaSource = readFileSync(join(RUST_SRC_DIR, 'commands', 'media.rs'), 'utf8')
    const productionSource = mediaSource.split('#[cfg(test)]')[0]
    expect(productionSource).toContain('AUDIO_EXTENSIONS')
    expect(productionSource).toContain('IMAGE_EXTENSIONS')
    for (const ext of [...AUDIO_EXTENSIONS, ...IMAGE_EXTENSIONS]) {
      expect(productionSource).not.toContain(`"${ext}"`)
    }
    const libSource = readFileSync(join(RUST_SRC_DIR, 'lib.rs'), 'utf8')
    const handlerMatch = /generate_handler!\[([\s\S]*?)\]/.exec(libSource)
    expect(handlerMatch).not.toBeNull()
    expect(handlerMatch?.[1]).toContain('get_media_extensions')
  })

  it('前端只经 tauriCommands 网关调用 get_media_extensions 并统一走 dialogExtensions', () => {
    const hits: string[] = []
    const commandCall = /\binvoke\s*(?:<[^>]*>)?\(\s*['"]get_media_extensions['"]/
    for (const file of walk(SRC_DIR)) {
      const text = readFileSync(file, 'utf8')
      if (commandCall.test(text)) hits.push(relative(SRC_DIR, file).replace(/\\/g, '/'))
    }
    expect(hits).toEqual(['services/tauriCommands.ts'])
    const commandsSource = readFileSync(join(SRC_DIR, 'services', 'tauriCommands.ts'), 'utf8')
    expect(commandsSource).toContain("invoke('get_media_extensions'")
    const serviceSource = readFileSync(join(SRC_DIR, 'services', 'mediaExtensions.ts'), 'utf8')
    expect(serviceSource).toContain('getMediaExtensions')
    const callSites = [
      'views/LocalLibrary.vue',
      'components/library/PlaylistStrip.vue',
      'components/library/SongList.vue',
      'views/MusicPlayer.vue',
      'views/Settings.vue',
    ]
    for (const rel of callSites) {
      const text = readFileSync(join(SRC_DIR, rel), 'utf8')
      expect(text, rel).toContain('dialogExtensions(')
    }
  })

  it('前端 src 不再硬编码音频/图片扩展名数组', () => {
    const imagePattern = /['"](?:png|jpg|jpeg|webp|bmp)['"](?:\s*,\s*['"](?:png|jpg|jpeg|webp|bmp)['"]){2,}/
    const audioPattern = /['"](?:mp3|flac|wav|m4a|ogg|opus|aac|aiff|wma|ape|webm)['"](?:\s*,\s*['"](?:mp3|flac|wav|m4a|ogg|opus|aac|aiff|wma|ape|webm)['"]){2,}/
    const offenders: string[] = []
    for (const file of walk(SRC_DIR)) {
      const lines = readFileSync(file, 'utf8').split(/\r?\n/)
      lines.forEach((line, index) => {
        if (imagePattern.test(line) || audioPattern.test(line)) {
          offenders.push(`${relative(SRC_DIR, file)}:${index + 1}`)
        }
      })
    }
    expect(offenders, offenders.join('\n')).toEqual([])
  })
})

describe('dialogExtensions 缓存与失败处理', () => {
  it('成功结果会话内缓存，音频与图片共用一次 IPC', async () => {
    vi.resetModules()
    const getMediaExtensions = vi.fn().mockResolvedValue({
      audio: ['mp3', 'webm'],
      image: ['png'],
    })
    vi.doMock('@/services/tauriCommands', () => ({ getMediaExtensions }))
    vi.doMock('@/utils/debug', () => ({ errorFileLog: vi.fn().mockResolvedValue(undefined) }))
    vi.doMock('@/stores/noticeStore', () => ({ useNoticeStore: () => ({ push: vi.fn() }) }))
    const { dialogExtensions } = await import('@/services/mediaExtensions')
    expect(await dialogExtensions('audio')).toEqual(['mp3', 'webm'])
    expect(await dialogExtensions('image')).toEqual(['png'])
    expect(getMediaExtensions).toHaveBeenCalledTimes(1)
  })

  it('失败时通知并记日志、不缓存，下次可重试', async () => {
    vi.resetModules()
    const getMediaExtensions = vi
      .fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce({ audio: ['mp3'], image: ['png'] })
    const errorFileLog = vi.fn().mockResolvedValue(undefined)
    const push = vi.fn()
    vi.doMock('@/services/tauriCommands', () => ({ getMediaExtensions }))
    vi.doMock('@/utils/debug', () => ({ errorFileLog }))
    vi.doMock('@/stores/noticeStore', () => ({ useNoticeStore: () => ({ push }) }))
    const { dialogExtensions } = await import('@/services/mediaExtensions')
    expect(await dialogExtensions('image')).toBeNull()
    expect(errorFileLog).toHaveBeenCalledWith('media-extensions', 'load-failed', {
      kind: 'image',
      error: 'Error: boom',
    })
    expect(push).toHaveBeenCalledTimes(1)
    expect(await dialogExtensions('image')).toEqual(['png'])
    expect(getMediaExtensions).toHaveBeenCalledTimes(2)
  })
})
