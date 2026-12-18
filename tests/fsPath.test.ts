import { describe, expect, it } from 'vitest'
import { isPathInsideFolder, localTrackIdFromPath, windowsPathKey } from '@/utils/fsPath'

describe('windowsPathKey 路径身份键', () => {
  it('大小写与分隔符差异归一为同一键', () => {
    expect(windowsPathKey('C:\\Music\\manual.flac')).toBe(windowsPathKey('c:/music/MANUAL.FLAC'))
    expect(windowsPathKey('C:\\Music\\')).toBe(windowsPathKey('c:/music'))
  })

  it('不同文件不同键', () => {
    expect(windowsPathKey('C:\\Music\\a.flac')).not.toBe(windowsPathKey('C:\\Music\\b.flac'))
  })

  // 跨端同向量：Rust 侧 metadata.rs 的 canonical_path_key 用同一组用例断言同一输出，本地曲目 ID（Rust 算）和前端路径身份（这里算）才不会漂移
  it('与 Rust canonical_path_key 同一组向量给出同一个键', () => {
    expect(windowsPathKey('C:\\Music\\a.flac')).toBe('c:/music/a.flac')
    expect(windowsPathKey('c:/music/A.FLAC')).toBe('c:/music/a.flac')
    expect(windowsPathKey('C:\\Music\\\\a.flac')).toBe('c:/music/a.flac') // 连续斜杠=空组件被丢
    expect(windowsPathKey('C:\\Music\\sub\\')).toBe('c:/music/sub') // 尾斜杠归一
    expect(windowsPathKey('C:\\Music/mixed\\slash.mp3')).toBe('c:/music/mixed/slash.mp3')
  })

  // 跨端同向量：Rust metadata.rs 的 md5_hash(canonical_path_key) 用同一组用例断言同一输出，等价拼写归一到同一 ID，UTF-8 多字节路径两端字节序列一致
  it('localTrackIdFromPath 与 Rust 曲目 ID 哈希同一组向量给出同一个值', () => {
    expect(localTrackIdFromPath('C:\\Music\\a.flac')).toBe('9af134c3fe795338')
    expect(localTrackIdFromPath('c:/music/A.FLAC')).toBe('9af134c3fe795338')
    expect(localTrackIdFromPath('C:\\Music\\深海少女\\a b.flac')).toBe('aef0dd519f0b2c78')
  })
})

describe('isPathInsideFolder 组件级祖先判断', () => {
  it('目录内文件与深层子目录命中', () => {
    expect(isPathInsideFolder('C:\\Music\\a.flac', 'C:\\Music')).toBe(true)
    expect(isPathInsideFolder('C:\\Music\\sub\\deep\\a.flac', 'C:\\Music')).toBe(true)
  })

  it('相邻前缀目录不误判（startsWith 的事故场景）', () => {
    expect(isPathInsideFolder('C:\\Music2\\a.flac', 'C:\\Music')).toBe(false)
    expect(isPathInsideFolder('C:\\MusicBackup\\a.flac', 'C:\\Music')).toBe(false)
  })

  it('Windows 大小写不敏感', () => {
    expect(isPathInsideFolder('c:\\music\\A.FLAC', 'C:\\Music')).toBe(true)
  })

  it('尾分隔符与混合分隔符规范化', () => {
    expect(isPathInsideFolder('C:\\Music\\a.flac', 'C:\\Music\\')).toBe(true)
    expect(isPathInsideFolder('C:/Music/a.flac', 'C:\\Music')).toBe(true)
  })

  it('目录自身与更浅路径不算内部', () => {
    expect(isPathInsideFolder('C:\\Music', 'C:\\Music')).toBe(false)
    expect(isPathInsideFolder('C:\\', 'C:\\Music')).toBe(false)
  })

  it('空目录串不匹配任何路径', () => {
    expect(isPathInsideFolder('C:\\Music\\a.flac', '')).toBe(false)
  })
})
