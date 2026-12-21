import { defineStore } from 'pinia'
import { ref } from 'vue'
import { getSettings, updateSettings } from '@/services/tauriCommands'
import { listenTauri, SETTINGS_CHANGED_EVENT } from '@/services/tauriEvents'
import type { AppSettings, VersionedSettings } from '@/types/settings'
import { setFrontendFileLogging, errorFileLog } from '@/utils/debug'
import { useNoticeStore } from '@/stores/noticeStore'

// 用户设置 store（持久化真源在 Rust 侧 config/settings.json）
//
// main.ts bootstrap 会在挂载前 await hydrate()，所以其余代码可以当"启动即已就绪"，直接读字段，不用写 fallback 分支。
// 改设置一律走 update(patch)：Rust 校验+落盘后返回完整设置，本地以返回值为准回填。
// 别直接给字段赋值，那只改了内存没落盘。
export const useSettingsStore = defineStore('settings', () => {
  const minimizeToTray = ref(false)
  const playerAlwaysOnTop = ref(false)
  const playbackFade = ref(true)
  const playbackPreload = ref(false)
  const playbackPreloadNext = ref(1)
  const playbackPreloadPrev = ref(1)
  const debugFileLogging = ref(false)
  const automaticUpdatesEnabled = ref(true)
  const logoHomePath = ref('/')
  const downloadDir = ref('')
  const pluginQualities = ref<Record<string, string>>({})
  const coverBlur = ref(false)
  const lyricBlur = ref(false)
  const backgroundMode = ref('default')
  const backgroundColor = ref('#b0d1d9')
  const backgroundImage = ref<string | null>(null)
  const backgroundImageBlur = ref(0)
  const backgroundVeil = ref(15)
  const playerFollowsBackground = ref(true)
  const scanFolders = ref<string[]>([])
  const scanBlacklist = ref<string[]>([])
  const shortcuts = ref<Record<string, string>>({})
  const desktopLyricEnabled = ref(false)
  const desktopLyricLocked = ref(false)
  const desktopLyricLineCount = ref(2)
  const desktopLyricSecondary = ref('next')
  const desktopLyricFontSize = ref(32)
  const desktopLyricOpacityLevel = ref(10)
  const desktopLyricWidth = ref<number | null>(null)

  // 只接受比已应用序号更大的快照：广播和 command 返回在 Rust 锁外投递，晚到的旧完整快照会把镜像整体拉回过去（含数组字段，随后的读改写还会把旧数组持久化回去）
  let appliedRevision = 0

  function applyVersioned(snapshot: VersionedSettings) {
    if (snapshot.revision <= appliedRevision) return
    appliedRevision = snapshot.revision
    apply(snapshot.settings)
  }

  // Rust 返回的完整设置回填到各 ref
  function apply(s: AppSettings) {
    minimizeToTray.value = s.minimizeToTray
    playerAlwaysOnTop.value = s.playerAlwaysOnTop
    playbackFade.value = s.playbackFade
    playbackPreload.value = s.playbackPreload
    playbackPreloadNext.value = s.playbackPreloadNext
    playbackPreloadPrev.value = s.playbackPreloadPrev
    debugFileLogging.value = s.debugFileLogging
    automaticUpdatesEnabled.value = s.automaticUpdatesEnabled
    logoHomePath.value = s.logoHomePath
    downloadDir.value = s.downloadDir
    pluginQualities.value = s.pluginQualities
    coverBlur.value = s.coverBlur
    lyricBlur.value = s.lyricBlur
    backgroundMode.value = s.backgroundMode
    backgroundColor.value = s.backgroundColor
    backgroundImage.value = s.backgroundImage
    backgroundImageBlur.value = s.backgroundImageBlur
    backgroundVeil.value = s.backgroundVeil
    playerFollowsBackground.value = s.playerFollowsBackground
    scanFolders.value = s.scanFolders
    scanBlacklist.value = s.scanBlacklist
    shortcuts.value = s.shortcuts
    desktopLyricEnabled.value = s.desktopLyricEnabled
    desktopLyricLocked.value = s.desktopLyricLocked
    desktopLyricLineCount.value = s.desktopLyricLineCount
    desktopLyricSecondary.value = s.desktopLyricSecondary
    desktopLyricFontSize.value = s.desktopLyricFontSize
    desktopLyricOpacityLevel.value = s.desktopLyricOpacityLevel
    desktopLyricWidth.value = s.desktopLyricWidth
    setFrontendFileLogging(s.debugFileLogging)
  }

  /** 启动时加载设置，main.ts bootstrap 专用 */
  async function hydrate() {
    try {
      applyVersioned(await getSettings())
    } catch (e) {
      // 加载失败时保持默认值继续启动，不阻塞挂载。
      // 但静默重置等于用户设置凭空消失：通知 + err 日志让这件事可见可排查
      console.error('加载设置失败:', e)
      void errorFileLog('settings', 'hydrate-failed', { error: String(e) })
      useNoticeStore().push('设置加载失败，本次已按默认设置启动', { type: 'error' })
    }
  }

  /** 部分更新：只传要改的字段 */
  async function update(patch: Partial<AppSettings>) {
    applyVersioned(await updateSettings(patch))
  }

  // 跨窗口设置同步：Rust update_settings 落盘后广播 settings-changed（托盘菜单/悬浮窗关闭等 Rust 侧修改也走同一广播），本窗口回填。发起窗口以命令返回值为准，广播重复 apply 幂等。守卫 Tauri runtime：vitest 环境无原生层
  if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
    const w = window as unknown as {
      __settings_changed_unlisten?: () => void
      __settings_changed_gen?: number
    }
    w.__settings_changed_unlisten?.()
    // 注册代次：HMR 在旧 listen Promise 未 resolve 时重建 store 的话，旧注册的 unlisten 句柄拿不到会永久泄漏，过期 resolve 立即自清理
    const listenGen = (w.__settings_changed_gen = (w.__settings_changed_gen ?? 0) + 1)
    void listenTauri<VersionedSettings>(SETTINGS_CHANGED_EVENT, (ev) => {
      applyVersioned(ev.payload)
    }).then(unlisten => {
      if (w.__settings_changed_gen !== listenGen) {
        unlisten()
        return
      }
      w.__settings_changed_unlisten = unlisten
    })
  }

  // "读当前设置 → 构造 patch → update" 这一段要串行。并发调用各自基于旧快照构造数组 patch 会互相覆盖：快速删两个扫描根时，后一次的 patch 里可能还带着前一次已经删掉的根，等于把它写回来了。
  let mutationChain: Promise<unknown> = Promise.resolve()

  /** 串行执行一段"读设置→改→update"逻辑。数组字段（scanFolders/scanBlacklist）的读改写都得走这里，别直接拿当前快照构造 patch 然后 fire-and-forget */
  function runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = mutationChain.then(fn)
    mutationChain = run.then(() => undefined, () => undefined)
    return run
  }

  return {
    minimizeToTray,
    playerAlwaysOnTop,
    playbackFade,
    playbackPreload,
    playbackPreloadNext,
    playbackPreloadPrev,
    debugFileLogging,
    automaticUpdatesEnabled,
    logoHomePath,
    downloadDir,
    pluginQualities,
    coverBlur,
    lyricBlur,
    backgroundMode,
    backgroundColor,
    backgroundImage,
    backgroundImageBlur,
    backgroundVeil,
    playerFollowsBackground,
    scanFolders,
    scanBlacklist,
    shortcuts,
    desktopLyricEnabled,
    desktopLyricLocked,
    desktopLyricLineCount,
    desktopLyricSecondary,
    desktopLyricFontSize,
    desktopLyricOpacityLevel,
    desktopLyricWidth,
    hydrate,
    update,
    runExclusive,
  }
})
