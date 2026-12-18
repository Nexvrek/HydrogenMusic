// 登录向导契约（契约级别 5）
//
// 登录流程完全由插件驱动：宿主调 authFlowStart() 拿第一步，之后每次用户操作（选一项、提交输入、扫码步的定时轮询）都调 authFlowNext(state, submission) 拿下一步。一共几步、先后顺序、每步显示什么全以插件返回为准，宿主不写死任何流程，只认识下面三种界面：选择列表、文本输入、扫码。
//
// state 对宿主不透明：插件自己编码进度，宿主原样回传。这样插件不用在沙箱里记状态，沙箱超时重建上下文也不会丢流程。
//
// done 步可以带 credentials（平台把登录结果放在响应体、没走 Set-Cookie 的情况），那一项由 Rust 在桥接层截下保管，到前端时已经不在了，这里的类型里也没有它。

export interface AuthChoiceOption {
  id: string
  label: string
}

export interface AuthInputField {
  id: string
  label: string
  /** 密码类输入，界面遮挡显示 */
  secret: boolean
}

/** 二维码要么是一段文本（宿主本地出图），要么是插件拿到的图片（base64） */
export type AuthQrSource =
  | { kind: 'content'; value: string }
  | { kind: 'image'; base64: string }

export type AuthStep =
  | {
      kind: 'choice'
      state: string
      title: string
      /** 顶部提示行的文案，不给用宿主默认的"登录后即可使用该插件" */
      hint: string | null
      options: AuthChoiceOption[]
    }
  | {
      kind: 'input'
      state: string
      title: string
      /** 顶部提示行的文案，不给用宿主默认的"请输入插件提供的授权账号和密码" */
      hint: string | null
      /** 插件对上一次提交的回应，比如"验证码不对" */
      error: string | null
      submitLabel: string | null
      fields: AuthInputField[]
    }
  | {
      kind: 'qr'
      state: string
      title: string
      /** 插件给的提示语：已扫描时写在中间黑条上（比如"请在手机 QQ 上确认"），还没扫时写在码下方。不给就用宿主原来的通用措辞（"请在扫码设备上确认登录" / "扫描二维码登录 X"） */
      hint: string | null
      /** null = 码还在取：插件可以先回一个没有码的扫码步，宿主立刻换到扫码屏、框里转加载动画，并马上轮询一次让插件去取码（不等 2 秒） */
      qr: AuthQrSource | null
      /** 已扫描、等手机上确认。扫码登录的通用阶段，不属于哪个平台：为 true 时面板把框收小、左上角 CONFIRM、中间亮黑条 */
      scanned: boolean
    }
  | { kind: 'done' }
  | { kind: 'failed'; message: string }

/** 交给 authFlowNext 的第二个参数 */
export type AuthSubmission =
  | { choice: string }
  | { values: Record<string, string> }
  | { poll: true }

/** 需要用户看着的三种步骤（done / failed 是终点，不停留） */
export type AuthScreenStep = Extract<AuthStep, { kind: 'choice' | 'input' | 'qr' }>
