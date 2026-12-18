// 登录向导状态机测试（契约级别 5）。
//
// 扫码步要遵守这些协议纪律：
//   串行轮询不堆积、网络类失败置灰继续、终止类失败停下、旧响应不越代次落地、没有取消。
// 向导本身的行为：前进压栈、返回出栈、同一屏原地替换、failed 留在原画面可重试。

import { beforeEach, afterEach, describe, expect, it, vi, type Mock } from 'vitest'

const mocks = vi.hoisted(() => ({
  errorFileLog: vi.fn(),
  debugFileLog: vi.fn(),
}))

vi.mock('@/utils/debug', () => ({
  DEBUG: false,
  errorFileLog: mocks.errorFileLog,
  debugFileLog: mocks.debugFileLog,
}))

import { createAuthWizard, isTerminalAuthError, DEFAULT_AUTH_TIMINGS } from '@/services/pluginAuthFlow'
import { toAuthStep } from '@/services/pluginValidation'
import type { AuthSubmission } from '@/types/authFlow'

const { pollMs } = DEFAULT_AUTH_TIMINGS

// 字段类型跟着 AuthWizardDeps 走，不用裸 vi.fn 的宽类型：协议改了这里要红
interface Harness {
  start: Mock<() => Promise<unknown>>
  next: Mock<(state: string, submission: AuthSubmission) => Promise<unknown>>
  onDone: Mock<() => Promise<boolean>>
}

const CHANNELS = {
  kind: 'choice',
  state: 's0',
  title: '选择登录渠道',
  options: [{ id: 'a', label: '渠道 A' }, { id: 'b', label: '渠道 B' }],
}
const METHODS = {
  kind: 'choice',
  state: 's1',
  title: '选择登录方式',
  options: [{ id: 'qr', label: '扫码登录' }, { id: 'pw', label: '账号密码' }],
}
const PASSWORD = {
  kind: 'input',
  state: 's2',
  title: '账号密码',
  fields: [{ id: 'account', label: '账号' }, { id: 'password', label: '密码', secret: true }],
}
function qrStep(state: string, scanned = false) {
  return { kind: 'qr', state, title: '扫码登录', scanned, qrContent: `https://example.com/${state}` }
}

function harness(): Harness {
  return {
    start: vi.fn().mockResolvedValue(CHANNELS),
    next: vi.fn().mockResolvedValue(METHODS),
    onDone: vi.fn().mockResolvedValue(true),
  }
}

function wizardOf(h: Harness) {
  return createAuthWizard({ start: h.start, next: h.next, onDone: h.onDone, scope: 'demo' })
}

/** 网络类错误：结构化调用错误里可重试的那些 */
const NETWORK_ERROR = { kind: 'timeout' as const }
/** 终止类错误：插件没了、方法不认识这类，再试也是同样结果 */
const TERMINAL_ERROR = { kind: 'unknownMethod' as const, method: 'authFlowNext' }

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

/** 从渠道选择走到扫码屏 */
async function reachQr(h: Harness, wizard: ReturnType<typeof wizardOf>) {
  h.next.mockResolvedValueOnce(qrStep('q1'))
  await wizard.start()
  wizard.choose('a')
  await vi.advanceTimersByTimeAsync(0)
}

describe('一步一屏，前进与返回', () => {
  it('起步拿到第一屏，不轮询', async () => {
    const h = harness()
    const wizard = wizardOf(h)
    await wizard.start()

    expect(wizard.status.value).toBe('ready')
    expect(wizard.screen.value?.title).toBe('选择登录渠道')
    expect(wizard.canGoBack.value).toBe(false)
    await vi.advanceTimersByTimeAsync(pollMs * 3)
    expect(h.next).not.toHaveBeenCalled()
  })

  it('选择一项把 state 与选项原样交给插件，新屏压栈，返回回到上一屏', async () => {
    const h = harness()
    const wizard = wizardOf(h)
    await wizard.start()

    wizard.choose('b')
    await vi.advanceTimersByTimeAsync(0)
    expect(h.next).toHaveBeenCalledWith('s0', { choice: 'b' })
    expect(wizard.screen.value?.title).toBe('选择登录方式')
    expect(wizard.depth.value).toBe(1)

    wizard.back()
    expect(wizard.screen.value?.title).toBe('选择登录渠道')
    expect(wizard.canGoBack.value).toBe(false)
  })

  // 一共几步由插件定：宿主不对步数做任何假设，渠道 → 方式 → 表单 → 安全码都照走
  it('插件给几步就走几步', async () => {
    const h = harness()
    const code = { kind: 'input', state: 's3', title: '安全码', fields: [{ id: 'code', label: '安全码' }] }
    h.next
      .mockResolvedValueOnce(METHODS)
      .mockResolvedValueOnce(PASSWORD)
      .mockResolvedValueOnce(code)
      .mockResolvedValueOnce({ kind: 'done' })
    const wizard = wizardOf(h)
    await wizard.start()

    wizard.choose('a')
    await vi.advanceTimersByTimeAsync(0)
    wizard.choose('pw')
    await vi.advanceTimersByTimeAsync(0)
    wizard.submit({ account: 'u', password: 'p' })
    await vi.advanceTimersByTimeAsync(0)
    expect(wizard.screen.value?.title).toBe('安全码')
    expect(wizard.depth.value).toBe(3)

    wizard.submit({ code: '123456' })
    await vi.advanceTimersByTimeAsync(0)
    expect(h.next).toHaveBeenLastCalledWith('s3', { values: { code: '123456' } })
    expect(h.onDone).toHaveBeenCalledTimes(1)
    expect(wizard.status.value).toBe('done')
  })

  // 密码不对要求重输：同一屏原地替换，不然按返回会回到一模一样的表单
  it('插件回同一屏时原地替换不压栈', async () => {
    const h = harness()
    h.next.mockResolvedValueOnce(PASSWORD).mockResolvedValueOnce({ ...PASSWORD, state: 's2b', error: '密码错误' })
    const wizard = wizardOf(h)
    await wizard.start()
    wizard.choose('a')
    await vi.advanceTimersByTimeAsync(0)
    expect(wizard.depth.value).toBe(1)

    wizard.submit({ account: 'u', password: 'wrong' })
    await vi.advanceTimersByTimeAsync(0)
    expect(wizard.depth.value).toBe(1)
    const screen = wizard.screen.value
    expect(screen?.kind === 'input' && screen.error).toBe('密码错误')
    expect(screen?.kind === 'input' && screen.state).toBe('s2b')
  })

  it('面板卸载之后，在途操作迟到的响应整体丢弃', async () => {
    const h = harness()
    const wizard = wizardOf(h)
    await wizard.start()
    wizard.choose('a')
    await vi.advanceTimersByTimeAsync(0)

    let resolveNext!: (value: unknown) => void
    h.next.mockReturnValueOnce(new Promise(r => { resolveNext = r }))
    wizard.choose('qr')
    wizard.dispose()
    resolveNext(qrStep('late'))
    await vi.advanceTimersByTimeAsync(0)
    expect(wizard.screen.value?.title).toBe('选择登录方式')
  })

  it('用户操作失败留在原画面说原因，不换屏', async () => {
    const h = harness()
    h.next.mockRejectedValueOnce({ kind: 'pluginError', message: '网络不通' })
    const wizard = wizardOf(h)
    await wizard.start()

    wizard.choose('a')
    await vi.advanceTimersByTimeAsync(0)
    expect(wizard.status.value).toBe('ready')
    expect(wizard.screen.value?.title).toBe('选择登录渠道')
    expect(wizard.message.value).not.toBe('')
  })
})

describe('扫码步由宿主轮询', () => {
  it('按间隔轮询，同一屏的提示变化原地更新', async () => {
    const h = harness()
    const wizard = wizardOf(h)
    await reachQr(h, wizard)
    expect(wizard.depth.value).toBe(1)

    h.next.mockResolvedValueOnce(qrStep('q1', true))
    await vi.advanceTimersByTimeAsync(pollMs)
    expect(h.next).toHaveBeenLastCalledWith('q1', { poll: true })
    const screen = wizard.screen.value
    expect(screen?.kind === 'qr' && screen.scanned).toBe(true)
    expect(wizard.depth.value).toBe(1)
    wizard.dispose()
  })

  // 插件先回一个没有码的扫码步：框先出来，马上问一次让插件去取码，不等轮询间隔
  it('码还在取时立刻轮询，拿到码后回到正常间隔', async () => {
    const h = harness()
    h.next
      .mockResolvedValueOnce({ kind: 'qr', state: 'pending', title: '扫码登录' })
      .mockResolvedValueOnce(qrStep('q1'))
    const wizard = wizardOf(h)
    await wizard.start()
    wizard.choose('a')
    // 零延迟：选择落地与"马上问一次"都在同一轮计时器里跑完，不用等 pollMs
    await vi.advanceTimersByTimeAsync(0)
    expect(h.next).toHaveBeenLastCalledWith('pending', { poll: true })
    const ready = wizard.screen.value
    expect(ready?.kind === 'qr' && ready.qr).toEqual({ kind: 'content', value: 'https://example.com/q1' })
    // 同一屏原地换上码，不压栈
    expect(wizard.depth.value).toBe(1)

    const calls = h.next.mock.calls.length
    await vi.advanceTimersByTimeAsync(pollMs - 1)
    expect(h.next).toHaveBeenCalledTimes(calls)
    wizard.dispose()
  })

  // 插件可以一直回"还在取"，马上再问只连着几次，之后按正常间隔，不让宿主零间隔地一直调它
  it('码一直不来时立刻轮询有次数上限', async () => {
    const h = harness()
    h.next.mockResolvedValue({ kind: 'qr', state: 'pending', title: '扫码登录' })
    const wizard = wizardOf(h)
    await wizard.start()
    wizard.choose('a')
    // 假计时器在一轮推进当中新建的零延迟计时器记在下一毫秒，所以按毫秒推
    for (let ms = 0; ms < 10; ms++) await vi.advanceTimersByTimeAsync(1)
    // 选择那一次加上连着马上问的三次
    expect(h.next).toHaveBeenCalledTimes(4)
    await vi.advanceTimersByTimeAsync(pollMs - 20)
    expect(h.next).toHaveBeenCalledTimes(4)
    await vi.advanceTimersByTimeAsync(20)
    expect(h.next).toHaveBeenCalledTimes(5)
    wizard.dispose()
  })

  // 标题一变就压一屏，插件能借此让返回栈无限长；真实流程三四屏
  it('返回栈超过上限按插件违约终止', async () => {
    const h = harness()
    let counter = 0
    h.next.mockImplementation(async () => ({
      kind: 'choice',
      state: `s${++counter}`,
      title: `第 ${counter} 屏`,
      options: [{ id: 'a', label: 'A' }],
    }))
    const wizard = wizardOf(h)
    await wizard.start()
    for (let i = 0; i < 20 && wizard.status.value === 'ready'; i++) {
      wizard.choose('a')
      await vi.advanceTimersByTimeAsync(0)
    }
    expect(wizard.status.value).toBe('startFailed')
    expect(wizard.depth.value).toBe(8)
    expect(mocks.errorFileLog).toHaveBeenCalledWith('plugin', 'auth-invalid-step', expect.anything())
    wizard.dispose()
  })

  // 扫码确认后插件要求输安全码：轮询把流程推到下一屏，扫码屏压栈
  it('轮询把流程推到下一屏时照常前进', async () => {
    const h = harness()
    const wizard = wizardOf(h)
    await reachQr(h, wizard)

    h.next.mockResolvedValueOnce({ kind: 'input', state: 's9', title: '安全码', fields: [{ id: 'code', label: '安全码' }] })
    await vi.advanceTimersByTimeAsync(pollMs)
    expect(wizard.screen.value?.title).toBe('安全码')
    expect(wizard.depth.value).toBe(2)

    // 离开扫码屏之后不再轮询
    const calls = h.next.mock.calls.length
    await vi.advanceTimersByTimeAsync(pollMs * 3)
    expect(h.next).toHaveBeenCalledTimes(calls)
  })

  it('done 停止轮询并核对登录态', async () => {
    const h = harness()
    const wizard = wizardOf(h)
    await reachQr(h, wizard)

    h.next.mockResolvedValueOnce({ kind: 'done' })
    await vi.advanceTimersByTimeAsync(pollMs)
    expect(h.onDone).toHaveBeenCalledTimes(1)
    expect(wizard.status.value).toBe('done')

    const calls = h.next.mock.calls.length
    await vi.advanceTimersByTimeAsync(pollMs * 3)
    expect(h.next).toHaveBeenCalledTimes(calls)
  })

  // 插件说成功但登录态没起来：凭证没落地，如实失败
  it('done 之后登录态没起来就如实报失败', async () => {
    const h = harness()
    h.onDone.mockResolvedValue(false)
    const wizard = wizardOf(h)
    await reachQr(h, wizard)

    h.next.mockResolvedValueOnce({ kind: 'done' })
    await vi.advanceTimersByTimeAsync(pollMs)
    expect(wizard.status.value).toBe('ready')
    expect(wizard.message.value).toContain('校验失败')
    expect(mocks.errorFileLog).toHaveBeenCalledWith('plugin', 'auth-done-not-logged-in', expect.anything())
  })

  // 二维码过期：留在扫码屏亮原因；重试重放得到这张码的那次操作，拿新码
  it('failed 停止轮询，重试重放上一次操作', async () => {
    const h = harness()
    const wizard = wizardOf(h)
    await reachQr(h, wizard)

    h.next.mockResolvedValueOnce({ kind: 'failed', message: '二维码已过期' })
    await vi.advanceTimersByTimeAsync(pollMs)
    expect(wizard.message.value).toBe('二维码已过期')
    const calls = h.next.mock.calls.length
    await vi.advanceTimersByTimeAsync(pollMs * 3)
    expect(h.next).toHaveBeenCalledTimes(calls)

    h.next.mockResolvedValueOnce(qrStep('q2'))
    wizard.retry()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.next).toHaveBeenLastCalledWith('s0', { choice: 'a' })
    expect(wizard.message.value).toBe('')
    const screen = wizard.screen.value
    expect(screen?.kind === 'qr' && screen.state).toBe('q2')
    // 重试是原地换码，不多压一层
    expect(wizard.depth.value).toBe(1)
    wizard.dispose()
  })

  it('网络类失败置灰但继续轮询，成功一次即恢复', async () => {
    const h = harness()
    const wizard = wizardOf(h)
    await reachQr(h, wizard)

    h.next.mockRejectedValueOnce(NETWORK_ERROR)
    await vi.advanceTimersByTimeAsync(pollMs)
    expect(wizard.stalled.value).toBe(true)
    expect(wizard.screen.value?.kind).toBe('qr')

    h.next.mockResolvedValueOnce(qrStep('q1'))
    await vi.advanceTimersByTimeAsync(pollMs)
    expect(wizard.stalled.value).toBe(false)
    wizard.dispose()
  })

  it('终止类失败停止轮询并说原因', async () => {
    const h = harness()
    const wizard = wizardOf(h)
    await reachQr(h, wizard)

    h.next.mockRejectedValue(TERMINAL_ERROR)
    await vi.advanceTimersByTimeAsync(pollMs)
    expect(wizard.stalled.value).toBe(false)
    expect(wizard.message.value).not.toBe('')
    const calls = h.next.mock.calls.length
    await vi.advanceTimersByTimeAsync(pollMs * 3)
    expect(h.next).toHaveBeenCalledTimes(calls)
  })

  // setInterval 每 2s 无条件发起，慢网时在途请求会堆积，旧响应乱序覆盖新状态
  it('前一轮没落地就不会发起下一轮', async () => {
    const h = harness()
    const wizard = wizardOf(h)
    await reachQr(h, wizard)

    let pending = 0
    h.next.mockImplementation(() => {
      pending += 1
      return new Promise(() => {})
    })
    await vi.advanceTimersByTimeAsync(pollMs * 5)
    expect(pending).toBe(1)
    wizard.dispose()
  })

  // 没有取消：离开只是不再看，不向插件发任何东西
  it('卸载后不再轮询，也不发任何作废请求', async () => {
    const h = harness()
    const wizard = wizardOf(h)
    await reachQr(h, wizard)
    const calls = h.next.mock.calls.length

    wizard.dispose()
    await vi.advanceTimersByTimeAsync(pollMs * 3)
    expect(h.next).toHaveBeenCalledTimes(calls)
  })

})

// 没有取消：从扫码屏返回，那张码转入后台跑到过期，期间手机确认照样登录
describe('返回之后旧码在后台继续', () => {
  it('后台码确认后照常登录，哪怕前台停在别的画面', async () => {
    const h = harness()
    const wizard = wizardOf(h)
    await reachQr(h, wizard)

    wizard.back()
    expect(wizard.screen.value?.title).toBe('选择登录渠道')

    h.next.mockResolvedValueOnce(qrStep('q1', true))
    await vi.advanceTimersByTimeAsync(pollMs)
    expect(h.next).toHaveBeenLastCalledWith('q1', { poll: true })
    // 前台画面不受后台轮询影响
    expect(wizard.screen.value?.title).toBe('选择登录渠道')

    h.next.mockResolvedValueOnce({ kind: 'done' })
    await vi.advanceTimersByTimeAsync(pollMs)
    expect(h.onDone).toHaveBeenCalledTimes(1)
    expect(wizard.status.value).toBe('done')
  })

  it('后台码过期就静默停下，不在前台画面上亮错误', async () => {
    const h = harness()
    const wizard = wizardOf(h)
    await reachQr(h, wizard)
    wizard.back()

    h.next.mockResolvedValueOnce({ kind: 'failed', message: '二维码已过期' })
    await vi.advanceTimersByTimeAsync(pollMs)
    expect(wizard.message.value).toBe('')
    const calls = h.next.mock.calls.length
    await vi.advanceTimersByTimeAsync(pollMs * 3)
    expect(h.next).toHaveBeenCalledTimes(calls)
  })

  // 等于发起了别的登录方式：旧码再确认会覆盖本次账号
  it('提交输入后不再看后台码', async () => {
    const h = harness()
    const wizard = wizardOf(h)
    await reachQr(h, wizard)
    wizard.back()
    // 后台码的轮询默认一直回"还是这张码"：只有被作废才会停，停没停就能看出来
    h.next.mockResolvedValue(qrStep('q1'))

    h.next.mockResolvedValueOnce(PASSWORD)
    wizard.choose('b')
    await vi.advanceTimersByTimeAsync(0)
    h.next.mockResolvedValueOnce({ ...PASSWORD, error: '密码错误' })
    wizard.submit({ account: 'u', password: 'p' })
    await vi.advanceTimersByTimeAsync(0)

    const pollsAfterSubmit = () => h.next.mock.calls.filter(([, s]) => 'poll' in s).length
    const before = pollsAfterSubmit()
    await vi.advanceTimersByTimeAsync(pollMs * 3)
    expect(pollsAfterSubmit()).toBe(before)
  })

  it('前台拿到新的二维码后不再看后台那张', async () => {
    const h = harness()
    const wizard = wizardOf(h)
    await reachQr(h, wizard)
    wizard.back()

    h.next.mockResolvedValueOnce(qrStep('q2'))
    wizard.choose('a')
    await vi.advanceTimersByTimeAsync(0)
    h.next.mockResolvedValue(qrStep('q2'))
    await vi.advanceTimersByTimeAsync(pollMs * 3)
    const polledStates = h.next.mock.calls.filter(([, s]) => 'poll' in s).map(([state]) => state)
    expect(polledStates.every(state => state === 'q2')).toBe(true)
    wizard.dispose()
  })
})

describe('步骤形状校验', () => {
  it('扫码步的文本与图片最多给一个，都不给是码还在取', () => {
    expect(toAuthStep({ kind: 'qr', state: '', title: 't', qrContent: 'x' })).toMatchObject({
      qr: { kind: 'content', value: 'x' },
      scanned: false,
    })
    expect(toAuthStep({ kind: 'qr', state: '', title: 't', qrImage: 'iVBOR', scanned: true, hint: '请在手机上确认' }))
      .toMatchObject({
        qr: { kind: 'image', base64: 'iVBOR' },
        scanned: true,
        hint: '请在手机上确认',
      })
    expect(toAuthStep({ kind: 'qr', state: '', title: 't' })).toMatchObject({ qr: null })
    expect(() => toAuthStep({ kind: 'qr', state: '', title: 't', qrContent: 'x', qrImage: 'y' })).toThrow(/最多/)
    // 真实登录码几 KB，超长的图片在进解码之前就拒掉，不让一张压得很小的巨图去吃内存
    expect(() => toAuthStep({ kind: 'qr', state: '', title: 't', qrImage: 'A'.repeat(512 * 1024 + 1) })).toThrow(/上限/)
  })

  it('选项与输入项的 id 不能重复，未知步骤类型拒收', () => {
    expect(() => toAuthStep({ ...METHODS, options: [{ id: 'a', label: '1' }, { id: 'a', label: '2' }] }))
      .toThrow(/重复/)
    expect(() => toAuthStep({ ...PASSWORD, fields: [{ id: 'x', label: '1' }, { id: 'x', label: '2' }] }))
      .toThrow(/重复/)
    expect(() => toAuthStep({ kind: 'webview', state: '' })).toThrow(/未知/)
  })

  // state 对宿主不透明：空串是插件的合法编码，只要求是字符串
  it('state 允许空串但必须是字符串', () => {
    expect(toAuthStep({ ...CHANNELS, state: '' })).toMatchObject({ state: '' })
    expect(() => toAuthStep({ ...CHANNELS, state: 1 })).toThrow(/state/)
  })

  it('failed 必须带原因，secret 缺省为 false', () => {
    expect(() => toAuthStep({ kind: 'failed' })).toThrow(/message/)
    const step = toAuthStep(PASSWORD)
    expect(step.kind === 'input' && step.fields.map(f => f.secret)).toEqual([false, true])
  })
})

describe('起步与违约', () => {
  it('第一步拿不到时切起步失败，重试整体重来', async () => {
    const h = harness()
    h.start.mockRejectedValueOnce(NETWORK_ERROR)
    const wizard = wizardOf(h)
    await wizard.start()
    expect(wizard.status.value).toBe('startFailed')

    wizard.retry()
    await vi.advanceTimersByTimeAsync(0)
    expect(h.start).toHaveBeenCalledTimes(2)
    expect(wizard.status.value).toBe('ready')
  })

  // 形状不对就是插件违约，不猜不兜底：终止并留 err 日志
  it('无法识别的步骤终止流程并留错误日志', async () => {
    const h = harness()
    h.start.mockResolvedValueOnce({ kind: 'choice', state: 's', title: '空选项', options: [] })
    const wizard = wizardOf(h)
    await wizard.start()

    expect(wizard.status.value).toBe('startFailed')
    expect(mocks.errorFileLog).toHaveBeenCalledWith(
      'plugin',
      'auth-invalid-step',
      expect.objectContaining({ field: 'authStep.options' }),
    )
  })

  it('错误分类：可重试的与插件自己抛的算网络类，其余算终止类', () => {
    expect(isTerminalAuthError({ kind: 'timeout' })).toBe(false)
    expect(isTerminalAuthError({ kind: 'internal', message: 'x' })).toBe(false)
    // 插件那边网络不通会以业务错误形式回来，跟协议失败长得一样，按网络类处理
    expect(isTerminalAuthError({ kind: 'pluginError', message: 'fetch failed' })).toBe(false)
    expect(isTerminalAuthError({ kind: 'disabled' })).toBe(true)
    expect(isTerminalAuthError({ kind: 'unknownMethod', method: 'x' })).toBe(true)
    // 不是结构化错误就当终止类，不明来源不猜
    expect(isTerminalAuthError(new Error('boom'))).toBe(true)
  })
})
