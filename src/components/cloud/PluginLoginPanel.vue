<script setup lang="ts">
// 插件通用登录面板：登录向导的展示壳 + 登录成功动画编排
//
// 流程完全由插件驱动（services/pluginAuthFlow）：这里只按当前这一步的类型换整屏：选择 / 输入 / 扫码，一次只显示一屏。一共几步、下一步去哪都是插件的事，这里一个平台字段、一种登录方式都不认识。
//
// 向导只管流程，外观保持入口按钮、账密面板、扫码框这套设计：选择页用入口按钮，输入页用账密面板，扫码页用扫码框，文案、动画、样式不随流程变化。
//
// animating 状态经 emit 上报：登录成功动画期间协调层不能切走本面板，协调层以 v-if="!provider.loggedIn || loginAnimating" 决定本组件挂载。

import { computed, onMounted, onBeforeUnmount, reactive, ref, watch } from 'vue'
import QRCode from 'qrcode'

import { createAuthWizard } from '@/services/pluginAuthFlow'
import { callPlugin, type PluginSummary } from '@/services/pluginHost'
import { MAX_QR_CONTENT_CHARS } from '@/services/pluginValidation'
import type { AuthQrSource } from '@/types/authFlow'
import type { CloudProvider } from '@/types/cloudProvider'
import { debugFileLog, errorFileLog } from '@/utils/debug'
import { decodeQrImage } from '@/utils/qrDecode'
import DataCheckAnimation from '@/components/shared/DataCheckAnimation.vue'

const props = defineProps<{
  summary: PluginSummary
  provider: CloudProvider
}>()

const emit = defineEmits<{
  (e: 'animating', value: boolean): void
}>()

const wizard = createAuthWizard({
  start: () => callPlugin(props.summary.id, 'authFlowStart'),
  next: (state, submission) => callPlugin(props.summary.id, 'authFlowNext', [state, submission]),
  // 插件说完成了，带 afterAuth：这次认证会作废之前那次登出留下的拦截标记
  onDone: async () => {
    await props.provider.checkLoginStatus(true)
    return props.provider.loggedIn
  },
  scope: props.summary.id,
})
const { status, screen, message, stalled, depth, canGoBack } = wizard

// 进入面板时先尝试恢复登录态（宿主保管的凭证仍有效就直接登上，不用走向导）；显式登出后的拦截由 provider 内 explicitlyLoggedOut 标记负责
onMounted(async () => {
  if (!props.provider.loggedIn) await props.provider.checkLoginStatus()
  if (!props.provider.loggedIn) void wizard.start()
})

// ── 登录动画状态 ──
// emit('animating', true) 期间协调层阻止 login-view 消失，等动画播完再切到 main-view
const jumpPage = ref(false)
let animationTimer: ReturnType<typeof setTimeout> | null = null
let errorTimer: ReturnType<typeof setTimeout> | null = null

// 登录成功动画编排（扫码 / 输入共用）：jumpPage 在 T+0s 加 class，CSS transition-delay 2.2s 自动延迟缩放淡出
function startLoginAnimation() {
  emit('animating', true)
  jumpPage.value = true
  // T+3s 动画结束，协调层收到 animating=false 后切换到 main-view（本组件随之卸载）
  animationTimer = setTimeout(() => {
    emit('animating', false)
    jumpPage.value = false
    inputChecking.value = false
  }, 3000)
}

function stopLoginAnimation() {
  if (animationTimer) clearTimeout(animationTimer)
  animationTimer = null
  jumpPage.value = false
  emit('animating', false)
}

// 插件交回 done、宿主开始校验登录态的那一刻就起播，扫码确认也走这个时点：校验途中 loggedIn 就会翻转，协调层据此卸载本面板，等到 done 再 emit 已经晚了；校验没通过（凭证没落地）就撤掉动画回到原画面
watch(status, (value, previous) => {
  if (value === 'verifying') startLoginAnimation()
  else if (previous === 'verifying' && value !== 'done') stopLoginAnimation()
})

const checking = computed(() => status.value === 'verifying' || status.value === 'done')

// 提示语按画面切换：选择页与扫码页答"为什么要登录"，输入页答"现在该输什么"；插件可以用 hint 换掉这一行。措辞一律不提歌单、会员这类东西，插件背后可能是自建平台，本体对插件背后长什么样不做任何假设
const loginHint = computed(() => {
  const s = screen.value
  if (s?.kind === 'input') return s.hint ?? '请输入插件提供的授权账号和密码'
  if (s?.kind === 'choice' && s.hint) return s.hint
  return '登录后即可使用该插件'
})

// 换屏动画的 key：同一屏原地更新（扫码状态变了、输入被打回）不重播进场动画
const screenKey = computed(() => {
  const s = screen.value
  return s ? `${s.kind}:${s.title}:${depth.value}` : status.value
})

// 选择页一行最多摆这么多个按钮，再多就改竖排（一步里给多少选项是插件的事）
const MAX_ROW_OPTIONS = 3

// ── 输入页（账密面板）──
// 草稿按 field:<id> 存：字段 id 是插件给的，可以合法地叫 __proto__，直接当普通对象的键时赋值会走到原型 setter 上被吞，表单永远填不满
const values = reactive<Record<string, string>>({})
const inputCheckRef = ref<InstanceType<typeof DataCheckAnimation> | null>(null)
// 提交即显示数据校验动画（输入框同时缩小淡出）；失败时播错误动画 1.5s 后撤掉
const inputChecking = ref(false)

// 换到新的输入屏时清空；同一屏被打回（密码不对）时保留非密码项，免得用户重输账号
watch(screen, (next, previous) => {
  if (next?.kind !== 'input') return
  const sameScreen = previous?.kind === 'input' && previous.title === next.title
  const before = { ...values }
  for (const key of Object.keys(values)) delete values[key]
  for (const field of next.fields) {
    values[`field:${field.id}`] = sameScreen && !field.secret ? (before[`field:${field.id}`] ?? '') : ''
  }
})

const inputStep = computed(() => (screen.value?.kind === 'input' ? screen.value : null))
const inputError = computed(() => message.value || inputStep.value?.error || '')
const canSubmit = computed(() =>
  status.value === 'ready'
  && inputStep.value !== null
  && inputStep.value.fields.every(field => (values[`field:${field.id}`] ?? '').length > 0),
)

function submitInput() {
  const step = inputStep.value
  if (!step || !canSubmit.value) return
  // 可见输入（账号这类）去掉首尾空白，密码原样。用 fromEntries 建，键名是插件给的，理由同草稿
  const payload: Record<string, string> = Object.fromEntries(step.fields.map(field => {
    const raw = values[`field:${field.id}`] ?? ''
    return [field.id, field.secret ? raw : raw.trim()]
  }))
  inputChecking.value = true
  wizard.submit(payload)
}

// 提交之后插件没放行（回到了可操作状态）：播错误动画，1.5s 后撤掉校验动画露出表单
watch(status, (value, previous) => {
  if (!inputChecking.value || previous !== 'busy' && previous !== 'verifying') return
  if (value !== 'ready' && value !== 'startFailed') return
  inputCheckRef.value?.errorAnimation()
  if (errorTimer) clearTimeout(errorTimer)
  errorTimer = setTimeout(() => {
    inputChecking.value = false
  }, 1500)
})

// ── 扫码页 ──
const qrDataUrl = ref('')
const qrImageLoaded = ref(false)

const qrStep = computed(() => (screen.value?.kind === 'qr' ? screen.value : null))
// 码还在取：插件先回了没有码的扫码步，框先出来、中间转加载
const qrPending = computed(() => qrStep.value !== null && qrStep.value.qr === null)
const qrScanned = computed(() => qrStep.value?.scanned === true)

// 二维码来源变了才重新出图
const qrSourceKey = computed(() => {
  const qr = qrStep.value?.qr
  if (!qr) return ''
  return qr.kind === 'content' ? `c:${qr.value}` : `i:${qr.base64}`
})

// 插件给的是图片时先解回文本，再和文本二维码走同一条本地出图路径，两种来源样式一致；解不出来不退回原图：自动换一张码重解，重试用尽才亮失败、点二维码再来
const QR_DECODE_AUTO_RETRIES = 2
let qrDecodeRetries = 0

async function qrTextOf(source: AuthQrSource): Promise<string | null> {
  if (source.kind === 'content') return source.value
  try {
    return await decodeQrImage(source.base64)
  } catch (e) {
    void debugFileLog('plugin', 'qr-image-decode-error', { plugin: props.summary.id, error: String(e) })
    return null
  }
}

function onQrUndecodable() {
  if (qrDecodeRetries < QR_DECODE_AUTO_RETRIES) {
    qrDecodeRetries++
    void debugFileLog('plugin', 'qr-image-decode-retry', { plugin: props.summary.id, attempt: qrDecodeRetries })
    // 重放得到这张码的那次操作，插件会给一张新码
    wizard.retry()
    return
  }
  qrDecodeRetries = 0
  message.value = '二维码解析失败'
  void errorFileLog('plugin', 'qr-image-undecodable', { plugin: props.summary.id })
}

// 本地生成透明背景二维码。await 后比对生成目标仍是当前来源：连续换码时旧任务的迟到成功/失败都整体丢弃，不覆盖新二维码
watch(qrSourceKey, async (key) => {
  const qr = qrStep.value?.qr
  qrImageLoaded.value = false
  qrDataUrl.value = ''
  if (!key || !qr) return
  try {
    const text = await qrTextOf(qr)
    if (qrSourceKey.value !== key) return
    if (text === null) {
      onQrUndecodable()
      return
    }
    qrDecodeRetries = 0
    // 两种来源在这里汇合，长度在进二维码库之前判：库会先做完一大堆分段计算才报内容过大，那段计算卡的是主线程
    if (text.length > MAX_QR_CONTENT_CHARS) throw new Error(`二维码内容超过 ${MAX_QR_CONTENT_CHARS} 字符`)
    const dataUrl = await QRCode.toDataURL(text, {
      errorCorrectionLevel: 'Q',
      width: 192,
      margin: 0,
      color: { dark: '#000000', light: '#00000000' },
    })
    if (qrSourceKey.value !== key) return
    qrDataUrl.value = dataUrl
    qrImageLoaded.value = true
  } catch (e) {
    if (qrSourceKey.value !== key) return
    message.value = '二维码生成失败'
    void errorFileLog('plugin', 'qr-image-generate-failed', {
      plugin: props.summary.id,
      error: String(e),
    })
  }
})

const qrLabel = computed(() => {
  if (checking.value) return 'LOGING...'
  if (qrScanned.value) return 'CONFIRM'
  if (message.value) return qrImageLoaded.value ? 'EXPIRED' : 'FAILED'
  if (qrPending.value) return 'LOADING'
  return 'QRCODE'
})

// confirmed 跟 scanned 用同一句：这条横条在登录成功时是带延迟淡出的，落进出错那个分支会在淡出前闪一下意思完全相反的文案
const qrBarText = computed(() => {
  if (qrScanned.value || checking.value) return qrStep.value?.hint ?? '请在扫码设备上确认登录'
  return qrImageLoaded.value ? `${message.value}，点击刷新` : `${message.value}，点击重试`
})

// 点二维码刷新：重放得到这张码的那次操作拿一张新码；网络失联期间不可点（拿新码同样会失败），码还在取时也不可点（正在取）
function refreshQr() {
  if (stalled.value || qrPending.value || checking.value) return
  wizard.retry()
}

onBeforeUnmount(() => {
  // 离开只是不再看，不向插件发任何东西（登录流程没有取消这个操作）
  wizard.dispose()
  if (animationTimer) clearTimeout(animationTimer)
  if (errorTimer) clearTimeout(errorTimer)
})
</script>

<template>
  <!-- 未登录视图（jumpPage=登录成功整体缩放淡出） -->
  <div class="login-view" :class="{ 'jump-page': jumpPage }">
    <p class="platform-name">{{ summary.displayName }}</p>
    <p class="login-hint">{{ loginHint }}</p>

    <Transition name="login-panel" mode="out-in">
      <!-- 等第一步：插件给得很快，这里不放任何东西，免得闪一下 -->
      <div v-if="status === 'loading'" key="loading"></div>

      <!-- 第一步都没拿到：只能整体重来 -->
      <div v-else-if="status === 'startFailed'" key="start-failed">
        <p class="login-error">{{ message || '登录流程启动失败' }}</p>
        <div class="account-operation">
          <div class="login-button" @click="wizard.start()">重试</div>
        </div>
      </div>

      <!-- 选择页（入口按钮） -->
      <div
        class="login-actions"
        :class="{ busy: status !== 'ready', stacked: screen.options.length > MAX_ROW_OPTIONS }"
        v-else-if="screen?.kind === 'choice'"
        :key="screenKey"
      >
        <button
          v-for="option in screen.options"
          :key="option.id"
          class="login-btn"
          @click="wizard.choose(option.id)"
        >{{ option.label }}</button>
      </div>

      <!-- 扫码页（扫码面板） -->
      <div class="qr-panel" v-else-if="screen?.kind === 'qr'" :key="screenKey">
        <div
          class="qr-frame"
          :class="{
            'qr-confirmed': qrScanned && !checking,
            'qr-success': checking,
            'network-stalled': stalled,
          }"
          @click="refreshQr"
        >
          <!-- 四角 L 型边框 -->
          <div class="border border1"></div>
          <div class="border border2"></div>
          <div class="border border3"></div>
          <div class="border border4"></div>
          <!-- 四角对角线 -->
          <div class="line line1"></div>
          <div class="line line2"></div>
          <div class="line line3"></div>
          <div class="line line4"></div>
          <!-- 状态文字（左上角） -->
          <div class="qr-text">{{ qrLabel }}</div>

          <!-- 取码加载中：常驻加载态（网络类失败在后台自动重试） -->
          <div class="qr-loading" v-if="qrPending && !message">
            <span class="loading-dot"></span>
            <span>正在获取二维码</span>
          </div>

          <!-- QR 码 -->
          <div class="qr-inner"
            :class="{
              invalid: !!message && qrImageLoaded,
              'fade-out': checking,
            }"
          >
            <img
              v-if="qrDataUrl"
              v-show="qrImageLoaded"
              :src="qrDataUrl"
              alt="QR Code"
            />
            <!-- 加载动画：九宫格外圈八格顺时针轮转 -->
            <div class="qr-loading" v-if="!qrImageLoaded">
              <div class="spinner-block" v-for="i in 8" :key="i" :style="{ '--i': i }"></div>
            </div>
          </div>

          <!-- 状态横条覆盖（已扫码 / 出错） -->
          <div
            class="qr-status-bar"
            :class="{
              active: qrScanned || !!message,
              expired: !!message && !qrScanned && !checking,
              'fade-out': checking,
            }"
          >
            {{ qrBarText }}
          </div>

          <!-- 登录成功：数据校验动画覆盖层 -->
          <DataCheckAnimation
            class="qr-check-animation"
            v-if="checking"
          />
        </div>

        <!-- 不写"用 XX APP 扫"：插件背后未必有手机客户端，自建平台可能是网页扫码或别的形式。平台名留在句尾当宾语，既没有形态假设，也仍然说清了这码是给谁扫的 -->
        <p class="qr-hint" v-if="qrImageLoaded && !qrScanned && !message && !checking">{{ screen.hint ?? `扫描二维码登录 ${summary.displayName}` }}</p>
        <div class="account-operation qr-back" :class="{ 'hide-keep-space': checking || !canGoBack }">
          <div class="login-button secondary" @click.stop="wizard.back()">返回</div>
        </div>
      </div>

      <!-- 输入页（账密面板） -->
      <div class="account-panel" v-else-if="screen?.kind === 'input'" :key="screenKey">
        <div class="account-form" :class="{ 'login-animation': inputChecking }">
          <div
            v-for="field in screen.fields"
            :key="field.id"
            :class="field.secret ? 'password-row' : 'account-row'"
          >
            <label class="account-label">{{ field.label }}：</label>
            <input
              v-if="field.secret"
              v-model="values[`field:${field.id}`]"
              type="password"
              class="password-input"
              spellcheck="false"
              @keydown.enter="submitInput"
            />
            <div class="input-box" v-else>
              <input
                v-model="values[`field:${field.id}`]"
                class="account-input"
                spellcheck="false"
                @keydown.enter="submitInput"
              />
            </div>
          </div>
        </div>
        <!-- 数据校验动画 -->
        <div class="account-check-wrap">
          <DataCheckAnimation
            class="account-check-animation"
            ref="inputCheckRef"
            v-if="inputChecking"
          />
        </div>
        <p class="login-error" v-if="inputError && !inputChecking">{{ inputError }}</p>
        <div class="account-operation">
          <div
            class="login-button"
            :class="{ disabled: !canSubmit }"
            @click="submitInput"
          >
            {{ status === 'busy' ? '登录中...' : (screen.submitLabel ?? '登录') }}
          </div>
        </div>
        <div class="account-operation" v-if="canGoBack">
          <div class="login-button secondary" @click="wizard.back()">返回</div>
        </div>
      </div>
    </Transition>
  </div>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

// ── 登录视图容器 ──
// （协调层"未接入平台占位"分支有一份同款基础样式，scoped 互不可达，各持一份）

.login-view {
  text-align: center;

  .platform-name {
    font: 24px $font-cn-heavy;
    margin-bottom: 8px;
  }

  .login-hint {
    font: 14px $font-cn-bold;
    opacity: 0.4;
    margin-bottom: 32px;
  }
}

// 登录成功整体缩放淡出：T+0s 加 class，CSS delay 2.2s 后开始 0.6s 缩放淡出
.jump-page {
  opacity: 0;
  transform: scale(0.4);
  transition: 0.6s 2.2s cubic-bezier(.47, 0, .98, .58);
}

.login-actions {
  display: flex;
  gap: 16px;
  justify-content: center;
  // 选项数由插件定：三个以内横排、窗口窄放不下时换行；超过三个直接竖排
  flex-wrap: wrap;

  &.stacked {
    flex-direction: column;
    align-items: center;
    gap: 10px;
  }

  // 等插件回下一步期间不收重复点击，外观不变
  &.busy {
    pointer-events: none;
  }
}

.login-btn {
  font: 14px $font-cn-bold;
  width: 140px;
  padding: 10px 0;
  text-align: center;
  background: transparent;
  border: 1px solid rgba(0, 0, 0, 0.3);
  color: black;
  transition: all 0.3s cubic-bezier(0.3, 0, 0.12, 1);

  &:hover {
    background: black;
    border-color: black;
    color: white;
  }
}

// ── 面板过渡 ──

.login-panel-enter-active { transition: all 0.3s cubic-bezier(0.3, 0, 0.12, 1); }
.login-panel-leave-active { transition: all 0.2s ease; }
.login-panel-enter-from { opacity: 0; transform: scale(0.92); }
.login-panel-leave-to { opacity: 0; transform: scale(0.96); }

// ── 扫码面板 ──

.qr-panel {
  display: flex;
  flex-direction: column;
  align-items: center;
}

.qr-frame {
  position: relative;
  width: 27.6vh;
  height: 27.6vh;
  margin-bottom: 16px;
  cursor: pointer;
  transition: 0.3s;

  // 轮询网络失联：二维码半透明灰化、刷新不可点，收到响应自动恢复
  &.network-stalled {
    cursor: default;

    .qr-inner {
      opacity: 0.35;
      filter: grayscale(1);
    }
  }

  // QR 码内层
  .qr-inner {
    width: 88%;
    height: 88%;
    position: absolute;
    top: 50%;
    left: 50%;
    transform: translate(-50%, -50%);
    transition: all 0.2s ease;

    img {
      width: 100%;
      height: 100%;
      display: block;
    }

    &.invalid { opacity: 0.4; }
  }

  // 加载动画：九宫格去掉中间一格，外圈八格顺时针填色
  .qr-loading {
    width: 100%;
    height: 100%;
    position: relative;

    .spinner-block {
      position: absolute;
      width: 12px;
      height: 12px;
      top: 50%;
      left: 50%;
      background: black;
      opacity: 0;
      animation: spinner-fade 1s cubic-bezier(0.4, 0, 0.2, 1) infinite;

      // 12px 方块、3px 间距的 3×3 网格，三列（行）左上角分别在 -21 / -6 / 9，整格居中；从左上角起顺时针走外圈，中间那格空着
      &:nth-child(1) { transform: translate(-21px, -21px); animation-delay: 0s; }
      &:nth-child(2) { transform: translate(-6px, -21px);  animation-delay: 0.125s; }
      &:nth-child(3) { transform: translate(9px, -21px);   animation-delay: 0.25s; }
      &:nth-child(4) { transform: translate(9px, -6px);    animation-delay: 0.375s; }
      &:nth-child(5) { transform: translate(9px, 9px);     animation-delay: 0.5s; }
      &:nth-child(6) { transform: translate(-6px, 9px);    animation-delay: 0.625s; }
      &:nth-child(7) { transform: translate(-21px, 9px);   animation-delay: 0.75s; }
      &:nth-child(8) { transform: translate(-21px, -6px);  animation-delay: 0.875s; }
    }
  }

  // 四角 L 型边框
  .border {
    width: 40px;
    height: 40px;
    position: absolute;
    pointer-events: none;
  }
  .border1 {
    top: 0; left: 0;
    border-top: 2px solid black;
    border-left: 2px solid black;
  }
  .border2 {
    top: 0; right: 0;
    border-top: 2px solid black;
    border-right: 2px solid black;
  }
  .border3 {
    bottom: 0; right: 0;
    border-bottom: 2px solid black;
    border-right: 2px solid black;
  }
  .border4 {
    bottom: 0; left: 0;
    border-bottom: 2px solid black;
    border-left: 2px solid black;
  }

  // 四角对角线
  .line {
    width: 40px;
    height: 1px;
    background: linear-gradient(to right, black 30%, rgba(0, 0, 0, 0.05));
    position: absolute;
    pointer-events: none;
  }
  .line1 { top: -13px; left: -32px; transform: rotate(-135deg); }
  .line2 { top: -13px; right: -32px; transform: rotate(-45deg); }
  .line3 { bottom: -13px; right: -32px; transform: rotate(45deg); }
  .line4 { bottom: -13px; left: -32px; transform: rotate(135deg); }

  // 左上角状态文字
  .qr-text {
    font: 1vh $font-en-geo;
    color: black;
    position: absolute;
    top: -1.2vh;
    left: 0.2vh;
    pointer-events: none;
  }

  // 取码加载中：居中脉冲方块 + 文字（后台自动重试，用户视角就是一直在加载）
  .qr-loading {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 10px;
    font: 12px $font-cn-bold;
    color: rgba(0, 0, 0, 0.5);
    pointer-events: none;

    .loading-dot {
      width: 14px;
      height: 14px;
      background: black;
      animation: qr-loading-pulse 1.2s ease-in-out infinite;
    }
  }

  // 已扫码待确认：框缩小，二维码贴边
  &.qr-confirmed {
    width: 22vh;
    height: 22vh;
    transition: 0.2s ease;

    .qr-inner { width: 100%; height: 100%; }
  }

  // 登录成功：框继续缩小 + 边框闪烁
  &.qr-success {
    width: 22vh;
    height: 22vh;
    transition: 0.2s ease;

    .qr-inner { width: 100%; height: 100%; }

    .border, .line {
      animation: border-flash 0.3s 0.2s forwards;
    }
  }

  // DataCheckAnimation 覆盖在 QR 框上方
  .qr-check-animation {
    width: 100%;
    height: 100%;
    position: absolute;
    top: 0;
    left: 0;
  }

  // 状态横条（从中心展开）
  .qr-status-bar {
    position: absolute;
    top: 50%;
    left: 50%;
    transform: translate(-50%, -50%);
    width: 0;
    background: black;
    font: 13px $font-cn-bold;
    color: rgba(255, 255, 255, 0);
    white-space: nowrap;
    text-align: center;
    padding: 6px 0;
    opacity: 0;
    transition: 0.3s cubic-bezier(.13, .86, .51, .98);
    pointer-events: none;

    &.active {
      width: 100%;
      opacity: 1;
      color: white;
    }

    &.expired {
      background: #c42b1c;
    }
  }

  // 登录成功后二维码与横条淡出。要压过 .qr-status-bar.active、.qr-inner.invalid 和网络失联那条，它们都是三个类的具体度，所以这里同样写成三个类并放在块末尾，靠先后顺序胜出
  .qr-inner.fade-out,
  .qr-status-bar.fade-out {
    opacity: 0;
    transition: opacity 0.2s 0.3s;
  }
}

@keyframes border-flash {
  0% { opacity: 0; }
  20% { opacity: 1; }
  40% { opacity: 0; }
  60% { opacity: 1; }
  80% { opacity: 0; }
  100% { opacity: 0; }
}

@keyframes spinner-fade {
  0% { opacity: 1; }
  100% { opacity: 0; }
}

@keyframes qr-loading-pulse {
  0%, 100% { transform: scale(1); opacity: 1; }
  50% { transform: scale(0.55); opacity: 0.35; }
}

.qr-hint {
  font: 12px $font-cn-bold;
  opacity: 0.4;
  margin-bottom: 16px;
}

// 复合选择器压过后文 .account-operation 的基础间距，不用 important
.account-operation.qr-back {
  margin-top: 20px;

  // 登录成功时隐藏但保留空间，跟随 jumpPage 一起淡出
  &.hide-keep-space {
    visibility: hidden;
    pointer-events: none;
  }
}

// ── 账密面板 ──

.account-panel {
  display: flex;
  flex-direction: column;
  align-items: center;
}

.account-form {
  margin-top: 7vh;
  position: relative;
  transition: 0.2s ease-out;

  &.login-animation {
    opacity: 0;
    transform: scale(0.8);
  }

  .account-row,
  .password-row {
    position: relative;
    display: flex;
    justify-content: center;
  }

  .account-row {
    margin-bottom: 1.5vh;
  }

  .account-label {
    position: absolute;
    right: calc(50% + 30.2vh / 2 + 5px + 5px);
    top: 50%;
    transform: translateY(-50%);
    font: 2.2vh $font-cn-bold;
    color: black;
    white-space: nowrap;
    text-align: right;
  }

  .input-box {
    transition: 0.2s ease-out;
  }

  .account-input {
    width: 30.2vh;
    font-size: 2.7vh;
    color: black;
    font-style: italic;
    border: 2px solid black;
    padding: 5px;
    background: none;
    outline: none;
  }

  .password-input {
    width: 30.2vh;
    font-size: 2.7vh;
    font-style: italic;
    color: black;
    border: 2px solid black;
    padding: 5px;
    background: none;
    outline: none;
    letter-spacing: 1px;
  }

}

.login-error {
  font: 12px $font-cn-bold;
  color: #c42b1c;
  margin-top: 3vh;
  text-align: center;
}

.account-operation {
  display: flex;
  justify-content: center;
  // 不放平台特有提示，表单与按钮之间仍留出空档，保持呼吸感
  margin-top: 4vh;

  .login-button {
    padding: 0.8vh 0;
    width: 30vh;
    border: 2px solid black;
    font: 14px $font-cn-bold;
    color: black;
    text-align: center;
    position: relative;
    cursor: pointer;
    transition: all 0.15s;

    &:hover {
      background-color: black;
      color: white;

      &::before, &::after { opacity: 1; }
      &::before { left: -40px; }
      &::after { right: -40px; }
    }

    &::before, &::after {
      content: '';
      width: 30px;
      height: 1px;
      position: absolute;
      top: 50%;
      transform: translateY(-50%);
      opacity: 0;
      transition: 0.1s;
    }

    &::before {
      background: linear-gradient(to left, black 20%, rgba(0, 0, 0, 0.05));
      left: -50px;
    }

    &::after {
      background: linear-gradient(to right, black 20%, rgba(0, 0, 0, 0.05));
      right: -50px;
    }

    &.disabled {
      opacity: 0.25;
      pointer-events: none;
    }

    &.secondary {
      border-color: rgba(0, 0, 0, 0.25);
      color: rgba(0, 0, 0, 0.45);

      &:hover {
        background-color: black;
        border-color: black;
        color: white;
      }
    }
  }

  & + .account-operation {
    margin-top: 1.5vh;
  }
}

// 账密登录 DataCheckAnimation 容器
.account-check-wrap {
  display: flex;
  justify-content: center;
  position: relative;

  .account-check-animation {
    width: 19vh;
    height: 19vh;
  }
}

</style>
