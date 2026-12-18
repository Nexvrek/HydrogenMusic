// 实例型 composable：大列表分帧挂载。切进大歌单时 v-for 一次性创建全部行 DOM，换页动画首帧前的主线程会被挂载和首次布局挡住几十到几百毫秒，观感就是先卡一下。
// 这里首帧只放行首屏加缓冲的行数，其余行在空闲帧分批放行；未放行部分由调用方用占位块撑住总高度，滚动条比例不跳。视口外的行本来就在入场编排里隐形待命，分批放行对观感没有影响。
import { onBeforeUnmount, ref, watch, type Ref } from 'vue'

const INITIAL_ROWS = 40
const BATCH_ROWS = 200
// 与行高一致（useRowListMotion 同值），滚动需求按它换算行号
const ROW_HEIGHT = 44
// requestIdleCallback 在用户持续交互时可能迟迟不来，给保底触发上限，千行级列表也能在一秒内全量就位
const IDLE_TIMEOUT_MS = 200

// 测试环境（node）没有 requestIdleCallback 也没有 window，退到裸 setTimeout；WebView2 一直有 requestIdleCallback
const scheduleIdle = typeof requestIdleCallback === 'function'
  ? (cb: () => void) => requestIdleCallback(cb, { timeout: IDLE_TIMEOUT_MS })
  : (cb: () => void) => setTimeout(cb, 0) as unknown as number
const cancelIdle = typeof cancelIdleCallback === 'function'
  ? (handle: number) => cancelIdleCallback(handle)
  : (handle: number) => clearTimeout(handle)

export function useDeferredRows(
  total: () => number,
  scrollEl: Ref<HTMLElement | null>,
  // 放行让路信号：为真时本轮空闲帧不挂载、下一轮再查（轮询式等待）。入场动画期间插行会把布局和 patch 撞在动画帧上，一次前置卡变成全程掉帧，比不分帧还难受，必须等动画放完再补
  hold: () => boolean = () => false,
) {
  const renderCount = ref(Math.min(INITIAL_ROWS, total()))
  let idleHandle = 0
  let boundEl: HTMLElement | null = null

  function pump() {
    if (idleHandle || renderCount.value >= total()) return
    idleHandle = scheduleIdle(() => {
      idleHandle = 0
      if (hold()) {
        pump()
        return
      }
      renderCount.value = Math.min(renderCount.value + BATCH_ROWS, total())
      pump()
    })
  }

  // 滚动逼近未放行边界时按视口底沿的行需求同步放行（多带一批缓冲），拉条直接拖到深处不用等空闲帧，不给用户看到占位空白
  function onScroll() {
    const el = scrollEl.value
    if (!el || renderCount.value >= total()) return
    const needed = Math.ceil((el.scrollTop + el.clientHeight) / ROW_HEIGHT) + BATCH_ROWS
    if (needed > renderCount.value) renderCount.value = Math.min(needed, total())
  }

  function bindScrollEl(el: HTMLElement | null) {
    boundEl?.removeEventListener('scroll', onScroll)
    boundEl = el
    boundEl?.addEventListener('scroll', onScroll, { passive: true })
  }

  watch(scrollEl, bindScrollEl, { immediate: true })

  watch(total, (now, before) => {
    // 列表收缩（过滤/搜索）时把放行数一起收回来：不收的话清空搜索恢复全量时会按旧放行数一次性挂载全部行，分帧就失效了。小幅删除也走这条，公式对两种情况都安全（收到不小于首屏批的位置）
    if (now < before) {
      renderCount.value = Math.min(renderCount.value, Math.max(now, INITIAL_ROWS))
    } else if (renderCount.value < INITIAL_ROWS) {
      // 变长时首屏批同步放行，不等空闲帧：在短列表状态挂载的组件放行数可能只有几行，入场动画按已放行行数排布、空闲补批又被动画 hold 挡着，不同步补的话动画只有那几行，其余全在动画结束后无动画直接显示
      renderCount.value = Math.min(INITIAL_ROWS, now)
    }
    pump()
  })

  pump()

  onBeforeUnmount(() => {
    bindScrollEl(null)
    if (idleHandle) {
      cancelIdle(idleHandle)
      idleHandle = 0
    }
  })

  return { renderCount }
}
