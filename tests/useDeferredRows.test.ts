import { describe, expect, it, vi } from 'vitest'
import { nextTick, ref } from 'vue'
import { useDeferredRows } from '@/composables/useDeferredRows'

vi.stubGlobal('ResizeObserver', class {
  observe() {}
  disconnect() {}
})

function fakeScrollEl() {
  return {
    scrollTop: 0,
    clientHeight: 800,
    addEventListener() {},
    removeEventListener() {},
  } as unknown as HTMLElement
}

describe('useDeferredRows 放行数', () => {
  it('初始放行数不超过首屏批与列表长度', () => {
    const total = ref(300)
    const { renderCount } = useDeferredRows(() => total.value, ref(fakeScrollEl()))
    expect(renderCount.value).toBe(40)

    const short = ref(3)
    const { renderCount: shortCount } = useDeferredRows(() => short.value, ref(fakeScrollEl()))
    expect(shortCount.value).toBe(3)
  })

  // 清过滤后仅第一行有入场动画的回归：短列表状态挂载（过滤 1 首）放行数=1，列表变长时若只靠空闲批补，入场动画按已放行的 1 行排布、空闲批又被动画 hold 挡住，其余行全在动画结束后无动画直接显示。首屏批必须同步放行
  it('列表变长时首屏批同步放行，不等空闲帧', async () => {
    const total = ref(1)
    const { renderCount } = useDeferredRows(() => total.value, ref(fakeScrollEl()), () => true)
    expect(renderCount.value).toBe(1)

    total.value = 320
    await nextTick()
    expect(renderCount.value).toBe(40)
  })

  it('列表收缩时放行数收回首屏批位置，恢复全量不一次性挂载', async () => {
    const total = ref(300)
    const hold = ref(false)
    const { renderCount } = useDeferredRows(() => total.value, ref(fakeScrollEl()), () => hold.value)
    // 空闲批放行到全量（node 环境退到宏任务，等几轮）
    for (let i = 0; i < 6 && renderCount.value < 300; i++) {
      await new Promise(r => setTimeout(r, 5))
    }
    expect(renderCount.value).toBe(300)

    total.value = 20
    await nextTick()
    expect(renderCount.value).toBe(40)

    hold.value = true
    total.value = 300
    await nextTick()
    // 首屏已在位（40 行），hold 期间不再放行更多
    expect(renderCount.value).toBe(40)
  })
})
