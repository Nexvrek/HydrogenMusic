<script setup lang="ts">
import { ref, onMounted, onBeforeUnmount, computed, watch, nextTick } from 'vue'
import { useSettingsStore } from '@/stores/settingsStore'
import { usePluginRegistryStore } from '@/stores/pluginRegistryStore'
import { getProvider } from '@/services/cloudProviders'
import { dialogExtensions } from '@/services/mediaExtensions'
import {
  clearBpmCache,
  getBpmCacheInfo,
  getCacheDir,
  importBackgroundImage,
} from '@/services/tauriCommands'
import { useUpdaterStore } from '@/stores/updaterStore'
import { SHORTCUT_ACTIONS, effectiveBindings, bindingFromEvent, findConflict, formatBinding } from '@/utils/shortcuts'
import { errorFileLog } from '@/utils/debug'
import WarningConfirmDialog from '@/components/shared/WarningConfirmDialog.vue'
import ActionConfirmDialog from '@/components/shared/ActionConfirmDialog.vue'
import PluginManagePanel from '@/components/plugins/PluginManagePanel.vue'
import ScrollArea from '@/components/shared/ScrollArea.vue'
import { refreshAllData, type RefreshProgress, type RefreshReport } from '@/services/dataRefresh'
import { useSweepCursor } from '@/composables/useSweepCursor'
import { useUiStore } from '@/stores/uiStore'
import { usePlayerStore } from '@/stores/playerStore'
import { collapsePlayer } from '@/utils/navigation'
import { nextSettingsMatch, type SettingsSearchCursor } from '@/utils/settingsSearch'
import { useNoticeStore } from '@/stores/noticeStore'
import {
  BACKGROUND_IMAGE_BLUR_OPTIONS,
  BACKGROUND_MODES,
  BACKGROUND_VEIL_OPTIONS,
  backgroundColorOf,
  backgroundImageBlurOf,
  backgroundModeOf,
  backgroundVeilOf,
  hexDraftToColor,
  type BackgroundMode,
} from '@/utils/appBackground'
import {
  PRELOAD_NEXT_OPTIONS,
  PRELOAD_PREV_OPTIONS,
  preloadNextCountOf,
  preloadPrevCountOf,
} from '@/utils/playbackPreload'

// 设置项统一走 settingsStore.update()（Rust 校验+落盘后回填），组件不自持设置状态
const settings = useSettingsStore()
const registry = usePluginRegistryStore()
const updater = useUpdaterStore()

// 设置项的 hover 黑块在行之间平移，进出走各自的水平扫（换算规则见下方样式注释）
const contentRef = ref<HTMLElement | null>(null)
const sweep = useSweepCursor(contentRef, '.setting-item')

// ── 设置项搜索：标题栏在本页回车 → 滚到匹配行并让黑条闪两下，同一个词再回车跳下一项 ──
const ui = useUiStore()
const player = usePlayerStore()
// 本页自己就是滚动容器（原生 overflow），不是 ScrollArea
const rootRef = ref<HTMLElement | null>(null)
let searchCursor: SettingsSearchCursor | null = null
let flashWaitTimer = 0
let pendingScrollEnd: (() => void) | null = null
// 平滑滚动一般半秒内结束；没等到 scrollend（比如滚到一半被打断）也在这之后照闪
const SCROLL_SETTLE_FALLBACK_MS = 1000

function settingItemText(item: HTMLElement): string {
  // 只取底层：蒙版层是同一份文字的反色副本，两层都取会把每行算两遍
  const label = item.querySelector('.layer-base .setting-label')?.textContent ?? ''
  const desc = item.querySelector('.layer-base .setting-desc')?.textContent ?? ''
  return `${label} ${desc}`
}

function clearPendingFlash() {
  window.clearTimeout(flashWaitTimer)
  if (pendingScrollEnd && rootRef.value) rootRef.value.removeEventListener('scrollend', pendingScrollEnd)
  pendingScrollEnd = null
}

async function runSettingsSearch(query: string) {
  const content = contentRef.value
  if (!content) return
  const items = Array.from(content.querySelectorAll<HTMLElement>('.setting-item'))
  const index = nextSettingsMatch(items.map(settingItemText), query, searchCursor)
  if (index === null) {
    searchCursor = null
    ui.settingsSearchMiss++
    return
  }
  searchCursor = { query, index }
  const item = items[index]
  clearPendingFlash()
  // 命中了才收起大播放器（没命中只在标题栏红震，盖不住）。它展开时设置页是 display: none，位置全是 0，等收起生效再量
  if (!player.widgetState) {
    collapsePlayer()
    await nextTick()
  }
  const root = rootRef.value
  if (!root) return

  // 自己算滚动目标而不用 scrollIntoView：后者会连带滚动外层 overflow: hidden 的容器，把主窗口布局推歪
  const rootRect = root.getBoundingClientRect()
  const itemRect = item.getBoundingClientRect()
  const delta = itemRect.top - rootRect.top - (root.clientHeight - itemRect.height) / 2
  const maxScroll = root.scrollHeight - root.clientHeight
  const target = Math.min(maxScroll, Math.max(0, root.scrollTop + delta))
  if (Math.abs(target - root.scrollTop) < 1) {
    sweep.flash(item)
    return
  }
  // 滚到位再闪，边滚边闪看不清是哪一行
  const flashOnce = () => {
    clearPendingFlash()
    sweep.flash(item)
  }
  pendingScrollEnd = flashOnce
  root.addEventListener('scrollend', flashOnce, { once: true })
  flashWaitTimer = window.setTimeout(flashOnce, SCROLL_SETTLE_FALLBACK_MS)
  root.scrollTo({ top: target, behavior: 'smooth' })
}

// 消费后立刻清掉：不清的话离开设置页再回来，immediate 会把上一次的搜索重放一遍
watch(() => ui.settingsSearch, (request) => {
  if (!request) return
  ui.settingsSearch = null
  // 路由切进来时内容可能还没渲染完，等一帧再量
  void nextTick(() => void runSettingsSearch(request.query))
}, { immediate: true })

const logoHomeOptions = [
  { value: '/', label: '音乐库' },
  { value: '/cloud', label: '插件' },
]
const logoHomeLabel = computed(() => logoHomeOptions.find(o => o.value === settings.logoHomePath)?.label ?? '音乐库')

// ── 下拉菜单 ──
// 同一时刻最多开一个。移出即关，"范围"是这一行加菜单（见 pointerInDropdownRange），按坐标判。开着时这一行"占住"黑条（sweep.hold），鼠标在菜单上时黑条不跟去菜单底下盖着的那几行。收起时这一行的黑"脱手"（sweep.detach）：共享黑条同时空出来，鼠标去了别的行就在那一行照常扫入，这一行的黑留在原地；菜单收完之后它平移并入共享黑条（鼠标出了列表就水平收回）
type SettingsDropdown = 'logo' | 'bgMode' | 'bgVeil' | 'bgBlur' | 'preloadNext' | 'preloadPrev'
const openDropdown = ref<SettingsDropdown | null>(null)
let openDropdownRow: HTMLElement | null = null
// 菜单收起动画的时长，与样式里 .select-menu 的 mask-size 过渡一致；只作 transitionend 没来时的兜底
const DROPDOWN_MENU_CLOSE_MS = 500
// 各个正在收的菜单的撤销函数，卸载时清掉。连着关开几个下拉时可能不止一个在收
const pendingSettles = new Set<() => void>()
// 最后一次的指针位置：滚动时重判范围、脱手的行往哪一侧收都用它
let lastPointer: { x: number; y: number } | null = null

function toggleDropdown(id: SettingsDropdown, e: MouseEvent) {
  if (openDropdown.value === id) {
    closeDropdown()
    return
  }
  openDropdown.value = id
  openDropdownRow = e.currentTarget as HTMLElement
  lastPointer = { x: e.clientX, y: e.clientY }
  sweep.hold(openDropdownRow)
}

function closeDropdown() {
  if (openDropdown.value === null || !openDropdownRow) return
  const row = openDropdownRow
  const menu = row.querySelector<HTMLElement>('.select-menu')
  openDropdown.value = null
  openDropdownRow = null
  // menu-open 一摘菜单的收起过渡就开始；这一行的黑先脱手留在原地。指针还在这一行本身上（再点一次行、Esc）就不脱手，照常亮着；在菜单上选了一项不算在行上
  const rect = row.getBoundingClientRect()
  const pointerOnRow = lastPointer !== null
    && lastPointer.x >= rect.left && lastPointer.x <= rect.right
    && lastPointer.y >= rect.top && lastPointer.y <= rect.bottom
  sweep.detach(pointerOnRow)
  settleAfterMenuClosed(row, menu)
}

// 菜单收完再让脱手的那一行收回。每次关闭各记各的，互不覆盖
function settleAfterMenuClosed(row: HTMLElement, menu: HTMLElement | null) {
  const onEnd = (e: TransitionEvent) => {
    // 选项自己的颜色过渡也会冒泡上来，只认菜单本身的遮罩
    if (e.target === menu && e.propertyName === 'mask-size') settle()
  }
  const cancel = () => {
    window.clearTimeout(timer)
    menu?.removeEventListener('transitionend', onEnd)
    pendingSettles.delete(cancel)
  }
  const settle = () => {
    cancel()
    sweep.settleDetached(row, lastPointer?.x ?? null)
  }
  menu?.addEventListener('transitionend', onEnd)
  const timer = window.setTimeout(settle, DROPDOWN_MENU_CLOSE_MS + 100)
  pendingSettles.add(cancel)
}

// 范围 = 这一行本身 + 菜单本身，两块各算各的，不取外接矩形。菜单贴在行末尾正下方，能进菜单的路只有从行末尾往下移，这正好是点开下拉时手所在的位置；从行的其他位置往下走就是去下一行了，按移出处理（菜单收起，下一行照常 hover）。外接矩形会把下面几行的左半截也圈进来，鼠标在那里 hover 不跟、菜单也不关，看着像被什么挡住了。现量不缓存：开着时页面可能滚动，菜单也在展开途中
function pointerInDropdownRange(x: number, y: number): boolean {
  const row = openDropdownRow
  if (!row) return false
  const inside = (r: DOMRect) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom
  if (inside(row.getBoundingClientRect())) return true
  const menu = row.querySelector<HTMLElement>('.select-menu')
  return menu !== null && inside(menu.getBoundingClientRect())
}

function onDropdownPointerMove(e: PointerEvent) {
  lastPointer = { x: e.clientX, y: e.clientY }
  if (!openDropdownRow) return
  if (!pointerInDropdownRange(e.clientX, e.clientY)) closeDropdown()
}

// 滚轮滚动时鼠标没动但范围跟着内容走了，按最后的指针位置再判一次
function onDropdownScroll() {
  if (!openDropdownRow || !lastPointer) return
  if (!pointerInDropdownRange(lastPointer.x, lastPointer.y)) closeDropdown()
}

// 鼠标直接出了窗口，pointermove 不会再来
function onDropdownPointerLeaveWindow() {
  closeDropdown()
}

// 捕获阶段：按在这一行和菜单以外就是点别处，菜单关掉，这一下照常落到被按的那一行上。正常情况下指针出了范围菜单早已关了，这里兜的是没有移动直接按下的情况（触屏、键盘唤起等）
function onDropdownOutsidePointerDown(e: PointerEvent) {
  if (!openDropdownRow) return
  if (openDropdownRow.contains(e.target as Node)) return
  closeDropdown()
}

function onDropdownKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape') closeDropdown()
}

function selectLogoHome(value: string) {
  settings.update({ logoHomePath: value })
  closeDropdown()
}

// ── 主窗口背景 ──
const backgroundMode = computed(() => backgroundModeOf(settings.backgroundMode))
const backgroundModeLabel = computed(() =>
  BACKGROUND_MODES.find(mode => mode.value === backgroundMode.value)?.label ?? '默认')
// 大播放器跟随主窗口背景时曲绘模糊让位，这一行灰掉并说明原因（开关值保留，不跟随或切回默认档就恢复）
const coverBlurOverridden = computed(() => backgroundMode.value !== 'default' && settings.playerFollowsBackground)
const coverBlurDesc = computed(() => coverBlurOverridden.value
  ? '大播放器正在跟随主窗口背景，关掉「大播放器跟随主窗口背景」后生效'
  : '在播放大界面用当前曲绘生成柔和模糊背景')

async function togglePlayerFollowsBackground() {
  await settings.update({ playerFollowsBackground: !settings.playerFollowsBackground })
}

// 当前生效的白纱档（文件里的值不在档位里时显示回落后的那档）
const backgroundVeilPercent = computed(() => Math.round(backgroundVeilOf(settings.backgroundVeil) * 100))

async function selectBackgroundMode(value: BackgroundMode) {
  closeDropdown()
  await settings.update({ backgroundMode: value })
}

async function selectBackgroundVeil(percent: number) {
  closeDropdown()
  await settings.update({ backgroundVeil: percent })
}

// 纯色：输入框就是个普通文本框，敲的时候不改写（每敲一下就过滤回写的话，中文输入法组字会被打断、长度卡死不好改）。回车、Esc、点到别处都算输入完成，当场生效：井号可有可无，非十六进制字符丢掉，不足六位末尾补 0，所以没有"输错"这回事。图片档也用这个颜色，垫在图片底下
const colorDraft = ref(backgroundColorOf(settings.backgroundColor))
const backgroundColorDesc = computed(() => backgroundMode.value === 'image'
  ? '图片透明的地方显示这个颜色，回车或点到别处生效'
  : '六位十六进制色值，回车或点到别处生效，不足六位末尾补 0')
watch(() => settings.backgroundColor, (value) => { colorDraft.value = backgroundColorOf(value) })

function commitBackgroundColor() {
  const color = hexDraftToColor(colorDraft.value)
  colorDraft.value = color
  if (color !== backgroundColorOf(settings.backgroundColor)) void settings.update({ backgroundColor: color })
}

const bgBlurLabel = computed(() => {
  const px = backgroundImageBlurOf(settings.backgroundImageBlur)
  return BACKGROUND_IMAGE_BLUR_OPTIONS.find(option => option.value === px)?.label ?? '无'
})

async function selectBackgroundImageBlur(px: number) {
  closeDropdown()
  await settings.update({ backgroundImageBlur: px })
}

const bgImageBusy = ref(false)

// 选的图复制进 data/backgrounds/，原图挪走删掉都不影响；设置里只记复制后的文件名
async function pickBackgroundImage() {
  if (bgImageBusy.value) return
  const extensions = await dialogExtensions('image')
  if (!extensions) return
  const { open: openDialog } = await import('@tauri-apps/plugin-dialog')
  const selected = await openDialog({
    title: '选择背景图片',
    filters: [{ name: '图片', extensions }],
  })
  if (typeof selected !== 'string') return
  bgImageBusy.value = true
  try {
    const name = await importBackgroundImage(selected)
    await settings.update({ backgroundImage: name })
  } catch (e) {
    void errorFileLog('background', 'import-failed', { error: String(e) })
    useNoticeStore().push(`背景图片导入失败：${String(e)}`, { type: 'error' })
  } finally {
    bgImageBusy.value = false
  }
}


// 下载目录
async function changeDownloadDir() {
  const { open: openDialog } = await import('@tauri-apps/plugin-dialog')
  const selected = await openDialog({ directory: true, title: '选择下载目录' })
  if (selected) {
    await settings.update({ downloadDir: selected as string })
  }
}

// 缓存
const cacheDir = ref('')
const cacheDesc = ref('正在计算大小...')
const clearing = ref(false)

async function loadCacheInfo() {
  try {
    cacheDir.value = await getCacheDir()
    const info = await getBpmCacheInfo()
    if (info.sizeBytes === 0 && info.count === 0) {
      cacheDesc.value = '当前无缓存'
    } else if (info.sizeBytes >= 1048576) {
      cacheDesc.value = `点击清除 ${(info.sizeBytes / 1048576).toFixed(2)} MB 缓存`
    } else if (info.sizeBytes >= 1024) {
      cacheDesc.value = `点击清除 ${(info.sizeBytes / 1024).toFixed(1)} KB 缓存`
    } else {
      cacheDesc.value = `点击清除 ${info.sizeBytes} B 缓存`
    }
  } catch {
    cacheDesc.value = '当前无缓存'
  }
}

// 清缓存只调缓存 command（Rust 侧物理限定 cache/ 分区），不承担账号/session/用户数据清理，登出只在账号区域的登出按钮
async function clearAllCache() {
  if (clearing.value) return
  clearing.value = true
  cacheDesc.value = '清除中...'
  try {
    await clearBpmCache()
    await loadCacheInfo()
  } catch (e) {
    // 删除失败（文件被占用等）必须可见：不能停在"清除中..."装忙。Rust 侧已 err_log，前端配对留痕
    cacheDesc.value = '清除失败：部分文件可能被占用，请稍后重试'
    void errorFileLog('cache', 'clear-failed', { error: String(e) })
  } finally {
    clearing.value = false
  }
}

// 缓存目录固定在 app_data_dir/cache（不可自定义，避免任意路径清理风险），按钮只做打开
async function openCacheDir() {
  if (!cacheDir.value) return
  const { openPath } = await import('@tauri-apps/plugin-opener')
  await openPath(cacheDir.value)
}

// ── 账号 ──
// 需要登录的已启用插件才在账号区出现，免登录插件没有账号可言。昵称只在用户去过插件页登录过（provider 已持有 userProfile）时显示，设置页不为了一行字额外发请求；拿不到就退回登录态本身
const accountPlugins = computed(() => registry.usable.filter(p => p.requiresAuth))

function accountLoggedIn(id: string): boolean {
  return getProvider(id)?.loggedIn === true
}

function accountDesc(id: string): string {
  const provider = getProvider(id)
  if (!provider?.loggedIn) return '未登录'
  return provider.userProfile?.nickname || '已登录'
}

// 后端删除凭证失败时 provider 会抛错且不清前端状态（可重试），这里红震提示。按插件 id 分别记，多个账号同时登出互不干扰
const loggingOut = ref<Record<string, boolean>>({})
const logoutFailed = ref<Record<string, boolean>>({})
const logoutShakeTimers = new Map<string, ReturnType<typeof setTimeout>>()

async function handleLogout(id: string) {
  if (loggingOut.value[id]) return
  loggingOut.value[id] = true
  try {
    const provider = getProvider(id)
    if (!provider) throw new Error('插件不可用')
    // 摘要刷新收口在 provider.logout() 里（与登录成功那侧对称），这里不各刷各的
    await provider.logout()
  } catch (e) {
    logoutFailed.value[id] = true
    void errorFileLog('plugin', 'logout-failed', { plugin: id, error: String(e) })
    const existing = logoutShakeTimers.get(id)
    if (existing) clearTimeout(existing)
    logoutShakeTimers.set(id, setTimeout(() => { logoutFailed.value[id] = false }, 1500))
  } finally {
    loggingOut.value[id] = false
  }
}

// 插件管理面板。开合状态是纯展现，留在组件本地；中央面板形态自带遮罩点击关闭，不需要视图级外部关闭监听
const pluginPanelOpen = ref(false)

// ── 数据刷新：确认后进入不可取消的进度模态，为保数据完整性中途不可取消。单项失败记入汇总继续跑 ──
const refreshConfirmOpen = ref(false)
const refreshRunning = ref(false)
const refreshDone = ref(false)
const refreshProgress = ref<RefreshProgress>({ detail: '', current: 0, total: 1 })
const refreshFailures = ref<string[]>([])
const refreshReports = ref<RefreshReport[]>([])
const refreshedCount = ref(0)

const refreshBarWidth = computed(() => refreshDone.value
  ? '100%'
  : `${Math.round((refreshProgress.value.current / Math.max(1, refreshProgress.value.total)) * 100)}%`)

const refreshDoneText = computed(() => {
  const base = `已刷新 ${refreshedCount.value} 条曲目信息`
  return refreshFailures.value.length > 0
    ? `${base}，${refreshFailures.value.length} 项失败`
    : base
})

async function startRefresh() {
  refreshConfirmOpen.value = false
  refreshRunning.value = true
  refreshDone.value = false
  refreshFailures.value = []
  refreshReports.value = []
  refreshedCount.value = 0
  refreshProgress.value = { detail: '准备中', current: 0, total: 1 }
  try {
    const result = await refreshAllData(progress => { refreshProgress.value = progress })
    refreshFailures.value = result.failures
    refreshReports.value = result.reports
    refreshedCount.value = result.refreshedTracks
  } finally {
    // 无论中途炸了什么，模态必须能走到完成态（不可取消的另一面是必须可结束）
    refreshDone.value = true
  }
}

onMounted(() => {
  loadCacheInfo()
  // 设置页账号区直接展示 provider 真源；启动后未进过插件页时也主动核一次上游状态
  for (const plugin of accountPlugins.value) void getProvider(plugin.id)?.checkLoginStatus()
  // 捕获阶段接管录入，不依赖动态 input 的 autofocus（WebView2 不保证重复插入时再次聚焦）。
  window.addEventListener('keydown', onShortcutCaptureKeydown, true)
  document.addEventListener('pointerdown', onDropdownOutsidePointerDown, true)
  document.addEventListener('pointermove', onDropdownPointerMove, { passive: true })
  document.documentElement.addEventListener('mouseleave', onDropdownPointerLeaveWindow)
  rootRef.value?.addEventListener('scroll', onDropdownScroll, { passive: true })
  window.addEventListener('keydown', onDropdownKeydown)
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onShortcutCaptureKeydown, true)
  document.removeEventListener('pointerdown', onDropdownOutsidePointerDown, true)
  document.removeEventListener('pointermove', onDropdownPointerMove)
  document.documentElement.removeEventListener('mouseleave', onDropdownPointerLeaveWindow)
  rootRef.value?.removeEventListener('scroll', onDropdownScroll)
  window.removeEventListener('keydown', onDropdownKeydown)
  for (const cancel of Array.from(pendingSettles)) cancel()
  clearPendingFlash()
})

async function toggleMinimizeToTray() {
  await settings.update({ minimizeToTray: !settings.minimizeToTray })
}

async function togglePlayerAlwaysOnTop() {
  await settings.update({ playerAlwaysOnTop: !settings.playerAlwaysOnTop })
}

async function togglePlaybackFade() {
  await settings.update({ playbackFade: !settings.playbackFade })
}

async function togglePlaybackPreload() {
  await settings.update({ playbackPreload: !settings.playbackPreload })
}

const preloadNextCount = computed(() => preloadNextCountOf(settings.playbackPreloadNext))
const preloadPrevCount = computed(() => preloadPrevCountOf(settings.playbackPreloadPrev))
const preloadCountLabel = (count: number) => count === 0 ? '不预载' : `${count} 首`

async function selectPreloadNext(count: number) {
  closeDropdown()
  await settings.update({ playbackPreloadNext: count })
}

async function selectPreloadPrev(count: number) {
  closeDropdown()
  await settings.update({ playbackPreloadPrev: count })
}

async function toggleDebugFileLogging() {
  await settings.update({ debugFileLogging: !settings.debugFileLogging })
}

async function toggleAutomaticUpdates() {
  // 安装失败规范：本版本安装失败后更新功能停用，开关不可设置（安装其他版本自动解除）
  if (updater.status.installFailed) return
  const enabled = !settings.automaticUpdatesEnabled
  await settings.update({ automaticUpdatesEnabled: enabled })
  await updater.setAutomatic(enabled)
}

type PerformanceWarningFeature = 'coverBlur' | 'lyricBlur'
const performanceWarningFeature = ref<PerformanceWarningFeature | null>(null)
const performanceWarningTitle = computed(() => performanceWarningFeature.value === 'coverBlur'
  ? '开启背景封面模糊'
  : '开启歌词模糊')
const performanceWarningCode = computed(() => performanceWarningFeature.value === 'coverBlur'
  ? 'GFX / 01'
  : 'GFX / 02')
const performanceWarningMessage = computed(() => performanceWarningFeature.value === 'coverBlur'
  ? '播放大界面会持续处理全屏曲绘模糊层，增加 GPU 合成与显存带宽负载；低性能设备可能出现卡顿。'
  : '歌词景深会为多行文字应用动态模糊，增加图形合成负载；低性能设备可能出现掉帧。')

function closePerformanceWarning() {
  performanceWarningFeature.value = null
}

async function confirmPerformanceFeature() {
  const feature = performanceWarningFeature.value
  closePerformanceWarning()
  if (feature === 'coverBlur') await settings.update({ coverBlur: true })
  if (feature === 'lyricBlur') await settings.update({ lyricBlur: true })
}

async function toggleCoverBlur() {
  if (!settings.coverBlur) {
    performanceWarningFeature.value = 'coverBlur'
    return
  }
  await settings.update({ coverBlur: false })
}

async function toggleLyricBlur() {
  if (!settings.lyricBlur) {
    performanceWarningFeature.value = 'lyricBlur'
    return
  }
  await settings.update({ lyricBlur: false })
}

// ── 快捷键配置 ──
// 动作清单来自注册表（utils/shortcuts.ts），生效键位 = 默认 + settings.shortcuts 覆盖；保存走 settings.update（Rust 落盘），运行时 useKeyboardShortcuts 每次按键现读，改完立即生效
const shortcutActions = SHORTCUT_ACTIONS
const shortcutBindings = computed(() => effectiveBindings(settings.shortcuts))

const editingId = ref<string | null>(null)
const shortcutCaptureHint = ref('')
const savingShortcutId = ref<string | null>(null)
// 冲突红震的目标动作 id
const shakeShortcutId = ref<string | null>(null)
let shakeTimer: ReturnType<typeof setTimeout> | null = null

function startEdit(id: string) {
  if (savingShortcutId.value) return
  const def = shortcutActions.find(a => a.id === id)
  if (def?.fixed) return // 固定键位不可自定义
  shortcutCaptureHint.value = ''
  editingId.value = id
}

function stopEdit() {
  editingId.value = null
  shortcutCaptureHint.value = ''
}

async function onKeyCapture(e: KeyboardEvent, actionId: string) {
  e.preventDefault()
  // 同一 window 上可能还有全局播放快捷键和在线 MV监听；录入态必须在捕获阶段独占本次按键。
  e.stopImmediatePropagation()
  if (savingShortcutId.value) return

  // Escape 取消编辑（因此 escape 动作标记为 fixed 不可录入）
  if (e.key === 'Escape') {
    stopEdit()
    return
  }

  // 空字符串是“明确停用”覆盖值，不会回退到默认键位。
  if (e.code === 'Delete' || e.code === 'Backspace') {
    savingShortcutId.value = actionId
    shortcutCaptureHint.value = '正在停用...'
    try {
      await settings.update({ shortcuts: { ...settings.shortcuts, [actionId]: '' } })
      stopEdit()
    } catch {
      shortcutCaptureHint.value = '停用失败，请重试'
      shakeShortcutId.value = actionId
      if (shakeTimer) clearTimeout(shakeTimer)
      shakeTimer = setTimeout(() => { shakeShortcutId.value = null }, 500)
    } finally {
      savingShortcutId.value = null
    }
    return
  }

  // 当前绑定模型不包含 Meta，明确拒绝，避免 Win+P 被静默保存成普通 P。
  if (e.metaKey || e.code === 'MetaLeft' || e.code === 'MetaRight') {
    shortcutCaptureHint.value = '暂不支持 Win 键'
    return
  }

  const binding = bindingFromEvent(e)
  if (!binding) return // 单独修饰键，继续等待主键

  // 冲突检测：与其他动作撞车 → 红震 0.5s，不保存
  const conflict = findConflict(settings.shortcuts, actionId, binding)
  if (conflict) {
    stopEdit()
    shakeShortcutId.value = actionId
    if (shakeTimer) clearTimeout(shakeTimer)
    shakeTimer = setTimeout(() => { shakeShortcutId.value = null }, 500)
    return
  }

  savingShortcutId.value = actionId
  shortcutCaptureHint.value = '正在保存...'
  try {
    await settings.update({ shortcuts: { ...settings.shortcuts, [actionId]: binding } })
    stopEdit()
  } catch {
    shortcutCaptureHint.value = '保存失败，请重试'
    shakeShortcutId.value = actionId
    if (shakeTimer) clearTimeout(shakeTimer)
    shakeTimer = setTimeout(() => { shakeShortcutId.value = null }, 500)
  } finally {
    savingShortcutId.value = null
  }
}

function onShortcutCaptureKeydown(e: KeyboardEvent) {
  const actionId = editingId.value
  if (!actionId) return
  void onKeyCapture(e, actionId)
}
</script>

<template>
  <div class="settings" ref="rootRef">
    <div class="settings-content" ref="contentRef">
      <h2 class="section-title">通用</h2>

      <div class="setting-item" @click="toggleMinimizeToTray">
        <div class="layer layer-base">
          <div class="setting-info">
            <span class="setting-label">最小化到托盘</span>
            <span class="setting-desc">关闭窗口时最小化到系统托盘，而不是退出程序</span>
          </div>
          <div class="checkbox" :class="{ checked: settings.minimizeToTray }">
            <svg v-if="settings.minimizeToTray" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
              <path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z" fill="currentColor"/>
            </svg>
          </div>
        </div>
        <div class="layer layer-mask">
          <div class="setting-info">
            <span class="setting-label">最小化到托盘</span>
            <span class="setting-desc">关闭窗口时最小化到系统托盘，而不是退出程序</span>
          </div>
          <div class="checkbox checked-white" :class="{ checked: settings.minimizeToTray }">
            <svg v-if="settings.minimizeToTray" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
              <path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z" fill="currentColor"/>
            </svg>
          </div>
        </div>
      </div>

      <div class="setting-item" @click="togglePlayerAlwaysOnTop">
        <div class="layer layer-base">
          <div class="setting-info">
            <span class="setting-label">置顶播放器</span>
            <span class="setting-desc">让主窗口和悬浮播放器保持在其他窗口上方</span>
          </div>
          <div class="checkbox" :class="{ checked: settings.playerAlwaysOnTop }">
            <svg v-if="settings.playerAlwaysOnTop" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
              <path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z" fill="currentColor"/>
            </svg>
          </div>
        </div>
        <div class="layer layer-mask">
          <div class="setting-info">
            <span class="setting-label">置顶播放器</span>
            <span class="setting-desc">让主窗口和悬浮播放器保持在其他窗口上方</span>
          </div>
          <div class="checkbox checked-white" :class="{ checked: settings.playerAlwaysOnTop }">
            <svg v-if="settings.playerAlwaysOnTop" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
              <path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z" fill="currentColor"/>
            </svg>
          </div>
        </div>
      </div>

      <div class="setting-item" :class="{ 'update-locked': updater.status.installFailed }" @click="toggleAutomaticUpdates">
        <div class="layer layer-base">
          <div class="setting-info">
            <span class="setting-label">自动更新</span>
            <span class="setting-desc">后台下载并验签；普通更新在下次启动时自动安装，紧急安全补丁会立即闪断更新</span>
          </div>
          <div class="checkbox" :class="{ checked: settings.automaticUpdatesEnabled }">
            <svg v-if="settings.automaticUpdatesEnabled" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
              <path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z" fill="currentColor"/>
            </svg>
          </div>
        </div>
        <div class="layer layer-mask">
          <div class="setting-info">
            <span class="setting-label">自动更新</span>
            <span class="setting-desc">后台下载并验签；普通更新在下次启动时自动安装，紧急安全补丁会立即闪断更新</span>
          </div>
          <div class="checkbox checked-white" :class="{ checked: settings.automaticUpdatesEnabled }">
            <svg v-if="settings.automaticUpdatesEnabled" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
              <path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z" fill="currentColor"/>
            </svg>
          </div>
        </div>
      </div>

      <div class="setting-item cache-item" :class="{ 'update-locked': updater.status.installFailed }">
        <div class="layer layer-base">
          <div class="setting-info">
            <span class="setting-label">更新状态</span>
            <span class="setting-desc">{{ updater.statusText }}</span>
          </div>
          <button
            class="setting-btn"
            :class="{ cancel: updater.updating }"
            :disabled="updater.status.installFailed"
            @click.stop="updater.updating ? updater.cancelNow() : updater.checkNow(true)"
          >{{ updater.updating ? '取消更新' : '立即检查' }}</button>
        </div>
        <div class="layer layer-mask">
          <div class="setting-info">
            <span class="setting-label">更新状态</span>
            <span class="setting-desc">{{ updater.statusText }}</span>
          </div>
          <button
            class="setting-btn"
            :class="{ cancel: updater.updating }"
            :disabled="updater.status.installFailed"
            @click.stop="updater.updating ? updater.cancelNow() : updater.checkNow(true)"
          >{{ updater.updating ? '取消更新' : '立即检查' }}</button>
        </div>
      </div>

      <div class="setting-item setting-dropdown" @click="toggleDropdown('logo', $event)">
        <div class="layer layer-base">
          <div class="setting-info">
            <span class="setting-label">Logo 首页</span>
            <span class="setting-desc">点击 Logo 时跳转到的页面</span>
          </div>
          <div class="select-trigger">
            <span class="select-value">{{ logoHomeLabel }}</span>
            <svg class="select-arrow" :class="{ open: openDropdown === 'logo' }" viewBox="6 7 12 10" xmlns="http://www.w3.org/2000/svg">
              <path d="M7.41 8.59L12 13.17l4.59-4.58L18 10l-6 6-6-6z" fill="currentColor"/>
            </svg>
          </div>
        </div>
        <div class="layer layer-mask">
          <div class="setting-info">
            <span class="setting-label">Logo 首页</span>
            <span class="setting-desc">点击 Logo 时跳转到的页面</span>
          </div>
          <div class="select-trigger">
            <span class="select-value">{{ logoHomeLabel }}</span>
            <svg class="select-arrow" :class="{ open: openDropdown === 'logo' }" viewBox="6 7 12 10" xmlns="http://www.w3.org/2000/svg">
              <path d="M7.41 8.59L12 13.17l4.59-4.58L18 10l-6 6-6-6z" fill="currentColor"/>
            </svg>
          </div>
        </div>
        <div class="select-menu" :class="{ 'menu-open': openDropdown === 'logo' }" @click.stop>
          <button
            v-for="opt in logoHomeOptions"
            :key="opt.value"
            class="select-option"
            :class="{ selected: opt.value === settings.logoHomePath }"
            @click="selectLogoHome(opt.value)"
          >{{ opt.label }}</button>
        </div>
      </div>

      <div class="setting-item cache-item" @click="changeDownloadDir">
        <div class="layer layer-base">
          <div class="setting-info">
            <span class="setting-label">下载位置</span>
            <span class="setting-desc">{{ settings.downloadDir || '默认位置' }}</span>
          </div>
          <button class="setting-btn" @click.stop="changeDownloadDir">更改</button>
        </div>
        <div class="layer layer-mask">
          <div class="setting-info">
            <span class="setting-label">下载位置</span>
            <span class="setting-desc">{{ settings.downloadDir || '默认位置' }}</span>
          </div>
          <button class="setting-btn" @click.stop="changeDownloadDir">更改</button>
        </div>
      </div>

      <div class="setting-item cache-item" @click="clearAllCache">
        <div class="layer layer-base">
          <div class="setting-info">
            <span class="setting-label">缓存设置</span>
            <span class="setting-desc">{{ cacheDesc }}</span>
          </div>
          <button class="setting-btn" @click.stop="openCacheDir">打开位置</button>
        </div>
        <div class="layer layer-mask">
          <div class="setting-info">
            <span class="setting-label">缓存设置</span>
            <span class="setting-desc">{{ cacheDesc }}</span>
          </div>
          <button class="setting-btn" @click.stop="openCacheDir">打开位置</button>
        </div>
      </div>

      <div class="setting-item" @click="togglePlaybackPreload">
        <div class="layer layer-base">
          <div class="setting-info">
            <span class="setting-label">播放预载</span>
            <span class="setting-desc">提前缓冲上下几首的开头</span>
          </div>
          <div class="checkbox" :class="{ checked: settings.playbackPreload }">
            <svg v-if="settings.playbackPreload" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
              <path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z" fill="currentColor"/>
            </svg>
          </div>
        </div>
        <div class="layer layer-mask">
          <div class="setting-info">
            <span class="setting-label">播放预载</span>
            <span class="setting-desc">提前缓冲上下几首的开头</span>
          </div>
          <div class="checkbox checked-white" :class="{ checked: settings.playbackPreload }">
            <svg v-if="settings.playbackPreload" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
              <path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z" fill="currentColor"/>
            </svg>
          </div>
        </div>
      </div>

      <div
        v-if="settings.playbackPreload"
        class="setting-item setting-dropdown"
        @click="toggleDropdown('preloadNext', $event)"
      >
        <div class="layer layer-base">
          <div class="setting-info">
            <span class="setting-label">往下预载</span>
            <span class="setting-desc">按下一首会依次放到的几首</span>
          </div>
          <div class="select-trigger">
            <span class="select-value">{{ preloadCountLabel(preloadNextCount) }}</span>
            <svg class="select-arrow" :class="{ open: openDropdown === 'preloadNext' }" viewBox="6 7 12 10" xmlns="http://www.w3.org/2000/svg">
              <path d="M7.41 8.59L12 13.17l4.59-4.58L18 10l-6 6-6-6z" fill="currentColor"/>
            </svg>
          </div>
        </div>
        <div class="layer layer-mask">
          <div class="setting-info">
            <span class="setting-label">往下预载</span>
            <span class="setting-desc">按下一首会依次放到的几首</span>
          </div>
          <div class="select-trigger">
            <span class="select-value">{{ preloadCountLabel(preloadNextCount) }}</span>
            <svg class="select-arrow" :class="{ open: openDropdown === 'preloadNext' }" viewBox="6 7 12 10" xmlns="http://www.w3.org/2000/svg">
              <path d="M7.41 8.59L12 13.17l4.59-4.58L18 10l-6 6-6-6z" fill="currentColor"/>
            </svg>
          </div>
        </div>
        <div class="select-menu" :class="{ 'menu-open': openDropdown === 'preloadNext' }" @click.stop>
          <button
            v-for="count in PRELOAD_NEXT_OPTIONS"
            :key="count"
            class="select-option"
            :class="{ selected: count === preloadNextCount }"
            @click="selectPreloadNext(count)"
          >{{ preloadCountLabel(count) }}</button>
        </div>
      </div>

      <div
        v-if="settings.playbackPreload"
        class="setting-item setting-dropdown"
        @click="toggleDropdown('preloadPrev', $event)"
      >
        <div class="layer layer-base">
          <div class="setting-info">
            <span class="setting-label">往上预载</span>
            <span class="setting-desc">按上一首会依次放到的几首</span>
          </div>
          <div class="select-trigger">
            <span class="select-value">{{ preloadCountLabel(preloadPrevCount) }}</span>
            <svg class="select-arrow" :class="{ open: openDropdown === 'preloadPrev' }" viewBox="6 7 12 10" xmlns="http://www.w3.org/2000/svg">
              <path d="M7.41 8.59L12 13.17l4.59-4.58L18 10l-6 6-6-6z" fill="currentColor"/>
            </svg>
          </div>
        </div>
        <div class="layer layer-mask">
          <div class="setting-info">
            <span class="setting-label">往上预载</span>
            <span class="setting-desc">按上一首会依次放到的几首</span>
          </div>
          <div class="select-trigger">
            <span class="select-value">{{ preloadCountLabel(preloadPrevCount) }}</span>
            <svg class="select-arrow" :class="{ open: openDropdown === 'preloadPrev' }" viewBox="6 7 12 10" xmlns="http://www.w3.org/2000/svg">
              <path d="M7.41 8.59L12 13.17l4.59-4.58L18 10l-6 6-6-6z" fill="currentColor"/>
            </svg>
          </div>
        </div>
        <div class="select-menu" :class="{ 'menu-open': openDropdown === 'preloadPrev' }" @click.stop>
          <button
            v-for="count in PRELOAD_PREV_OPTIONS"
            :key="count"
            class="select-option"
            :class="{ selected: count === preloadPrevCount }"
            @click="selectPreloadPrev(count)"
          >{{ preloadCountLabel(count) }}</button>
        </div>
      </div>

      <div class="setting-item">
        <div class="layer layer-base">
          <div class="setting-info">
            <span class="setting-label">数据刷新</span>
            <span class="setting-desc">重扫本地音乐库，重拉喜欢与导入歌单的曲目信息</span>
          </div>
          <button class="setting-btn" @click="refreshConfirmOpen = true">刷新</button>
        </div>
        <div class="layer layer-mask">
          <div class="setting-info">
            <span class="setting-label">数据刷新</span>
            <span class="setting-desc">重扫本地音乐库，重拉喜欢与导入歌单的曲目信息</span>
          </div>
          <button class="setting-btn">刷新</button>
        </div>
      </div>

      <!-- 个性化：看起来、听起来什么样的设置（背景、模糊、淡入淡出）。功能行为类的（托盘、置顶、更新、Logo 首页）留在通用 -->
      <h2 class="section-title">个性化</h2>

      <div class="setting-item setting-dropdown" @click="toggleDropdown('bgMode', $event)">
        <div class="layer layer-base">
          <div class="setting-info">
            <span class="setting-label">主窗口背景</span>
            <span class="setting-desc">默认渐变、纯色、自选图片，或跟随当前歌曲的曲绘</span>
          </div>
          <div class="select-trigger">
            <span class="select-value">{{ backgroundModeLabel }}</span>
            <svg class="select-arrow" :class="{ open: openDropdown === 'bgMode' }" viewBox="6 7 12 10" xmlns="http://www.w3.org/2000/svg">
              <path d="M7.41 8.59L12 13.17l4.59-4.58L18 10l-6 6-6-6z" fill="currentColor"/>
            </svg>
          </div>
        </div>
        <div class="layer layer-mask">
          <div class="setting-info">
            <span class="setting-label">主窗口背景</span>
            <span class="setting-desc">默认渐变、纯色、自选图片，或跟随当前歌曲的曲绘</span>
          </div>
          <div class="select-trigger">
            <span class="select-value">{{ backgroundModeLabel }}</span>
            <svg class="select-arrow" :class="{ open: openDropdown === 'bgMode' }" viewBox="6 7 12 10" xmlns="http://www.w3.org/2000/svg">
              <path d="M7.41 8.59L12 13.17l4.59-4.58L18 10l-6 6-6-6z" fill="currentColor"/>
            </svg>
          </div>
        </div>
        <div class="select-menu" :class="{ 'menu-open': openDropdown === 'bgMode' }" @click.stop>
          <button
            v-for="opt in BACKGROUND_MODES"
            :key="opt.value"
            class="select-option"
            :class="{ selected: opt.value === backgroundMode }"
            @click="selectBackgroundMode(opt.value)"
          >{{ opt.label }}</button>
        </div>
      </div>

      <div v-if="backgroundMode === 'image'" class="setting-item" @click="pickBackgroundImage">
        <div class="layer layer-base">
          <div class="setting-info">
            <span class="setting-label">背景图片</span>
            <span class="setting-desc">{{ settings.backgroundImage === null ? '还没有选择图片，当前显示默认背景' : '图片已复制进应用数据，原图移走不受影响' }}</span>
          </div>
          <button class="setting-btn" :disabled="bgImageBusy" @click.stop="pickBackgroundImage">{{ bgImageBusy ? '导入中' : '选择' }}</button>
        </div>
        <div class="layer layer-mask">
          <div class="setting-info">
            <span class="setting-label">背景图片</span>
            <span class="setting-desc">{{ settings.backgroundImage === null ? '还没有选择图片，当前显示默认背景' : '图片已复制进应用数据，原图移走不受影响' }}</span>
          </div>
          <button class="setting-btn" tabindex="-1">{{ bgImageBusy ? '导入中' : '选择' }}</button>
        </div>
      </div>

      <!-- 纯色档与图片档：十六进制输入，井号固定在框前，左边一块显示当前生效的颜色。图片档下这个颜色垫在图片底下，透明的地方露出来。蒙版层只是视觉副本，输入框在那边换成等宽文本 -->
      <div v-if="backgroundMode === 'solid' || backgroundMode === 'image'" class="setting-item">
        <div class="layer layer-base">
          <div class="setting-info">
            <span class="setting-label">背景颜色</span>
            <span class="setting-desc">{{ backgroundColorDesc }}</span>
          </div>
          <div class="color-picker">
            <span class="color-swatch" :style="{ backgroundColor: backgroundColorOf(settings.backgroundColor) }"></span>
            <label class="color-input" @click.stop>
              <input
                v-model="colorDraft"
                type="text"
                spellcheck="false"
                maxlength="7"
                @blur="commitBackgroundColor"
                @keydown.enter="($event.target as HTMLInputElement).blur()"
                @keydown.esc="($event.target as HTMLInputElement).blur()"
              />
            </label>
          </div>
        </div>
        <div class="layer layer-mask">
          <div class="setting-info">
            <span class="setting-label">背景颜色</span>
            <span class="setting-desc">{{ backgroundColorDesc }}</span>
          </div>
          <div class="color-picker">
            <span class="color-swatch" :style="{ backgroundColor: backgroundColorOf(settings.backgroundColor) }"></span>
            <span class="color-input"><span class="color-text">{{ colorDraft }}</span></span>
          </div>
        </div>
      </div>

      <div
        v-if="backgroundMode === 'image'"
        class="setting-item setting-dropdown"
        @click="toggleDropdown('bgBlur', $event)"
      >
        <div class="layer layer-base">
          <div class="setting-info">
            <span class="setting-label">图片模糊</span>
            <span class="setting-desc">给背景图片加模糊，图案不抢内容的视线</span>
          </div>
          <div class="select-trigger">
            <span class="select-value">{{ bgBlurLabel }}</span>
            <svg class="select-arrow" :class="{ open: openDropdown === 'bgBlur' }" viewBox="6 7 12 10" xmlns="http://www.w3.org/2000/svg">
              <path d="M7.41 8.59L12 13.17l4.59-4.58L18 10l-6 6-6-6z" fill="currentColor"/>
            </svg>
          </div>
        </div>
        <div class="layer layer-mask">
          <div class="setting-info">
            <span class="setting-label">图片模糊</span>
            <span class="setting-desc">给背景图片加模糊，图案不抢内容的视线</span>
          </div>
          <div class="select-trigger">
            <span class="select-value">{{ bgBlurLabel }}</span>
            <svg class="select-arrow" :class="{ open: openDropdown === 'bgBlur' }" viewBox="6 7 12 10" xmlns="http://www.w3.org/2000/svg">
              <path d="M7.41 8.59L12 13.17l4.59-4.58L18 10l-6 6-6-6z" fill="currentColor"/>
            </svg>
          </div>
        </div>
        <div class="select-menu" :class="{ 'menu-open': openDropdown === 'bgBlur' }" @click.stop>
          <button
            v-for="option in BACKGROUND_IMAGE_BLUR_OPTIONS"
            :key="option.value"
            class="select-option"
            :class="{ selected: option.value === backgroundImageBlurOf(settings.backgroundImageBlur) }"
            @click="selectBackgroundImageBlur(option.value)"
          >{{ option.label }}</button>
        </div>
      </div>

      <div
        v-if="backgroundMode === 'image' || backgroundMode === 'cover'"
        class="setting-item setting-dropdown"
        @click="toggleDropdown('bgVeil', $event)"
      >
        <div class="layer layer-base">
          <div class="setting-info">
            <span class="setting-label">背景白纱</span>
            <span class="setting-desc">在背景上盖一层白色，保证文字看得清</span>
          </div>
          <div class="select-trigger">
            <span class="select-value">{{ backgroundVeilPercent }}%</span>
            <svg class="select-arrow" :class="{ open: openDropdown === 'bgVeil' }" viewBox="6 7 12 10" xmlns="http://www.w3.org/2000/svg">
              <path d="M7.41 8.59L12 13.17l4.59-4.58L18 10l-6 6-6-6z" fill="currentColor"/>
            </svg>
          </div>
        </div>
        <div class="layer layer-mask">
          <div class="setting-info">
            <span class="setting-label">背景白纱</span>
            <span class="setting-desc">在背景上盖一层白色，保证文字看得清</span>
          </div>
          <div class="select-trigger">
            <span class="select-value">{{ backgroundVeilPercent }}%</span>
            <svg class="select-arrow" :class="{ open: openDropdown === 'bgVeil' }" viewBox="6 7 12 10" xmlns="http://www.w3.org/2000/svg">
              <path d="M7.41 8.59L12 13.17l4.59-4.58L18 10l-6 6-6-6z" fill="currentColor"/>
            </svg>
          </div>
        </div>
        <div class="select-menu" :class="{ 'menu-open': openDropdown === 'bgVeil' }" @click.stop>
          <button
            v-for="percent in BACKGROUND_VEIL_OPTIONS"
            :key="percent"
            class="select-option"
            :class="{ selected: percent === backgroundVeilPercent }"
            @click="selectBackgroundVeil(percent)"
          >{{ percent }}%</button>
        </div>
      </div>

      <div v-if="backgroundMode !== 'default'" class="setting-item" @click="togglePlayerFollowsBackground">
        <div class="layer layer-base">
          <div class="setting-info">
            <span class="setting-label">大播放器跟随主窗口背景</span>
            <span class="setting-desc">关掉后大播放器用自己的背景（背景封面模糊或原来的渐变）</span>
          </div>
          <div class="checkbox" :class="{ checked: settings.playerFollowsBackground }">
            <svg v-if="settings.playerFollowsBackground" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
              <path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z" fill="currentColor"/>
            </svg>
          </div>
        </div>
        <div class="layer layer-mask">
          <div class="setting-info">
            <span class="setting-label">大播放器跟随主窗口背景</span>
            <span class="setting-desc">关掉后大播放器用自己的背景（背景封面模糊或原来的渐变）</span>
          </div>
          <div class="checkbox checked-white" :class="{ checked: settings.playerFollowsBackground }">
            <svg v-if="settings.playerFollowsBackground" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
              <path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z" fill="currentColor"/>
            </svg>
          </div>
        </div>
      </div>

      <div class="setting-item" :class="{ 'setting-overridden': coverBlurOverridden }" @click="toggleCoverBlur">
        <div class="layer layer-base">
          <div class="setting-info">
            <span class="setting-label">背景封面模糊</span>
            <span class="setting-desc">{{ coverBlurDesc }}</span>
          </div>
          <div class="checkbox" :class="{ checked: settings.coverBlur }">
            <svg v-if="settings.coverBlur" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
              <path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z" fill="currentColor"/>
            </svg>
          </div>
        </div>
        <div class="layer layer-mask">
          <div class="setting-info">
            <span class="setting-label">背景封面模糊</span>
            <span class="setting-desc">{{ coverBlurDesc }}</span>
          </div>
          <div class="checkbox checked-white" :class="{ checked: settings.coverBlur }">
            <svg v-if="settings.coverBlur" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
              <path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z" fill="currentColor"/>
            </svg>
          </div>
        </div>
      </div>

      <div class="setting-item" @click="toggleLyricBlur">
        <div class="layer layer-base">
          <div class="setting-info">
            <span class="setting-label">歌词模糊</span>
            <span class="setting-desc">按当前歌词行呈现前深后浅的景深效果</span>
          </div>
          <div class="checkbox" :class="{ checked: settings.lyricBlur }">
            <svg v-if="settings.lyricBlur" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
              <path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z" fill="currentColor"/>
            </svg>
          </div>
        </div>
        <div class="layer layer-mask">
          <div class="setting-info">
            <span class="setting-label">歌词模糊</span>
            <span class="setting-desc">按当前歌词行呈现前深后浅的景深效果</span>
          </div>
          <div class="checkbox checked-white" :class="{ checked: settings.lyricBlur }">
            <svg v-if="settings.lyricBlur" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
              <path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z" fill="currentColor"/>
            </svg>
          </div>
        </div>
      </div>

      <div class="setting-item" @click="togglePlaybackFade">
        <div class="layer layer-base">
          <div class="setting-info">
            <span class="setting-label">淡入淡出</span>
            <span class="setting-desc">暂停、继续播放和切歌时音量渐变，不再硬切</span>
          </div>
          <div class="checkbox" :class="{ checked: settings.playbackFade }">
            <svg v-if="settings.playbackFade" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
              <path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z" fill="currentColor"/>
            </svg>
          </div>
        </div>
        <div class="layer layer-mask">
          <div class="setting-info">
            <span class="setting-label">淡入淡出</span>
            <span class="setting-desc">暂停、继续播放和切歌时音量渐变，不再硬切</span>
          </div>
          <div class="checkbox checked-white" :class="{ checked: settings.playbackFade }">
            <svg v-if="settings.playbackFade" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
              <path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z" fill="currentColor"/>
            </svg>
          </div>
        </div>
      </div>

      <h2 class="section-title">插件</h2>

      <div class="plugin-section">
        <div class="setting-item">
          <div class="layer layer-base">
            <div class="setting-info">
              <span class="setting-label">插件管理</span>
              <span class="setting-desc">接入插件以扩展播放器</span>
            </div>
            <button class="setting-btn" @click="pluginPanelOpen = true">管理</button>
          </div>
          <div class="layer layer-mask">
            <div class="setting-info">
              <span class="setting-label">插件管理</span>
              <span class="setting-desc">接入插件以扩展播放器</span>
            </div>
            <button class="setting-btn">管理</button>
          </div>
        </div>
        <PluginManagePanel :open="pluginPanelOpen" @close="pluginPanelOpen = false" />
      </div>

      <h2 class="section-title">账号</h2>

      <div class="setting-item account-item" v-for="plugin in accountPlugins" :key="plugin.id">
        <div class="layer layer-base">
          <div class="setting-info">
            <span class="setting-label">{{ plugin.displayName }}</span>
            <span class="setting-desc">{{ accountDesc(plugin.id) }}</span>
          </div>
          <button
            v-if="accountLoggedIn(plugin.id)"
            class="setting-btn logout"
            :class="{ shake: logoutFailed[plugin.id] }"
            @click.stop="handleLogout(plugin.id)"
          >登出</button>
          <span v-else class="account-status">—</span>
        </div>
        <div class="layer layer-mask">
          <div class="setting-info">
            <span class="setting-label">{{ plugin.displayName }}</span>
            <span class="setting-desc">{{ accountDesc(plugin.id) }}</span>
          </div>
          <button
            v-if="accountLoggedIn(plugin.id)"
            class="setting-btn logout"
            :class="{ shake: logoutFailed[plugin.id] }"
            @click.stop="handleLogout(plugin.id)"
          >登出</button>
          <span v-else class="account-status">—</span>
        </div>
      </div>

      <p class="account-empty" v-if="accountPlugins.length === 0">
        没有需要登录的插件
      </p>

      <h2 class="section-title">快捷键</h2>
      <p class="shortcut-note">应用内生效。点击一项后按 Delete / Backspace 可单独停用，按 ESC 取消录入；暂不支持 Win 键组合。</p>

      <div
        v-for="item in shortcutActions"
        :key="item.id"
        class="setting-item shortcut-item"
        :class="{ fixed: item.fixed }"
        :aria-disabled="item.fixed || undefined"
        @click="!item.fixed && startEdit(item.id)"
      >
        <div class="layer layer-base">
          <div class="setting-info">
            <span class="setting-label">{{ item.label }}</span>
            <span class="setting-desc">{{ item.desc }}</span>
          </div>
          <span v-if="editingId === item.id" class="shortcut-key editing" :class="{ shake: shakeShortcutId === item.id }">
            {{ shortcutCaptureHint || '按下新快捷键...' }}
          </span>
          <span
            v-else
            class="shortcut-key"
            :class="{ shake: shakeShortcutId === item.id, disabled: shortcutBindings[item.id] === '', fixed: item.fixed }"
          >
            <span v-if="shortcutBindings[item.id] === ''" class="disabled-mark" aria-hidden="true"></span>
            {{ formatBinding(shortcutBindings[item.id]) }}
          </span>
        </div>
        <div class="layer layer-mask">
          <div class="setting-info">
            <span class="setting-label">{{ item.label }}</span>
            <span class="setting-desc">{{ item.desc }}</span>
          </div>
          <span v-if="editingId === item.id" class="shortcut-key editing" :class="{ shake: shakeShortcutId === item.id }">
            {{ shortcutCaptureHint || '按下新快捷键...' }}
          </span>
          <span
            v-else
            class="shortcut-key"
            :class="{ shake: shakeShortcutId === item.id, disabled: shortcutBindings[item.id] === '', fixed: item.fixed }"
          >
            <span v-if="shortcutBindings[item.id] === ''" class="disabled-mark" aria-hidden="true"></span>
            {{ formatBinding(shortcutBindings[item.id]) }}
          </span>
        </div>

      </div>

      <h2 class="section-title">开发相关</h2>

      <div class="setting-item" @click="toggleDebugFileLogging">
        <div class="layer layer-base">
          <div class="setting-info">
            <span class="setting-label">调试日志输出</span>
            <span class="setting-desc">写入 logs/debug.log；可能含媒体状态与错误信息，分享前请检查</span>
          </div>
          <div class="checkbox" :class="{ checked: settings.debugFileLogging }">
            <svg v-if="settings.debugFileLogging" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
              <path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z" fill="currentColor"/>
            </svg>
          </div>
        </div>
        <div class="layer layer-mask">
          <div class="setting-info">
            <span class="setting-label">调试日志输出</span>
            <span class="setting-desc">写入 logs/debug.log；可能含媒体状态与错误信息，分享前请检查</span>
          </div>
          <div class="checkbox checked-white" :class="{ checked: settings.debugFileLogging }">
            <svg v-if="settings.debugFileLogging" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
              <path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z" fill="currentColor"/>
            </svg>
          </div>
        </div>
      </div>
    </div>
    <!-- 组件保持在设置页单一根节点内；内部 Teleport 仍将浮层渲染到 body。 -->
    <WarningConfirmDialog
      :open="performanceWarningFeature !== null"
      :title="performanceWarningTitle"
      :message="performanceWarningMessage"
      :code="performanceWarningCode"
      @cancel="closePerformanceWarning"
      @confirm="confirmPerformanceFeature"
    />

    <!-- 数据刷新确认：把不可取消这件事在开始前说清楚 -->
    <ActionConfirmDialog
      :open="refreshConfirmOpen"
      title="数据刷新"
      message="将重新扫描本地音乐库，并从插件重新拉取喜欢与导入歌单的曲目信息。"
      warning="为保数据完整性，开始后中途不可取消。"
      note="只刷新曲目信息，歌单与喜欢的内容不会增减"
      confirm-label="开始刷新"
      cancel-label="取消"
      code="DATA / 01"
      @confirm="startRefresh"
      @cancel="refreshConfirmOpen = false"
    />

    <!-- 刷新进度模态：完成前没有任何关闭途径（遮罩不响应点击、无关闭按钮） -->
    <Teleport to="body">
      <Transition name="refresh-modal">
      <div class="refresh-mask" v-if="refreshRunning">
        <!-- 完成时面板长高容纳报告；跑的时候只有条与一行字，不占那么高 -->
        <div class="refresh-panel" :class="{ expanded: refreshDone }">
          <p class="refresh-title">{{ refreshDone ? '刷新完成' : '数据刷新中' }}</p>
          <div class="refresh-bar"><i :style="{ width: refreshBarWidth }"></i></div>
          <p class="refresh-detail">{{ refreshDone ? refreshDoneText : refreshProgress.detail }}</p>
          <ul class="refresh-failures" v-if="refreshDone && refreshFailures.length > 0">
            <li v-for="failure in refreshFailures" :key="failure">{{ failure }}</li>
          </ul>
          <!-- 情况说明：跳过了哪个插件、哪几首没取到信息、哪几首现在不可播。本地成员一首都不会动，这些只是告知（不算失败）。名单可能很长，容器自适应撑到上限再交给 ScrollArea -->
          <ScrollArea
            class="refresh-reports"
            v-if="refreshDone && refreshReports.length > 0"
            hide-scrollbar
            fade-more-below
          >
            <ul>
              <li
                v-for="(report, index) in refreshReports"
                :key="index"
                :style="{ animationDelay: `${Math.min(index * 0.07, 0.5)}s` }"
              >
                <p class="report-head" v-if="report.kind === 'skipped'">
                  「{{ report.scope }}」{{ report.reason }}，{{ report.count }} 首没有刷新
                </p>
                <template v-else>
                  <p class="report-head">
                    「{{ report.scope }}」有 {{ report.tracks.length }} 首{{ report.what }}
                  </p>
                  <p class="report-track" v-for="(track, i) in report.tracks" :key="i">
                    {{ track.title }}<span class="report-artist" v-if="track.artist"> - {{ track.artist }}</span>
                  </p>
                </template>
              </li>
            </ul>
          </ScrollArea>
          <button class="refresh-close" v-if="refreshDone" @click="refreshRunning = false">关闭</button>
        </div>
      </div>
      </Transition>
    </Teleport>
  </div>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;
@use '@/assets/styles/arknights' as *;

.settings {
  width: 100%;
  height: 100%;
  overflow-y: auto;
  padding: 20px 32px;

  .settings-content {
    max-width: 600px;
    margin: 0 auto;
    padding-bottom: 120px;

    // hover 游标：黑块在设置项之间垂直平移，只有进出这片区域才走水平扫。换算与曲线在 sweep-cursor-host / sweep-cursor-item 里，播放列表面板用的是同一套
    @include sweep-cursor-host;
  }

  // 灰化不可交互，描述里写原因。两种来源：安装失败停用了更新相关设置；被别的设置取代（主窗口背景非默认档时的背景封面模糊）
  .setting-item.update-locked,
  .setting-item.setting-overridden {
    opacity: 0.45;
    pointer-events: none;
  }

  .section-title {
    font: 18px $font-cn-heavy;
    margin-bottom: 16px;
    padding-bottom: 8px;
    border-bottom: 1px solid rgba(0, 0, 0, 0.06);

    & + & { margin-top: 28px; }
  }

  // 第二个 section-title 需要上间距
  .section-title:not(:first-child) {
    margin-top: 28px;
  }

  // 面板是 absolute 定位，需要一个定位祖先才不会飘到页面角落
  .plugin-section {
    position: relative;
  }

  .shortcut-note {
    margin: -6px 0 10px;
    font: 11px $font-cn-bold;
    line-height: 1.6;
    color: rgba(0, 0, 0, 0.42);
  }

  .setting-item {
    position: relative;
    cursor: pointer;

    .layer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 14px 15px;
    }

    @include sweep-cursor-item;

    .layer-mask {
      .setting-info .setting-label { color: white; }
      .setting-info .setting-desc { color: white; opacity: 0.6; }
      .checkbox { border-color: rgba(255, 255, 255, 0.4); color: white; }
      .checkbox.checked { background: white; border-color: white; color: black; }
      .shortcut-key { color: white; border-color: rgba(255, 255, 255, 0.3); }
      .shortcut-key.editing { color: rgba(255, 255, 255, 0.5); border-color: rgba(255, 255, 255, 0.2); }
      .shortcut-key.fixed {
        color: rgba(255, 255, 255, 0.4);
        border-color: rgba(255, 255, 255, 0.16);
        background: rgba(255, 255, 255, 0.04);
      }
      .setting-value { color: white; }
      .select-value { color: white; }
      .select-arrow { color: white; }
      .account-status { color: rgba(255, 255, 255, 0.3); }
      .color-swatch { border-color: rgba(255, 255, 255, 0.4); }
      .color-input { color: white; border-color: rgba(255, 255, 255, 0.4); }
    }
    // 登出按钮蒙版颜色已在通用 .setting-btn.logout 规则中处理

    &.shortcut-item.fixed {
      cursor: default;
    }

    .setting-info {
      display: flex;
      flex-direction: column;
      gap: 2px;

      .setting-label {
        font: 14px $font-cn-bold;
        color: black;
      }

      .setting-desc {
        font: 12px $font-cn-bold;
        opacity: 0.35;
        color: black;
      }
    }

    .setting-value {
      font: 13px $font-cn-bold;
      color: black;
      opacity: 0.6;
      flex-shrink: 0;
    }

    // 纯色背景：当前颜色色块 + 十六进制输入（井号是可编辑原文的一部分，框里最多七个字符）
    .color-picker {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-shrink: 0;
    }

    .color-swatch {
      width: 20px;
      height: 20px;
      border: 1px solid rgba(0, 0, 0, 0.25);
    }

    .color-input {
      width: 82px;
      height: 30px;
      padding: 0 6px;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 1px;
      font: 13px $font-cn-bold;
      color: black;
      border: 1px solid rgba(0, 0, 0, 0.3);
      cursor: text;
      transition: border-color 0.3s cubic-bezier(0.3, 0, 0.12, 1);

      &:focus-within { border-color: black; }

      input,
      .color-text {
        width: 100%;
        text-align: center;
        font: inherit;
        color: inherit;
        background: transparent;
        border: none;
        padding: 0;
      }
    }

    .select-trigger {
      display: flex;
      align-items: center;
      gap: 4px;
      flex-shrink: 0;
      cursor: pointer;

      .select-value {
        font: 13px $font-cn-bold;
        opacity: 0.6;
      }

      .select-arrow {
        width: 10px;
        height: 10px;
        opacity: 0.4;
        transition: transform 0.3s;

        &.open { transform: rotate(180deg); }
      }
    }

    .select-menu {
      position: absolute;
      top: 100%;
      right: 0;
      min-width: 100px;
      background: black;
      // 组件内部层序（A 域）：只需压过后面几行，出不了内容区（App.vue 的 .content-area 自成层叠上下文）
      z-index: 1;
      padding: 0;
      // 展开收起用遮罩从上往下露，不用 clip-path：clip-path 会连命中区域一起裁，展开途中还没露出来的选项点不到、鼠标落上去等于落在底下那行上，得等动画放完才能选。遮罩只管画面不管命中（Chromium 实测），展开一开始整张菜单就能 hover 能点。反过来收起态也照样接事件，所以要靠 pointer-events 把它关掉
      mask-image: linear-gradient(black, black);
      mask-repeat: no-repeat;
      mask-position: top;
      mask-size: 100% 0%;
      pointer-events: none;
      // 时长与脚本里的 DROPDOWN_MENU_CLOSE_MS 对齐：菜单收完，脱手的那一行才水平收回
      transition: mask-size 0.5s cubic-bezier(0.16, 1, 0.3, 1);

      &.menu-open {
        mask-size: 100% 100%;
        pointer-events: auto;
      }

      .select-option {
        display: block;
        width: 100%;
        text-align: left;
        font: 13px $font-cn-bold;
        padding: 8px 16px;
        color: rgba(255, 255, 255, 0.4);
        transition: all 0.2s;

        &:hover {
          background: white;
          color: rgba(0, 0, 0, 0.4);
        }

        &.selected {
          color: white;

          &:hover {
            background: white;
            color: black;
          }
        }
      }
    }

    // 下拉类设置项需要 overflow visible
    &.setting-dropdown {
      overflow: visible;
    }

    .checkbox {
      width: 20px;
      height: 20px;
      border: 2px solid rgba(0, 0, 0, 0.25);
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;

      svg { width: 14px; height: 14px; }

      &.checked {
        background: black;
        border-color: black;
        color: white;
      }
    }

    .shortcut-key {
      font: 13px $font-en-title;
      color: black;
      padding: 3px 10px;
      border: 1px solid rgba(0, 0, 0, 0.15);
      display: inline-flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;
      white-space: nowrap;

      &.editing {
        font: 12px $font-cn-bold;
        color: rgba(0, 0, 0, 0.4);
        border-style: dashed;
      }

      &.disabled {
        color: #c42b1c;
        border-color: rgba(196, 43, 28, 0.5);
        background: rgba(196, 43, 28, 0.06);
        font-family: $font-cn-bold;
      }

      &.fixed {
        color: rgba(0, 0, 0, 0.28);
        border-color: rgba(0, 0, 0, 0.1);
        background: rgba(0, 0, 0, 0.035);
      }

      .disabled-mark {
        position: relative;
        width: 9px;
        height: 9px;
        flex-shrink: 0;
        border: 1px solid currentColor;

        &::after {
          content: '';
          position: absolute;
          top: 3px;
          left: -2px;
          width: 11px;
          height: 1px;
          background: currentColor;
          transform: rotate(-45deg);
          transform-origin: center;
        }
      }

      // 键位冲突反馈：变红 + 震动 0.5s
      &.shake {
        color: #c42b1c;
        border-color: #c42b1c;
        animation: shortcut-shake 0.5s;
      }
    }

    .account-status {
      font: 13px $font-cn-bold;
      opacity: 0.25;
      flex-shrink: 0;
    }

    // ══════════════════════════════════════════════════════════════
    // 通用设置按钮 .setting-btn；所有设置项内的按钮统一使用此 class，固定 82×30px，≤4 中文字符
    //
    // 颜色计算分三层独立叠加（互不干扰）：基础态：灰描边 + 黑字（两层共用）；底层 hover：.layer-base 内按钮自身 :hover → 黑底白字；蒙版联动：:has() 检测底层 hover → 蒙版层按钮 → 白底黑字；蒙版层 pointer-events:none，不拦截交互，hover 事件由底层处理
    // ══════════════════════════════════════════════════════════════

    // 基础样式（两层共用）
    .setting-btn {
      font: 12px $font-cn-bold;
      width: 82px;
      height: 30px;
      padding: 0;
      border: 1px solid rgba(0, 0, 0, 0.3);
      background: transparent;
      color: black;
      flex-shrink: 0;
      cursor: pointer;
      white-space: nowrap;
      text-align: center;
      transition: all 0.3s cubic-bezier(0.3, 0, 0.12, 1);
    }

    // 底层按钮 hover：变黑（用户直接交互的层）
    .layer-base .setting-btn:hover {
      background: black;
      border-color: black;
      color: white;
    }

    // 蒙版层按钮默认：白描边白字（蒙版扫过时的反色态）
    .layer-mask .setting-btn {
      border-color: rgba(255, 255, 255, 0.4);
      color: white;
    }

    // 蒙版层按钮 hover 联动：底层按钮被 hover → 蒙版层对应按钮变白底黑字，使用 :has() 从 setting-item 级别检测底层 hover 状态
    &:has(.layer-base .setting-btn:hover) .layer-mask .setting-btn {
      background: white;
      border-color: white;
      color: black;
    }

    // ── 取消更新按钮变体（.setting-btn.cancel）：常规红字，hover 红底白字，蒙版层同款联动 ──
    .setting-btn.cancel {
      border-color: rgba(196, 43, 28, 0.55);
      color: #c42b1c;
    }
    .layer-base .setting-btn.cancel:hover {
      background: #c42b1c;
      border-color: #c42b1c;
      color: white;
    }
    .layer-mask .setting-btn.cancel {
      border-color: rgba(224, 102, 92, 0.7);
      color: #ff6a5e;
    }
    &:has(.layer-base .setting-btn.cancel:hover) .layer-mask .setting-btn.cancel {
      background: #c42b1c;
      border-color: #c42b1c;
      color: white;
    }

    // ── 登出按钮变体（.setting-btn.logout）：常规红字，hover 红底白字，蒙版层同款联动 ──
    .setting-btn.logout {
      border-color: rgba(196, 43, 28, 0.55);
      color: #c42b1c;
    }
    .layer-base .setting-btn.logout:hover {
      background: #c42b1c;
      border-color: #c42b1c;
      color: white;
    }
    .layer-mask .setting-btn.logout {
      border-color: rgba(224, 102, 92, 0.7);
      color: #ff6a5e;
    }
    &:has(.layer-base .setting-btn.logout:hover) .layer-mask .setting-btn.logout {
      background: #c42b1c;
      border-color: #c42b1c;
      color: white;
    }

    // 带按钮的操作型设置项（下载位置/缓存设置等）：缩小 gap
    &.cache-item .layer {
      gap: 12px;
    }

  }
}

@keyframes shortcut-shake {
  0%, 100% { transform: translateX(0); }
  20% { transform: translateX(-4px); }
  40% { transform: translateX(4px); }
  60% { transform: translateX(-3px); }
  80% { transform: translateX(3px); }
}

// ── 数据刷新进度模态：完成前无关闭途径，遮罩只挡不响应 ──
.refresh-mask {
  position: fixed;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(8, 10, 10, 0.54);
  backdrop-filter: blur(5px);
  z-index: $z-float-progress;
}

@keyframes report-rise {
  from {
    opacity: 0;
    transform: translateY(18px);
  }
  to {
    opacity: 1;
    transform: none;
  }
}

// 进出场都只淡：这个模态没有"从哪来"的方位语义，位移反而会让人以为它能拖动
.refresh-modal-enter-active,
.refresh-modal-leave-active {
  transition: opacity 0.3s cubic-bezier(0.3, 0, 0.12, 1);
}

.refresh-modal-enter-from,
.refresh-modal-leave-to {
  opacity: 0;
}

.refresh-panel {
  width: min(460px, calc(100vw - 64px));
  // 报告名单可长可短：面板跟着内容长，长到视口八成就打住，多出来的交给里面滚动。flex 列 + 报告区 min-height:0 是让滚动区能真正收缩的前提，少一个就撑破上限。
  //
  // 上限分两档做成过渡：跑的时候只有条与一行字，压到刚好够用的高度；完成时抬到八成视口，面板就"长"出来而不是内容一下子撑开。实际高度仍由内容决定，长到内容那么高就自然停住
  max-height: 180px;
  transition: max-height 0.55s cubic-bezier(0.16, 1, 0.3, 1);
  display: flex;
  flex-direction: column;

  &.expanded {
    max-height: 80vh;
  }
  padding: 22px 24px;
  background: #eceee9;
  border: 1px solid rgba(255, 255, 255, 0.7);
  box-shadow: 18px 18px 0 rgba(0, 0, 0, 0.32);

  .refresh-title {
    font: 18px $font-cn-heavy;
  }

  .refresh-bar {
    height: 8px;
    margin-top: 14px;
    background: rgba(0, 0, 0, 0.1);

    i {
      display: block;
      height: 100%;
      background: black;
      // linear 而不是先快后慢：进度是一批一批推的，缓动曲线会让每次推进都"冲一下再停"，反而把批次间隔强调成顿挫。时长略长于批次间隔才连得上
      transition: width 0.45s linear;
    }
  }

  .refresh-detail {
    margin-top: 10px;
    font: 12px $font-cn-bold;
    opacity: 0.55;
  }

  .refresh-failures {
    margin-top: 8px;
    font: 11px $font-cn-bold;
    color: #c42b1c;

    li { margin-top: 2px; }
  }

  // 情况说明与失败分级：这里的提示不是错误，本地数据一首都没丢
  .refresh-reports {
    margin-top: 8px;
    flex: 1;
    min-height: 0;
    font: 11px/1.7 $font-cn-bold;

    // 按类别一块块从下方浮上来，延迟在模板里按序号给。曲线与首页栏目、曲目列表竹简展开同一条，全应用只有这一种"内容归位"的手感
    li {
      margin-top: 10px;
      animation: report-rise 0.45s cubic-bezier(0.16, 1, 0.3, 1) both;

      &:first-child { margin-top: 0; }
    }

    // 说明行走正文色，让橙色只用来标"是哪几首"
    .report-head {
      color: rgba(0, 0, 0, 0.7);
    }

    // 一行一首：曲名歌手连在一起挤成一段的话，同名不同版本的歌根本分不出来，也数不清到底几首。行块带底色是为了在长名单里划出行的边界
    .report-track {
      margin-top: 3px;
      padding: 1px 6px;
      background: rgba(178, 106, 0, 0.13);
      color: #8a5200;
    }

    .report-artist {
      opacity: 0.7;
    }
  }

  .refresh-close {
    flex-shrink: 0;
    margin-top: 16px;
    width: 82px;
    height: 30px;
    border: 1px solid rgba(0, 0, 0, 0.3);
    font: 12px $font-cn-bold;
    transition: all 0.3s cubic-bezier(0.3, 0, 0.12, 1);

    &:hover {
      background: black;
      border-color: black;
      color: white;
    }
  }
}
</style>
