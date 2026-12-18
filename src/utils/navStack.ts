import { ref, computed } from 'vue'

// 平台内二级导航历史栈（多级路由架构的第二级）
//
// 一级路由 = Vue Router + 浏览器历史（鼠标侧键原生驱动，零拦截代码）；二级路由 = 平台内部内容历史（歌单→歌手→专辑），不进 Vue Router、不碰 location.hash，由侧边栏 < > 按钮驱动。每个平台 store 各持一个实例，切平台互不串历史。
//
// push 语义与浏览器一致：在历史中段 push 会截断 forward 分支再追加。

export interface NavEntry {
  view: 'playlist' | 'album' | 'artist'
  // ID 统一 string（与 VM 层一致），平台 store 内部按需转数字
  id: string
}

export function createNavStack() {
  const entries = ref<NavEntry[]>([])
  const index = ref(-1)

  const current = computed(() => entries.value[index.value] ?? null)
  // 退到 -1 是合法的一步：那表示"什么都没选中"（推荐首页 / NONE 空状态）；它不是栈里的条目，但是栈能到达的位置，这样从首页点进去再退回来之后，前进还能原路回去。在栈底不能用清空历史来表达"回首页"，不然退一步就把前进链整个抹掉
  const canBack = computed(() => index.value >= 0)
  const canForward = computed(() => index.value < entries.value.length - 1)

  function push(entry: NavEntry) {
    // 重复点击当前条目不产生新历史（连点同一歌单不该吃掉 forward 分支）
    const cur = current.value
    if (cur && cur.view === entry.view && cur.id === entry.id) return
    // 截断 forward 分支再追加
    entries.value = entries.value.slice(0, index.value + 1)
    entries.value.push(entry)
    index.value = entries.value.length - 1
  }

  /** 后退一步，返回新的当前条目（无法后退返回 null） */
  function back(): NavEntry | null {
    if (!canBack.value) return null
    index.value--
    return current.value
  }

  /** 前进一步，返回新的当前条目（无法前进返回 null） */
  function forward(): NavEntry | null {
    if (!canForward.value) return null
    index.value++
    return current.value
  }

  /** 清空历史（登出三层清理的一部分） */
  function reset() {
    entries.value = []
    index.value = -1
  }

  return { entries, index, current, canBack, canForward, push, back, forward, reset }
}

export type NavStack = ReturnType<typeof createNavStack>
