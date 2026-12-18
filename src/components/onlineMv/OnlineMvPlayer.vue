<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import Plyr from 'plyr'
import 'plyr/dist/plyr.css'
import { useOnlineMvStore } from '@/stores/onlineMvStore'
import { errorFileLog } from '@/utils/debug'

const onlineMv = useOnlineMvStore()
// Vue 只拥有这个宿主 div，里面的 <video> 由本组件手建、交给 Plyr 折腾。Vue 和 Plyr 不能抢同一个 video 的所有权：Plyr 的 source setter 会把原始元素换成自己新建的（Vue vnode 指向脱离 DOM 的旧元素），destroy 又会把初始化时 clone 的原始元素塞回来（Vue 删不掉这个不认识的 clone，残留占位挡住新画面）
const mediaHostRef = ref<HTMLDivElement | null>(null)
let plyr: Plyr | null = null

// sources 就绪后才创建播放器：video 带着 <source> 子元素出生，Plyr 构造时直接读它们，全程不调用 plyr.source setter。这同时避开 setter 的另一个坑：它软销毁旧 media 时会把 src 指向远程 blank.mp4，断网时这个旧元素迟到报错、代理到同一 container，会被当成当前视频的错误
function createOnlineMvPlayer() {
  if (!mediaHostRef.value || plyr || onlineMv.sources.length === 0) return
  const platform = onlineMv.currentPlatform ?? ''
  const mvId = onlineMv.currentId ?? ''
  const generation = onlineMv.playbackGen
  const video = document.createElement('video')
  video.playsInline = true
  video.controls = true
  // 画中画的浮窗是 WebView 自己的窗口，本体控制不到它：它带着浏览器的入口（点设置直接跳 edge://settings），窗口生死也不归 onlineMvStore 管，与"这是个本地应用不是浏览器"的前提冲突。按钮不给还不够，属性也要置上：那样 Edge 悬在画面上的那个入口和 JS 调 requestPictureInPicture 一并被挡住
  video.disablePictureInPicture = true
  if (onlineMv.poster) video.poster = onlineMv.poster
  for (const source of onlineMv.sources) {
    const el = document.createElement('source')
    el.src = source.url
    el.type = 'video/mp4'
    el.setAttribute('size', String(source.quality)) // Plyr 从 source 的 size 属性读清晰度选项
    video.appendChild(el)
  }
  mediaHostRef.value.appendChild(video)
  try {
    // title 给播放按钮的 aria-label 用（"Play, MV 标题"）；是 Plyr 文档记载的配置项，官方类型定义漏了它，补个具体形状。
    // storage 关掉：不需要 Plyr 跨会话记它自己的设置（音量在 session.json），而它读 localStorage 时裸 JSON.parse，损坏数据会让构造直接抛，关掉就消灭了这个已知异常源
    // controls 显式列举：Plyr 的默认表里带 pip 与 airplay，两个都是把画面交出去给应用外的东西接管（airplay 只在 Safari 那边有效，留着也只是个死按钮）。
    // 其余项与默认表逐项一致，改这里时对着 plyr 的 defaults 核一遍
    const options: Plyr.Options & { title: string } = {
      autoplay: false,
      title: onlineMv.title,
      storage: { enabled: false },
      controls: [
        'play-large',
        'play',
        'progress',
        'current-time',
        'mute',
        'volume',
        'captions',
        'settings',
        'fullscreen',
      ],
      settings: ['quality', 'speed'],
      quality: {
        default: 1080,
        options: [1080, 720, 480, 240],
      },
    }
    plyr = new Plyr(video, options)
  } catch (e) {
    // 构造中途抛错拿不到实例引用，Plyr 可能已经挂了部分全局监听回滚不了，能做的是清掉可见 DOM、给独立的初始化错误态（跟"地址失效"分开，重取地址救不了这类问题）并留日志
    mediaHostRef.value.replaceChildren()
    plyr = null
    onlineMv.reportPlayerInitError(platform, mvId, generation)
    void errorFileLog('online-mv', 'plyr-create-failed', { platform, mvId, error: String(e) })
    return
  }
  // 播放身份和媒体元素都用闭包抓死：这一代实例收到的 error 一定属于这一代
  plyr.on('error', () => onOnlineMvError(platform, mvId, generation, video))
}

function onOnlineMvError(platform: string, mvId: string, generation: number, video: HTMLVideoElement) {
  // 先让 store 判定事件属不属于当前播放，属于才写错误级日志（UI 错误覆盖层与 err 日志配对）。旧实例销毁时的例行 error 不是故障，store 内部记 debug 就够了，不往错误日志里灌
  const isCurrent = onlineMv.reportMediaError(platform, mvId, generation)
  if (!isCurrent) return
  void errorFileLog('online-mv', 'media-error', {
    platform,
    mvId,
    generation,
    code: video.error?.code,
    readyState: video.readyState,
    networkState: video.networkState,
  })
}

function retryOnlineMv() {
  // 重试 = 全新 play 流程重新取地址（旧 URL 可能已过期）
  void onlineMv.retry()
}

function destroyOnlineMvPlayer() {
  if (plyr) {
    plyr.pause()
    plyr.destroy()
    plyr = null
  }
  // 无论有没有实例都清空宿主：Plyr destroy 会把它 clone 的原始 video 塞回来，构造失败等异常路径也可能留下手建的 video，宿主里的 DOM 全归本组件管
  mediaHostRef.value?.replaceChildren()
}

function close() {
  destroyOnlineMvPlayer()
  onlineMv.close()
}

function toggleOnlineMvAppFull() {
  onlineMv.setMode(onlineMv.mode === 'app-full' ? 'centered' : 'app-full')
}

function minimizeOnlineMvFromOutside(e: PointerEvent) {
  if (!onlineMv.open || onlineMv.mode !== 'centered') return
  const target = e.target as Element | null
  if (target?.closest('.online-mv-player')) return
  onlineMv.setMode('floating')
}

function restoreOnlineMvFromFloating(e: PointerEvent) {
  if (onlineMv.mode !== 'floating') return
  const target = e.target as Element
  if (target.closest('.plyr__controls, .online-mv-window-action')) return
  onlineMv.setMode('centered')
}

function onKeydown(e: KeyboardEvent) {
  if (!onlineMv.open || e.key !== 'Escape') return
  e.preventDefault()
  e.stopImmediatePropagation()
  // Plyr 菜单优先关闭，避免一次 Escape 直接改变整个 MV 窗口层级。
  const settingsButton = plyr?.elements.buttons.settings
  if (settingsButton?.getAttribute('aria-expanded') === 'true') {
    settingsButton.click()
    return
  }
  if (plyr?.fullscreen.active) {
    void plyr.fullscreen.exit()
  } else if (onlineMv.mode === 'app-full' || onlineMv.mode === 'floating') {
    onlineMv.setMode('centered')
  } else {
    close()
  }
}

watch(() => onlineMv.open, async (open) => {
  if (!open) {
    destroyOnlineMvPlayer()
    return
  }
  await nextTick()
  createOnlineMvPlayer() // 重新打开时 sources 可能还在（最小化恢复），在就直接重建
})

// 切换条目/同 MV 重试（播放代次变化）：立即销毁旧播放器，避免新地址加载期间上一条继续出声或残留画面。新实例等新 sources 到达后由下面的 watch 创建（createOnlineMvPlayer 在 sources 为空时不动手）
watch(() => `${onlineMv.currentPlatform ?? ''}:${onlineMv.currentId ?? ''}:${onlineMv.playbackGen}`, (key, previousKey) => {
  if (!onlineMv.open || !onlineMv.currentId || !previousKey || key === previousKey) return
  destroyOnlineMvPlayer()
})

watch(() => onlineMv.sources, async () => {
  if (!onlineMv.open || onlineMv.sources.length === 0) return
  await nextTick()
  // 正常流程走到这里旧实例已被上面的代次 watch 销毁；万一还有（异常路径）也先拆干净再建
  destroyOnlineMvPlayer()
  createOnlineMvPlayer()
}, { deep: true })

onMounted(() => {
  createOnlineMvPlayer()
  document.addEventListener('pointerdown', minimizeOnlineMvFromOutside, true)
  window.addEventListener('keydown', onKeydown, true)
})

onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', minimizeOnlineMvFromOutside, true)
  window.removeEventListener('keydown', onKeydown, true)
  destroyOnlineMvPlayer()
})
</script>

<template>
  <div
    class="online-mv-player"
    :class="[`mode-${onlineMv.mode}`]"
    @pointerdown="restoreOnlineMvFromFloating"
  >
    <div class="online-mv-media-shell">
      <!-- 媒体宿主：Vue 只管这个 div，里面的 video 由脚本手建并交给 Plyr（所有权说明见 script 顶部） -->
      <div ref="mediaHostRef" class="online-mv-media-host"></div>
      <div class="online-mv-status" v-if="onlineMv.loading || onlineMv.error">
        <span class="online-mv-status-code">{{ onlineMv.error ? 'ERROR' : 'LOADING' }}</span>
        <span class="online-mv-status-text">{{ onlineMv.error || '正在获取 MV 播放地址' }}</span>
        <!-- 错误态出路：重试（全新取地址）；关闭按钮常驻右上角不在此重复 -->
        <button class="online-mv-retry" v-if="onlineMv.error" type="button" @click.stop="retryOnlineMv">重试</button>
      </div>
    </div>

    <button class="online-mv-window-action online-mv-app-full" type="button" aria-label="铺满应用窗口" @click.stop="toggleOnlineMvAppFull">
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M4 5h15v12M5 8v11h12M8 8h8v8H8z" fill="none" stroke="currentColor" stroke-width="1.8"/>
      </svg>
    </button>
    <button class="online-mv-window-action online-mv-close" type="button" aria-label="关闭 MV" @click.stop="close">
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M5 5l14 14M19 5L5 19" fill="none" stroke="currentColor" stroke-width="2"/>
      </svg>
    </button>
    <div class="online-mv-floating-mask" v-if="onlineMv.mode === 'floating'"></div>
  </div>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

.online-mv-player {
  --plyr-color-main: white;
  width: min(797px, calc(100vw - 48px));
  aspect-ratio: 16 / 9;
  max-height: calc(100vh - 48px);
  position: absolute;
  top: 50%;
  right: 50%;
  transform: translate(50%, -50%);
  background: black;
  box-shadow: 0 0 16px 5px rgba(0, 0, 0, 0.1);
  pointer-events: auto;
  transition: 0.3s;

  &:hover .online-mv-window-action { opacity: 1; }

  &.mode-floating {
    width: min(390px, calc(100vw - 100px));
    top: 80px;
    right: 50px;
    transform: none;
  }

  &.mode-app-full {
    width: 100%;
    height: 100%;
    max-height: none;
    aspect-ratio: auto;
    // 原版不改变定位锚点：仍以 top/right 50% + translate 居中向四周展开。
    animation: online-mv-full-in 0.3s forwards;
  }
}

@keyframes online-mv-full-in {
  from { background-color: rgba(0, 0, 0, 0); }
  to { background-color: rgba(0, 0, 0, 1); }
}

.online-mv-media-shell,
.online-mv-media-host,
.online-mv-media-shell :deep(.plyr),
.online-mv-media-shell :deep(.plyr__video-wrapper),
.online-mv-media-shell :deep(video) {
  width: 100%;
  height: 100%;
}

.online-mv-media-shell {
  position: relative;
  background: black;
  overflow: hidden;
}

// video 是脚本手建的（没有 scoped 的 data-v 属性），必须用 :deep 才够得着
.online-mv-media-shell :deep(video) {
  display: block;
  object-fit: contain;
}

.online-mv-media-shell :deep(.plyr__video-wrapper) {
  padding-bottom: 0;
  background: black;
}

.online-mv-media-shell :deep(.plyr__poster) { background-size: contain; }

// Plyr 默认主色与图标同为白色；原版是白色控件底配黑色图标。
.online-mv-media-shell :deep(.plyr__control--overlaid),
.online-mv-media-shell :deep(.plyr--video .plyr__control:hover),
.online-mv-media-shell :deep(.plyr--video .plyr__control.plyr__tab-focus),
.online-mv-media-shell :deep(.plyr--video .plyr__control[aria-expanded='true']) {
  color: black;
}

.online-mv-status {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  color: white;
  background: linear-gradient(135deg, rgba(0, 0, 0, 0.92), rgba(20, 27, 29, 0.78));
  pointer-events: none;
}

.online-mv-status-code {
  font: 20px $font-en-title;
  letter-spacing: 0.18em;
}

.online-mv-status-text {
  font: 12px $font-cn-bold;
  color: rgba(255, 255, 255, 0.55);
}

.online-mv-retry {
  // 父层 .online-mv-status 为 pointer-events:none（状态文字不拦视频控件），按钮必须显式恢复可点，否则重试是摆设
  pointer-events: auto;
  margin-top: 10px;
  padding: 4px 16px;
  background: transparent;
  border: 1px solid rgba(255, 255, 255, 0.5);
  color: white;
  font: 12px $font-cn-bold;
  cursor: pointer;
  transition: all 0.3s cubic-bezier(0.3, 0, 0.12, 1);

  &:hover {
    background: white;
    color: black;
  }
}

.online-mv-window-action {
  position: absolute;
  padding: 0;
  border: 0;
  color: white;
  background: transparent;
  opacity: 0;
  cursor: pointer;
  transition: opacity 0.3s;
  z-index: 4;

  &:hover { opacity: 0.78; }
  svg { width: 100%; height: 100%; }
}

.online-mv-app-full {
  width: 28px;
  height: 28px;
  top: 50%;
  right: 15px;
  transform: translateY(-50%);
}

.online-mv-close {
  width: 25px;
  height: 25px;
  top: 15px;
  right: 15px;
}

.online-mv-floating-mask {
  position: absolute;
  inset: 0 0 18% 0;
  z-index: 3;
  background: linear-gradient(rgba(0, 0, 0, 0.25), transparent);
  opacity: 0;
  cursor: pointer;
  transition: opacity 0.2s;

  &:hover { opacity: 1; }
}
</style>
