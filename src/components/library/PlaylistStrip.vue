<script setup lang="ts">
// 歌单横条：本地库的二级选择器。插件页是纵向左栏，本地库是横向层叠，方向差就是两者的区分。
// 音乐库选择器同一时刻只有一个 active，进歌单视图后一级 Tab 全部让位，active 由选中 chip 承载（黑底白字 + 底缘黄条）；hover 是 25% 透明黑、字色不变，选中样式压过 hover。
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { open } from '@tauri-apps/plugin-dialog'
import { dialogExtensions } from '@/services/mediaExtensions'
import ActionConfirmDialog from '@/components/shared/ActionConfirmDialog.vue'
import { usePlaylistStore } from '@/stores/playlistStore'
import { usePlayerStore } from '@/stores/playerStore'
import type { PlaylistRecord } from '@/types/playlist'
import { LIBRARY_PLAYLIST_ID, LIKED_PLAYLIST_ID } from '@/types/playlist'

const playlist = usePlaylistStore()
// 两个内置歌单用固定图标（见模板），不拿"最近喜欢的那首"和"库序第一首"的曲绘当封面，所以这里不需要这两份取封面的计算，也不依赖 libraryStore

// ── 新建：点击后原位变输入框，回车创建、Esc/失焦取消，不弹窗 ──
const creating = ref(false)
const draftName = ref('')
const inputRef = ref<HTMLInputElement | null>(null)
// 刚创建的歌单 id：封面位上"＋渐变为首字块"的过场动画挂在它身上
const recentId = ref<string | null>(null)
let recentTimer = 0

function beginCreate() {
  creating.value = true
  void nextTick(() => inputRef.value?.focus())
}

function cancelCreate() {
  creating.value = false
  draftName.value = ''
}

function confirmCreate() {
  const id = playlist.create(draftName.value)
  cancelCreate()
  if (!id) return
  recentId.value = id
  window.clearTimeout(recentTimer)
  recentTimer = window.setTimeout(() => { recentId.value = null }, 700)
  // 新 chip 插在最左，把可视区拉回起点让入场动画完整可见
  void nextTick(() => viewportRef.value?.scrollTo({ left: 0, behavior: 'smooth' }))
}

// ── 单项滚动：← → 一次走一个条目，滚到头压暗禁用 ──
const viewportRef = ref<HTMLElement | null>(null)
const canScrollLeft = ref(false)
const canScrollRight = ref(false)

function updateScrollState() {
  const el = viewportRef.value
  if (!el) return
  canScrollLeft.value = el.scrollLeft > 1
  canScrollRight.value = el.scrollLeft + el.clientWidth < el.scrollWidth - 1
}

function chipElements(): HTMLElement[] {
  const el = viewportRef.value
  if (!el) return []
  return Array.from(el.querySelectorAll<HTMLElement>('.chip'))
}

// 箭头滚动用自定义缓动：原生 smooth 的曲线和时长不可控（WebView2 上近乎瞬移），rAF 驱动 scrollLeft 先快后慢。动画中连点以目标位置为基准继续推进，不用中间值
let scrollAnimFrame = 0
let scrollAnimTarget: number | null = null

function animateScrollTo(el: HTMLElement, target: number) {
  cancelAnimationFrame(scrollAnimFrame)
  const from = el.scrollLeft
  const change = target - from
  scrollAnimTarget = target
  if (change === 0) return
  const DURATION_MS = 380
  const start = performance.now()
  const step = (now: number) => {
    const t = Math.min(1, (now - start) / DURATION_MS)
    // 先快后慢（四次方缓出）
    el.scrollLeft = from + change * (1 - Math.pow(1 - t, 4))
    if (t < 1) {
      scrollAnimFrame = requestAnimationFrame(step)
    } else {
      scrollAnimTarget = null
    }
  }
  scrollAnimFrame = requestAnimationFrame(step)
}

function scrollByOne(direction: -1 | 1) {
  const el = viewportRef.value
  if (!el) return
  const chips = chipElements()
  if (chips.length === 0) return
  // 当前可视区起点落在哪个条目上，就朝目标方向挪一个条目对齐
  const baseLeft = scrollAnimTarget ?? el.scrollLeft
  const current = chips.findIndex(chip => chip.offsetLeft >= baseLeft - 1)
  const base = current < 0 ? chips.length - 1 : current
  const target = Math.min(Math.max(base + direction, 0), chips.length - 1)
  animateScrollTo(el, chips[target].offsetLeft)
}

// ── 长按箭头连续滚动：按下先走一格（单击语义），按住超过判定时长进入匀速连滚，松开对齐最近 chip 边界。松开监听挂 window（移出按钮仍按着就继续滚），到头 scrollLeft 被浏览器 clamp 自然停住
const HOLD_DELAY_MS = 350
const HOLD_SPEED_PX_S = 600
let holdTimer = 0
let holdFrame = 0
let holdActive = false

function startArrowHold(direction: -1 | 1) {
  scrollByOne(direction)
  window.addEventListener('pointerup', stopArrowHold, { once: true })
  window.addEventListener('pointercancel', stopArrowHold, { once: true })
  holdTimer = window.setTimeout(() => {
    holdActive = true
    // 接管 scrollLeft：停掉单格缓动，目标基准作废
    cancelAnimationFrame(scrollAnimFrame)
    scrollAnimTarget = null
    let last = performance.now()
    const step = (now: number) => {
      const el = viewportRef.value
      if (!el) return
      el.scrollLeft += direction * HOLD_SPEED_PX_S * ((now - last) / 1000)
      last = now
      holdFrame = requestAnimationFrame(step)
    }
    holdFrame = requestAnimationFrame(step)
  }, HOLD_DELAY_MS)
}

function stopArrowHold() {
  window.clearTimeout(holdTimer)
  cancelAnimationFrame(holdFrame)
  window.removeEventListener('pointerup', stopArrowHold)
  window.removeEventListener('pointercancel', stopArrowHold)
  if (!holdActive) return
  holdActive = false
  const el = viewportRef.value
  if (!el) return
  const chips = chipElements()
  if (chips.length === 0) return
  let nearest = chips[0].offsetLeft
  let best = Infinity
  for (const chip of chips) {
    const distance = Math.abs(chip.offsetLeft - el.scrollLeft)
    if (distance < best) {
      best = distance
      nearest = chip.offsetLeft
    }
  }
  animateScrollTo(el, nearest)
}

// ── 重命名：chip 名字原位变输入框，回车确认、Esc/点外面取消（与新建同款交互）──
const renamingId = ref<string | null>(null)
const renameDraft = ref('')
// v-for 里的模板 ref 会被 Vue 收成数组，用函数 ref 接住唯一渲染的那个输入框
const renameInputEl = ref<HTMLInputElement | null>(null)

function setRenameInput(el: unknown) {
  renameInputEl.value = el instanceof HTMLInputElement ? el : null
}

function beginRename(record: PlaylistRecord) {
  renamingId.value = record.id
  renameDraft.value = record.name
  void nextTick(() => {
    renameInputEl.value?.focus()
    renameInputEl.value?.select()
  })
}

function cancelRename() {
  renamingId.value = null
  renameDraft.value = ''
}

function confirmRename() {
  if (renamingId.value) playlist.rename(renamingId.value, renameDraft.value)
  cancelRename()
}

// 删除歌单先弹确认（右键菜单里误点一下歌单就没了，要拦一道）。确认后不动正在播的队列（集合销毁，歌都在）：先解除来源关联再删记录，顺序反了的话来源 watcher 会先看到空列表把队列清掉
const pendingRemove = ref<PlaylistRecord | null>(null)

function confirmRemovePlaylist() {
  const record = pendingRemove.value
  pendingRemove.value = null
  if (!record) return
  usePlayerStore().releasePlaylistSource(record.id)
  playlist.remove(record.id)
}

// 自定义封面：选图存原始路径（显示由 coverOf 转 asset URL），取消选择不落改动
async function pickCover(record: PlaylistRecord) {
  const extensions = await dialogExtensions('image')
  if (!extensions) return
  const selected = await open({
    multiple: false,
    title: '选择封面',
    filters: [{ name: '图片', extensions }],
  })
  if (!selected) return
  playlist.setCover(record.id, selected as string)
}

// 排序后跟一次 active 跟随：纯 move 重排不改 activeId 也不改总宽度，watch 和 ResizeObserver 都不会触发，选中 chip 可能被重排顶出视野。FLIP 动画先落最终布局再做位移过渡，nextTick 时 offsetLeft 已是最终值
function movePlaylist(id: string, target: -1 | 1 | 'start' | 'end') {
  playlist.move(id, target)
  void nextTick(scrollActiveIntoView)
}

// ── chip 右键菜单：重命名+四项排序+删除，样式与歌曲行的 ··· dropdown 同款 ──
// 菜单 Teleport 到 body 用 fixed 定位：viewport 是 overflow-x:auto 的滚动容器，CSS 跨轴规则会把另一轴的 visible 也算成 auto，嵌在里面的菜单会被 48px 高的 scrollport 整个裁掉（z-index 越不过祖先的 overflow 裁剪）
const menuId = ref<string | null>(null)
const menuPos = ref({ left: 0, top: 0 })
// min-width 120 加两侧边框，靠右的 chip 菜单往回收时按这个宽度算
const MENU_WIDTH = 122

const menuRecord = computed(() => chips.value.find(r => r.id === menuId.value) ?? null)

function openMenu(record: PlaylistRecord, e: MouseEvent) {
  if (menuId.value === record.id) {
    menuId.value = null
    return
  }
  const chip = e.currentTarget as HTMLElement
  const viewport = viewportRef.value
  if (!viewport) return
  // 全程用布局坐标（offsetLeft/offsetTop 沿 offsetParent 链累加），不碰 getBoundingClientRect：rect 含 transform 中间态，chip 自己的排序 FLIP、祖先的路由入场和播放器收起缩放动画期间读 rect 都会把菜单挂在半路；offset 系不含 transform，动画中右键也直接挂在一切动画结束后的最终位置。应用是固定视口布局（body 不滚动），布局原点即 fixed 坐标原点，链上元素的 border 会带来一两像素偏差，对菜单定位无感
  let left = chip.offsetLeft - viewport.scrollLeft
  let top = chip.offsetTop + chip.offsetHeight + 4
  for (let el: HTMLElement | null = viewport; el; el = el.offsetParent as HTMLElement | null) {
    left += el.offsetLeft
    top += el.offsetTop
  }
  // 挂 chip 下缘；靠右贴边的 chip 菜单会伸出窗口，往回收进可视范围
  menuPos.value = {
    left: Math.max(4, Math.min(left, window.innerWidth - MENU_WIDTH - 4)),
    top,
  }
  menuId.value = record.id
}

// 带着菜单归属的歌单执行动作。先收菜单再执行：动作里有 nextTick 交互（重命名聚焦），菜单残留会挡住输入框
function runMenu(action: (record: PlaylistRecord) => void) {
  const record = menuRecord.value
  menuId.value = null
  if (record) action(record)
}

// fixed 菜单不跟随内容滚动，viewport 一滚锚点就失准：触摸板横滑不经箭头也不产生 pointerdown，只能在 scroll 事件里收掉
function onViewportScroll() {
  menuId.value = null
  updateScrollState()
}

function onGlobalPointerDown(e: PointerEvent) {
  const target = e.target as Element | null
  if (menuId.value && !target?.closest('.strip-dropdown')) menuId.value = null
  if (creating.value && !target?.closest('.strip-new')) cancelCreate()
  if (renamingId.value && !target?.closest('.chip-rename')) cancelRename()
}

// 选中 chip 保持可见：挂载恢复（上次选中可能在最右）与切换选中（含删除回退到喜欢）都把 active chip 滚进视口，唯一的选中标识不能藏在可视区外
function scrollActiveIntoView() {
  const el = viewportRef.value
  if (!el) return
  const chip = el.querySelector<HTMLElement>('.chip.active')
  if (chip && (chip.offsetLeft < el.scrollLeft
    || chip.offsetLeft + chip.offsetWidth > el.scrollLeft + el.clientWidth)) {
    el.scrollTo({ left: chip.offsetLeft, behavior: 'smooth' })
  }
  updateScrollState()
}

// ── 切换选中的游标：一个逻辑上的黑色游标从旧 chip 滑到新 chip，左右边缘各自过渡到目标 chip 的左右缘。游标不是独立元素：每个 chip 内放一个按公共坐标（track 上的 --cursor-left/right）换算的投影块，chip overflow 裁掉出界部分，黑块因此只在 chip 上可见，滑过空隙与横条外时自然消失。出发时旧 chip 卸下 active（黑底黄条被游标盖住无缝换手），到达时新 chip 装上 active、游标淡出让白字和封面浮现；黄条由游标自己带着跑（::after），到达后 chip 的黄条原位接管。视觉 active（displayActiveId）动画期间为 null
const displayActiveId = ref<string | null>(playlist.activeId)
const cursorActive = ref(false)
const cursorFading = ref(false)
// 与样式里 $cursor-motion 的时长一致
const CURSOR_MS = 650
const CURSOR_FADE_MS = 150
let cursorDelayTimer = 0
let cursorArriveTimer = 0
let cursorDoneTimer = 0

function chipEl(id: string): HTMLElement | null {
  return viewportRef.value?.querySelector<HTMLElement>(`.chip[data-id="${CSS.escape(id)}"]`) ?? null
}

// 投影换算需要每个 chip 自己的区间。offset 系不含 transform，FLIP 重排与 enter 滑入期间读到的已是最终布局值
function applyChipMetrics() {
  for (const chip of chipElements()) {
    chip.style.setProperty('--chip-left', `${chip.offsetLeft}px`)
    chip.style.setProperty('--chip-right', `${chip.offsetLeft + chip.offsetWidth}px`)
  }
}

function setCursorRange(el: HTMLElement) {
  const track = viewportRef.value?.querySelector<HTMLElement>('.strip-track')
  track?.style.setProperty('--cursor-left', `${el.offsetLeft}px`)
  track?.style.setProperty('--cursor-right', `${el.offsetLeft + el.offsetWidth}px`)
}

// 无出发点（选中的歌单被删、chip 还没渲染）时不播动画直接落位
function finishCursor(newId: string) {
  cursorActive.value = false
  cursorFading.value = false
  displayActiveId.value = newId
  void nextTick(scrollActiveIntoView)
}

// 编排代次：作废迟到的延迟写入（掉帧时 nextTick+rAF 链会拖过下一次点击，旧目标不能覆盖新目标）
let cursorMotionGen = 0

function moveCursorTo(newId: string) {
  const gen = ++cursorMotionGen
  const to = chipEl(newId)
  if (!to) {
    finishCursor(newId)
    return
  }
  applyChipMetrics()
  if (!cursorActive.value) {
    const from = displayActiveId.value ? chipEl(displayActiveId.value) : null
    if (!from) {
      finishCursor(newId)
      return
    }
    setCursorRange(from)
    cursorActive.value = true
    // 旧 active 样式与游标覆盖同一次 patch 换手，中间没有裸帧
    displayActiveId.value = null
    // 投影块本帧刚插入，得先带着出发位置渲染出来，再写目标触发过渡
    void nextTick(() => requestAnimationFrame(() => requestAnimationFrame(() => {
      if (gen !== cursorMotionGen) return
      setCursorRange(to)
    })))
  } else {
    // 动画中重定向：left/right 过渡从当前渲染位置直接滑向新目标。上一轮已到达过的话视觉 active 落在中途 chip 上，不清掉它会和滑走的游标并存出双选中；游标在场期间选中样式一律由游标承载
    displayActiveId.value = null
    setCursorRange(to)
  }
  cursorArriveTimer = window.setTimeout(() => {
    displayActiveId.value = newId
    cursorFading.value = true
    void nextTick(scrollActiveIntoView)
    cursorDoneTimer = window.setTimeout(() => {
      cursorActive.value = false
      cursorFading.value = false
      // 状态对账兜底：上面的编排全靠事件与定时器接力，任何漏网竞态在这里按真实选中追平，游标层不会永久停在半路
      if (displayActiveId.value !== playlist.activeId) moveCursorTo(playlist.activeId)
    }, CURSOR_FADE_MS)
  }, CURSOR_MS)
}

watch(() => playlist.activeId, newId => {
  // 先作废在途编排再判断早退：顺序反了的话，快速点回出发 chip 的早退会让上一轮排下的编排定时器幸存，稍后照跑把视觉选中带去已经不是目标的地方
  window.clearTimeout(cursorDelayTimer)
  window.clearTimeout(cursorArriveTimer)
  window.clearTimeout(cursorDoneTimer)
  cursorFading.value = false
  if (newId === displayActiveId.value) {
    // 游标层还在场（动画途中切回出发点）：走一轮到达收尾收干净，裸退会留残留
    if (cursorActive.value) moveCursorTo(newId)
    return
  }
  // 新建场景：strip-new 收缩与新 chip 入场还在挤压布局，量早了游标落在旧坐标上，等布局稳定再测量启动
  const delay = recentId.value === newId ? 350 : 0
  cursorDelayTimer = window.setTimeout(() => moveCursorTo(newId), delay)
})

// 视口与内容的尺寸变化（窗口缩放、重命名变宽、chip 增删动画结束）走 active 跟随：scrollActiveIntoView 内含"已可见不滚"守卫且末尾刷新箭头，缩窄窗口把唯一的选中标识挤出可视区时拉回来，不然只能手动按箭头找。fixed 菜单的锚点在尺寸变化下已失准，顺带收掉
let resizeObserver: ResizeObserver | null = null

onMounted(() => {
  document.addEventListener('pointerdown', onGlobalPointerDown, true)
  resizeObserver = new ResizeObserver(() => {
    menuId.value = null
    scrollActiveIntoView()
  })
  const el = viewportRef.value
  if (el) {
    resizeObserver.observe(el)
    const track = el.querySelector('.strip-track')
    if (track) resizeObserver.observe(track)
  }
  void nextTick(scrollActiveIntoView)
})
onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onGlobalPointerDown, true)
  resizeObserver?.disconnect()
  window.clearTimeout(recentTimer)
  window.clearTimeout(cursorDelayTimer)
  window.clearTimeout(cursorArriveTimer)
  window.clearTimeout(cursorDoneTimer)
  cancelAnimationFrame(scrollAnimFrame)
  window.clearTimeout(holdTimer)
  cancelAnimationFrame(holdFrame)
  window.removeEventListener('pointerup', stopArrowHold)
  window.removeEventListener('pointercancel', stopArrowHold)
})

const chips = computed(() => playlist.playlists)

function firstChar(record: PlaylistRecord): string {
  return record.name.slice(0, 1)
}

// 离场 chip 会被切 absolute，脱流后宽度基准变成容器，先把像素宽度冻住原样退场。通知条脱流时也有同样的宽度变化
function lockLeaveSize(el: Element) {
  const node = el as HTMLElement
  node.style.width = `${node.offsetWidth}px`
}
</script>

<template>
  <div class="playlist-strip">
    <!-- 新建：封面位是 ＋，点击后文字换成灰色提示的输入框 -->
    <div class="strip-new" :class="{ creating }" @click="!creating && beginCreate()">
      <span class="chip-cover new-cover">＋</span>
      <span class="chip-name" v-if="!creating">新建歌单</span>
      <input
        v-else
        ref="inputRef"
        v-model="draftName"
        class="strip-input"
        type="text"
        placeholder="按回车键确认"
        @keyup.enter="confirmCreate"
        @keyup.escape="cancelCreate"
      />
    </div>

    <button class="strip-arrow" :disabled="!canScrollLeft" @pointerdown="startArrowHold(-1)">←</button>

    <div class="strip-viewport" ref="viewportRef" @scroll.passive="onViewportScroll">
      <div class="strip-track">
        <!-- 内置喜欢歌单：常驻第一位，不可删除不参与排序，右键无菜单。数据与语义都在 likeStore，这里只是它在歌单体系里的门面 -->
        <div
          class="chip liked-chip"
          :class="{ active: displayActiveId === LIKED_PLAYLIST_ID }"
          :data-id="LIKED_PLAYLIST_ID"
          @click="playlist.activeId = LIKED_PLAYLIST_ID"
          @contextmenu.prevent
        >
          <!-- 这两个内置歌单用图标不用曲绘：它们是固定的入口而不是某一批歌的集合，封面跟着"最近喜欢的那首"变的话，同一个位置每天长得不一样，反而认不出来 -->
          <span class="chip-cover chip-cover-icon">
            <!-- 描线画法：轮廓画成填充区域的那种版本线宽是路径固死的，调不细。这里用 stroke 画，粗细对齐文件夹图标那张（它 1024 的框里线宽 42.67，折算过来约 1px） -->
            <svg class="heart-icon" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
              <path
                d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z"
                fill="none"
                stroke="currentColor"
                stroke-width="1.65"
                stroke-linejoin="round"
              />
            </svg>
          </span>
          <span class="chip-name">喜欢</span>
          <template v-if="cursorActive">
            <span class="chip-cursor" :class="{ fading: cursorFading }"></span>
            <span class="chip-cursor-bar" :class="{ fading: cursorFading }"></span>
            <span class="chip-text-mask" :class="{ fading: cursorFading }">
              <span class="mask-cover mask-cover-liked">
                <svg class="heart-icon" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
                  <path
                    d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.65"
                    stroke-linejoin="round"
                  />
                </svg>
              </span>
              <span class="mask-name">喜欢</span>
            </span>
          </template>
        </div>
        <!-- 内置本地歌曲歌单：整个音乐库的派生视图（库序），同样不可删除、右键无菜单 -->
        <div
          class="chip library-chip"
          :class="{ active: displayActiveId === LIBRARY_PLAYLIST_ID }"
          :data-id="LIBRARY_PLAYLIST_ID"
          @click="playlist.activeId = LIBRARY_PLAYLIST_ID"
          @contextmenu.prevent
        >
          <span class="chip-cover chip-cover-icon">
            <!-- 与文件夹管理面板同一个图标（复刻原版 LocalMusicList），别另画一个 -->
            <svg class="folder-icon" viewBox="0 0 1024 1024"><path d="M418.133333 298.666667l-42.666666-42.666667H213.333333v512h640V298.666667H418.133333zM896 298.666667v512H170.666667V213.333333h226.133333l42.666667 42.666667H896v42.666667z m-298.666667 341.333333h170.666667v42.666667h-170.666667v-42.666667z" fill="currentColor"></path></svg>
          </span>
          <span class="chip-name">本地歌曲</span>
          <template v-if="cursorActive">
            <span class="chip-cursor" :class="{ fading: cursorFading }"></span>
            <span class="chip-cursor-bar" :class="{ fading: cursorFading }"></span>
            <span class="chip-text-mask" :class="{ fading: cursorFading }">
              <span class="mask-cover mask-cover-library">
                <svg class="folder-icon" viewBox="0 0 1024 1024"><path d="M418.133333 298.666667l-42.666666-42.666667H213.333333v512h640V298.666667H418.133333zM896 298.666667v512H170.666667V213.333333h226.133333l42.666667 42.666667H896v42.666667z m-298.666667 341.333333h170.666667v42.666667h-170.666667v-42.666667z" fill="currentColor"></path></svg>
              </span>
              <span class="mask-name">本地歌曲</span>
            </span>
          </template>
        </div>
        <TransitionGroup
          name="chip"
          tag="div"
          class="strip-user"
          :duration="450"
          @before-leave="lockLeaveSize"
          @after-enter="updateScrollState"
          @after-leave="updateScrollState"
        >
        <div
          v-for="record in chips"
          :key="record.id"
          class="chip"
          :class="{ active: record.id === displayActiveId }"
          :data-id="record.id"
          @click="playlist.activeId = record.id"
          @contextmenu.prevent="openMenu(record, $event)"
        >
          <span class="chip-cover">
            <img v-if="playlist.coverOf(record)" :src="playlist.coverOf(record)!" alt="" />
            <span v-else class="chip-letter">{{ firstChar(record) }}</span>
            <!-- 刚创建的歌单：＋淡出让位给首字块，接住新建按钮上的视觉起点 -->
            <span class="chip-plus-fade" v-if="record.id === recentId">＋</span>
          </span>
          <span class="chip-name" v-if="renamingId !== record.id">{{ record.name }}</span>
          <input
            v-else
            :ref="setRenameInput"
            v-model="renameDraft"
            class="strip-input chip-rename"
            type="text"
            placeholder="按回车键确认"
            @click.stop
            @keyup.enter="confirmRename"
            @keyup.escape="cancelRename"
          />
          <template v-if="cursorActive">
            <span class="chip-cursor" :class="{ fading: cursorFading }"></span>
            <span class="chip-cursor-bar" :class="{ fading: cursorFading }"></span>
            <span class="chip-text-mask" :class="{ fading: cursorFading }"><span class="mask-name">{{ record.name }}</span></span>
          </template>
        </div>
        </TransitionGroup>
      </div>
    </div>

    <button class="strip-arrow" :disabled="!canScrollRight" @pointerdown="startArrowHold(1)">→</button>

    <!-- 单实例菜单：Teleport 出滚动容器（不然被 scrollport 裁掉），fixed 按 chip 位置挂。menuRecord 跟着 menuId 查活数据，歌单被别处删掉时菜单自动消失。context-panel 是右键面板的统一标记：全局"面板内按下不算外部"的判定都认它，本组件自己的关闭判定仍用 strip-dropdown（点到别的面板时菜单该关） -->
    <Teleport to="body">
      <Transition name="menu-fade">
        <div
          class="strip-dropdown context-panel"
          v-if="menuRecord"
          :style="{ left: `${menuPos.left}px`, top: `${menuPos.top}px` }"
          @click.stop
        >
          <button class="dropdown-item" @click="runMenu(r => beginRename(r))">重命名</button>
          <button class="dropdown-item" @click="runMenu(r => void pickCover(r))">设置封面</button>
          <button class="dropdown-item" v-if="menuRecord.coverPath" @click="runMenu(r => playlist.setCover(r.id, null))">清除封面</button>
          <button class="dropdown-item" @click="runMenu(r => movePlaylist(r.id, -1))">向左移动</button>
          <button class="dropdown-item" @click="runMenu(r => movePlaylist(r.id, 'start'))">移动到最左</button>
          <button class="dropdown-item" @click="runMenu(r => movePlaylist(r.id, 1))">向右移动</button>
          <button class="dropdown-item" @click="runMenu(r => movePlaylist(r.id, 'end'))">移动到最右</button>
          <button class="dropdown-item danger" @click="runMenu(r => { pendingRemove = r })">删除此歌单</button>
        </div>
      </Transition>
    </Teleport>

    <!-- 删除歌单确认（黄色 QUERY 级）：右键菜单误点保护，把影响面摊开 -->
    <ActionConfirmDialog
      :open="pendingRemove !== null"
      title="删除歌单"
      :message="`将删除歌单「${pendingRemove?.name ?? ''}」（${pendingRemove?.keys.length ?? 0} 首）`"
      note="仅删除这个歌单集合，歌曲本身仍在音乐库与其他歌单中；正在播放的队列不受影响"
      confirm-label="删除"
      confirm-danger
      cancel-label="取消"
      code="LIB / 03"
      @confirm="confirmRemovePlaylist"
      @cancel="pendingRemove = null"
    />
  </div>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

// 游标三层（黑块/黄条/白字蒙版）共用的运动参数，与脚本 CURSOR_MS 对应。曲线取极端快出缓收：前段瞬间走完大部分路程，剩下大半时长留给收尾蠕行
$cursor-motion: 0.65s cubic-bezier(0.1, 1, 0.2, 1);

.playlist-strip {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 20px 6px;
}

.strip-new,
.chip {
  display: flex;
  align-items: center;
  height: 48px;
  background: transparent;
  cursor: pointer;
  user-select: none;
  flex-shrink: 0;
}

.strip-new {
  border: 1px solid rgba(0, 0, 0, 0.25);
}

.chip-cover {
  width: 48px;
  height: 48px;
  flex-shrink: 0;
  position: relative;
  // 压过游标黑块(z1)：游标滑过时曲绘不被吞，黑块从底下穿过。框线(z3)与黄条(z4)仍在曲绘之上
  z-index: 2;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;

  img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
}

// 两个内置歌单的图标位。描线跟着 chip 的文字颜色走，这样游标扫过时它和名字一起反色，不会剩一个黑图标戳在白底上
.chip-cover-icon {
  color: black;

  svg {
    width: 26px;
    height: 26px;
    display: block;
  }

  // 爱心单独收到八成半。缩尺寸会连描线一起缩细（stroke-width 是画布单位），所以 SVG 里那个 1.65 是按这个比例反算的，线宽看着与缩之前一样
  .heart-icon {
    width: 22px;
    height: 22px;
  }
}

.chip-letter {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  background: black;
  color: white;
  font: 20px $font-cn-heavy;
}

.chip-plus-fade {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: black;
  color: white;
  font: 20px $font-cn-bold;
  animation: plus-fade 0.5s ease forwards;
}

.chip-name {
  padding: 0 14px;
  font: 13px $font-cn-bold;
  color: black;
  white-space: nowrap;
}

// ── 原位输入框：新建与重命名共用一套形态 ──
.strip-input {
  width: 110px;
  margin: 0 14px;
  border: none;
  background: transparent;
  font: 13px $font-cn-bold;
  color: black;
  user-select: text;

  &::placeholder {
    color: rgba(0, 0, 0, 0.35);
  }
}

// ── 新建按钮 ──
.strip-new {
  // 定宽 + 过渡：点击变输入框时向右平滑展开，右侧 chips 跟着动画挤压/还原，参数与标题栏搜索框同款；过渡中内容溢出裁掉
  width: 130px;
  overflow: hidden;
  transition: width 0.3s cubic-bezier(0.24, 0.97, 0.59, 1);

  &.creating {
    width: 188px;
  }

  .new-cover {
    font: 20px $font-cn-bold;
    color: black;
    border-right: 1px solid rgba(0, 0, 0, 0.15);
  }

  &:hover:not(.creating) {
    background: rgba(0, 0, 0, 0.25);
  }
}

// ── 滚动按钮：滚到头压暗禁用 ──
.strip-arrow {
  width: 30px;
  height: 48px;
  flex-shrink: 0;
  border: 1px solid rgba(0, 0, 0, 0.25);
  background: transparent;
  font: 14px $font-en-title;
  color: black;
  cursor: pointer;
  transition: all 0.3s cubic-bezier(0.3, 0, 0.12, 1);

  &:hover:not(:disabled) {
    background: black;
    color: white;
  }

  &:disabled {
    opacity: 0.25;
    cursor: default;
  }
}

// ── chips 可视区 ──
.strip-viewport {
  // 必须是定位上下文：chip 的 offsetLeft 才落在 viewport 内容坐标系，与 scrollLeft 同系可比。不然 offsetParent 是页面级容器，offsetLeft 混进页面边距，箭头滚动与 active 跟随都会滚过头
  position: relative;
  flex: 1;
  min-width: 0;
  // 跨轴规则：一轴 auto 时另一轴的 visible 也按 auto 算，这个容器两轴都裁剪。需要溢出的内容（右键菜单）必须 Teleport 出去，别试图用 overflow-y:visible 放行
  overflow-x: auto;
  // 原生横向滚动条藏掉，滚动全靠箭头（用户自己选择滚多少）
  scrollbar-width: none;
  &::-webkit-scrollbar { display: none; }
}

.strip-track,
.strip-user {
  display: flex;
  align-items: center;
  gap: 8px;
  width: max-content;
}

// ── chip 状态：选中 > hover ──
.chip {
  position: relative;
  // 扫块在场外待命与离场，伸出部分裁掉
  overflow: hidden;
  // hover 淡入淡出
  transition: background 0.3s cubic-bezier(0.3, 0, 0.12, 1);

  // 游标动画期间背景即时切换不走过渡：到达时游标 0.15s 就淡出了，新 chip 的黑底还在 0.3s 渐变半路会露出半黑闪变
  &:has(.chip-cursor) {
    transition: none;
  }

  // 框线画在覆盖层上而不是本体 border：封面图贴满左缘，本体 border 会被子元素盖住，框要压在曲绘之上才完整
  &::before {
    content: '';
    position: absolute;
    inset: 0;
    border: 1px solid rgba(0, 0, 0, 0.25);
    pointer-events: none;
    z-index: 3;
  }

  // hover：25% 透明黑，字色不变
  &:not(.active):hover {
    background: rgba(0, 0, 0, 0.25);
  }

  // 选中：黑底白字 + 底缘方舟黄条，hover 不改变它
  &.active {
    background: black;

    &::before { border-color: black; }

    .chip-name { color: white; }

    // 图标跟着名字一起翻白。曲绘不需要这条（它是图片，压在黑底上照样看得见），描线图标不给就等于消失在黑底里，游标扫过那一下有蒙版顶着看着是对的，动画一结束蒙版就撤了，黑线落在黑底上什么都没剩
    .chip-cover-icon { color: white; }

    // 选中态下原位重命名：黑底上输入白字
    .strip-input {
      color: white;

      &::placeholder {
        color: rgba(255, 255, 255, 0.4);
      }
    }

    // 黄条贴 chip 外缘、压过框线覆盖层
    &::after {
      content: '';
      position: absolute;
      left: 0;
      right: 0;
      bottom: 0;
      height: 3px;
      background: #f5c400;
      z-index: 4;
    }
  }
}

// ── 切换选中的游标投影：track 上的 --cursor-left/right 是游标在内容坐标系里的区间（单一真源），每个 chip 用自己的 --chip-left/right 差值换算出本地位置，chip 的 overflow 裁掉出界部分，游标滑过空隙时两侧 chip 各显示自己那截。left/right 独立过渡：变量突变时从当前渲染位置滑向新值，动画中重定向天然连续。三层同几何：黑块(z1)在曲绘之下，黄条(z4)与白字蒙版(z5)在其上，字色切换靠蒙版裁剪线扫过（与设置页 hover-sweep 同语言），不是颜色渐变
.chip-cursor {
  position: absolute;
  top: 0;
  bottom: 0;
  left: calc(var(--cursor-left, 0px) - var(--chip-left, 0px));
  right: calc(var(--chip-right, 0px) - var(--cursor-right, 0px));
  background: black;
  z-index: 1;
  pointer-events: none;
  transition: left $cursor-motion, right $cursor-motion, opacity 0.15s ease;

  &.fading {
    opacity: 0;
  }
}

// 游标携带的黄条：独立元素而不是黑块的伪元素，黑块 z1 在曲绘之下，黄条要像 active 黄条一样横贯曲绘之上，层级必须拆开
.chip-cursor-bar {
  position: absolute;
  bottom: 0;
  height: 3px;
  left: calc(var(--cursor-left, 0px) - var(--chip-left, 0px));
  right: calc(var(--chip-right, 0px) - var(--cursor-right, 0px));
  background: #f5c400;
  z-index: 4;
  pointer-events: none;
  transition: left $cursor-motion, right $cursor-motion, opacity 0.15s ease;

  &.fading {
    opacity: 0;
  }
}

// 白字蒙版层：与 chip-name 完全同布局的白色副本，clip 区间即游标区间，裁剪线随游标扫过字面完成黑白像素切换
.chip-text-mask {
  position: absolute;
  inset: 0;
  z-index: 5;
  display: flex;
  align-items: center;
  // 曲绘让位，与 chip 本体的 cover 定宽一致
  padding-left: 48px;
  pointer-events: none;
  clip-path: inset(0 calc(var(--chip-right, 0px) - var(--cursor-right, 0px)) 0 calc(var(--cursor-left, 0px) - var(--chip-left, 0px)));
  transition: clip-path $cursor-motion, opacity 0.15s ease;

  // 内置歌单的图标要跟着反色，蒙版里也放了一份，此时封面位不再让空
  &:has(.mask-cover) {
    padding-left: 0;
  }

  &.fading {
    opacity: 0;
  }

  .mask-name {
    padding: 0 14px;
    font: 13px $font-cn-bold;
    color: white;
    white-space: nowrap;
  }
}

// 蒙版里的图标：与 chip 本体的封面位同宽同位，游标扫过时整块一起换成反色那份。曲绘不做这件事（它压在游标黑块之上、本来就看得见），描线图标不行：黑线落在黑块上会整个消失
.mask-cover {
  width: 48px;
  height: 48px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;

  svg {
    width: 26px;
    height: 26px;
    display: block;
  }

  // 与 chip 本体那份同尺寸，不然游标扫过时图标会跳一下大小
  .heart-icon {
    width: 22px;
    height: 22px;
  }
}

.mask-cover-liked {
  color: white;
}

// 文件夹是实心图标（fill=currentColor），给颜色就够，没有描线要管
.mask-cover-library {
  color: white;
}

// ── chip 右键菜单：与歌曲行 ··· dropdown 同款语言 ──
// Teleport 到 body 的 fixed 单实例，left/top 由脚本按 chip 位置算（滚动/缩放时直接收起）
.strip-dropdown {
  position: fixed;
  min-width: 120px;
  background: rgba(255, 255, 255, 0.95);
  backdrop-filter: blur(12px);
  border: 1px solid rgba(0, 0, 0, 0.1);
  z-index: $z-float-menu;
  padding: 4px 0;

  .dropdown-item {
    display: block;
    width: 100%;
    text-align: left;
    font: 12px $font-cn-bold;
    padding: 8px 14px;
    color: black;
    transition: all 0.15s;

    &:hover {
      background: black;
      color: white;
    }

    &.danger:hover {
      background: #c42b1c;
      color: white;
    }

    &.danger {
      color: #c42b1c;
    }
  }
}

// ── 增删与重排动画：新建从左侧滑入挤开右边，重排走 FLIP move ──
.chip-move {
  transition: transform 0.35s cubic-bezier(0.3, 0, 0.12, 1);
}

.chip-enter-active {
  transition: transform 0.45s cubic-bezier(0.3, 0, 0.12, 1), opacity 0.45s;
}

.chip-enter-from {
  transform: translateX(-110%);
  opacity: 0;
}

.chip-leave-active {
  position: absolute;
  transition: opacity 0.3s;
}

.chip-leave-to {
  opacity: 0;
}

@keyframes plus-fade {
  from { opacity: 1; }
  to { opacity: 0; }
}

.menu-fade-enter-active { transition: all 0.15s; }
.menu-fade-leave-active { transition: all 0.1s; }
.menu-fade-enter-from,
.menu-fade-leave-to { opacity: 0; }
</style>
