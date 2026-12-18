/**
 * 把插件源目录打成 .hmplugin 包，可选地用 updater 私钥签 manifest。
 *
 * 这里刻意不写 shebang：它只对"直接执行这个文件"有意义，而本项目一律用 node 调（npm run plugin:pack 也是）。留着反而是个雷：单测要 import 本文件，而 vite 剥 shebang 时不吃 \r，仓库存 LF、autocrlf 又把工作区转成 CRLF 之后，剥完会留下一个孤立的 \r，整份文件报 SyntaxError 且错误只说"非法 token"
 *
 * 用法：
 *   node scripts/pack-plugin.mjs --source <目录> [--output <文件>] [--key <私钥路径>] [--unsigned]
 *
 * 源目录里放 manifest.json（不含 files 段）、index.js、可选的图标（icon.png 或 icon.svg 二选一）。
 * files 段的 sha256 由本脚本算并注入，禁止手写：手写必错，而且错在客户端验签时才暴露。
 *
 * 签名密码只走 Tauri CLI 的交互提示或 TAURI_SIGNING_PRIVATE_KEY_PASSWORD 环境变量，本脚本不接受任何形式的命令行密码参数，免得它进 shell 历史和进程列表。
 *
 * 出包前会用纯 Node 实现跑一遍与客户端 Rust 完全相同的四步判定（验 manifest 签名 → 逐个比对 files 的 sha256），不过就不出包。
 * 少了这一步就可能签出"看着成功但客户端全拒"的包。
 */

import { spawnSync } from 'node:child_process'
import { createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tauriCliPath = path.join(rootDir, 'node_modules', '@tauri-apps', 'cli', 'tauri.js')
const DEFAULT_KEY = path.join(homedir(), '.tauri', 'hydrogenmusic-updater.key')

// 与 src-tauri/src/plugins/manifest.rs 的常量保持一致，改一边必须改另一边
const MAX_PACKAGE_BYTES = 4 * 1024 * 1024
const MAX_MANIFEST_BYTES = 64 * 1024
const MAX_INDEX_JS_BYTES = 2 * 1024 * 1024
const MAX_ICON_BYTES = 256 * 1024
const RESERVED_PLUGIN_IDS = [
  'local', 'all', 'plugin', 'plugins', 'system', 'host', 'hydrogen', 'hydrogenmusic',
]
// 与 src-tauri/src/plugins/manifest.rs 的 MAX_SCHEMA_VERSION 镜像同步。
// 2 级新增：推荐分区带 kind 与歌手/专辑内容、search 带类型参数
// 3 级新增：trackDetail 能力位与 getTracksByIds（数据刷新按 id 查曲目详情）
// 4 级新增：统一 pageSize、完整歌手歌曲分页与专辑缺失占位
// 5 级新增：可选 defaultQuality（宿主按插件记音质，没选过时用它）
// 6 级新增：resolveStream（取流时能说清放不了的原因），manifest 字段没有变化
// 7 级新增：getPlaylistDetail（按 id 取歌单展示信息），manifest 字段没有变化
// 8 级新增：host.http 的 digests 与 {{digest:NAME}} 占位符（宿主展开 cookie 占位符后算摘要），manifest 字段没有变化
const MAX_SCHEMA_VERSION = 8

// 以下上限与 manifest.rs 同名常量镜像同步，改一边必须改另一边
const MAX_ID_LEN = 64
const MAX_DISPLAY_NAME_CHARS = 32
const MAX_DESCRIPTION_CHARS = 120
const MAX_AUTHOR_CHARS = 64
const MAX_VERSION_LEN = 64
const MAX_HOSTS = 32
const MAX_HOST_LEN = 253
const MAX_QUALITIES = 16
const MAX_QUALITY_LEN = 32
const MAX_COOKIE_NAMES = 16
const MAX_PAGE_SIZE = 1000

const MANIFEST_KEYS = new Set([
  'schemaVersion', 'id', 'displayName', 'description', 'author', 'version',
  'hosts', 'capabilities', 'auth', 'qualities', 'defaultQuality', 'pageSize',
])
const CAPABILITY_KEYS = new Set([
  'search', 'playlist', 'collect', 'albumArtistDetail', 'onlineMv', 'lyric',
  'recommendPublic', 'recommendPersonal', 'likeImport', 'trackDetail',
])
const AUTH_KEYS = new Set(['credentialNames', 'cookieValues'])

const ENTRY_MANIFEST = 'manifest.json'
const ENTRY_SIGNATURE = 'manifest.json.minisig'
const ENTRY_INDEX = 'index.js'
const ENTRY_ICON_PNG = 'icon.png'
const ENTRY_ICON_SVG = 'icon.svg'

// 尾部那个空格是 minisign 规范的一部分，不能省：global signature 签的是主签名字节拼上"trusted comment: "之后的内容，前缀少算一个字符就会把空格一起当成注释正文，验签必然不过（客户端的 minisign-verify 按规范来，这边少一个空格就会把本来完全正常的包误判成"客户端一定拒收"）
const TRUSTED_COMMENT_PREFIX = 'trusted comment: '
const DER_ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')

/** 抛而不是直接 exit：导出的纯函数要能被单测调用，进程级退出会把测试也一起带走 */
class PackError extends Error {}

function fail(message) {
  throw new PackError(message)
}

function usage() {
  console.log(`用法: node scripts/pack-plugin.mjs --source <目录> [选项]

  --source <目录>    插件源目录，含 manifest.json / index.js / 可选 icon.png 或 icon.svg
  --output <文件>    输出的 .hmplugin 路径，默认 <源目录>/../<id>-<版本>.hmplugin
  --key <私钥路径>   updater 私钥，默认 ${DEFAULT_KEY}
  --unsigned         不签名，产出非认证插件（安装时走黄框警告）
  --help             显示本帮助

签名密码只由 Tauri CLI 交互提示或 TAURI_SIGNING_PRIVATE_KEY_PASSWORD 提供，
本脚本不接受命令行密码参数。`)
}

function parseArgs(args) {
  const options = { source: '', output: '', key: DEFAULT_KEY, unsigned: false, help: false }
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    switch (arg) {
      case '--source':
        options.source = args[i += 1] ?? ''
        break
      case '--output':
        options.output = args[i += 1] ?? ''
        break
      case '--key':
        options.key = args[i += 1] ?? ''
        break
      case '--unsigned':
        options.unsigned = true
        break
      case '--help':
      case '-h':
        options.help = true
        break
      default:
        fail(`未知参数 ${arg}`)
    }
  }
  return options
}

/** 严格规范 Base64：解码后重编码必须与输入完全一致。客户端是严格解码器，脚本宽松会签出客户端拒收的包 */
function strictBase64Decode(value) {
  const decoded = Buffer.from(value, 'base64')
  return decoded.toString('base64') === value ? decoded : null
}

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function rejectUnknownFields(value, allowedKeys) {
  for (const key of Object.keys(value)) {
    if (!allowedKeys.has(key)) {
      fail(`manifest 含未知字段 "${key}"，契约级别 ${MAX_SCHEMA_VERSION} 不支持它`)
    }
  }
}

// 字数按 Unicode 码点算，与 Rust 的 chars().count() 同口径；控制字符对应 char::is_control
function validateBoundedText(field, value, maxChars) {
  if (typeof value !== 'string' || value.length === 0) {
    fail(`${field} 必须是非空字符串`)
  }
  if (Array.from(value).length > maxChars) {
    fail(`${field} 超过 ${maxChars} 字`)
  }
  if (/\p{Cc}/u.test(value)) {
    fail(`${field} 不能包含控制字符`)
  }
}

// 与 manifest.rs 的 validate_version 同口径：先剥构建元数据再剥预发布，三段数字不许前导零
function validateVersion(version) {
  if (typeof version !== 'string' || version.length === 0 || version.length > MAX_VERSION_LEN) {
    fail('version 长度非法')
  }
  const core = version.split('+')[0].split('-')[0]
  const parts = core.split('.')
  if (parts.length !== 3) {
    fail(`version "${version}" 不是 SemVer 三段式`)
  }
  for (const part of parts) {
    if (!/^\d+$/.test(part)) {
      fail(`version "${version}" 的数字段非法`)
    }
    if (part.length > 1 && part.startsWith('0')) {
      fail(`version "${version}" 的数字段不允许前导零`)
    }
  }
  if (!/^[A-Za-z0-9.+-]+$/.test(version)) {
    fail(`version "${version}" 含非法字符`)
  }
}

/**
 * manifest 校验，与 Rust 侧 Manifest::validate 同规则。
 * 在打包期就拦下来，比让作者拿着一个装不上的包去猜哪里错了强
 */
function validateManifest(manifest) {
  if (!Number.isInteger(manifest.schemaVersion) || manifest.schemaVersion < 1) {
    fail(`schemaVersion 必须是 1 到 ${MAX_SCHEMA_VERSION} 的整数`)
  }
  if (manifest.schemaVersion > MAX_SCHEMA_VERSION) {
    fail(`schemaVersion ${manifest.schemaVersion} 超出本打包工具支持（最高 ${MAX_SCHEMA_VERSION}），请升级打包工具`)
  }
  if (Object.prototype.hasOwnProperty.call(manifest, 'files')) {
    fail('源 manifest.json 不允许自带 files 段，sha256 由本脚本计算并注入')
  }
  rejectUnknownFields(manifest, MANIFEST_KEYS)
  if (manifest.capabilities !== null && typeof manifest.capabilities === 'object' && !Array.isArray(manifest.capabilities)) {
    rejectUnknownFields(manifest.capabilities, CAPABILITY_KEYS)
  }
  if (manifest.auth !== undefined) {
    if (manifest.auth === null || typeof manifest.auth !== 'object' || Array.isArray(manifest.auth)) {
      fail('auth 必须是对象')
    }
    rejectUnknownFields(manifest.auth, AUTH_KEYS)
  }
  const id = manifest.id
  if (typeof id !== 'string' || !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(id) || id.length > MAX_ID_LEN) {
    fail('id 只允许小写字母、数字和连字符，且不能以连字符开头或结尾')
  }
  if (RESERVED_PLUGIN_IDS.includes(id)) {
    fail(`id "${id}" 是保留字`)
  }
  for (const [field, maxChars] of [
    ['displayName', MAX_DISPLAY_NAME_CHARS],
    ['description', MAX_DESCRIPTION_CHARS],
    ['author', MAX_AUTHOR_CHARS],
  ]) {
    validateBoundedText(field, manifest[field], maxChars)
  }
  validateVersion(manifest.version)
  if (!Array.isArray(manifest.hosts)) {
    fail('hosts 必须是数组')
  }
  if (manifest.hosts.length > MAX_HOSTS) {
    fail(`hosts 最多 ${MAX_HOSTS} 条`)
  }
  for (const host of manifest.hosts) {
    // 通配符先拦并单独报，不然作者写了 *.example.com 只会看到"不能带 scheme"这种答非所问的错
    if (typeof host === 'string' && /[*?]/.test(host)) {
      fail(`hosts 条目 "${host}" 含通配符，域名权限必须逐条写全`)
    }
    if (typeof host !== 'string' || host.length === 0 || host.length > MAX_HOST_LEN) {
      fail(`hosts 条目 ${JSON.stringify(host)} 长度非法`)
    }
    if (/[A-Z]/.test(host)) {
      fail(`hosts 条目 "${host}" 必须全小写`)
    }
    if (!/^[a-z0-9.-]+$/.test(host)) {
      fail(`hosts 条目 "${host}" 只能是纯域名，不能带 scheme、端口或路径`)
    }
    if (host.startsWith('.') || host.endsWith('.') || host.includes('..')) {
      fail(`hosts 条目 "${host}" 域名格式非法`)
    }
    if (!host.includes('.') && host !== 'localhost') {
      fail(`hosts 条目 "${host}" 不是完整域名`)
    }
  }
  if (new Set(manifest.hosts).size !== manifest.hosts.length) {
    fail('hosts 存在重复条目')
  }
  // 其余能力都可以没有，搜索不行：找不出歌的插件装进来做什么用都说不清
  if (manifest.capabilities?.search !== true) {
    fail('capabilities.search 必须为 true：搜索是插件的基础能力')
  }
  if (!Array.isArray(manifest.qualities) || manifest.qualities.length === 0) {
    fail('qualities 至少要声明一档')
  }
  if (manifest.qualities.length > MAX_QUALITIES) {
    fail(`qualities 最多 ${MAX_QUALITIES} 档`)
  }
  for (const quality of manifest.qualities) {
    if (typeof quality !== 'string' || quality.length === 0 || quality.length > MAX_QUALITY_LEN) {
      fail(`qualities 条目 ${JSON.stringify(quality)} 长度非法`)
    }
    if (!/^[A-Za-z0-9_-]+$/.test(quality)) {
      fail(`qualities 条目 "${quality}" 含非法字符`)
    }
  }
  if (manifest.defaultQuality !== undefined) {
    if (manifest.schemaVersion < 5) {
      fail('defaultQuality 只属于 schemaVersion 5 及以上')
    }
    if (!manifest.qualities.includes(manifest.defaultQuality)) {
      fail(`defaultQuality ${JSON.stringify(manifest.defaultQuality)} 不在 qualities 里`)
    }
  }
  if (manifest.schemaVersion >= 4) {
    if (!Number.isInteger(manifest.pageSize) || manifest.pageSize < 1 || manifest.pageSize > MAX_PAGE_SIZE) {
      fail(`schemaVersion 4 的 pageSize 必须是 1 到 ${MAX_PAGE_SIZE} 的整数`)
    }
  } else if (manifest.pageSize !== undefined) {
    fail('pageSize 只属于 schemaVersion 4 及以上')
  }
  // 登录向导由插件驱动，只接受契约级别 5 及以上的 auth 段：只含两张名字表，不接受 modes
  if (manifest.auth !== undefined) {
    if (manifest.schemaVersion < 5) {
      fail('auth 段只属于 schemaVersion 5 及以上（登录改为插件驱动的向导）')
    }
    for (const field of AUTH_KEYS) {
      const names = manifest.auth[field] ?? []
      if (!Array.isArray(names) || names.length > MAX_COOKIE_NAMES) {
        fail(`auth.${field} 必须是至多 ${MAX_COOKIE_NAMES} 项的数组`)
      }
      for (const name of names) {
        if (typeof name !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(name)) {
          fail(`auth.${field} 条目 ${JSON.stringify(name)} 长度或字符非法`)
        }
      }
    }
  }
}

// 手写 STORE-only zip writer
// 只存不压：包本来就小，省掉一个依赖，也让"同样的输入产出同样的字节"更容易保证。
// 时间戳固定成 1980-01-01，打包结果可复现，方便核对两次出包是不是同一份东西。

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i += 1) {
    let c = i
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[i] = c >>> 0
  }
  return table
})()

function crc32(buffer) {
  let crc = 0xffffffff
  for (let i = 0; i < buffer.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function buildZip(entries) {
  const locals = []
  const centrals = []
  let offset = 0

  for (const [name, content] of entries) {
    const nameBytes = Buffer.from(name, 'utf8')
    const crc = crc32(content)

    const local = Buffer.alloc(30 + nameBytes.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4) // version needed
    local.writeUInt16LE(0, 6) // flags
    local.writeUInt16LE(0, 8) // 0 = stored
    local.writeUInt16LE(0, 10) // mod time
    local.writeUInt16LE(0x0021, 12) // mod date = 1980-01-01
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(content.length, 18)
    local.writeUInt32LE(content.length, 22)
    local.writeUInt16LE(nameBytes.length, 26)
    local.writeUInt16LE(0, 28)
    nameBytes.copy(local, 30)
    locals.push(local, content)

    const central = Buffer.alloc(46 + nameBytes.length)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4) // version made by
    central.writeUInt16LE(20, 6) // version needed
    central.writeUInt16LE(0, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0x0021, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(content.length, 20)
    central.writeUInt32LE(content.length, 24)
    central.writeUInt16LE(nameBytes.length, 28)
    central.writeUInt16LE(0, 30) // extra
    central.writeUInt16LE(0, 32) // comment
    central.writeUInt16LE(0, 34) // disk
    central.writeUInt16LE(0, 36) // internal attrs
    central.writeUInt32LE(0, 38) // external attrs
    central.writeUInt32LE(offset, 42)
    nameBytes.copy(central, 46)
    centrals.push(central)

    offset += local.length + content.length
  }

  const centralBuffer = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralBuffer.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([...locals, centralBuffer, eocd])
}

// minisign

const SIGNER_KEY_SOURCE_ENV_VARS = [
  'TAURI_SIGNING_PRIVATE_KEY',
  'TAURI_SIGNING_PRIVATE_KEY_PATH',
  'TAURI_PRIVATE_KEY',
  'TAURI_PRIVATE_KEY_PATH',
]

/** signer 子进程只保留密码变量，遗留的密钥来源变量会与 --private-key-path 形成互斥来源导致 CLI 失败 */
function signerEnv(baseEnv) {
  const env = { ...baseEnv }
  for (const name of SIGNER_KEY_SOURCE_ENV_VARS) {
    delete env[name]
  }
  return env
}

function runSigner(filePath, keyPath) {
  if (!existsSync(tauriCliPath)) {
    fail('本地 Tauri CLI 不存在，先跑 npm install')
  }
  if (!existsSync(keyPath)) {
    fail(`updater 私钥不存在: ${keyPath}`)
  }
  const result = spawnSync(
    process.execPath,
    [tauriCliPath, 'signer', 'sign', '--private-key-path', keyPath, filePath],
    { cwd: rootDir, env: signerEnv(process.env), stdio: 'inherit' },
  )
  if (result.error) {
    throw result.error
  }
  if (result.status !== 0) {
    fail(`Tauri signer 签名失败: ${filePath}`)
  }
}

function minisignPayloadBinary(boxText, label, expectedLength) {
  const payload = boxText.split(/\r?\n/)[1]
  if (!payload) {
    fail(`${label} 缺少 Minisign 载荷行`)
  }
  const binary = strictBase64Decode(payload)
  if (!binary || binary.length !== expectedLength) {
    fail(`${label} 的 Minisign 载荷非法`)
  }
  return binary
}

/**
 * 完整 Minisign 校验，与客户端 minisign-verify 同口径：主签名 + global signature 都要过。
 * 只验主签名会放过 trusted comment 被改过的签名，客户端照样拒。
 * signatureBox 是裸 box 文本（不是 base64），publicKeyEncoded 是 .pub 文件内容（base64 包着 box）
 */
function verifyMinisignSignature(data, signatureBox, publicKeyEncoded) {
  const lines = signatureBox.split(/\r?\n/)
  const [untrustedLine, signaturePayload, trustedLine, globalPayload] = lines
  if (!untrustedLine?.startsWith('untrusted comment:')) return false
  if (!signaturePayload || !trustedLine?.startsWith(TRUSTED_COMMENT_PREFIX) || !globalPayload) {
    return false
  }
  const signatureBinary = strictBase64Decode(signaturePayload)
  const globalBinary = strictBase64Decode(globalPayload)
  const publicKeyBox = strictBase64Decode(publicKeyEncoded.trim())
  if (!signatureBinary || !globalBinary || !publicKeyBox) return false
  const publicKeyBinary = minisignPayloadBinary(publicKeyBox.toString('utf8'), '公钥', 42)
  if (signatureBinary.length !== 74 || globalBinary.length !== 64) return false
  // key id 相同只证明"同一把钥匙"，绑定字节靠下面的验签
  if (!signatureBinary.subarray(2, 10).equals(publicKeyBinary.subarray(2, 10))) return false

  const algorithm = signatureBinary.subarray(0, 2).toString('latin1')
  let message
  if (algorithm === 'ED') {
    message = createHash('blake2b512').update(data).digest()
  } else if (algorithm === 'Ed') {
    message = data
  } else {
    return false
  }
  const keyObject = createPublicKey({
    key: Buffer.concat([DER_ED25519_SPKI_PREFIX, publicKeyBinary.subarray(10)]),
    format: 'der',
    type: 'spki',
  })
  const primarySignature = signatureBinary.subarray(10)
  if (!cryptoVerify(null, message, keyObject, primarySignature)) return false

  const trustedComment = trustedLine.slice(TRUSTED_COMMENT_PREFIX.length)
  const globalMessage = Buffer.concat([primarySignature, Buffer.from(trustedComment, 'utf8')])
  return cryptoVerify(null, globalMessage, keyObject, globalBinary)
}

/**
 * 双向比对 files：声明了包里没有 = 缺文件，包里有但没声明 = 夹带了没被签名覆盖的东西。
 * 客户端两种都判不符，这里必须同口径，不然会出"本地觉得没事、装的时候报 hash 不符"的包
 */
function verifyDeclaredHashes(manifestBytes, files) {
  const manifest = JSON.parse(manifestBytes.toString('utf8'))
  for (const [name, content] of files) {
    if (manifest.files[name] !== `sha256:${sha256Hex(content)}`) {
      fail(`自验失败：${name} 的 sha256 与 manifest 声明不符`)
    }
  }
  for (const name of Object.keys(manifest.files)) {
    if (!files.some(([entry]) => entry === name)) {
      fail(`自验失败：manifest 声明了 ${name} 但包里没有`)
    }
  }
}

/** 复刻客户端的判定：验 manifest 签名，再逐个比对 files 的 sha256。任何一环不过就不该出包 */
function selfVerify({ manifestBytes, signatureBox, publicKeyEncoded, files }) {
  if (!verifyMinisignSignature(manifestBytes, signatureBox, publicKeyEncoded)) {
    fail('自验失败：manifest 签名校验不通过，这个包客户端一定拒收')
  }
  verifyDeclaredHashes(manifestBytes, files)
}

function loadPublicKey() {
  const configPath = path.join(rootDir, 'src-tauri', 'tauri.conf.json')
  const config = JSON.parse(readFileSync(configPath, 'utf8'))
  const publicKey = config?.plugins?.updater?.pubkey
  if (typeof publicKey !== 'string' || publicKey.length === 0) {
    fail('src-tauri/tauri.conf.json 里没有 plugins.updater.pubkey')
  }
  return publicKey
}

function readSourceFile(dir, name, limit, required) {
  const filePath = path.join(dir, name)
  if (!existsSync(filePath)) {
    if (required) fail(`源目录缺少 ${name}`)
    return null
  }
  const size = statSync(filePath).size
  if (size > limit) {
    fail(`${name} 超出上限（${size} 字节 > ${limit} 字节）`)
  }
  return readFileSync(filePath)
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    usage()
    return
  }
  if (!options.source) {
    usage()
    fail('必须指定 --source')
  }
  const sourceDir = path.resolve(rootDir, options.source)
  if (!existsSync(sourceDir) || !statSync(sourceDir).isDirectory()) {
    fail(`源目录不存在: ${sourceDir}`)
  }

  const rawManifest = readSourceFile(sourceDir, ENTRY_MANIFEST, MAX_MANIFEST_BYTES, true)
  const manifest = JSON.parse(rawManifest.toString('utf8'))
  validateManifest(manifest)

  const indexJs = readSourceFile(sourceDir, ENTRY_INDEX, MAX_INDEX_JS_BYTES, true)
  // 图标 PNG / SVG 二选一，判据与宿主 package.rs 一致
  const iconPng = readSourceFile(sourceDir, ENTRY_ICON_PNG, MAX_ICON_BYTES, false)
  const iconSvg = readSourceFile(sourceDir, ENTRY_ICON_SVG, MAX_ICON_BYTES, false)
  if (iconPng && iconSvg) {
    fail(`源目录同时有 ${ENTRY_ICON_PNG} 和 ${ENTRY_ICON_SVG}，图标只能二选一`)
  }
  if (iconPng && !iconPng.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
    fail(`${ENTRY_ICON_PNG} 不是 PNG 文件`)
  }
  if (iconSvg) {
    let text = null
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(iconSvg)
    } catch {
      text = null
    }
    if (text === null || !text.includes('<svg')) fail(`${ENTRY_ICON_SVG} 不是 SVG 文件`)
  }
  const icon = iconPng ? [ENTRY_ICON_PNG, iconPng] : iconSvg ? [ENTRY_ICON_SVG, iconSvg] : null

  // files 段由这里算并注入，源文件里禁止出现（validateManifest 已拦）
  manifest.files = { [ENTRY_INDEX]: `sha256:${sha256Hex(indexJs)}` }
  if (icon) {
    manifest.files[icon[0]] = `sha256:${sha256Hex(icon[1])}`
  }

  // 这一串字节就是签名对象，序列化之后不能再动它分毫
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  if (manifestBytes.length > MAX_MANIFEST_BYTES) {
    fail(`注入 files 后 manifest 超出 ${MAX_MANIFEST_BYTES} 字节上限`)
  }

  const files = [[ENTRY_INDEX, indexJs]]
  if (icon) files.push(icon)

  const entries = [[ENTRY_MANIFEST, manifestBytes]]
  if (!options.unsigned) {
    const publicKeyEncoded = loadPublicKey()
    const keyPath = path.resolve(rootDir, options.key)
    const keyPublicPath = `${keyPath}.pub`
    if (!existsSync(keyPublicPath)) {
      fail(`私钥旁边缺少公钥文件: ${keyPublicPath}`)
    }
    // 配对校验：用错钥匙会签出"看着成功但客户端全拒"的包
    if (readFileSync(keyPublicPath, 'utf8').trim() !== publicKeyEncoded.trim()) {
      fail('所选私钥与 src-tauri/tauri.conf.json 的 plugins.updater.pubkey 不配对')
    }

    const workDir = mkdtempSync(path.join(tmpdir(), 'hmplugin-'))
    try {
      const manifestPath = path.join(workDir, ENTRY_MANIFEST)
      writeFileSync(manifestPath, manifestBytes)
      runSigner(manifestPath, keyPath)
      const rawSignature = readFileSync(`${manifestPath}.sig`, 'utf8').trim()
      // Tauri signer 产出的 .sig 是 base64 包着的 minisign box，而客户端 minisign-verify 读的是裸 box 文本，这里必须解开再入包
      const box = strictBase64Decode(rawSignature)
      if (!box) {
        fail('Tauri signer 产出的签名不是规范 base64')
      }
      const signatureBox = box.toString('utf8')
      selfVerify({ manifestBytes, signatureBox, publicKeyEncoded, files })
      entries.push([ENTRY_SIGNATURE, Buffer.from(signatureBox, 'utf8')])
    } finally {
      rmSync(workDir, { recursive: true, force: true })
    }
  } else {
    console.warn('[pack-plugin] 未签名，装这个包时会弹非认证警告')
  }

  entries.push(...files)
  const archive = buildZip(entries)
  if (archive.length > MAX_PACKAGE_BYTES) {
    fail(`成品包超出 ${MAX_PACKAGE_BYTES} 字节上限`)
  }

  const output = options.output
    ? path.resolve(rootDir, options.output)
    : path.join(path.dirname(sourceDir), `${manifest.id}-${manifest.version}.hmplugin`)
  const temporary = path.join(path.dirname(output), `.${path.basename(output)}.tmp-${process.pid}`)
  writeFileSync(temporary, archive)
  renameSync(temporary, output)
  console.log(`[pack-plugin] 已输出 ${output}（${archive.length} 字节，${options.unsigned ? '未签名' : '已签名'}）`)
}

// 直接执行时跑 main，被测试 import 时只暴露纯函数
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main()
  } catch (error) {
    console.error(`[pack-plugin] ${error instanceof PackError ? error.message : error}`)
    process.exit(1)
  }
}

export {
  buildZip,
  crc32,
  MAX_SCHEMA_VERSION,
  PackError,
  parseArgs,
  selfVerify,
  sha256Hex,
  signerEnv,
  strictBase64Decode,
  validateManifest,
  verifyDeclaredHashes,
  verifyMinisignSignature,
}
