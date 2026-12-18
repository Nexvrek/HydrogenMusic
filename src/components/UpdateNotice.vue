<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import ScrollArea from '@/components/shared/ScrollArea.vue'
import type { InstalledUpdateNotice } from '@/stores/updaterStore'

const props = defineProps<{
  notice: InstalledUpdateNotice
  title?: string
  /** 上次安装失败的"未安装"公告：同款强制样式 + 明显未安装标识 */
  failed?: boolean
  /** notice=公告；ready=自动更新已验签的更新就绪动画；available=关闭自动更新后手动检查发现新版本的动画 */
  variant?: 'notice' | 'ready' | 'available'
}>()

const emit = defineEmits<{
  close: []
  primary: []
}>()

const variant = computed(() => props.variant ?? 'notice')
const actionVariant = computed(() => variant.value === 'ready' || variant.value === 'available')
const AUTO_CLOSE_MS = 5000

// 关闭是纯内存操作（"已展示"标记在弹出前已写入）：任意位置按下即触发，pointerdown 统一覆盖鼠标各键/触摸/触控笔，Escape 同样关闭；关闭不是立即卸载：横幅先收拢回中线（0.6s，与展开同一条曲线的逆过程），收完才通知父级卸载，收拢期间再点、再按 Esc 都是空操作，不会打断动画
const closing = ref(false)
let closeTimer = 0
let autoCloseTimer = 0

function clearAutoClose() {
  window.clearTimeout(autoCloseTimer)
  autoCloseTimer = 0
}

function scheduleAutoClose() {
  if (!actionVariant.value || closing.value) return
  clearAutoClose()
  autoCloseTimer = window.setTimeout(() => close(), AUTO_CLOSE_MS)
}

function touchAutoClose() {
  if (actionVariant.value && !closing.value) scheduleAutoClose()
}

function close() {
  if (closing.value) return
  clearAutoClose()
  closing.value = true
  closeTimer = window.setTimeout(() => emit('close'), 600)
}

function closeOnPointer(event: PointerEvent) {
  event.stopPropagation()
  close()
}

function closeOnKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') {
    event.stopPropagation()
    close()
    return
  }
  touchAutoClose()
}

function primaryAction(event: MouseEvent) {
  event.stopPropagation()
  if (closing.value) return
  emit('primary')
}

onMounted(() => {
  window.addEventListener('keydown', closeOnKeydown, true)
  if (actionVariant.value) scheduleAutoClose()
})
onBeforeUnmount(() => {
  window.removeEventListener('keydown', closeOnKeydown, true)
  window.clearTimeout(closeTimer)
  clearAutoClose()
})

const kicker = () => {
  if (props.failed) return 'UPDATE FAILED — NOT INSTALLED'
  if (variant.value === 'ready') return 'UPDATE READY'
  if (variant.value === 'available') return 'UPDATE AVAILABLE'
  return props.notice.emergency ? 'EMERGENCY SECURITY PATCH' : 'UPDATE DEPLOYED'
}

const resolvedTitle = computed(() => {
  if (props.title) return props.title
  if (props.failed) return '更新未能安装'
  if (variant.value === 'ready') return '更新准备就绪'
  if (variant.value === 'available') return '发现新版本'
  return props.notice.emergency ? '安全补丁已部署' : '更新完成'
})

const dismissHint = computed(() =>
  actionVariant.value ? '单击任意处关闭，5 秒无操作后自动收起' : '单击任意处关闭公告',
)
</script>

<template>
  <!-- Teleport 到 body：主窗口自己是层叠上下文（#app 的 position:fixed 与 .main-window 的启动动画各算一层），里面的 z-index 出不去。强制闪断公告是安全相关、必须被看见的东西，得待在 body 这一层才压得过所有模态 -->
  <Teleport to="body">
    <div
      class="update-notice"
      :class="{ emergency: notice.emergency || failed, failed, closing }"
      @pointerdown="closeOnPointer"
      @pointermove="touchAutoClose"
    >
      <div class="notice-band">
        <!-- 半调网点斜纹，压在最底层往右上流出画面，左缘用同底色渐变融进横幅 -->
        <div class="back-img"></div>
        <div class="notice-logo">HydrogenMusic</div>

        <!-- 冲击图标在整条横幅正中央（原版同款独立居中层）：居中交给外层容器，图标自身只做缩放旋转，两层动画互不覆盖 transform -->
        <div class="update-impact" aria-hidden="true">
          <svg class="update-ring" viewBox="0 0 1024 1024" xmlns="http://www.w3.org/2000/svg">
            <path d="M803.5 671.7l-34.8-114.3c-3.9-12.6-17.2-19.7-29.8-15.9l-114.3 34.8c-6.3 1.9-11.3 6.3-14.1 11.7l53.7 28.7c-34.6 52.8-94.4 87.7-162.3 87.7-97.6 0-178.2-72.2-191.7-166.1h-89.5C234.7 681.3 355.2 793 502 793c101.8 0 190.8-53.9 240.5-134.7l59.3 31.6c2.8-5.4 3.6-11.9 1.7-18.2zM221.7 354.9l34.8 114.3c3.9 12.6 17.2 19.7 29.8 15.9l114.3-34.8c6.3-1.9 11.3-6.2 14.1-11.6L361 410c34.6-52.8 94.4-87.7 162.3-87.7 97.6 0 178.2 72.2 191.7 166.1h89.5c-14-143-134.6-254.8-281.3-254.8-101.8 0-190.8 53.9-240.5 134.7l-59.3-31.6c-2.7 5.4-3.6 11.9-1.7 18.2z m290.7-289c246.9 0 447.7 200.9 447.7 447.7 0 246.9-200.9 447.7-447.7 447.7-246.9 0-447.7-200.9-447.7-447.7 0-246.8 200.9-447.7 447.7-447.7z" fill="currentColor"/>
          </svg>
        </div>

        <!-- 原版的箭头组：实心房形大箭头整体从下方升入，两枚细线轮廓箭头在上方循环飘散。三个 SVG path 都是原版素材原样搬入 -->
        <div class="update-img" aria-hidden="true">
          <svg class="ani-chevron ani-one" viewBox="0 0 1820 1024" xmlns="http://www.w3.org/2000/svg">
            <path d="M1344.568889 770.180741L942.459259 222.90963c-5.12-6.921481-13.084444-10.998519-21.712592-11.188149-8.533333-0.094815-16.687407 3.792593-21.902223 10.61926L476.254815 769.611852c-4.645926 5.973333-3.508148 14.506667 2.465185 19.152592 5.973333 4.645926 14.506667 3.508148 19.152593-2.465185l422.589629-547.271111 402.10963 547.271111c4.456296 6.068148 12.98963 7.395556 19.057778 2.93926 6.068148-4.456296 7.395556-12.98963 2.939259-19.057778z" fill="currentColor"/>
          </svg>
          <svg class="ani-chevron ani-two" viewBox="0 0 1820 1024" xmlns="http://www.w3.org/2000/svg">
            <path d="M1344.568889 770.180741L942.459259 222.90963c-5.12-6.921481-13.084444-10.998519-21.712592-11.188149-8.533333-0.094815-16.687407 3.792593-21.902223 10.61926L476.254815 769.611852c-4.645926 5.973333-3.508148 14.506667 2.465185 19.152592 5.973333 4.645926 14.506667 3.508148 19.152593-2.465185l422.589629-547.271111 402.10963 547.271111c4.456296 6.068148 12.98963 7.395556 19.057778 2.93926 6.068148-4.456296 7.395556-12.98963 2.939259-19.057778z" fill="currentColor"/>
          </svg>
          <svg class="update-house" viewBox="0 0 1024 1024" xmlns="http://www.w3.org/2000/svg">
            <path d="M1024 651.636364 512 0 0 651.636364 279.272727 651.636364 279.272727 1024 698.181818 1024 698.181818 651.636364Z" fill="currentColor"/>
          </svg>
        </div>

        <div class="notice-copy">
          <p class="notice-kicker">{{ kicker() }}</p>
          <h1>{{ resolvedTitle }}</h1>
          <div class="version-row">
            <span>{{ failed ? 'TARGET VERSION' : 'NEW VERSION' }}</span>
            <strong>{{ notice.version }}</strong>
          </div>
          <ScrollArea class="notice-details">
            <div v-if="failed" class="failed-block">
              <span>安装失败</span>
              <p>上次更新未能安装，已保持当前版本运行。自动更新与检查更新已停用、不再重试；如需更新，请从官方渠道下载并安装其他版本（你的音乐库与设置数据会保留）。</p>
            </div>
            <div v-if="notice.emergency && notice.reason" class="reason-block">
              <span>强制闪断原因</span>
              <p>{{ notice.reason }}</p>
            </div>
            <p class="announcement">{{ notice.announcement }}</p>
          </ScrollArea>
          <div v-if="actionVariant" class="update-actions">
            <button
              class="update-action primary"
              @pointerdown.stop
              @click.stop="primaryAction"
            >
              {{ variant === 'ready' ? '立即重启' : '去 GitHub 更新' }}
            </button>
            <button
              class="update-action"
              @pointerdown.stop
              @click.stop="close()"
            >
              {{ variant === 'ready' ? '关闭提示' : '取消' }}
            </button>
          </div>
          <p class="dismiss-hint">{{ dismissHint }}</p>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

// 时序整体照抄原版 Update.vue：横幅 1.2s 从中线展开，图标同时冲击缩放旋转，文案三波错峰（EN 1.1s / 中文 1.2s / 版本反色块 1.5s / 尾部 1.6s），关闭 0.6s 收拢；全程用原版专用曲线 (.5,0,.15,1)，不用项目统一曲线：这组动画是成套复刻的，换曲线节奏就不对了
$band-ease: cubic-bezier(0.5, 0, 0.15, 1);

.update-notice {
  --band-height: min(62vh, 510px);
  position: fixed;
  inset: 0;
  z-index: $z-float-critical;
  background: rgba(219, 232, 235, 0.78);
  overflow: hidden;
  animation: notice-backdrop-in 0.25s ease-out both;

  &.closing {
    animation: notice-backdrop-out 0.35s 0.25s ease-out forwards;
  }

  // 横幅从垂直中线以高度展开（不是 clip-path）：内容随高度增长逐渐露出，贴原版的机制。高度终值经 CSS 变量供展开/收拢/媒体查询共用一个真源
  .notice-band {
    position: absolute;
    left: 0;
    top: 50%;
    transform: translateY(-50%);
    width: 100%;
    height: 0;
    display: grid;
    grid-template-columns: minmax(300px, 42%) minmax(460px, 1fr);
    align-items: center;
    color: white;
    background: #070909;
    overflow: hidden;
    animation: notice-band-open 1.2s $band-ease forwards;
  }

  &.closing .notice-band {
    animation: notice-band-close 0.6s $band-ease forwards;
  }

  // 左缘淡出用 mask 而不是压一层深色渐变：渐变方案会把网点一起压暗；不叠渐变的话网点可以放开提亮，brightness 把偏灰的点拉白
  .back-img {
    position: absolute;
    top: -60%;
    right: -15%;
    width: 70%;
    height: 200%;
    background-image: url('@/assets/images/halftone.png');
    mask-image: linear-gradient(to right, transparent, black 55%);
    -webkit-mask-image: linear-gradient(to right, transparent, black 55%);
    filter: brightness(2) contrast(1.05);
    transform: rotate(30deg);
    pointer-events: none;
  }

  .notice-logo {
    position: absolute;
    top: 26px;
    left: 28px;
    font: 20px $font-en-gilroy;
    color: rgba(255, 255, 255, 0.9);
    opacity: 0;
    transform: translateY(10%);
    animation: logo-rise 1s $band-ease forwards;
  }

  // 箭头容器整体从横幅下缘外升入（原版 update-img 130%→30%），停位时箭头柄仍探在横幅下缘外，被 overflow 裁出"扎根在底边"的构图
  .update-img {
    position: relative;
    z-index: 1;
    width: 40vh;
    height: 40vh;
    justify-self: center;
    color: rgba(255, 255, 255, 0.95);
    opacity: 0.95;
    transform: translateY(130%);
    animation: img-rise 1s 1s $band-ease forwards;
  }

  .update-house {
    width: 100%;
    height: 100%;
  }

  .ani-chevron {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    opacity: 0;
  }

  .ani-one {
    transform: translateY(-30%);
    animation: ani-one 1.8s 1.2s $band-ease infinite;
  }

  .ani-two {
    transform: translateY(-45%);
    animation: ani-two 1.8s 1.4s $band-ease infinite;
  }

  .update-impact {
    position: absolute;
    top: 50%;
    left: 50%;
    transform: translate(-50%, -50%);
    opacity: 0.94;
    z-index: 1;
    color: rgba(255, 255, 255, 0.92);
    pointer-events: none;
  }

  .update-ring {
    display: block;
    width: 35vh;
    height: 35vh;
    animation: ring-impact 1.2s $band-ease forwards;
  }

  // 文案簇垂直居中（原版构图），正文限高滚动不把簇撑散
  .notice-copy {
    position: relative;
    z-index: 1;
    display: flex;
    flex-direction: column;
    justify-content: center;
    box-sizing: border-box;
    height: 100%;
    min-height: 0;
    max-width: 620px;
    padding: 30px 54px 26px 10px;
  }

  .notice-kicker {
    margin: 0 0 5px;
    font: 15px $font-en-title;
    letter-spacing: 0.16em;
    color: rgba(255, 255, 255, 0.46);
    opacity: 0;
    transform: translateX(10%);
    animation: text-slide 1s 1.1s $band-ease forwards;
  }

  h1 {
    margin: 0;
    font: clamp(44px, 8.2vh, 84px) $font-cn-heavy;
    line-height: 1.04;
    opacity: 0;
    transform: translateX(10%);
    animation: text-slide 1s 1.2s $band-ease forwards;
  }

  // 原版 NEW VERSION 与版本框同一行、整行禁折行，版本框紧凑内联
  .version-row {
    display: flex;
    align-items: stretch;
    width: fit-content;
    margin-top: 8px;
    font: clamp(26px, 5.2vh, 52px) $font-en-title;
    line-height: 1;
    white-space: nowrap;
  }

  .version-row span {
    opacity: 0;
    transform: translateX(10%);
    animation: text-slide 1s 1.1s $band-ease forwards;
  }

  // 版本反色块贴原版机制：黑字 0.3s 淡入，白底伪元素从左滑入（不是裁切显形）
  .version-row strong {
    position: relative;
    z-index: 0;
    margin-left: 12px;
    padding: 5px 10px 2px;
    color: black;
    overflow: hidden;
    font: inherit;
    opacity: 0;
    animation: version-fade 0.3s 1.5s $band-ease forwards;
  }

  .version-row strong::after {
    content: '';
    position: absolute;
    top: 0;
    left: -101%;
    width: 100%;
    height: 100%;
    background: rgba(255, 255, 255, 0.95);
    z-index: -1;
    animation: version-back 0.6s 1.5s $band-ease forwards;
  }

  .reason-block {
    padding-left: 12px;
    border-left: 4px solid #f5c400;
  }

  .notice-details {
    flex: 1;
    min-height: 0;
    margin-top: 22px;
    // hover 颜色暗示：长公告可用滚轮滚动阅读，单击任意处仍关闭，滚轮不触发 pointerdown 两者天然不冲突；hover 时左缘亮黄提示线告知"这里可滚"
    border-left: 2px solid transparent;
    padding-left: 10px;
    margin-left: -12px;
    transition: border-color 0.3s cubic-bezier(0.3, 0, 0.12, 1);
    // 限高而不是 flex:1 抢满：文案簇要保持居中的紧凑构图，长正文在框内滚动
    flex: 0 1 auto;
    max-height: min(24vh, 200px);
    opacity: 0;
    transform: translateY(24px);
    animation: option-in 0.6s 1.6s $band-ease forwards;
  }

  .notice-details:hover {
    border-left-color: #f5c400;
  }

  // 让开滚动条那一条由 ScrollArea 统一处理，这里不用自己让

  .notice-details :deep(.scroll-thumb) {
    background: white;
  }

  .reason-block span {
    display: block;
    margin-bottom: 3px;
    color: #f5c400;
    font: 12px $font-cn-bold;
    letter-spacing: 0.08em;
  }

  .reason-block p,
  .announcement {
    margin: 0;
    white-space: pre-line;
    font: 13px $font-cn-bold;
    line-height: 1.65;
    color: rgba(255, 255, 255, 0.72);
  }

  .announcement {
    margin-top: 18px;
  }

  .update-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 12px;
    margin-top: 18px;
    opacity: 0;
    transform: translateY(24px);
    animation: option-in 0.6s 1.65s $band-ease forwards;
  }

  .update-action {
    min-width: 128px;
    height: 36px;
    padding: 0 16px;
    border: 1px solid rgba(255, 255, 255, 0.45);
    background: transparent;
    color: rgba(255, 255, 255, 0.86);
    font: 13px $font-cn-bold;
    letter-spacing: 0.06em;
    cursor: pointer;
    white-space: nowrap;
    transition: all 0.3s cubic-bezier(0.3, 0, 0.12, 1);
  }

  .update-action:hover {
    background: white;
    border-color: white;
    color: black;
  }

  .update-action.primary {
    border-color: #f5c400;
    color: #f5c400;
  }

  .update-action.primary:hover {
    background: #f5c400;
    border-color: #f5c400;
    color: black;
  }

  // 关闭提示随尾波升入，之后缓慢呼吸引导注意（入场结束到呼吸接管有一次 1 → 0.45 的轻微跳变，呼吸周期长看不出来，不为它再加一层衔接动画）
  .dismiss-hint {
    flex: none;
    margin: 22px 0 0;
    font: 12px $font-cn-bold;
    letter-spacing: 0.12em;
    color: rgba(255, 255, 255, 0.45);
    opacity: 0;
    transform: translateY(24px);
    animation:
      option-in 0.6s 1.6s $band-ease both,
      hint-breathe 2.4s 2.6s ease-in-out infinite;
  }

  // 未安装说明块：红色左线，视觉强度高于黄色原因块
  .failed-block {
    padding-left: 12px;
    border-left: 4px solid #c42b1c;
    margin-bottom: 18px;
  }

  .failed-block span {
    display: block;
    margin-bottom: 3px;
    color: #ff6a5e;
    font: 12px $font-cn-bold;
    letter-spacing: 0.08em;
  }

  .failed-block p {
    margin: 0;
    white-space: pre-line;
    font: 13px $font-cn-bold;
    line-height: 1.65;
    color: rgba(255, 255, 255, 0.72);
  }

  &.emergency .notice-band {
    box-shadow: inset 0 5px #f5c400, inset 0 -5px #f5c400;
  }

  // 未安装公告：红色替代黄色的强制边条
  &.failed .notice-band {
    box-shadow: inset 0 5px #c42b1c, inset 0 -5px #c42b1c;
  }
}

@keyframes notice-backdrop-in {
  from { opacity: 0; }
  to { opacity: 1; }
}

@keyframes notice-backdrop-out {
  to { opacity: 0; }
}

@keyframes notice-band-open {
  from { height: 0; }
  to { height: var(--band-height); }
}

@keyframes notice-band-close {
  from { height: var(--band-height); }
  to { height: 0; }
}

@keyframes logo-rise {
  to { transform: translateY(0); opacity: 1; }
}

@keyframes ring-impact {
  0% { opacity: 1; transform: scale(3) rotate(0deg); }
  90% { opacity: 1; transform: scale(1) rotate(180deg); }
  100% { opacity: 0; transform: scale(0.9) rotate(180deg); }
}

@keyframes img-rise {
  to { transform: translateY(30%); }
}

@keyframes ani-one {
  0% { transform: translateY(-30%); opacity: 0; }
  70% { transform: translateY(-45%); opacity: 0.2; }
  100% { transform: translateY(-45%); opacity: 0; }
}

@keyframes ani-two {
  0% { transform: translateY(-45%); opacity: 0; }
  70% { transform: translateY(-55%); opacity: 0.2; }
  100% { transform: translateY(-55%); opacity: 0; }
}

@keyframes text-slide {
  to { transform: translateX(0); opacity: 1; }
}

@keyframes version-fade {
  to { opacity: 1; }
}

@keyframes version-back {
  to { left: 0; }
}

@keyframes option-in {
  to { transform: translateY(0); opacity: 1; }
}

@keyframes hint-breathe {
  0%, 100% { opacity: 0.45; }
  50% { opacity: 0.9; }
}

@media (max-width: 760px) {
  .update-notice {
    --band-height: min(78vh, 620px);

    .notice-band {
      grid-template-columns: 1fr;
      grid-template-rows: 180px 1fr;
    }

    .update-img {
      width: 24vh;
      height: 24vh;
    }

    .notice-copy {
      align-self: start;
      width: 100%;
      padding: 0 28px 28px;
    }

    h1 { font-size: 38px; }
    .version-row { font-size: 24px; }
  }
}
</style>
