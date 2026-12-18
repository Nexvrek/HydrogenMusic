import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, type EffectScope } from 'vue'
import { BANNER_INTERVAL_MS, BANNER_STEP_CQW, useBannerCarousel } from '@/composables/useBannerCarousel'

/** 在独立作用域里起一份轮播，用 scope.stop() 模拟组件卸载时的作用域清理 */
function mount(count: number): { scope: EffectScope; carousel: ReturnType<typeof useBannerCarousel> } {
  const scope = effectScope()
  const carousel = scope.run(() => useBannerCarousel(() => count))!
  return { scope, carousel }
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('推荐页轮播', () => {
  // 作用域清理后即使收到迟到的 begin 或点选调用，也不能再起没人收的 interval
  it('作用域停掉之后 begin 不再起任何定时器', () => {
    const { scope, carousel } = mount(3)
    scope.stop()

    carousel.begin()
    carousel.selectBanner(1)

    expect(vi.getTimerCount()).toBe(0)
    vi.advanceTimersByTime(BANNER_INTERVAL_MS * 3)
    expect(carousel.bannerIndex.value).toBe(0)
    expect(carousel.bannerOffset.value).toBe(0)
  })

  it('作用域停掉时把在跑的定时器一起清掉', () => {
    const { scope, carousel } = mount(3)
    carousel.begin()
    expect(vi.getTimerCount()).toBeGreaterThan(0)

    scope.stop()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('走到复制品之后无过渡跳回真正的第一张', () => {
    const { scope, carousel } = mount(3)
    carousel.selectBanner(2)
    carousel.selectBanner(3) // 第一张的复制品

    expect(carousel.bannerIndex.value).toBe(0)
    expect(carousel.bannerOffset.value).toBe(3 * BANNER_STEP_CQW)
    vi.advanceTimersByTime(800)
    expect(carousel.bannerOffset.value).toBe(0)
    expect(carousel.bannerTransition.value).toBe(0)
    scope.stop()
  })

  // 旧的接缝收尾到点会把位移强行归零：图片跳回第一张，指示条却停在用户刚选的那张
  it('等接缝期间点别的指示条，接缝收尾不再覆盖新的选择', () => {
    const { scope, carousel } = mount(3)
    carousel.selectBanner(3)
    vi.advanceTimersByTime(300)
    carousel.selectBanner(1)
    vi.advanceTimersByTime(1000)

    expect(carousel.bannerIndex.value).toBe(1)
    expect(carousel.bannerOffset.value).toBe(1 * BANNER_STEP_CQW)
    scope.stop()
  })

  it('等接缝期间点第一张：留在复制品上照常收尾，不倒着滑回去', () => {
    const { scope, carousel } = mount(3)
    carousel.selectBanner(3)
    vi.advanceTimersByTime(300)
    carousel.selectBanner(0)

    // 位移目标仍是末尾的复制品，没有用 0.8s 过渡倒滑过整排图回到真正的第一张
    expect(carousel.bannerOffset.value).toBe(3 * BANNER_STEP_CQW)
    expect(carousel.bannerIndex.value).toBe(0)
    vi.advanceTimersByTime(800)
    expect(carousel.bannerOffset.value).toBe(0)
    expect(carousel.bannerTransition.value).toBe(0)
    scope.stop()
  })

  it('只有一张时不轮转', () => {
    const { scope, carousel } = mount(1)
    carousel.begin()
    vi.advanceTimersByTime(BANNER_INTERVAL_MS * 2)
    expect(carousel.bannerIndex.value).toBe(0)
    expect(carousel.bannerOffset.value).toBe(0)
    scope.stop()
  })
})
