// 通用登录向导状态机（契约级别 5）
//
// 流程完全由插件驱动：每一步显示什么、下一步去哪、一共几步都以插件返回为准，宿主只认识三种画面（选择列表 / 文本输入 / 扫码），不写死任何流程。
// 这里负责的只是"怎么把插件给的步骤一屏一屏放出来"：
//
// 前进压栈、返回出栈。返回是宿主的通用能力：重新显示上一屏和它的 state，插件什么都不用做。
//    插件对一次提交回的是"同一屏"（同种类同标题，比如验证码不对要求重输）就原地替换，不然按返回会回到一屏一模一样的表单
// 扫码步由宿主驱动轮询：串行 setTimeout 自调度，不用 setInterval（慢网时在途请求会堆积、旧响应乱序覆盖新状态）。网络类失败灰化继续轮询，任何一次成功即恢复；终止类失败停下并说原因
// 没有"取消"。协议里没有的操作不发明（二维码只会自己过期），宿主不向插件发任何"作废"请求。
//    别给登录流程发明取消机制。所以从扫码屏返回时那张码转入后台继续轮询跑到过期，期间手机上确认了照样登录成功。
//    后台码只在这几种时候不再看：前台拿到了新的二维码、提交了输入步（等于发起了别的登录方式，旧码再确认会覆盖本次账号）、整体重来、面板卸载
// 插件返回 failed（比如二维码过期、密码不对）：留在当前画面把原因亮出来，「重试」重放得到这一屏的那次操作，用户不用退回去再点一遍
// 每一步整步校验，形状不对按插件违约终止并留 err 日志，不猜不兜底
//
// 插件的网络失败以 pluginError 形式回来，与"协议层面的失败"长得一样。处理口径是：轮询期间 pluginError 当网络类（继续等），协议级的终止由插件显式返回 failed 表达。

import { computed, ref, shallowRef } from 'vue'

import {
  describePluginError,
  describePluginErrorForLog,
  isPluginCallError,
  isRetryable,
  type PluginCallError,
} from '@/services/pluginHost'
import { PluginResponseError, toAuthStep } from '@/services/pluginValidation'
import type { AuthScreenStep, AuthStep, AuthSubmission } from '@/types/authFlow'
import { debugFileLog, errorFileLog } from '@/utils/debug'

export interface AuthWizardTimings {
  /** 扫码步的轮询间隔 */
  pollMs: number
}

export const DEFAULT_AUTH_TIMINGS: AuthWizardTimings = {
  pollMs: 2000,
}

/** 返回栈最多压几屏。真实流程三四屏，再深就是插件在拿标题变化让宿主不停压栈 */
const MAX_AUTH_HISTORY = 8
/** 码还没取到时连着马上再问的次数，用完之后按正常轮询间隔走 */
const MAX_IMMEDIATE_POLLS = 3

export interface AuthWizardDeps {
  /** 调插件 authFlowStart，返回原始步骤 */
  start(): Promise<unknown>
  /** 调插件 authFlowNext */
  next(state: string, submission: AuthSubmission): Promise<unknown>
  /** 插件说登录完成了：让 provider 查一次登录态，返回是否真的登上了 */
  onDone(): Promise<boolean>
  /** 日志作用域，一般是插件 id */
  scope: string
  timings?: Partial<AuthWizardTimings>
}

/**
 * loading：在等 authFlowStart
 * ready：有画面、可操作
 * busy：用户操作已提交，在等插件回下一步
 * startFailed：第一步都没拿到，只能整体重来
 * verifying：插件说完成了，在核对登录态
 * done：登录成功（面板据此播成功动画）
 */
export type AuthWizardStatus = 'idle' | 'loading' | 'ready' | 'busy' | 'startFailed' | 'verifying' | 'done'

/** 这次失败该不该终止扫码轮询。判据是插件没了、方法不认识这类再试也一样 */
export function isTerminalAuthError(error: unknown): boolean {
  if (!isPluginCallError(error)) return true
  const call = error as PluginCallError
  if (isRetryable(call)) return false
  return call.kind !== 'pluginError'
}

/** 得到当前画面的那次操作，「重试」重放它 */
interface Arrival {
  from: { state: string } | null
  submission: AuthSubmission | null
}

export function createAuthWizard(deps: AuthWizardDeps) {
  const timings: AuthWizardTimings = { ...DEFAULT_AUTH_TIMINGS, ...deps.timings }

  const status = ref<AuthWizardStatus>('idle')
  const screen = shallowRef<AuthScreenStep | null>(null)
  const history = shallowRef<AuthScreenStep[]>([])
  /** 当前画面上要亮出来的一句话：插件的 failed 原因，或调用失败 */
  const message = ref('')
  /** 扫码轮询失联：二维码灰化，得到任何成功响应即恢复 */
  const stalled = ref(false)

  /** 当前画面前面还有几屏。画面标识用它，不用 canGoBack（后者随 busy 翻转） */
  const depth = computed(() => history.value.length)
  const canGoBack = computed(() => depth.value > 0 && status.value === 'ready')

  // 代次：返回、重来、卸载都递增，在途响应落地前比对，旧的整体丢弃
  let gen = 0
  let pollTimer: ReturnType<typeof setTimeout> | null = null
  let arrival: Arrival = { from: null, submission: null }
  // 返回时留在后台的那张码，自己一条轮询链、自己的代次
  let backgroundGen = 0
  let backgroundTimer: ReturnType<typeof setTimeout> | null = null
  // 码还没取到时已经连着马上问了几次。插件可以一直回"还在取"，不设数的话就是零间隔地一直调它
  let immediatePolls = 0

  function stopPolling() {
    if (pollTimer) {
      clearTimeout(pollTimer)
      pollTimer = null
    }
  }

  function stopBackground() {
    backgroundGen++
    if (backgroundTimer) {
      clearTimeout(backgroundTimer)
      backgroundTimer = null
    }
  }

  async function start() {
    const g = ++gen
    stopPolling()
    stopBackground()
    history.value = []
    screen.value = null
    message.value = ''
    stalled.value = false
    status.value = 'loading'
    arrival = { from: null, submission: null }
    try {
      const raw = await deps.start()
      if (g !== gen) return
      await land(raw, g, 'forward')
    } catch (error) {
      if (g !== gen) return
      status.value = 'startFailed'
      message.value = describe(error)
      void errorFileLog('plugin', 'auth-start-failed', { plugin: deps.scope, error: forLog(error) })
    }
  }

  function choose(optionId: string) {
    void act({ choice: optionId })
  }

  function submit(values: Record<string, string>) {
    void act({ values })
  }

  /** 用户在当前画面上的一次操作 */
  async function act(submission: AuthSubmission) {
    const current = screen.value
    if (!current || status.value !== 'ready') return
    const g = ++gen
    stopPolling()
    // 提交输入等于发起了别的登录方式：后台那张旧码再确认会覆盖本次账号，不再看它
    if ('values' in submission) stopBackground()
    status.value = 'busy'
    message.value = ''
    stalled.value = false
    try {
      const raw = await deps.next(current.state, submission)
      if (g !== gen) return
      arrival = { from: { state: current.state }, submission }
      await land(raw, g, 'forward')
    } catch (error) {
      if (g !== gen) return
      // 用户操作失败：留在原画面说原因，用户自己决定重来还是返回
      status.value = 'ready'
      message.value = describe(error)
      void errorFileLog('plugin', 'auth-step-failed', { plugin: deps.scope, error: forLog(error) })
      if (current.kind === 'qr') schedulePoll(g)
    }
  }

  /** 重放得到当前画面的那次操作（插件回了 failed 之后用）。第一屏的重试就是整体重来 */
  function retry() {
    if (status.value !== 'ready' && status.value !== 'startFailed') return
    const { from, submission } = arrival
    if (!from || !submission) {
      void start()
      return
    }
    const g = ++gen
    stopPolling()
    status.value = 'busy'
    message.value = ''
    stalled.value = false
    void deps.next(from.state, submission).then(
      raw => (g === gen ? land(raw, g, 'replace') : undefined),
      error => {
        if (g !== gen) return
        status.value = 'ready'
        message.value = describe(error)
        void errorFileLog('plugin', 'auth-retry-failed', { plugin: deps.scope, error: forLog(error) })
      },
    )
  }

  function back() {
    if (!canGoBack.value) return
    gen++
    stopPolling()
    const leaving = screen.value
    // 从扫码屏返回：码不作废，转入后台轮询跑到过期（协议没有取消操作）
    if (leaving?.kind === 'qr') pollInBackground(leaving.state)
    const stack = history.value.slice()
    const previous = stack.pop() as AuthScreenStep
    history.value = stack
    screen.value = previous
    message.value = ''
    stalled.value = false
    // 回到的那屏是怎么来的已经不知道了，重试只能整体重来
    arrival = { from: null, submission: null }
    status.value = 'ready'
    if (previous.kind === 'qr') schedulePoll(gen)
  }

  /** 插件违约：整个流程没法往下走了，按起步失败处理，给「重来」 */
  function abandon(error: unknown) {
    stopPolling()
    status.value = 'startFailed'
    message.value = '登录流程返回了无法识别的内容'
    void errorFileLog('plugin', 'auth-invalid-step', {
      plugin: deps.scope,
      field: error instanceof PluginResponseError ? error.field : 'authStep',
      error: String(error instanceof Error ? error.message : error),
    })
  }

  /** 插件回来一步：校验、换画面、决定接下来做什么 */
  async function land(raw: unknown, g: number, mode: 'forward' | 'replace' | 'poll') {
    let step: AuthStep
    try {
      step = toAuthStep(raw)
    } catch (error) {
      abandon(error)
      return
    }

    switch (step.kind) {
      case 'done': {
        stopPolling()
        status.value = 'verifying'
        const loggedIn = await deps.onDone()
        if (g !== gen) return
        if (loggedIn) {
          status.value = 'done'
          return
        }
        // 插件说成功但登录态没起来：凭证没落地，如实失败，不含糊过去
        status.value = screen.value ? 'ready' : 'startFailed'
        message.value = '登录状态校验失败，请重试'
        void errorFileLog('plugin', 'auth-done-not-logged-in', { plugin: deps.scope })
        return
      }
      case 'failed':
        stopPolling()
        status.value = screen.value ? 'ready' : 'startFailed'
        message.value = step.message
        void debugFileLog('plugin', 'auth-step-reported-failure', { plugin: deps.scope })
        return
      default:
        // 前台拿到了新的二维码：后台那张旧码不再看
        if (step.kind === 'qr') stopBackground()
        try {
          show(step, mode)
        } catch (error) {
          abandon(error)
          return
        }
        status.value = 'ready'
        if (step.kind === 'qr') schedulePoll(g)
    }
  }

  /**
   * 后台码的轮询。它只关心两种结局：确认成功（照常登录）或者这张码走到头（过期、失败、插件把流程推向了别处）。后者静默停下只留调试日志，用户已经离开那一屏，不该在别的画面上亮一句关于旧码的错误
   */
  function pollInBackground(state: string) {
    stopBackground()
    const bg = backgroundGen
    const tick = async () => {
      if (bg !== backgroundGen) return
      try {
        const step = toAuthStep(await deps.next(state, { poll: true }))
        if (bg !== backgroundGen) return
        if (step.kind === 'qr') {
          state = step.state
          backgroundTimer = setTimeout(() => { void tick() }, timings.pollMs)
          return
        }
        stopBackground()
        if (step.kind !== 'done') {
          void debugFileLog('plugin', 'auth-background-qr-ended', { plugin: deps.scope, kind: step.kind })
          return
        }
        // 后台码确认了：用户已经在别的画面，这次登录照样生效
        gen++
        stopPolling()
        status.value = 'verifying'
        if (await deps.onDone()) {
          status.value = 'done'
          return
        }
        status.value = screen.value ? 'ready' : 'startFailed'
        message.value = '登录状态校验失败，请重试'
        void errorFileLog('plugin', 'auth-done-not-logged-in', { plugin: deps.scope })
      } catch (error) {
        if (bg !== backgroundGen) return
        if (!(error instanceof PluginResponseError) && !isTerminalAuthError(error)) {
          backgroundTimer = setTimeout(() => { void tick() }, timings.pollMs)
          return
        }
        stopBackground()
        void debugFileLog('plugin', 'auth-background-qr-stopped', { plugin: deps.scope, error: forLog(error) })
      }
    }
    backgroundTimer = setTimeout(() => { void tick() }, timings.pollMs)
  }

  function show(step: AuthScreenStep, mode: 'forward' | 'replace' | 'poll') {
    const current = screen.value
    const sameScreen = current !== null && current.kind === step.kind && current.title === step.title
    // 轮询也可能把流程推到下一屏（扫码确认后要输安全码），那同样是前进
    if (mode !== 'replace' && current && !sameScreen) {
      if (history.value.length >= MAX_AUTH_HISTORY) {
        throw new PluginResponseError('authStep', `登录流程超过 ${MAX_AUTH_HISTORY} 屏`)
      }
      history.value = [...history.value, current]
    }
    if (mode !== 'poll') message.value = ''
    screen.value = step
  }

  /** 码还在取（插件先回了没有码的扫码步）就马上问一次，不等轮询间隔。连着马上问有次数上限，码到了才重新计数 */
  function schedulePoll(g: number) {
    stopPolling()
    const current = screen.value
    const pending = current?.kind === 'qr' && current.qr === null
    const immediate = pending && immediatePolls < MAX_IMMEDIATE_POLLS
    immediatePolls = pending ? immediatePolls + (immediate ? 1 : 0) : 0
    pollTimer = setTimeout(() => {
      void poll(g)
    }, immediate ? 0 : timings.pollMs)
  }

  async function poll(g: number) {
    const current = screen.value
    if (g !== gen || !current || current.kind !== 'qr' || status.value !== 'ready') return
    try {
      const raw = await deps.next(current.state, { poll: true })
      if (g !== gen) return
      stalled.value = false
      await land(raw, g, 'poll')
      // 轮询把流程推到了新的一屏（不是原地刷新扫码屏）：得到它的操作就是这次轮询
      const now = screen.value
      if (now && (now.kind !== current.kind || now.title !== current.title)) {
        arrival = { from: { state: current.state }, submission: { poll: true } }
      }
    } catch (error) {
      if (g !== gen) return
      if (isTerminalAuthError(error)) {
        message.value = describe(error)
        void errorFileLog('plugin', 'auth-poll-terminal', { plugin: deps.scope, error: forLog(error) })
        return
      }
      void debugFileLog('plugin', 'auth-poll-network', { plugin: deps.scope, error: forLog(error) })
      stalled.value = true
      schedulePoll(g)
    }
  }

  /** 面板卸载时调：只是不再看，不向插件发任何东西（没有取消这个操作） */
  function dispose() {
    gen++
    stopPolling()
    stopBackground()
  }

  return {
    status,
    screen,
    message,
    stalled,
    depth,
    canGoBack,
    start,
    choose,
    submit,
    retry,
    back,
    dispose,
  }
}

function describe(error: unknown): string {
  return isPluginCallError(error) ? describePluginError(error) : '登录失败'
}

// 只记 kind 的话，插件到底报了什么全丢了，那正是排查登录失败最需要的一句
const forLog = describePluginErrorForLog
