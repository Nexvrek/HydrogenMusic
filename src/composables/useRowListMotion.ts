// 实例型 composable：每个列表独立编排视口交错入场与可视行离场
import { nextTick, onBeforeUnmount, ref, watch, type Ref } from 'vue'

const ROW_HEIGHT = 44
const ENTER_DURATION_MS = 600
const ENTER_INTERVAL_MS = 60
const SCROLL_IDLE_MS = 100
const RENDER_GUARD_MS = 34

interface EnteringRow {
  delayMs: number
  startAt: number
  endAt: number
  revision: number
}

export function useRowListMotion(
  length: () => number,
  scrollEl: Ref<HTMLElement | null>,
  loading: () => boolean = () => false,
  identity: () => unknown = () => undefined,
) {
  const entrancePending = ref(false)
  const entranceActive = ref(false)
  const settledBefore = ref(0)
  const startedBefore = ref(0)
  const enteringRows = ref(new Map<number, EnteringRow>())
  let entranceArmed = true
  let entranceGen = 0
  let entranceTimer: ReturnType<typeof setTimeout> | null = null
  let scrollFrame: number | null = null
  let lastScrollAt = 0
  let boundScrollEl: HTMLElement | null = null
  let resizeObserver: ResizeObserver | null = null
  let removalRange: { start: number; end: number } | null = null

  function clearEntranceTimer() {
    if (!entranceTimer) return
    clearTimeout(entranceTimer)
    entranceTimer = null
  }

  function resetEntrance() {
    entranceGen += 1
    entrancePending.value = false
    entranceActive.value = false
    settledBefore.value = 0
    startedBefore.value = 0
    enteringRows.value = new Map()
    clearEntranceTimer()
    if (scrollFrame !== null) {
      cancelAnimationFrame(scrollFrame)
      scrollFrame = null
    }
  }

  function finishEntrance(gen: number) {
    if (gen !== entranceGen) return
    entranceActive.value = false
    enteringRows.value = new Map()
    entranceTimer = null
  }

  function scheduleEntranceFinish(gen: number) {
    clearEntranceTimer()
    const now = performance.now()
    let finishAt = lastScrollAt + SCROLL_IDLE_MS
    for (const row of enteringRows.value.values()) finishAt = Math.max(finishAt, row.endAt)
    entranceTimer = setTimeout(() => {
      entranceTimer = null
      if (gen !== entranceGen || !entranceActive.value) return
      // 滚动事件会先更新 lastScrollAt，哪怕这一帧的视口同步还没跑也不能提前结算
      if (scrollFrame !== null || performance.now() < finishAt) {
        scheduleEntranceFinish(gen)
        return
      }
      finishEntrance(gen)
    }, Math.max(0, finishAt - now))
  }

  function visibleRange() {
    const el = scrollEl.value
    const start = el ? Math.floor(el.scrollTop / ROW_HEIGHT) : 0
    const end = el ? Math.max(1, Math.ceil((el.scrollTop + el.clientHeight) / ROW_HEIGHT)) : 1
    return {
      start: Math.min(start, Math.max(0, length() - 1)),
      end: Math.min(length(), end),
    }
  }

  function reconcileEntrance(gen: number, rebaseDelayed = false) {
    if (gen !== entranceGen || !entranceActive.value) return

    const now = performance.now()
    const { start, end } = visibleRange()
    // 上方完成边界只向下推进，往回滚时已经看过的行不会重新入场
    settledBefore.value = Math.max(settledBefore.value, start)

    const previousRows = enteringRows.value
    for (const [index, row] of previousRows) {
      if (row.startAt <= now) startedBefore.value = Math.max(startedBefore.value, index + 1)
    }
    const nextRows = new Map<number, EnteringRow>()
    for (const [index, row] of previousRows) {
      // 只有真实滚动才把仍在 delay 的行按新视口重排。ResizeObserver 首次观察也会异步回调，如果它重排时间线，就会在首屏中途凭空切出第二批斜线
      if (index >= start && index < end && (!rebaseDelayed || row.startAt <= now)) {
        nextRows.set(index, row)
      }
    }
    let previousStartAt = now - ENTER_INTERVAL_MS
    for (let index = Math.max(start, settledBefore.value, startedBefore.value); index < end; index += 1) {
      const existing = nextRows.get(index)
      if (existing) {
        previousStartAt = Math.max(previousStartAt, existing.startAt)
        continue
      }
      const startAt = Math.max(now, previousStartAt + ENTER_INTERVAL_MS)
      const delayMs = Math.max(0, startAt - now)
      const previous = previousRows.get(index)
      nextRows.set(index, {
        delayMs,
        startAt,
        endAt: startAt + ENTER_DURATION_MS + RENDER_GUARD_MS,
        revision: previous ? previous.revision + 1 : 0,
      })
      previousStartAt = startAt
    }
    enteringRows.value = nextRows
    scheduleEntranceFinish(gen)
  }

  function onScroll() {
    if (!entranceActive.value) return
    lastScrollAt = performance.now()
    clearEntranceTimer()
    if (scrollFrame !== null) return
    scrollFrame = requestAnimationFrame(() => {
      scrollFrame = null
      reconcileEntrance(entranceGen, true)
    })
  }

  function bindScrollEl(el: HTMLElement | null) {
    boundScrollEl?.removeEventListener('scroll', onScroll)
    resizeObserver?.disconnect()
    resizeObserver = null
    boundScrollEl = el
    boundScrollEl?.addEventListener('scroll', onScroll, { passive: true })
    if (boundScrollEl) {
      resizeObserver = new ResizeObserver(() => reconcileEntrance(entranceGen))
      resizeObserver.observe(boundScrollEl)
    }
  }

  async function startEntrance() {
    const gen = ++entranceGen
    entrancePending.value = true
    entranceActive.value = false
    settledBefore.value = 0
    startedBefore.value = 0
    enteringRows.value = new Map()
    clearEntranceTimer()
    await nextTick()
    if (gen !== entranceGen) return

    entranceActive.value = true
    lastScrollAt = performance.now()
    reconcileEntrance(gen)
    entrancePending.value = false
  }

  function prepareRemoval(el: Element) {
    if (!removalRange) {
      const scroll = scrollEl.value
      const start = scroll ? Math.floor(scroll.scrollTop / ROW_HEIGHT) : 0
      const end = scroll ? Math.ceil((scroll.scrollTop + scroll.clientHeight) / ROW_HEIGHT) : 1
      removalRange = { start, end }
      queueMicrotask(() => { removalRange = null })
    }

    const index = Number((el as HTMLElement).dataset.rowIndex)
    if (Number.isInteger(index) && index >= removalRange.start && index < removalRange.end) {
      el.classList.add('row-remove-motion')
    }
  }

  function clearRemoval(el: Element) {
    el.classList.remove('row-remove-motion')
  }

  watch(
    () => [length(), loading(), identity()] as const,
    ([currentLength, currentLoading, currentIdentity], previous) => {
      if (previous && currentIdentity !== previous[2]) {
        resetEntrance()
        entranceArmed = true
      }
      if (currentLength === 0) {
        entranceArmed = true
        resetEntrance()
        return
      }
      // 行被移除后索引会整体前移，继续按旧索引播放会把状态带到别的歌曲
      if (entranceActive.value && previous && currentIdentity === previous[2] && currentLength < previous[0]) {
        finishEntrance(entranceGen)
        return
      }
      if (!currentLoading && entranceArmed) {
        entranceArmed = false
        void startEntrance()
        return
      }
      if (entranceActive.value) void nextTick().then(() => reconcileEntrance(entranceGen))
    },
    { immediate: true },
  )

  watch(scrollEl, bindScrollEl, { immediate: true })

  onBeforeUnmount(() => {
    bindScrollEl(null)
    resetEntrance()
  })

  function isEntering(index: number) {
    return enteringRows.value.has(index)
  }

  function isWaiting(index: number) {
    return entranceActive.value
      && index >= settledBefore.value
      && index >= startedBefore.value
      && !enteringRows.value.has(index)
  }

  function isAlternateEntrance(index: number) {
    return (enteringRows.value.get(index)?.revision ?? 0) % 2 === 1
  }

  function entranceStyle(index: number) {
    const row = enteringRows.value.get(index)
    return row
      ? { '--row-enter-delay': `${row.delayMs / 1000}s` }
      : undefined
  }

  return {
    entrancePending,
    entranceActive,
    isEntering,
    isWaiting,
    isAlternateEntrance,
    entranceStyle,
    prepareRemoval,
    clearRemoval,
  }
}
