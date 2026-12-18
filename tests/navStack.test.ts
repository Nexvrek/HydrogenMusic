import { describe, it, expect } from 'vitest'
import { createNavStack, type NavEntry } from '@/utils/navStack'

// NavEntry.id 为 string（与 VM 层统一）
const pl = (id: string): NavEntry => ({ view: 'playlist', id })
const ar = (id: string): NavEntry => ({ view: 'artist', id })
const al = (id: string): NavEntry => ({ view: 'album', id })

describe('createNavStack', () => {
  it('初始为空：无 current、不可前进后退', () => {
    const nav = createNavStack()
    expect(nav.current.value).toBe(null)
    expect(nav.canBack.value).toBe(false)
    expect(nav.canForward.value).toBe(false)
    expect(nav.back()).toBe(null)
    expect(nav.forward()).toBe(null)
  })

  it('push 推进历史，current 是栈顶', () => {
    const nav = createNavStack()
    nav.push(pl('1'))
    nav.push(ar('2'))
    expect(nav.current.value).toEqual(ar('2'))
    expect(nav.canBack.value).toBe(true)
    expect(nav.canForward.value).toBe(false)
  })

  it('back/forward 沿历史移动并返回新 current', () => {
    const nav = createNavStack()
    nav.push(pl('1'))
    nav.push(ar('2'))
    nav.push(al('3'))
    expect(nav.back()).toEqual(ar('2'))
    expect(nav.back()).toEqual(pl('1'))
    // 第一项之外还有一格：未选中态。它不是栈里的条目，但栈能退到那里
    expect(nav.canBack.value).toBe(true)
    expect(nav.forward()).toEqual(ar('2'))
    expect(nav.canForward.value).toBe(true)
    expect(nav.forward()).toEqual(al('3'))
    expect(nav.forward()).toBe(null)
  })

  // 从未选中态点进去、再退回来之后，前进要能原路回去。
  // "回到未选中"不能靠清空历史实现，否则退一步就把前进链整个抹掉了
  it('退到未选中态后仍可前进回原处', () => {
    const nav = createNavStack()
    nav.push(pl('1'))
    nav.push(al('2'))

    expect(nav.back()).toEqual(pl('1'))
    expect(nav.back()).toBe(null) // 退到未选中态，没有要加载的条目
    expect(nav.current.value).toBe(null)
    expect(nav.canBack.value).toBe(false) // 到底了
    expect(nav.canForward.value).toBe(true)

    expect(nav.forward()).toEqual(pl('1'))
    expect(nav.forward()).toEqual(al('2'))
  })

  it('历史中段 push 截断 forward 分支（与浏览器语义一致）', () => {
    const nav = createNavStack()
    nav.push(pl('1'))
    nav.push(ar('2'))
    nav.push(al('3'))
    nav.back() // → ar('2')
    nav.push(pl('9')) // 截断 al('3')
    expect(nav.current.value).toEqual(pl('9'))
    expect(nav.canForward.value).toBe(false)
    expect(nav.entries.value).toEqual([pl('1'), ar('2'), pl('9')])
  })

  it('重复 push 当前条目不产生新历史、不截断 forward', () => {
    const nav = createNavStack()
    nav.push(pl('1'))
    nav.push(ar('2'))
    nav.back() // → pl('1')
    nav.push(pl('1')) // 连点当前
    expect(nav.entries.value.length).toBe(2)
    expect(nav.canForward.value).toBe(true) // forward 分支未被吃掉
  })

  it('reset 清空历史', () => {
    const nav = createNavStack()
    nav.push(pl('1'))
    nav.push(ar('2'))
    nav.reset()
    expect(nav.current.value).toBe(null)
    expect(nav.entries.value.length).toBe(0)
    expect(nav.canBack.value).toBe(false)
  })
})
