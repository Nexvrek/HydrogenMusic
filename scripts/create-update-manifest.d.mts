export function assertOutputConflictFree(
  output: string,
  protectedPaths: Array<string | false | undefined>,
): void
/** 校验发布产物是"壳 + 内嵌 NSIS"结构，返回 payload 字节数；不是就抛错 */
export function assertShellPayload(image: Uint8Array): number
export function boundedText(value: unknown): string
export function canonicalArtifactName(productName: string, version: string): string
export function canonicalPolicyText(value: unknown): string
export function minisignKeyId(encoded: string, label: string, expectedBinaryLength: number): string
export function resolveAnnouncement(announcementInput: string | undefined, notes: string, version: string): string
export function signerEnv(
  baseEnv: Record<string, string | undefined>,
): Record<string, string | undefined>
export function validateSignatureKeyId(signature: string, publicKey: string, label: string): void
export function verifyMinisignSignature(
  data: Uint8Array,
  signature: string,
  publicKey: string,
): boolean
