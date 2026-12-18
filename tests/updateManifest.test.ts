import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import {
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
} from '../scripts/create-update-manifest.mjs'

const PUBLIC_KEY = 'dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IEQ0QzlFMzFDQ0UzRDk0NjgKUldSb2xEM09IT1BKMUJBM2JJWkhubEU3RE1ZaFJBdXhpK0JXN000WnN2VzJnSjRGNllNRFI4NjcK'
const SIGNATURE = 'dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVSb2xEM09IT1BKMVBsMFZTSlphdjdUa3QxMkZaTkN3b01BS1k5ZS9PemRwSkpsWmkvcEk2Rkl5azArVVdRa28vSnRtZndiWURneWdrS0JxOEpzVDYwY0RFS3FxUFZaRHdrPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzg0NTY4OTQ4CWZpbGU6aHlkcm9nZW4tcmV2aWV3LXBvbGljeS1uby1uZXdsaW5lLnR4dApvaThOREw5UXd5Q3NaV3RxUVBEVUJrRUttbnlrVlhFMVkybWtOajUvdUVZMnliY3hrcElCc0F2dkM4QTA3aW0wSDBnbjcwc054blRTVC9vWTZONDlBZz09Cg=='
const OTHER_PUBLIC_KEY = 'dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXkgRTc2MjBGMTg0MkI0RTgxRgpSV1FmNkxSQ0dBOWk1M21sWWVjTzRJelQ1MVRHUHB2V3VjTlNDaDFDQk0wUVRhTG43M1k3R0ZPMwo='

describe('更新 manifest 签名协议', () => {
  it('NEL 与 Rust 端采用相同的 ECMAScript trim 边界', () => {
    expect(boundedText(' \treason\u0085\n')).toBe('reason\u0085')
    expect(canonicalPolicyText(' \treason\u0085\n')).toBe('reason\u0085')
    expect(boundedText('\uFEFFreason\uFEFF')).toBe('reason')
  })

  it('公告只有空白时回落到更新说明，不签出空公告', () => {
    expect(resolveAnnouncement('\r\n', '说明', '1.2.3')).toBe('说明')
    expect(resolveAnnouncement(' \n', '  ', '1.2.3')).toBe('HydrogenMusic 1.2.3 已完成更新。')
    expect(resolveAnnouncement(undefined, '', '1.2.3')).toBe('HydrogenMusic 1.2.3 已完成更新。')
    expect(resolveAnnouncement(' 公告 ', '说明', '1.2.3')).toBe('公告')
  })

  it('从 Tauri 双层 Base64 中提取并比对 Minisign key id', () => {
    expect(minisignKeyId(SIGNATURE, 'signature', 74))
      .toBe(minisignKeyId(PUBLIC_KEY, 'public key', 42))
    expect(() => validateSignatureKeyId(SIGNATURE, PUBLIC_KEY, 'signature')).not.toThrow()
  })

  it('拒绝由其他 updater key 生成的旧签名', () => {
    expect(() => validateSignatureKeyId(SIGNATURE, OTHER_PUBLIC_KEY, 'signature'))
      .toThrow('different updater key')
  })

  // SIGNATURE fixture 覆盖的策略载荷字节（与 Rust 测试同源）
  const SIGNED_PAYLOAD = new TextEncoder().encode(
    'version=1.2.3\nemergency=true\nreason=reason\nannouncement=announcement',
  )

  it('完整 Minisign 校验绑定被签名的字节', () => {
    expect(verifyMinisignSignature(SIGNED_PAYLOAD, SIGNATURE, PUBLIC_KEY)).toBe(true)
  })

  // 对 Tauri 外层 Base64 内的 signature box 按行做手术，重新编码
  function tamperBox(encoded: string, mutate: (lines: string[]) => void): string {
    const lines = Buffer.from(encoded, 'base64').toString('utf8').split('\n')
    mutate(lines)
    return Buffer.from(lines.join('\n'), 'utf8').toString('base64')
  }

  it('篡改 trusted comment 或 global signature 都拒绝（客户端同语义）', () => {
    const tamperedComment = tamperBox(SIGNATURE, lines => {
      lines[2] = 'trusted comment: timestamp:9999999999\tfile:tampered.txt'
    })
    expect(verifyMinisignSignature(SIGNED_PAYLOAD, tamperedComment, PUBLIC_KEY)).toBe(false)

    const tamperedGlobal = tamperBox(SIGNATURE, lines => {
      lines[3] = Buffer.alloc(64, 7).toString('base64')
    })
    expect(verifyMinisignSignature(SIGNED_PAYLOAD, tamperedGlobal, PUBLIC_KEY)).toBe(false)
  })

  it('非规范 Base64 拒绝（对齐客户端严格解码器）', () => {
    // 外层缺 padding：Node 宽松可解、Rust STANDARD 拒绝，脚本必须同样拒绝
    const outerUnpadded = SIGNATURE.replace(/=+$/, '')
    expect(outerUnpadded).not.toBe(SIGNATURE)
    expect(verifyMinisignSignature(SIGNED_PAYLOAD, outerUnpadded, PUBLIC_KEY)).toBe(false)

    // 内层主签名行插入非法字符
    const innerInvalidChar = tamperBox(SIGNATURE, lines => {
      lines[1] = `${lines[1]!.slice(0, -1)}!`
    })
    expect(verifyMinisignSignature(SIGNED_PAYLOAD, innerInvalidChar, PUBLIC_KEY)).toBe(false)

    // 内层主签名行缺 padding
    const innerUnpadded = tamperBox(SIGNATURE, lines => {
      lines[1] = lines[1]!.replace(/=+$/, '')
    })
    expect(verifyMinisignSignature(SIGNED_PAYLOAD, innerUnpadded, PUBLIC_KEY)).toBe(false)
  })

  it('缺失 trusted comment/global signature 行拒绝', () => {
    const truncated = tamperBox(SIGNATURE, lines => {
      lines.length = 2 // 只留 untrusted comment + 主签名
    })
    expect(verifyMinisignSignature(SIGNED_PAYLOAD, truncated, PUBLIC_KEY)).toBe(false)
  })

  it('同 key 签名的旧字节不能为当前字节背书', () => {
    // key id 相同、字节不同：mtime 判据看不出来，完整校验必须拒绝
    const rebuilt = new TextEncoder().encode(
      'version=1.2.4\nemergency=true\nreason=reason\nannouncement=announcement',
    )
    expect(verifyMinisignSignature(rebuilt, SIGNATURE, PUBLIC_KEY)).toBe(false)
    expect(verifyMinisignSignature(SIGNED_PAYLOAD, SIGNATURE, OTHER_PUBLIC_KEY)).toBe(false)
  })
})

describe('发布脚本产物与环境绑定', () => {
  it('规范 NSIS 文件名精确绑定版本，杜绝子串误匹配', () => {
    expect(canonicalArtifactName('HydrogenMusic', '0.1.0')).toBe('HydrogenMusic_0.1.0_x64-setup.exe')
    // 0.1.0 不能匹配 10.1.0 的产物
    expect(canonicalArtifactName('HydrogenMusic', '0.1.0'))
      .not.toBe('HydrogenMusic_10.1.0_x64-setup.exe')
  })

  it('--output 指向受保护输入时拒绝（Windows 大小写不敏感）', () => {
    expect(() => assertOutputConflictFree('C:\\keys\\updater.key', ['C:\\keys\\updater.key']))
      .toThrow('protected input')
    if (process.platform === 'win32') {
      expect(() => assertOutputConflictFree('C:\\Keys\\UPDATER.KEY', ['C:\\keys\\updater.key']))
        .toThrow('protected input')
    }
    expect(() => assertOutputConflictFree('C:\\out\\latest.json', ['C:\\keys\\updater.key', undefined]))
      .not.toThrow()
  })

  // 与 src-tauri/setup/src/payload.rs 测试同一份合成 PE32+：一节，原始数据 0x200..0x400，overlay 从 0x400 起
  function fakePe(security?: { offset: number; size: number }): Buffer {
    const image = Buffer.alloc(0x400)
    image.write('MZ', 0, 'latin1')
    image.writeUInt32LE(0x80, 0x3c)
    const pe = 0x80
    image.write('PE\0\0', pe, 'latin1')
    const coff = pe + 4
    image.writeUInt16LE(1, coff + 2)
    image.writeUInt16LE(240, coff + 16)
    const optional = coff + 20
    image.writeUInt16LE(0x20b, optional)
    image.writeUInt32LE(16, optional + 108)
    if (security) {
      const dir = optional + 112 + 4 * 8
      image.writeUInt32LE(security.offset, dir)
      image.writeUInt32LE(security.size, dir + 4)
    }
    const section = optional + 240
    image.writeUInt32LE(0x200, section + 16)
    image.writeUInt32LE(0x200, section + 20)
    return image
  }

  function header(payload: Buffer): Buffer {
    const out = Buffer.alloc(48)
    out.write('HMSETUP1', 0, 'ascii')
    out.writeBigUInt64LE(BigInt(payload.length), 8)
    createHash('sha256').update(payload).digest().copy(out, 16)
    return out
  }

  it('签名前静态核对壳 + payload 结构：正常拼接放行', () => {
    const payload = Buffer.from('fake nsis bytes')
    const wrapped = Buffer.concat([fakePe(), header(payload), payload])
    expect(assertShellPayload(wrapped)).toBe(payload.length)
    // 已签名（安全目录指向 overlay 之后）照样能定位
    const signed = Buffer.concat([
      fakePe({ offset: 0x400 + 48 + payload.length, size: 64 }),
      header(payload),
      payload,
      Buffer.alloc(64, 0xaa),
    ])
    expect(assertShellPayload(signed)).toBe(payload.length)
  })

  it('裸 NSIS / 半截尾巴 / sha256 不符三种假产物都硬停', () => {
    // 裸 PE（没有头）= 被随手 tauri build 覆盖回去的裸 NSIS
    expect(() => assertShellPayload(fakePe())).toThrow('no embedded NSIS payload')
    // 半截：头声明的长度比文件里剩下的多
    const payload = Buffer.from('fake nsis bytes')
    const truncated = Buffer.concat([fakePe(), header(payload), payload.subarray(0, 5)])
    expect(() => assertShellPayload(truncated)).toThrow('truncated')
    // 内容换了但头没换
    const tampered = Buffer.concat([fakePe(), header(payload), Buffer.from('fake nsis bytez')])
    expect(() => assertShellPayload(tampered)).toThrow('sha256')
    // 根本不是 PE
    expect(() => assertShellPayload(Buffer.from('hello world, definitely not an exe'))).toThrow('not a PE')
  })

  it('signer 子进程剔除密钥来源变量，保留密码变量', () => {
    const env = signerEnv({
      TAURI_SIGNING_PRIVATE_KEY: 'inline-key',
      TAURI_SIGNING_PRIVATE_KEY_PATH: 'C:\\keys\\updater.key',
      TAURI_PRIVATE_KEY: 'legacy-key',
      TAURI_PRIVATE_KEY_PATH: 'legacy-path',
      TAURI_SIGNING_PRIVATE_KEY_PASSWORD: 'secret',
      PATH: 'C:\\Windows',
    })
    expect(env.TAURI_SIGNING_PRIVATE_KEY).toBeUndefined()
    expect(env.TAURI_SIGNING_PRIVATE_KEY_PATH).toBeUndefined()
    expect(env.TAURI_PRIVATE_KEY).toBeUndefined()
    expect(env.TAURI_PRIVATE_KEY_PATH).toBeUndefined()
    expect(env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD).toBe('secret')
    expect(env.PATH).toBe('C:\\Windows')
  })
})
