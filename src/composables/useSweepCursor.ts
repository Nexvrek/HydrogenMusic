// 实例型 composable：让一组行共用一块 hover 黑块，行与行之间是平移过去的。
//
// 每行各扫各的话（hover-sweep 那套纯 CSS 效果），换行时上一行收回、下一行重扫，是两次互不相干的动画。这里把黑块提成一个逻辑上的游标：进出这组行仍走各自的水平扫，行间切换只挪游标区间，看着就是同一块黑条竖着滑过去。
//
// 坐标是唯一真源，裁剪换算全在 CSS：容器上写 --cursor-top/--cursor-bottom（游标在内容坐标系里的区间），每行写自己的 --item-top/--item-bottom，行的蒙版层按两者差值算出本行的局部裁剪区间。游标不在某行范围内时算出的矩形高度为零，那行自然不可见；跨在两行之间时上下两行各露自己那一截，拼起来就是一块连续的黑条。
//
// 行坐标的缓存是为了让 hover 不碰布局：每挪一行重量一次整队，几百首时就是一路强制重排。
// 但几百行的列表真正卡的是滚动渲染，那得靠使用方自己少铺行（播放队列是虚拟滚动）。
import { onBeforeUnmount, watch, type Ref } from 'vue'

// 水平扫的时长，与样式里 $cursor-sweep 保持一致：扫完才把过渡换成平移那条曲线，收回也按它计时（这段时间内鼠标回来算接着走，不算重新进场）
const SWEEP_MS = 200
// 脱手的行自己收回时用的曲线，与样式里 $cursor-sweep 同一条
const SWEEP_EASING = 'cubic-bezier(0.3, 0, 0.12, 1)'
// 行间平移的时长与曲线，与样式里 $cursor-glide 保持一致（脱手那块并入共享黑条时也走这条，看着与正常 hover 平移一样）
const GLIDE_MS = 350
const GLIDE_EASING = 'cubic-bezier(0.1, 1, 0.2, 1)'
// 程序触发的闪烁（flash）总时长，与样式里 $cursor-flash 保持一致
const FLASH_MS = 1200

export function useSweepCursor(containerRef: Ref<HTMLElement | null>, itemSelector: string) {
  // 游标当前落在哪一行。收回期间仍指着旧行，鼠标折回来就从那儿接着走
  let current: HTMLElement | null = null
  // 黑块是不是展开着。与 current 分开记：收回途中两者状态不同
  let live = false
  let sweepTimer = 0
  let leaveTimer = 0
  let flashTimer = 0
  // 被占住的行（设置页下拉菜单开着的那一行）。占用期间黑条钉在它上面，鼠标路过别的行、移出整片区域都不跟：菜单盖在下面几行上，往菜单挪的路上必然扫过下一行，跟过去的话菜单还开着、黑条已经在别处，两边说的不是同一行
  let held: HTMLElement | null = null
  // 脱手的行：从共享黑条上摘下来、自己拿着一块黑独立收场的行（见 detach）。可以同时有几行在各自收场，互不干扰，也不耽误共享黑条去别的行
  // adopted = 鼠标又回到这一行、共享黑条正滑过来接管，脱手那块撑到黑条到位为止
  // merging = 正在平移并入共享黑条（见 mergeInto），途经的行也临时登记在这里
  const detached = new Map<HTMLElement, { mask: HTMLElement; timer: number; adopted: boolean; merging: boolean }>()

  // 量过的行。布局没变就不重量：每挪一行把整队重量一遍的话，几百首的队列每次都是几百次 rect 读取加几百次样式写入，快速划过去就是一路强制布局
  let items: HTMLElement[] = []
  let measured = new Set<HTMLElement>()
  let metricsValid = false
  let observer: ResizeObserver | null = null

  // 游标值写在容器上，靠继承让每一行都随时知道它在哪。
  //
  // 不能只写给游标附近那几行来省样式重算：一行刚被划进范围时它此前从没拿到过游标值，浏览器拿默认的 0px 当过渡起点，于是它要从"游标在列表最顶上"一路插值到"游标在我这儿"，九成时间都在元素外面看不见，全挤在最后一瞬间弹出来，看着就是每行各自闪一下，而不是一块黑条滑过去。要省也得先按上一次的游标位置定稿再过渡，为那点开销不值当。真正贵的是矩形测量，那个由下面的缓存挡着

  // 内容坐标系 = 相对容器上边缘的偏移。容器与行同在一个滚动上下文里，两个矩形一起随滚动移动，差值与滚动位置无关，所以滚动不必重量。不用 offsetTop：带 position 的分组（插件区）会把它的基准换成自己，同一份坐标系里混进两套原点
  function measure(container: HTMLElement) {
    items = Array.from(container.querySelectorAll<HTMLElement>(itemSelector))
    measured = new Set(items)
    const base = container.getBoundingClientRect().top
    // 先全部读再全部写。读写交替的话，每次写完样式都会让下一次读重新触发布局
    const rects = items.map(item => item.getBoundingClientRect())
    items.forEach((item, index) => {
      item.style.setProperty('--item-top', `${rects[index].top - base}px`)
      item.style.setProperty('--item-bottom', `${rects[index].bottom - base}px`)
    })
    metricsValid = true
  }

  // 行增删或行高变化都会改容器高度，交给 ResizeObserver 认。它认不出的只剩"一增一删且高度正好不变"，那种情况下目标行没量过，下面这条也会把它兜住
  function ensureMetrics(container: HTMLElement, target: HTMLElement) {
    if (metricsValid && measured.has(target)) return
    measure(container)
    // 重量之后坐标系可能整个挪了：虚拟滚动会换掉铺出来的那批行，上方留白一变，同一行量出来的偏移就跟上次不是一个数。游标记的是上一次的旧坐标，不跟着换算的话它在新坐标里落到别的行上，黑条就从那个错位置追过来。
    // 这一下必须无过渡：修的是记账不是位置，视觉上本来就不该动
    if (!current || !measured.has(current)) return
    container.classList.add('cursor-jump')
    setCursorRange(container, current)
    void container.offsetHeight
    container.classList.remove('cursor-jump')
  }

  // 这一行的位置在 measure 那会儿就量过、写进它自己的 --item-top/bottom 了，直接取。
  //
  // 别在这里读 getBoundingClientRect：上一次写游标变量已经让整列的样式失效，读布局会逼浏览器当场把那一整轮重算跑完才肯给你矩形，每挪一行来一次。性能面板里那条"强制的重排"就是它，而且代价全记在渲染上、脚本耗时里看不见
  function setCursorRange(container: HTMLElement, item: HTMLElement) {
    container.style.setProperty('--cursor-top', item.style.getPropertyValue('--item-top'))
    container.style.setProperty('--cursor-bottom', item.style.getPropertyValue('--item-bottom'))
  }

  function onMouseOver(e: MouseEvent) {
    const container = containerRef.value
    if (!container) return
    const target = (e.target as Element | null)?.closest<HTMLElement>(itemSelector) ?? null
    // 落在分节标题、行间空白或禁用行（pointer-events 关掉的那些）上：游标留在原处等下一行，不当作离开这组行
    if (!target || !container.contains(target)) return
    // 被占住（下拉菜单开着）时黑条钉在那一行，路过别的行不跟
    if (held) return
    // 鼠标一进来闪烁就让位：黑块停在闪的那一行、不透明度回满，再照常平移到鼠标所在行
    cancelFlash(container)
    // 正在并入途中的行不接管，让它滑完；共享黑条照常去鼠标那一行
    if (detached.get(target)?.merging === false) {
      adopt(container, target, e)
      return
    }
    // 刚被接管、还在等黑条滑到位的脱手行：鼠标又走了，不必再撑着
    for (const [item, entry] of detached) {
      if (entry.adopted) dropDetached(item)
    }
    moveTo(container, target, e)
  }

  // 把黑块带到目标行：已在场就平移，不在场就瞬移到那一行再水平扫入。e 只用来判扫入方向，程序触发（释放占用）时没有鼠标事件，沿用上一次的方向
  function moveTo(container: HTMLElement, target: HTMLElement, e: MouseEvent | null) {
    // 同一行且黑块已经展开着才是真的无事可做；收回途中折回同一行要重新展开
    if (target === current && live) return

    ensureMetrics(container, target)
    window.clearTimeout(sweepTimer)
    window.clearTimeout(leaveTimer)
    if (current) {
      // 已在场：只挪区间，途经的行各露自己那一截，看着是一块黑条平移过去。
      // 入场还没扫完就换行的话立刻交给平移曲线，否则两头慢的扫过曲线会去追鼠标。
      // 收回没跑完就折回来也走这条路：从半截状态接着平移补齐，不是瞬移到新行重来
      container.classList.remove('cursor-sweep')
      container.classList.add('cursor-live')
      setCursorRange(container, target)
    } else {
      // 入场：先把区间瞬移到目标行，再开水平扫入。两件事一起插值的话黑块会一边从左展开一边纵向补齐，斜着长出来；瞬移这一下水平还是收起的，看不见
      container.classList.add('cursor-sweep')
      container.classList.add('cursor-jump')
      if (e) markSide(container, e)
      setCursorRange(container, target)
      // 读一次布局，让上面那次赋值在无过渡状态下定稿。少了它，移除 class 与赋值会并进同一次样式计算，等于没禁过渡
      void container.offsetHeight
      container.classList.remove('cursor-jump')
      container.classList.add('cursor-live')
      sweepTimer = window.setTimeout(() => container.classList.remove('cursor-sweep'), SWEEP_MS)
    }
    current = target
    live = true
  }

  // 黑块收起时贴哪一侧：进出点落在容器左半边就贴左、右半边就贴右，看着是从离鼠标近的那条竖边长出来又缩回去。从上下方进出的同样按横坐标判，没有单独的上下扫
  function markSide(container: HTMLElement, e: MouseEvent) {
    const rect = container.getBoundingClientRect()
    container.classList.toggle('cursor-right', e.clientX >= rect.left + rect.width / 2)
  }

  function onMouseLeave(e: MouseEvent) {
    const container = containerRef.value
    if (!container) return
    // 被占住时移出也不收，由调用方决定什么时候放
    if (held) return
    collapse(container, e)
  }

  function collapse(container: HTMLElement, e: MouseEvent | null) {
    // 只收水平那一维，游标区间留在原处：其余行的裁剪高度本来就是零，收回过程中不会冒出来，当前行的上下缩进都是零、收的就是纯水平那一下
    cancelFlash(container)
    window.clearTimeout(sweepTimer)
    container.classList.add('cursor-sweep')
    if (e) markSide(container, e)
    container.classList.remove('cursor-live')
    live = false
    // 收回这段时间内鼠标折回来的话接着从当前位置走，别当成重新进场：那会把半截黑块在旧行瞬间抹掉、又在新行凭空冒出来
    leaveTimer = window.setTimeout(() => { current = null }, SWEEP_MS)
  }

  // 程序触发的提示：黑块直接出现在指定行上，不透明度淡入淡出闪两下后消失（设置页搜索命中用）。
  // 共用上面那套状态而不是合成鼠标事件：闪烁期间 current 指着这一行、live 为真，鼠标这时进来就和"黑块本来就停在这一行"一样，从这里平移过去
  function flash(item: HTMLElement) {
    const container = containerRef.value
    if (!container || !container.contains(item)) return
    window.clearTimeout(sweepTimer)
    window.clearTimeout(leaveTimer)
    cancelFlash(container)
    ensureMetrics(container, item)
    // 不走水平扫：瞬移到这一行并直接铺满，出现与消失全交给不透明度动画。动画从 0 起步，所以铺满那一下看不见
    container.classList.remove('cursor-sweep')
    container.classList.add('cursor-jump')
    container.classList.add('cursor-flash')
    container.classList.add('cursor-live')
    setCursorRange(container, item)
    void container.offsetHeight
    container.classList.remove('cursor-jump')
    current = item
    live = true
    flashTimer = window.setTimeout(() => finishFlash(container), FLASH_MS)
  }

  function finishFlash(container: HTMLElement) {
    // 闪完鼠标恰好停在某一行上（按回车时鼠标就在列表里，且一直没动）：交还给那一行，别把正 hover 着的行晾成没有黑条
    const hovered = items.find(item => item.matches(':hover')) ?? null
    container.classList.add('cursor-jump')
    container.classList.remove('cursor-flash')
    if (hovered) {
      setCursorRange(container, hovered)
      current = hovered
    } else {
      container.classList.remove('cursor-live')
      current = null
      live = false
    }
    void container.offsetHeight
    container.classList.remove('cursor-jump')
  }

  // 占住某一行：黑条到那一行并钉住，直到 detach
  function hold(item: HTMLElement) {
    const container = containerRef.value
    if (!container || !container.contains(item)) return
    held = null
    cancelFlash(container)
    // 这一行还在脱手收场（刚关的下拉马上又点开）：收回来接着用，不重新扫入。正在并入途中的就让它撤掉覆盖，由共享黑条照常过来
    const entry = detached.get(item)
    if (entry && !entry.merging) {
      adopt(container, item, null)
    } else {
      if (entry) dropDetached(item)
      moveTo(container, item, null)
    }
    held = item
  }

  // 解除占用，但这一行的黑不跟着共享黑条走，而是"脱手"：它自己拿着一块黑留在原地，等调用方的收起动画放完再由 settleDetached 独立收回（设置页下拉：菜单先收，这一行的黑后收）。
  // 与此同时共享黑条立刻空出来，鼠标在哪一行就在哪一行照常扫入，新旧两段动画并行，不是一块黑条从旧行滑到新行。鼠标此刻还在这一行上（选了一项、再点一次行本身）就不脱手，照常亮着
  //
  // pointerOnItem 由调用方判：指针是不是还在这一行"本身"的矩形里。不能拿 :hover 代替：行里挂着的菜单也是它的后代，指针在菜单上选了一项时这一行照样算 :hover，于是不脱手、黑条留在共享游标上，菜单一收起底下那一行一接到 mouseover 就立刻平移过去，旧的那块没等菜单收完就没了
  function detach(pointerOnItem: boolean) {
    const container = containerRef.value
    const item = held
    held = null
    if (!container || !item) return
    if (pointerOnItem) return
    // 指针在这一行的后代（菜单）上时 :hover 也会认到这一行，那不算"鼠标在别的行上"
    const hoveredRow = hoveredItem(container)
    const hovered = hoveredRow === item ? null : hoveredRow
    const mask = item.querySelector<HTMLElement>('.layer-mask')
    if (!mask) return

    // 冻结：把游标区间与水平展开写到这一行自己身上，此后容器上的游标怎么动都与它无关。写进去的值与它此刻算出来的一样，不会触发过渡
    item.style.setProperty('--cursor-top', item.style.getPropertyValue('--item-top'))
    item.style.setProperty('--cursor-bottom', item.style.getPropertyValue('--item-bottom'))
    mask.style.setProperty('--mask-left', '0px')
    mask.style.setProperty('--mask-right', '0px')
    detached.set(item, { mask, timer: 0, adopted: false, merging: false })

    // 共享黑条空出来：下一次进行按全新入场走水平扫，不从这一行平移过去
    window.clearTimeout(sweepTimer)
    window.clearTimeout(leaveTimer)
    container.classList.remove('cursor-live')
    container.classList.remove('cursor-sweep')
    current = null
    live = false
    if (hovered) moveTo(container, hovered, null)
  }

  // 脱手的行收场。按共享黑条此刻在不在场分两种：
  // 在场（鼠标已经在别的行上）：这一块按正常的行间平移滑到共享黑条当前所在的位置、并入它，之后由共享黑条接着走
  // 不在场（鼠标出了列表）：就是普通的离开，朝指针所在的一侧水平收回（指针位置未知就贴左）
  function settleDetached(item: HTMLElement, pointerX: number | null) {
    const container = containerRef.value
    const entry = detached.get(item)
    // 已被接管的不收：鼠标回来了，黑条正在它上面
    if (!container || !entry || entry.adopted) return
    window.clearTimeout(entry.timer)
    // 菜单收起后原位置露出了下面的行，但指针没动的话不一定来得及收到 mouseover：共享黑条这时还不在场，现查一次指针底下是哪一行，先让共享黑条进场再并入
    if (!current) {
      const hovered = hoveredItem(container)
      if (hovered && hovered !== item) moveTo(container, hovered, null)
    }
    if (current && live && current !== item) {
      mergeInto(container, item, current)
      return
    }
    const rect = container.getBoundingClientRect()
    const toRight = pointerX !== null && pointerX >= rect.left + rect.width / 2
    entry.mask.style.transition = `clip-path ${SWEEP_MS}ms ${SWEEP_EASING}`
    entry.mask.style.setProperty(toRight ? '--mask-left' : '--mask-right', '100%')
    entry.timer = window.setTimeout(() => dropDetached(item), SWEEP_MS)
  }

  // 脱手那块平移并入共享黑条。
  // 每行的蒙版只画得出自己范围内的那一截，只动脱手行自己的话，它一滑出本行就没了，中间几行是空的，看着是闪没而不是滑过去。所以从脱手行到目标行之间的每一行（不含目标行，它已经被共享黑条铺满）都临时拿同一个区间：先无过渡地冻结在脱手行的位置（这些行此刻算出来本就是零高，看不见），再一起换成目标位置，各行按平移曲线露出各自那一截，拼起来就是一块连续滑过去的黑条。
  // 到位之后区间与容器上的游标相同，撤掉覆盖看不出变化
  function mergeInto(container: HTMLElement, from: HTMLElement, target: HTMLElement) {
    ensureMetrics(container, target)
    const fromIndex = items.indexOf(from)
    const toIndex = items.indexOf(target)
    if (fromIndex < 0 || toIndex < 0) {
      dropDetached(from)
      return
    }
    const fromTop = from.style.getPropertyValue('--item-top')
    const fromBottom = from.style.getPropertyValue('--item-bottom')
    const toTop = container.style.getPropertyValue('--cursor-top')
    const toBottom = container.style.getPropertyValue('--cursor-bottom')
    const path = items
      .slice(Math.min(fromIndex, toIndex), Math.max(fromIndex, toIndex) + 1)
      .filter(row => row !== target)

    const masks: HTMLElement[] = []
    for (const row of path) {
      const mask = row.querySelector<HTMLElement>('.layer-mask')
      if (!mask) continue
      masks.push(mask)
      if (row === from) continue // 脱手行已经冻结着
      mask.style.transition = 'none'
      row.style.setProperty('--cursor-top', fromTop)
      row.style.setProperty('--cursor-bottom', fromBottom)
      mask.style.setProperty('--mask-left', '0px')
      mask.style.setProperty('--mask-right', '0px')
      detached.set(row, { mask, timer: 0, adopted: false, merging: true })
    }
    const fromEntry = detached.get(from)
    if (fromEntry) fromEntry.merging = true
    // 让冻结那一下在无过渡状态下定稿，再开始平移
    void container.offsetHeight
    for (const [index, row] of path.entries()) {
      const mask = masks[index]
      if (!mask) continue
      mask.style.transition = `clip-path ${GLIDE_MS}ms ${GLIDE_EASING}`
      row.style.setProperty('--cursor-top', toTop)
      row.style.setProperty('--cursor-bottom', toBottom)
    }
    for (const row of path) {
      const entry = detached.get(row)
      if (!entry) continue
      window.clearTimeout(entry.timer)
      entry.timer = window.setTimeout(() => dropDetached(row), GLIDE_MS)
    }
  }

  // 撤掉脱手时写在行上的覆盖，交还给容器上的游标。无过渡：收完之后宽度已经是零，接回来的算法值要么同样看不见，要么（adopt）正好是铺满
  function dropDetached(item: HTMLElement) {
    const entry = detached.get(item)
    if (!entry) return
    detached.delete(item)
    window.clearTimeout(entry.timer)
    const { mask } = entry
    mask.style.transition = 'none'
    item.style.removeProperty('--cursor-top')
    item.style.removeProperty('--cursor-bottom')
    mask.style.removeProperty('--mask-left')
    mask.style.removeProperty('--mask-right')
    void mask.offsetHeight
    mask.style.removeProperty('transition')
  }

  // 鼠标回到一条还在脱手收场的行上：共享黑条接管它。
  // 共享黑条不在场时直接瞬移到这一行铺满，脱手那块原地交接，看不出缝；在别的行上时照常平移过来，脱手那块先撑满，等黑条滑到位再撤
  function adopt(container: HTMLElement, item: HTMLElement, e: MouseEvent | null) {
    const entry = detached.get(item)
    if (!entry) return
    window.clearTimeout(entry.timer)
    // 已经开始收的话先撑回来
    entry.mask.style.removeProperty('transition')
    entry.mask.style.setProperty('--mask-left', '0px')
    entry.mask.style.setProperty('--mask-right', '0px')
    if (!current) {
      ensureMetrics(container, item)
      window.clearTimeout(leaveTimer)
      container.classList.remove('cursor-sweep')
      container.classList.add('cursor-jump')
      setCursorRange(container, item)
      container.classList.add('cursor-live')
      current = item
      live = true
      dropDetached(item)
      void container.offsetHeight
      container.classList.remove('cursor-jump')
      return
    }
    // 别的已接管行先放掉，免得两块都撑着
    for (const [other, otherEntry] of detached) {
      if (other !== item && otherEntry.adopted) dropDetached(other)
    }
    entry.adopted = true
    moveTo(container, item, e)
    entry.timer = window.setTimeout(() => dropDetached(item), GLIDE_MS)
  }

  // 现查不用缓存：占用期间行可能增删（选了另一档，条件行跟着出现或消失）
  function hoveredItem(container: HTMLElement): HTMLElement | null {
    return Array.from(container.querySelectorAll<HTMLElement>(itemSelector))
      .find(item => item.matches(':hover')) ?? null
  }

  // 撤掉闪烁、保留黑块当前的位置与展开状态，由调用方接着按鼠标处理
  function cancelFlash(container: HTMLElement) {
    if (!container.classList.contains('cursor-flash')) return
    window.clearTimeout(flashTimer)
    container.classList.remove('cursor-flash')
  }

  function bind(container: HTMLElement) {
    // mouseover 冒泡，用委托接住动态增删的行；mouseleave 不冒泡，绑在容器上就是整组的边界
    container.addEventListener('mouseover', onMouseOver)
    container.addEventListener('mouseleave', onMouseLeave)
    observer = new ResizeObserver(() => { metricsValid = false })
    observer.observe(container)
  }

  function unbind(container: HTMLElement) {
    container.removeEventListener('mouseover', onMouseOver)
    container.removeEventListener('mouseleave', onMouseLeave)
    observer?.disconnect()
    observer = null
  }

  function reset() {
    window.clearTimeout(sweepTimer)
    window.clearTimeout(leaveTimer)
    window.clearTimeout(flashTimer)
    held = null
    for (const item of Array.from(detached.keys())) dropDetached(item)
    current = null
    live = false
    items = []
    measured = new Set()
    metricsValid = false
  }

  // 跟着 ref 走而不是等 onMounted：容器可能在 v-if 里（播放列表面板在小组件挂载之后才挂上），挂载那一刻组件早已 mounted，等 onMounted 就永远绑不上。容器元素换了就旧的解绑新的绑上，内部状态跟着清，不清的话新容器第一次 hover 会以为游标还停在上一块 DOM 的某一行上，于是走平移分支去追一个已经不存在的起点
  watch(
    containerRef,
    (container, previous) => {
      if (previous) unbind(previous)
      reset()
      if (container) bind(container)
    },
    { immediate: true },
  )

  onBeforeUnmount(() => {
    const container = containerRef.value
    if (container) unbind(container)
    reset()
  })

  return { flash, hold, detach, settleDetached }
}
