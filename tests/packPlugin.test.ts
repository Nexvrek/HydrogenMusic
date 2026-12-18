import { describe, expect, it } from 'vitest'
import { createHash, generateKeyPairSync, sign as cryptoSign } from 'node:crypto'

import {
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
} from '../scripts/pack-plugin.mjs'

/**
 * 按 minisign 的格式现造一对密钥与签名。不碰真实私钥，也不需要装 minisign 二进制。
 *
 * 签名 box 四行：注释 / base64(算法2+keyId8+主签名64) / trusted comment / base64(global 签名64)。
 * global 签名签的是"主签名字节 ‖ trusted comment 正文"，正文从 "trusted comment: " 之后算起
 */
function minisignFixture(
  data: Buffer,
  { algorithm = 'ED', trustedComment = 'timestamp:1787976916\tfile:manifest.json' } = {},
) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  // SPKI DER 的前 12 字节是算法头，后 32 字节才是裸公钥
  const rawPublic = (publicKey.export({ format: 'der', type: 'spki' }) as Buffer).subarray(12)
  const keyId = Buffer.from('0102030405060708', 'hex')
  // ED=prehashed（签 BLAKE2b-512 摘要），Ed=legacy（直接签原文）
  const message = algorithm === 'ED' ? createHash('blake2b512').update(data).digest() : data
  const primary = cryptoSign(null, message, privateKey)
  const globalSignature = cryptoSign(
    null,
    Buffer.concat([primary, Buffer.from(trustedComment, 'utf8')]),
    privateKey,
  )
  const box = [
    'untrusted comment: signature from test key',
    Buffer.concat([Buffer.from(algorithm, 'latin1'), keyId, primary]).toString('base64'),
    `trusted comment: ${trustedComment}`,
    globalSignature.toString('base64'),
    '',
  ].join('\n')
  const publicKeyText = [
    'untrusted comment: test public key',
    Buffer.concat([Buffer.from('Ed', 'latin1'), keyId, rawPublic]).toString('base64'),
    '',
  ].join('\n')
  return { box, publicKeyEncoded: Buffer.from(publicKeyText, 'utf8').toString('base64') }
}

function baseManifest(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    id: 'demo',
    displayName: '示例插件',
    description: '用账号登录',
    author: 'Nexvrek',
    version: '1.0.0',
    hosts: ['api.example.com'],
    capabilities: { search: true, albumArtistDetail: true },
    qualities: ['standard'],
    ...overrides,
  }
}

/** 带登录段的 manifest 必须是契约级别 5 */
function authManifest(overrides: Record<string, unknown> = {}) {
  return baseManifest({ schemaVersion: 5, pageSize: 500, ...overrides })
}

describe('validateManifest', () => {
  it('接受形态合规的 manifest', () => {
    expect(() => validateManifest(baseManifest())).not.toThrow()
  })

  // files 的 sha256 是打包工具算出来的，手写必错且错在客户端验签时才暴露
  it('拒绝源 manifest 自带 files 段', () => {
    const manifest = baseManifest({ files: { 'index.js': 'sha256:deadbeef' } })
    expect(() => validateManifest(manifest)).toThrow(PackError)
    expect(() => validateManifest(manifest)).toThrow(/files/)
  })

  it('拒绝顶层未知字段', () => {
    expect(() => validateManifest(baseManifest({ homepage: 'https://example.com' }))).toThrow(/未知字段/)
  })

  it('拒绝 capabilities 未知字段', () => {
    expect(() => validateManifest(baseManifest({ capabilities: { search: true, futurePower: true } })))
      .toThrow(/未知字段/)
  })

  it('拒绝 auth 未知字段', () => {
    expect(() => validateManifest(authManifest({ auth: { cookieValues: [], callbackUrl: 'x' } })))
      .toThrow(/未知字段/)
  })

  it('未来契约级别提示升级打包工具', () => {
    // 跟着常量走而不是写死数字：这里要的是"超出当前支持"，契约提级时改常量就好，不该每次回来改断言（写死 3 的话，契约支持 3 时这条就反了）
    expect(() => validateManifest(baseManifest({ schemaVersion: MAX_SCHEMA_VERSION + 1 })))
      .toThrow(/升级打包工具/)
  })

  it('当前支持的每个契约级别都能打包', () => {
    for (let schemaVersion = 1; schemaVersion <= MAX_SCHEMA_VERSION; schemaVersion += 1) {
      const pageSize = schemaVersion >= 4 ? 500 : undefined
      expect(() => validateManifest(baseManifest({ schemaVersion, ...(pageSize === undefined ? {} : { pageSize }) })), `级别 ${schemaVersion}`)
        .not.toThrow()
    }
  })

  it('schema v4 必须声明 1 到 1000 的整数 pageSize', () => {
    expect(() => validateManifest(baseManifest({ schemaVersion: 4, pageSize: 1 }))).not.toThrow()
    expect(() => validateManifest(baseManifest({ schemaVersion: 4, pageSize: 1000 }))).not.toThrow()
    for (const pageSize of [undefined, 0, 1001, 1.5, '500']) {
      const manifest = pageSize === undefined
        ? baseManifest({ schemaVersion: 4 })
        : baseManifest({ schemaVersion: 4, pageSize })
      expect(() => validateManifest(manifest), String(pageSize)).toThrow(/pageSize/)
    }
  })

  it('老契约不接受 v4 的 pageSize 字段', () => {
    expect(() => validateManifest(baseManifest({ schemaVersion: 3, pageSize: 500 })))
      .toThrow(/schemaVersion 4/)
  })

  it('拒绝非法 id', () => {
    for (const id of ['../evil', 'MixedCase', 'has space', '-lead', 'trail-', '']) {
      expect(() => validateManifest(baseManifest({ id })), id).toThrow(PackError)
    }
  })

  it('拒绝保留字 id', () => {
    for (const id of ['local', 'all', 'plugin', 'plugins', 'system', 'host', 'hydrogen', 'hydrogenmusic']) {
      expect(() => validateManifest(baseManifest({ id })), id).toThrow(/保留字/)
    }
  })

  it('版本号必须是 SemVer 三段式', () => {
    for (const version of ['1.0.0', '1.2.3-beta.1', '1.2.3+build5']) {
      expect(() => validateManifest(baseManifest({ version })), version).not.toThrow()
    }
    for (const version of ['1.0', 'v1.0.0', '1.0.0.0', '']) {
      expect(() => validateManifest(baseManifest({ version })), version).toThrow(PackError)
    }
  })

  it('hosts 只能是纯域名', () => {
    for (const host of ['https://api.example.com', 'api.example.com:443', 'api.example.com/api', '..example.com']) {
      expect(() => validateManifest(baseManifest({ hosts: [host] })), host).toThrow(PackError)
    }
  })

  // 下面几条上限必须与 manifest.rs 一致：漏了就会签出一个客户端装不上的包
  it('文本字段按码点计字数上限并拒绝控制字符', () => {
    expect(() => validateManifest(baseManifest({ displayName: '字'.repeat(32) }))).not.toThrow()
    expect(() => validateManifest(baseManifest({ displayName: '字'.repeat(33) }))).toThrow(/displayName/)
    expect(() => validateManifest(baseManifest({ description: 'x'.repeat(121) }))).toThrow(/description/)
    expect(() => validateManifest(baseManifest({ author: 'x'.repeat(65) }))).toThrow(/author/)
    expect(() => validateManifest(baseManifest({ displayName: '示例\n插件' }))).toThrow(/控制字符/)
    // 码点而非 UTF-16 码元：32 个补充平面字符是 64 个码元，照样合法
    expect(() => validateManifest(baseManifest({ displayName: '𝄞'.repeat(32) }))).not.toThrow()
  })

  it('版本号数字段不许前导零，总长有上限', () => {
    expect(() => validateManifest(baseManifest({ version: '01.0.0' }))).toThrow(/前导零/)
    expect(() => validateManifest(baseManifest({ version: `1.0.0-${'a'.repeat(59)}` }))).toThrow(/长度/)
  })

  it('hosts 条数、大小写与域名形态与客户端同口径', () => {
    const many = Array.from({ length: 33 }, (_, i) => `h${i}.example.com`)
    expect(() => validateManifest(baseManifest({ hosts: many }))).toThrow(/最多/)
    expect(() => validateManifest(baseManifest({ hosts: ['API.example.com'] }))).toThrow(/小写/)
    for (const host of ['.example.com', 'example.com.', 'intranet']) {
      expect(() => validateManifest(baseManifest({ hosts: [host] })), host).toThrow(PackError)
    }
    expect(() => validateManifest(baseManifest({ hosts: ['localhost'] }))).not.toThrow()
  })

  it('qualities 条数、长度与字符集与客户端同口径', () => {
    const many = Array.from({ length: 17 }, (_, i) => `q${i}`)
    expect(() => validateManifest(baseManifest({ qualities: many }))).toThrow(/最多/)
    expect(() => validateManifest(baseManifest({ qualities: ['q'.repeat(33)] }))).toThrow(/长度/)
    expect(() => validateManifest(baseManifest({ qualities: ['high quality'] }))).toThrow(/非法字符/)
  })

  // 与客户端同一条口径，作者写错在出包时就该知道，不用等装的时候被拒
  it('拒绝通配符域名并点名说是通配符', () => {
    for (const host of ['*', '*.com', '*.example.com', '*api.*example.com', 'example.com.*', '?.example.com']) {
      expect(() => validateManifest(baseManifest({ hosts: [host] })), host).toThrow(/通配/)
    }
  })

  // 与客户端同一条口径：其余能力都可以没有，搜索不行
  it('拒绝没有声明搜索能力的插件', () => {
    expect(() => validateManifest(baseManifest({ capabilities: { playlist: true } })))
      .toThrow(/search/)
    expect(() => validateManifest(baseManifest({ capabilities: {} }))).toThrow(/search/)
  })

  it('拒绝重复 hosts 与空 qualities', () => {
    expect(() => validateManifest(baseManifest({ hosts: ['a.com', 'a.com'] }))).toThrow(/重复/)
    expect(() => validateManifest(baseManifest({ qualities: [] }))).toThrow(/qualities/)
  })

  it('defaultQuality 要求契约级别 5 且必须是声明过的档位', () => {
    expect(() => validateManifest(authManifest({ qualities: ['std', 'hq'], defaultQuality: 'hq' })))
      .not.toThrow()
    expect(() => validateManifest(authManifest({ qualities: ['std'], defaultQuality: 'hq' })))
      .toThrow(/defaultQuality/)
    expect(() => validateManifest(baseManifest({ defaultQuality: 'standard' })))
      .toThrow(/schemaVersion 5/)
  })

  // 登录向导契约（级别 5）：auth 段只剩两张名字表，登录方式由插件的向导决定
  it('auth 段要求契约级别 5，只收两张名字表', () => {
    expect(() => validateManifest(authManifest({ auth: {} }))).not.toThrow()
    expect(() => validateManifest(authManifest({
      auth: { credentialNames: ['qm_keyst', 'uin'], cookieValues: ['__csrf'] },
    }))).not.toThrow()
    expect(() => validateManifest(baseManifest({ auth: {} }))).toThrow(/schemaVersion 5/)
    expect(() => validateManifest(authManifest({ auth: { modes: ['qr'] } }))).toThrow(/未知字段/)
    expect(() => validateManifest(authManifest({ auth: { credentialNames: ['a=b'] } })))
      .toThrow(/credentialNames/)
  })
})

describe('zip writer', () => {
  // CRC-32/ISO-HDLC 的标准测试向量
  it('crc32 对得上标准向量', () => {
    expect(crc32(Buffer.from('123456789'))).toBe(0xcbf43926)
    expect(crc32(Buffer.from(''))).toBe(0)
  })

  it('产出的 zip 有正确的头尾结构', () => {
    const entries: Array<[string, Buffer]> = [
      ['manifest.json', Buffer.from('{"a":1}')],
      ['index.js', Buffer.from('module.exports = {}')],
    ]
    const archive = buildZip(entries)

    // 本地文件头
    expect(archive.readUInt32LE(0)).toBe(0x04034b50)
    // 结尾的 EOCD
    const eocdOffset = archive.length - 22
    expect(archive.readUInt32LE(eocdOffset)).toBe(0x06054b50)
    expect(archive.readUInt16LE(eocdOffset + 8)).toBe(2)
    expect(archive.readUInt16LE(eocdOffset + 10)).toBe(2)

    // 中央目录偏移与长度自洽
    const centralSize = archive.readUInt32LE(eocdOffset + 12)
    const centralOffset = archive.readUInt32LE(eocdOffset + 16)
    expect(centralOffset + centralSize).toBe(eocdOffset)
    expect(archive.readUInt32LE(centralOffset)).toBe(0x02014b50)
  })

  // 只存不压，所以文件内容在包里应该能直接找到
  it('内容以 stored 方式原样写入', () => {
    const payload = Buffer.from('module.exports = { marker: 42 }')
    const archive = buildZip([['index.js', payload]])
    expect(archive.includes(payload)).toBe(true)
    // compression method 字段为 0 = stored
    expect(archive.readUInt16LE(8)).toBe(0)
  })

  it('同样的输入产出同样的字节', () => {
    const entries: Array<[string, Buffer]> = [['index.js', Buffer.from('x')]]
    expect(buildZip(entries).equals(buildZip(entries))).toBe(true)
  })
})

describe('strictBase64Decode', () => {
  it('拒绝非规范编码', () => {
    expect(strictBase64Decode('aGk=')).not.toBeNull()
    // 缺 padding：Node 宽松接受，但客户端是严格解码器，这里必须跟客户端一致
    expect(strictBase64Decode('aGk')).toBeNull()
    expect(strictBase64Decode('not base64!!')).toBeNull()
  })
})

describe('signerEnv', () => {
  // 遗留的密钥来源变量会与显式 --private-key-path 形成两个互斥来源导致 CLI 失败
  it('删掉遗留的密钥来源变量但保留密码', () => {
    const env = signerEnv({
      TAURI_SIGNING_PRIVATE_KEY: 'a',
      TAURI_SIGNING_PRIVATE_KEY_PATH: 'b',
      TAURI_PRIVATE_KEY: 'c',
      TAURI_PRIVATE_KEY_PATH: 'd',
      TAURI_SIGNING_PRIVATE_KEY_PASSWORD: 'keep',
      PATH: '/usr/bin',
    })
    expect(env.TAURI_SIGNING_PRIVATE_KEY).toBeUndefined()
    expect(env.TAURI_SIGNING_PRIVATE_KEY_PATH).toBeUndefined()
    expect(env.TAURI_PRIVATE_KEY).toBeUndefined()
    expect(env.TAURI_PRIVATE_KEY_PATH).toBeUndefined()
    expect(env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD).toBe('keep')
    expect(env.PATH).toBe('/usr/bin')
  })
})

describe('parseArgs', () => {
  it('不接受任何形式的命令行密码参数', () => {
    // 密码只能走交互提示或环境变量，进命令行会留在 shell 历史和进程列表里
    expect(() => parseArgs(['--password', 'hunter2'])).toThrow(PackError)
    expect(() => parseArgs(['--key-password', 'hunter2'])).toThrow(PackError)
  })

  it('解析基本参数', () => {
    const options = parseArgs(['--source', 'plugins/demo', '--unsigned'])
    expect(options.source).toBe('plugins/demo')
    expect(options.unsigned).toBe(true)
  })
})

// 双向比对：声明了包里没有 = 缺文件，包里有但没声明 = 夹带未签名内容，客户端两种都判不符
describe('verifyDeclaredHashes', () => {
  const indexJs = Buffer.from('module.exports = {}')
  const icon = Buffer.from('89504e470d0a1a0a', 'hex')

  function manifestBytesWith(files: Record<string, string>) {
    return Buffer.from(JSON.stringify({ files }))
  }

  it('声明与实际一致时通过', () => {
    const manifestBytes = manifestBytesWith({ 'index.js': `sha256:${sha256Hex(indexJs)}` })
    expect(() => verifyDeclaredHashes(manifestBytes, [['index.js', indexJs]])).not.toThrow()
  })

  it('sha256 对不上时拒绝出包', () => {
    const manifestBytes = manifestBytesWith({ 'index.js': `sha256:${'0'.repeat(64)}` })
    expect(() => verifyDeclaredHashes(manifestBytes, [['index.js', indexJs]])).toThrow(/sha256/)
  })

  it('声明了包里没有的文件时拒绝出包', () => {
    const manifestBytes = manifestBytesWith({
      'index.js': `sha256:${sha256Hex(indexJs)}`,
      'icon.png': `sha256:${sha256Hex(icon)}`,
    })
    expect(() => verifyDeclaredHashes(manifestBytes, [['index.js', indexJs]])).toThrow(/包里没有/)
  })

  it('包里有但 manifest 没声明时拒绝出包', () => {
    const manifestBytes = manifestBytesWith({ 'index.js': `sha256:${sha256Hex(indexJs)}` })
    expect(() =>
      verifyDeclaredHashes(manifestBytes, [
        ['index.js', indexJs],
        ['icon.png', icon],
      ]),
    ).toThrow(PackError)
  })
})

// 只测"非法签名会被拒"抓不到 trusted comment 前缀少算一个空格的口径错误：只用 --unsigned 打包也不会执行签名路径，所以还要测合法签名，否则 Tauri signer 签出的合法包也可能被误判成"客户端一定拒收"
describe('verifyMinisignSignature', () => {
  const data = Buffer.from('{"id":"demo"}\n')

  it('接受 prehashed（ED）签名', () => {
    const { box, publicKeyEncoded } = minisignFixture(data)
    expect(verifyMinisignSignature(data, box, publicKeyEncoded)).toBe(true)
  })

  it('接受 legacy（Ed）签名', () => {
    const { box, publicKeyEncoded } = minisignFixture(data, { algorithm: 'Ed' })
    expect(verifyMinisignSignature(data, box, publicKeyEncoded)).toBe(true)
  })

  it('数据被改过就不认', () => {
    const { box, publicKeyEncoded } = minisignFixture(data)
    expect(verifyMinisignSignature(Buffer.from('{"id":"evil"}\n'), box, publicKeyEncoded)).toBe(false)
  })

  // global 签名的存在意义：主签名只绑定数据，trusted comment 得靠它绑
  it('trusted comment 被改过就不认', () => {
    const { box, publicKeyEncoded } = minisignFixture(data)
    const tampered = box.replace('file:manifest.json', 'file:evil.json')
    expect(verifyMinisignSignature(data, tampered, publicKeyEncoded)).toBe(false)
  })

  it('换一把钥匙就不认', () => {
    const { box } = minisignFixture(data)
    const other = minisignFixture(data)
    expect(verifyMinisignSignature(data, box, other.publicKeyEncoded)).toBe(false)
  })
})

describe('selfVerify', () => {
  it('签名验不过时不出包', () => {
    const indexJs = Buffer.from('module.exports = {}')
    const manifestBytes = Buffer.from(
      JSON.stringify({ files: { 'index.js': `sha256:${sha256Hex(indexJs)}` } }),
    )
    expect(() =>
      selfVerify({
        manifestBytes,
        signatureBox: 'untrusted comment: fake\nnot-a-real-payload',
        publicKeyEncoded: Buffer.from('untrusted comment: x\nAAAA').toString('base64'),
        files: [['index.js', indexJs]],
      }),
    ).toThrow(/签名校验不通过/)
  })
})
