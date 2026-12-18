// 实例型 composable：推荐首页的位移式轮播，每次调用一份独立状态。
//
// 图横排一行，整行左移一格换一张。末尾复制第一张，走到复制品那里之后关掉过渡瞬间跳回真正的第一张，接缝看不出来。
// 右上角那个方块是这一张的倒计时：黑块从中心撑开、末尾闪几下，整块在计时重新开始时翻转。
//
// 定时器全归这里管，随所在作用域一起清掉（在组件 setup 里调用时随组件卸载清理）；清理后不再更新轮播状态或起定时器，免得迟到的推荐请求起一个没人收的 interval，一直空跑到程序退出
import { onScopeDispose, ref } from 'vue'

/** 每张图占的宽度，单位 cqw（模板里按容器宽度换算位移） */
export const BANNER_STEP_CQW = 35
/** 每张停留多久 */
export const BANNER_INTERVAL_MS = 3000
/** 换一张的位移过渡时长，接缝收尾要等它走完 */
const BANNER_SLIDE_MS = 800

export function useBannerCarousel(count: () => number) {
  const bannerIndex = ref(0)
  const bannerOffset = ref(0)
  /** 位移过渡秒数，跳回第一张那一下是 0 */
  const bannerTransition = ref(0)
  const timerFlip = ref(false)
  const timerFilling = ref(false)

  let rotateTimer: ReturnType<typeof setInterval> | null = null
  let seamTimer: ReturnType<typeof setTimeout> | null = null
  let flipTimer: ReturnType<typeof setTimeout> | null = null
  let fillTimer: ReturnType<typeof setTimeout> | null = null
  let disposed = false

  function restartTimerBlock() {
    if (disposed) return
    if (flipTimer) clearTimeout(flipTimer)
    if (fillTimer) clearTimeout(fillTimer)
    timerFlip.value = false
    timerFilling.value = false
    // 延后 16ms 再置位，让动画 class 的摘除和挂回错开；定时延后不保证中间一定有一帧绘制
    flipTimer = setTimeout(() => {
      timerFlip.value = true
      timerFilling.value = true
      flipTimer = setTimeout(() => { timerFlip.value = false }, 900)
    }, 16)
    fillTimer = setTimeout(() => { timerFilling.value = false }, BANNER_INTERVAL_MS - 100)
  }

  function goBanner(target: number) {
    if (disposed) return
    const length = count()
    // 新的一次操作接管画面：还挂着的接缝收尾属于上一次操作。不撤掉的话它到点会把位移强行归零，图片跳回第一张，指示条却停在用户刚选的那张
    const onSeam = seamTimer !== null
    if (seamTimer) {
      clearTimeout(seamTimer)
      seamTimer = null
    }
    // 正停在第一张的复制品上时又选了第一张：留在复制品上重新等接缝，别倒着滑过整排图回到真正的第一张
    const index = onSeam && target === 0 ? length : target
    bannerTransition.value = BANNER_SLIDE_MS / 1000
    bannerOffset.value = index * BANNER_STEP_CQW
    bannerIndex.value = index >= length ? 0 : index
    restartTimerBlock()
    if (index >= length) {
      // 停在那张复制品上，等过渡走完再无过渡地跳回真正的第一张
      seamTimer = setTimeout(() => {
        seamTimer = null
        bannerTransition.value = 0
        bannerOffset.value = 0
      }, BANNER_SLIDE_MS)
    }
  }

  function stopBannerRotation() {
    if (rotateTimer) {
      clearInterval(rotateTimer)
      rotateTimer = null
    }
  }

  function startBannerRotation() {
    stopBannerRotation()
    if (disposed || count() <= 1) return
    rotateTimer = setInterval(() => goBanner(bannerIndex.value + 1), BANNER_INTERVAL_MS)
  }

  /** 点选下方的条：跳过去并把这一轮的计时重新起算 */
  function selectBanner(index: number) {
    goBanner(index)
    startBannerRotation()
  }

  /** 轮播图第一次就绪：起倒计时与轮转 */
  function begin() {
    restartTimerBlock()
    startBannerRotation()
  }

  onScopeDispose(() => {
    disposed = true
    stopBannerRotation()
    if (seamTimer) clearTimeout(seamTimer)
    if (flipTimer) clearTimeout(flipTimer)
    if (fillTimer) clearTimeout(fillTimer)
    seamTimer = null
    flipTimer = null
    fillTimer = null
  })

  return {
    bannerIndex,
    bannerOffset,
    bannerTransition,
    timerFlip,
    timerFilling,
    begin,
    selectBanner,
    startBannerRotation,
    stopBannerRotation,
  }
}
