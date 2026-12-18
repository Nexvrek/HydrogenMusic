import { spawnSync } from 'node:child_process'
import { createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const MAX_NOTICE_CHARS = 2_000
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tauriConfigPath = path.join(rootDir, 'src-tauri', 'tauri.conf.json')
const cargoTomlPath = path.join(rootDir, 'src-tauri', 'Cargo.toml')
const packageJsonPath = path.join(rootDir, 'package.json')
const defaultArtifactDir = path.join(rootDir, 'src-tauri', 'target', 'release', 'bundle', 'nsis')
const defaultKeyPath = path.join(homedir(), '.tauri', 'hydrogenmusic-updater.key')
const tauriCliPath = path.join(rootDir, 'node_modules', '@tauri-apps', 'cli', 'tauri.js')

function fail(message) {
  throw new Error(message)
}

function usage() {
  console.log(`Usage:
  npm run release:manifest -- [options]

Options:
  --artifact <path>           NSIS updater artifact; auto-detected by version when omitted
  --url <https-url>           Release asset URL; derived from the configured endpoint when omitted
  --output <path>             Output latest.json; defaults beside the artifact
  --key <path>                Encrypted Tauri updater key
  --target <name>             Manifest platform key (default: windows-x86_64)
  --notes <text>              Tauri release notes
  --notes-file <path>         Read Tauri release notes from UTF-8 file
  --announcement <text>       In-app announcement body
  --announcement-file <path>  Read in-app announcement from UTF-8 file
  --emergency                 Mark as an immediate security update
  --reason <text>             Required with --emergency
  --sign-artifact             Re-sign artifact even when its .sig already exists
  --pub-date <RFC3339>        Release date (default: current time)
  --help                      Show this help

The signing password is read by the Tauri CLI from its interactive prompt or
TAURI_SIGNING_PRIVATE_KEY_PASSWORD. It is never accepted as a command argument here.`)
}

function readValue(args, index, name) {
  const value = args[index + 1]
  if (!value || value.startsWith('--')) {
    fail(`${name} requires a value`)
  }
  return value
}

function parseArgs(args) {
  const options = {
    emergency: false,
    key: defaultKeyPath,
    signArtifact: false,
    target: 'windows-x86_64',
  }

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    switch (arg) {
      case '--artifact':
        options.artifact = readValue(args, index, arg)
        index += 1
        break
      case '--url':
        options.url = readValue(args, index, arg)
        index += 1
        break
      case '--output':
        options.output = readValue(args, index, arg)
        index += 1
        break
      case '--key':
        options.key = readValue(args, index, arg)
        index += 1
        break
      case '--target':
        options.target = readValue(args, index, arg)
        index += 1
        break
      case '--notes':
        options.notes = readValue(args, index, arg)
        index += 1
        break
      case '--notes-file':
        options.notesFile = readValue(args, index, arg)
        index += 1
        break
      case '--announcement':
        options.announcement = readValue(args, index, arg)
        index += 1
        break
      case '--announcement-file':
        options.announcementFile = readValue(args, index, arg)
        index += 1
        break
      case '--reason':
        options.reason = readValue(args, index, arg)
        index += 1
        break
      case '--pub-date':
        options.pubDate = readValue(args, index, arg)
        index += 1
        break
      case '--emergency':
        options.emergency = true
        break
      case '--sign-artifact':
        options.signArtifact = true
        break
      case '--help':
      case '-h':
        options.help = true
        break
      default:
        fail(`unknown option: ${arg}`)
    }
  }

  if (options.notes && options.notesFile) {
    fail('use only one of --notes and --notes-file')
  }
  if (options.announcement && options.announcementFile) {
    fail('use only one of --announcement and --announcement-file')
  }
  return options
}

function readUtf8File(filePath, label) {
  const absolutePath = path.resolve(rootDir, filePath)
  if (!existsSync(absolutePath)) {
    fail(`${label} does not exist: ${absolutePath}`)
  }
  return readFileSync(absolutePath, 'utf8').replace(/^\uFEFF/, '')
}

function boundedText(value) {
  return Array.from(String(value ?? '').trim()).slice(0, MAX_NOTICE_CHARS).join('')
}

// 公告按 公告输入、更新说明、默认文案 依次回落。先裁边再判空：公告文件只有空白时原值是真值，先判空的话会跳过回落，裁完签出一份空公告
function resolveAnnouncement(announcementInput, notes, version) {
  return [announcementInput, notes, `HydrogenMusic ${version} 已完成更新。`]
    .map(boundedText)
    .find(text => text !== '')
}

function canonicalPolicyText(value) {
  return boundedText(value)
    .replaceAll('\\', '\\\\')
    .replaceAll('\r', '\\r')
    .replaceAll('\n', '\\n')
}

function parseCargoVersion() {
  const lines = readFileSync(cargoTomlPath, 'utf8').split(/\r?\n/)
  let inPackageSection = false
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed.startsWith('[')) {
      inPackageSection = trimmed === '[package]'
      continue
    }
    if (inPackageSection) {
      const version = trimmed.match(/^version\s*=\s*"([^"]+)"$/)?.[1]
      if (version) return version
    }
  }
  fail('could not read [package].version from src-tauri/Cargo.toml')
}

function resolveFromRoot(filePath) {
  if (filePath === '~') return homedir()
  if (filePath.startsWith('~/') || filePath.startsWith('~\\')) {
    return path.join(homedir(), filePath.slice(2))
  }
  return path.resolve(rootDir, filePath)
}

function loadProjectConfig() {
  const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf8'))
  const tauriConfig = JSON.parse(readFileSync(tauriConfigPath, 'utf8'))
  const versions = [packageJson.version, tauriConfig.version, parseCargoVersion()]
  if (new Set(versions).size !== 1) {
    fail(`release versions are not synchronized: package=${versions[0]}, tauri=${versions[1]}, cargo=${versions[2]}`)
  }

  const updater = tauriConfig.plugins?.updater
  const publicKey = updater?.pubkey?.trim()
  if (!publicKey || publicKey.includes('REPLACE_WITH_')) {
    fail('replace the updater public-key placeholder in src-tauri/tauri.conf.json before publishing')
  }
  const endpoint = updater.endpoints?.[0]
  if (!endpoint) {
    fail('plugins.updater.endpoints must contain the GitHub latest.json URL')
  }
  const productName = tauriConfig.productName
  if (!productName) {
    fail('productName is missing in src-tauri/tauri.conf.json')
  }
  return { endpoint, productName, publicKey, version: versions[0] }
}

// 当前发行链只支持 Windows x64 NSIS；win32/x64 等自造 target 名会让客户端在 manifest 里找不到平台 key
const SUPPORTED_TARGETS = ['windows-x86_64']

/** Tauri Windows NSIS 的规范产物名，manifest 声明版本与安装包的唯一关联键 */
function canonicalArtifactName(productName, version) {
  return `${productName}_${version}_x64-setup.exe`
}

/**
 * 严格版本绑定：只接受规范文件名精确匹配当前版本的 NSIS 产物。
 * name.includes(version) 会让 0.1.0 误匹配 10.1.0，显式 --artifact 也不得绕过：否则 manifest 可声明 0.2.0 却关联携带有效签名的 0.1.1 安装器。
 */
function resolveArtifact(option, productName, version) {
  const expectedName = canonicalArtifactName(productName, version)
  if (option) {
    const artifact = path.resolve(rootDir, option)
    if (!existsSync(artifact)) {
      fail(`artifact does not exist: ${artifact}`)
    }
    if (path.basename(artifact) !== expectedName) {
      fail(`artifact must be the canonical NSIS output for version ${version} (${expectedName}): ${path.basename(artifact)}`)
    }
    return artifact
  }

  if (!existsSync(defaultArtifactDir)) {
    fail(`NSIS artifact directory does not exist: ${defaultArtifactDir}`)
  }
  const candidates = readdirSync(defaultArtifactDir)
    .filter((name) => name === expectedName)
    .map((name) => path.join(defaultArtifactDir, name))
  if (candidates.length !== 1) {
    fail(`expected NSIS artifact ${expectedName} in ${defaultArtifactDir}; pass --artifact explicitly`)
  }
  return candidates[0]
}

/**
 * 严格规范 Base64 解码：解码后重编码必须与输入完全一致（canonical padding、无非法字符）。
 * Node Buffer.from 宽松接受缺 padding 和非法字符；客户端 Rust base64 STANDARD 与 minisign-verify 是严格解码器，脚本宽松会把客户端必拒的 .sig 判为可复用，manifest 发布后所有客户端更新失败。返回 null 表示非规范编码
 */
function strictBase64Decode(value) {
  const decoded = Buffer.from(value, 'base64')
  return decoded.toString('base64') === value ? decoded : null
}

function validateBase64Signature(signature, label) {
  const compact = signature.trim()
  const decodedBinary = strictBase64Decode(compact)
  if (!decodedBinary) {
    fail(`${label} is not canonical base64 (Tauri Minisign signature)`)
  }
  const decoded = decodedBinary.toString('utf8')
  if (!decoded.startsWith('untrusted comment:') || !decoded.includes('\ntrusted comment:')) {
    fail(`${label} does not contain a valid Minisign signature box`)
  }
  return compact
}

function decodeTauriMinisignBox(encoded, label) {
  const decoded = strictBase64Decode(encoded.trim())
  if (!decoded) {
    fail(`${label} is not canonical base64`)
  }
  return decoded.toString('utf8')
}

function minisignPayloadBinary(encoded, label, expectedBinaryLength) {
  const box = decodeTauriMinisignBox(encoded, label)
  const payload = box.split(/\r?\n/)[1]
  if (!payload) {
    fail(`${label} does not contain a Minisign payload line`)
  }
  const binary = strictBase64Decode(payload)
  if (!binary || binary.length !== expectedBinaryLength) {
    fail(`${label} contains an invalid Minisign payload`)
  }
  return binary
}

function minisignKeyId(encoded, label, expectedBinaryLength) {
  return minisignPayloadBinary(encoded, label, expectedBinaryLength)
    .subarray(2, 10)
    .toString('hex')
}

function validateSignatureKeyId(signature, publicKey, label) {
  const signatureKeyId = minisignKeyId(signature, label, 74)
  const publicKeyId = minisignKeyId(publicKey, 'plugins.updater.pubkey', 42)
  if (signatureKeyId !== publicKeyId) {
    fail(`${label} was created with a different updater key`)
  }
}

// raw 32 字节 ed25519 公钥 → SPKI DER（Node crypto 只吃标准封装）
const DER_ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')

const TRUSTED_COMMENT_PREFIX = 'trusted comment: '

/**
 * 完整 Minisign 校验（与 Rust 客户端 minisign-verify 同语义）：
 * 先验主签名：signature box 第二行对 data 字节的 ed25519 签名（Ed=legacy 签原始字节 / ED=prehashed 签 Blake2b-512 摘要）
 * 再验 global signature：第四行对「主签名 64 字节 + trusted comment 文本」的 ed25519 签名
 * 只验主签名会把 trusted comment/global signature 被篡改或损坏的 .sig 判为可复用，manifest 发布后所有客户端在完整验证阶段拒绝，发布完整性问题在脚本侧就要拦下。
 * key id 相同只证明"同一把钥匙"，不证明"签的是这份文件"，绑定字节是本函数的职责。
 */
function verifyMinisignSignature(data, signature, publicKey) {
  const boxBinary = strictBase64Decode(signature.trim())
  if (!boxBinary) return false
  const lines = boxBinary.toString('utf8').split(/\r?\n/)
  const [untrustedLine, signaturePayload, trustedLine, globalPayload] = lines
  if (!untrustedLine?.startsWith('untrusted comment:')) return false
  if (!signaturePayload || !trustedLine?.startsWith(TRUSTED_COMMENT_PREFIX) || !globalPayload) {
    return false
  }

  // 内层各 payload 同样严格规范解码，客户端会拒绝任何非 canonical 编码
  const signatureBinary = strictBase64Decode(signaturePayload)
  const globalBinary = strictBase64Decode(globalPayload)
  const publicKeyBinary = minisignPayloadBinary(publicKey, 'public key', 42)
  if (!signatureBinary || !globalBinary) return false
  if (signatureBinary.length !== 74 || globalBinary.length !== 64) return false
  if (!signatureBinary.subarray(2, 10).equals(publicKeyBinary.subarray(2, 10))) {
    return false
  }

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

  // global signature 绑定 trusted comment：主签名字节 || comment 文本
  const trustedComment = trustedLine.slice(TRUSTED_COMMENT_PREFIX.length)
  const globalMessage = Buffer.concat([primarySignature, Buffer.from(trustedComment, 'utf8')])
  return cryptoVerify(null, globalMessage, keyObject, globalBinary)
}

/**
 * 发布产物是安装管理器壳 + PE overlay 里的 NSIS 包（build-installer.ps1 拼的）：
 * [PE 镜像][48 字节头 = "HMSETUP1" + u64 LE 长度 + sha256][NSIS]。
 * 签名之前静态核一遍这个结构：manifest 只按文件名匹配，半截文件或被随手 tauri build 覆盖回去的裸 NSIS 都会顶着规范名，签出去就是每个客户端退出时都装不上。
 * 不执行产物来验（裸 NSIS 收到未知参数会弹安装向导挂住），纯读字节。判定与壳的 payload.rs 同一套。
 */
const SHELL_PAYLOAD_MAGIC = Buffer.from('HMSETUP1', 'ascii')
const SHELL_PAYLOAD_HEADER_LENGTH = 48

function shellOverlayBounds(image) {
  if (image.length < 0x40 || image.toString('latin1', 0, 2) !== 'MZ') {
    fail('artifact is not a PE file (missing MZ)')
  }
  const pe = image.readUInt32LE(0x3c)
  if (pe + 24 > image.length || image.toString('latin1', pe, pe + 4) !== 'PE\0\0') {
    fail('artifact is not a PE file (missing PE signature)')
  }
  const coff = pe + 4
  const sectionCount = image.readUInt16LE(coff + 2)
  const optionalLength = image.readUInt16LE(coff + 16)
  const optional = coff + 20
  const magic = image.readUInt16LE(optional)
  let dirCountAt
  let dirAt
  if (magic === 0x20b) {
    dirCountAt = optional + 108
    dirAt = optional + 112
  } else if (magic === 0x10b) {
    dirCountAt = optional + 92
    dirAt = optional + 96
  } else {
    fail('artifact PE optional header magic is unknown')
  }
  const dirCount = image.readUInt32LE(dirCountAt)
  const securityOffset = dirCount > 4 ? image.readUInt32LE(dirAt + 4 * 8) : 0
  const sections = optional + optionalLength
  let start = sections + sectionCount * 40
  for (let index = 0; index < sectionCount; index += 1) {
    const header = sections + index * 40
    const rawSize = image.readUInt32LE(header + 16)
    const rawPointer = image.readUInt32LE(header + 20)
    start = Math.max(start, rawPointer + rawSize)
  }
  if (start > image.length) {
    fail('artifact PE section data extends past end of file')
  }
  let end = image.length
  if (securityOffset !== 0) {
    if (securityOffset < start || securityOffset > image.length) {
      fail('artifact PE security directory does not follow the overlay')
    }
    end = securityOffset
  }
  return { start, end }
}

/** 返回 payload 长度；结构不对直接 fail */
function assertShellPayload(image) {
  const { start, end } = shellOverlayBounds(image)
  const overlay = image.subarray(start, end)
  if (overlay.length < SHELL_PAYLOAD_HEADER_LENGTH || !overlay.subarray(0, 8).equals(SHELL_PAYLOAD_MAGIC)) {
    fail('artifact has no embedded NSIS payload (is this the bare NSIS installer or an unwrapped shell?); run scripts/build-installer.ps1')
  }
  const declared = overlay.readBigUInt64LE(8)
  const available = BigInt(overlay.length - SHELL_PAYLOAD_HEADER_LENGTH)
  if (declared > available) {
    fail(`artifact payload is truncated: header declares ${declared} bytes, only ${available} present`)
  }
  const body = overlay.subarray(SHELL_PAYLOAD_HEADER_LENGTH, SHELL_PAYLOAD_HEADER_LENGTH + Number(declared))
  const digest = createHash('sha256').update(body).digest()
  if (!digest.equals(overlay.subarray(16, 48))) {
    fail('artifact payload sha256 does not match its header')
  }
  return Number(declared)
}

// signer 子进程只保留密码变量。README 建议构建时设置签名环境变量，遗留的密钥来源变量会与显式 --private-key-path 形成两个互斥来源导致 CLI 失败
const SIGNER_KEY_SOURCE_ENV_VARS = [
  'TAURI_SIGNING_PRIVATE_KEY',
  'TAURI_SIGNING_PRIVATE_KEY_PATH',
  'TAURI_PRIVATE_KEY',
  'TAURI_PRIVATE_KEY_PATH',
]

function signerEnv(baseEnv) {
  const env = { ...baseEnv }
  for (const name of SIGNER_KEY_SOURCE_ENV_VARS) {
    delete env[name]
  }
  return env
}

/**
 * --output 冲突拒绝：latest.json 绝不允许写到私钥、公钥、安装包、.sig 或输入文本上。
 * Windows 大小写不敏感；已存在的路径解析符号链接到真实路径再比较。
 */
function normalizePathForConflict(candidate) {
  let resolved = path.resolve(candidate)
  try {
    resolved = realpathSync.native(resolved)
  } catch {
    // 尚不存在的输出文件：真实化父目录，拼回文件名
    try {
      resolved = path.join(realpathSync.native(path.dirname(resolved)), path.basename(resolved))
    } catch { /* 父目录也不存在，保留 resolve 结果，后续写入自然报错 */ }
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function assertOutputConflictFree(output, protectedPaths) {
  const normalizedOutput = normalizePathForConflict(output)
  for (const candidate of protectedPaths) {
    if (candidate && normalizePathForConflict(candidate) === normalizedOutput) {
      fail(`--output would overwrite a protected input file: ${candidate}`)
    }
  }
}

function runSigner(filePath, keyPath) {
  if (!existsSync(tauriCliPath)) {
    fail('local Tauri CLI is missing; run npm install first')
  }
  if (!existsSync(keyPath)) {
    fail(`updater private key does not exist: ${keyPath}`)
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
    fail(`Tauri signer failed for ${filePath}`)
  }
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    usage()
    return
  }

  if (!SUPPORTED_TARGETS.includes(options.target)) {
    fail(`unsupported manifest target ${options.target}; expected one of: ${SUPPORTED_TARGETS.join(', ')}`)
  }
  const { endpoint, productName, publicKey, version } = loadProjectConfig()
  const artifact = resolveArtifact(options.artifact, productName, version)
  const keyPath = resolveFromRoot(options.key)
  const keyPublicPath = `${keyPath}.pub`
  if (!existsSync(keyPublicPath)) {
    fail(`updater public-key companion does not exist: ${keyPublicPath}`)
  }
  if (readFileSync(keyPublicPath, 'utf8').trim() !== publicKey) {
    fail('the selected private key does not match plugins.updater.pubkey in src-tauri/tauri.conf.json')
  }
  const artifactSignaturePath = `${artifact}.sig`
  const output = options.output
    ? path.resolve(rootDir, options.output)
    : path.join(path.dirname(artifact), 'latest.json')
  assertOutputConflictFree(output, [
    keyPath,
    keyPublicPath,
    artifact,
    artifactSignaturePath,
    options.notesFile && path.resolve(rootDir, options.notesFile),
    options.announcementFile && path.resolve(rootDir, options.announcementFile),
    tauriConfigPath,
    cargoTomlPath,
    packageJsonPath,
  ])
  const notes = options.notesFile ? readUtf8File(options.notesFile, 'notes file') : (options.notes ?? '')
  const announcementInput = options.announcementFile
    ? readUtf8File(options.announcementFile, 'announcement file')
    : options.announcement
  const announcement = resolveAnnouncement(announcementInput, notes, version)
  const reason = boundedText(options.reason ?? '')

  if (options.emergency && !reason) {
    fail('--reason is required with --emergency')
  }
  if (!options.emergency && reason) {
    fail('--reason is only valid with --emergency')
  }
  if (statSync(artifact).size === 0) {
    fail(`artifact is empty: ${artifact}`)
  }

  const assetUrl = options.url
    ? new URL(options.url)
    : new URL(encodeURIComponent(path.basename(artifact)), endpoint)
  if (assetUrl.protocol !== 'https:') {
    fail('release asset URL must use HTTPS')
  }
  // URL 与 artifact 绑定：signature 对应的必须是 URL 指向的那份文件
  const urlBasename = decodeURIComponent(assetUrl.pathname.split('/').pop() ?? '')
  if (urlBasename !== path.basename(artifact)) {
    fail(`release asset URL basename (${urlBasename}) must match the artifact (${path.basename(artifact)})`)
  }
  const pubDate = options.pubDate ?? new Date().toISOString()
  if (Number.isNaN(Date.parse(pubDate))) {
    fail('--pub-date must be a valid RFC3339 date')
  }

  console.log(`[1/4] Artifact: ${artifact}`)
  // 复用判据是密码学绑定而非 mtime：现有 .sig 必须能用配置公钥验证当前 artifact 字节。
  // key id 相同但字节不匹配（重建/替换过安装包）→ 自动重签，时间戳新鲜度不作判据
  const artifactBytes = readFileSync(artifact)
  // 复用 .sig 与重签两条分支都在这道门之后：签的必须是拼好的壳，不是裸 NSIS 或半截文件
  const payloadLength = assertShellPayload(artifactBytes)
  console.log(`[1/4] Embedded NSIS payload: ${payloadLength} bytes`)
  let mustSignArtifact = options.signArtifact || !existsSync(artifactSignaturePath)
  if (!mustSignArtifact) {
    let coversCurrentBytes = false
    try {
      coversCurrentBytes = verifyMinisignSignature(
        artifactBytes,
        readFileSync(artifactSignaturePath, 'utf8').trim(),
        publicKey,
      )
    } catch {
      coversCurrentBytes = false
    }
    if (!coversCurrentBytes) {
      console.log('existing signature does not cover the current artifact bytes; re-signing')
      mustSignArtifact = true
    }
  }
  if (mustSignArtifact) {
    console.log('[2/4] Signing updater artifact with the Tauri CLI')
    runSigner(artifact, keyPath)
  } else {
    console.log(`[2/4] Reusing verified artifact signature: ${artifactSignaturePath}`)
  }
  const artifactSignature = validateBase64Signature(
    readFileSync(artifactSignaturePath, 'utf8'),
    artifactSignaturePath,
  )
  validateSignatureKeyId(artifactSignature, publicKey, artifactSignaturePath)
  if (!verifyMinisignSignature(artifactBytes, artifactSignature, publicKey)) {
    fail(`${artifactSignaturePath} does not verify against the current artifact bytes and configured public key`)
  }

  const temporaryDir = mkdtempSync(path.join(tmpdir(), 'hydrogenmusic-release-'))
  try {
    const policyPath = path.join(temporaryDir, 'hydrogenmusic-update-policy.txt')
    const policyPayload = [
      `version=${version}`,
      `emergency=${options.emergency}`,
      `reason=${canonicalPolicyText(reason)}`,
      `announcement=${canonicalPolicyText(announcement)}`,
    ].join('\n')
    writeFileSync(policyPath, policyPayload, 'utf8')

    console.log('[3/4] Signing emergency policy and announcement metadata')
    runSigner(policyPath, keyPath)
    const policySignature = validateBase64Signature(
      readFileSync(`${policyPath}.sig`, 'utf8'),
      `${policyPath}.sig`,
    )
    validateSignatureKeyId(policySignature, publicKey, `${policyPath}.sig`)
    if (!verifyMinisignSignature(Buffer.from(policyPayload, 'utf8'), policySignature, publicKey)) {
      fail('freshly signed policy signature does not verify against the payload; check the key pair')
    }

    const manifest = {
      version,
      notes: notes.trim(),
      pub_date: new Date(pubDate).toISOString(),
      platforms: {
        [options.target]: {
          signature: artifactSignature,
          url: assetUrl.toString(),
        },
      },
      hydrogenMusic: {
        emergency: options.emergency,
        reason,
        announcement,
        signature: policySignature,
      },
    }
    // 同目录临时文件 + 原子改名：写入中断不留半截 latest.json
    const temporaryOutput = path.join(
      path.dirname(output),
      `.${path.basename(output)}.tmp-${process.pid}`,
    )
    try {
      writeFileSync(temporaryOutput, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
      renameSync(temporaryOutput, output)
    } catch (error) {
      rmSync(temporaryOutput, { force: true })
      throw error
    }
  } finally {
    rmSync(temporaryDir, { force: true, recursive: true })
  }

  console.log(`[4/4] Manifest written: ${output}`)
  console.log(`Upload ${path.basename(artifact)}, ${path.basename(artifactSignaturePath)}, and latest.json to the same GitHub Release.`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main()
  } catch (error) {
    console.error(`release manifest failed: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}

export {
  assertOutputConflictFree,
  assertShellPayload,
  boundedText,
  canonicalArtifactName,
  canonicalPolicyText,
  minisignKeyId,
  resolveAnnouncement,
  signerEnv,
  validateSignatureKeyId,
  verifyMinisignSignature,
}
