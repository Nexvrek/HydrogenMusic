// Windows 文件路径的组件级比较工具；字符串前缀比较（startsWith）会把 C:\Music2、C:\MusicBackup 误判为 C:\Music 的子路径，也处理不了大小写与尾分隔符差异；一律先规范化再按路径组件判断。

/** 规范化为小写、正斜杠、去尾分隔符的组件序列（Windows 大小写不敏感） */
function pathComponents(rawPath: string): string[] {
  return rawPath
    .toLowerCase()
    .split(/[\\/]/)
    .filter(component => component !== '')
}

/** Windows 路径身份键：大小写不敏感、分隔符与尾分隔符归一。C:\Music\a.flac 与 c:/music/A.FLAC 指向同一文件，extraFiles/tracks/扫描根之间的等价比较统一用键，不用原始字符串 */
export function windowsPathKey(rawPath: string): string {
  return pathComponents(rawPath).join('/')
}

/** 从路径构造本地曲目 ID，与 Rust metadata.rs 的 id 生成完全同构：FNV-1a 64 位哈希（路径键的 UTF-8 字节）转十六进制小写无填充。曲目对象不在手边但需要 trackKey 时用（如移除仅存在于 extraFiles 记录的文件），两端用同一组向量测试钉住（tests/fsPath.test.ts 与 metadata.rs tests） */
export function localTrackIdFromPath(rawPath: string): string {
  let hash = 0xcbf29ce484222325n
  for (const byte of new TextEncoder().encode(windowsPathKey(rawPath))) {
    hash ^= BigInt(byte)
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn
  }
  return hash.toString(16)
}

/** filePath 是否位于 folder 目录内（含任意深度子目录；folder 自身不算）。仅做词法组件比较，不解析符号链接/junction。本地库删除场景以扫描时记录的字面路径为准，物理重定向不在此判定范围。 */
export function isPathInsideFolder(filePath: string, folder: string): boolean {
  const folderComponents = pathComponents(folder)
  const fileComponents = pathComponents(filePath)
  if (folderComponents.length === 0 || fileComponents.length <= folderComponents.length) {
    return false
  }
  return folderComponents.every((component, index) => fileComponents[index] === component)
}
