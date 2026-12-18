import { defineStore } from 'pinia'
import { ref } from 'vue'
import { getCurrentWindow, currentMonitor, PhysicalPosition, PhysicalSize } from '@tauri-apps/api/window'
import { DEBUG } from '@/utils/debug'

export const useUiStore = defineStore('ui', () => {
  const contextMenuVisible = ref(false)
  const contextMenuX = ref(0)
  const contextMenuY = ref(0)

  const toastMessage = ref('')
  const toastVisible = ref(false)

  // 当前选中的云音乐平台
  const selectedCloudPlatform = ref<string | null>(null)

  const dialogVisible = ref(false)
  const dialogTitle = ref('')
  const dialogMessage = ref('')

  // 全局跳转请求，由 navigation.ts 设置，由目标页面（CloudMusic.vue）消费后清除
  const pendingNavigation = ref<{
    type: 'artist' | 'album'
    id: string
    platform: string
  } | null>(null)

  // 设置页搜索：标题栏在 /settings 回车时写入，Settings.vue 消费（匹配、滚动、闪烁）。
  // seq 每次递增，同一个词连按回车也能再触发一次（跳到下一项）
  const settingsSearch = ref<{ query: string; seq: number } | null>(null)
  // 设置页一项都没匹配上时递增，标题栏据此让搜索框红震
  const settingsSearchMiss = ref(0)

  function requestSettingsSearch(query: string) {
    settingsSearch.value = { query, seq: (settingsSearch.value?.seq ?? 0) + 1 }
  }

  // 全屏状态。唯一写入口是 toggleFullscreen（快捷键），不持久化，每次启动都是窗口模式。
  // 全屏时标题栏拖动区与窗口控件按此隐藏/禁用。
  //
  // 刻意不用 Tauri 的 setFullscreen：tao 对无边框窗口切全屏要做一整套窗口样式舞蹈，中间态会闪出经典主题的系统标题栏按钮（上游 tauri 的 7369 号 issue，实测复现）。
  // 窗口本来就无边框，全屏 = 摆到显示器坐标 + 尺寸设成显示器大小，纯移动改尺寸零样式变化（无边框窗口化游戏的标准做法），任务栏由 shell 的全屏检测自动让位
  const isFullscreen = ref(false)
  let fullscreenBusy = false
  // 进入全屏前的窗口现场，退出时原样放回。innerSize 配 shadow 开着量、也在 shadow 开着后恢复，口径一致
  let savedBounds: { x: number; y: number; width: number; height: number; maximized: boolean } | null = null

  async function toggleFullscreen() {
    // 连按防重入：上一次切换还没落地时忽略，防止状态与真实窗口打架
    if (fullscreenBusy) return
    fullscreenBusy = true
    const win = getCurrentWindow()
    try {
      if (!isFullscreen.value) {
        const monitor = await currentMonitor()
        if (!monitor) return // 拿不到显示器信息就不进全屏
        const maximized = await win.isMaximized()
        // 最大化状态下取到的 bounds 是最大化后的，先还原再记现场
        if (maximized) await win.unmaximize()
        const pos = await win.outerPosition()
        const size = await win.innerSize()
        savedBounds = { x: pos.x, y: pos.y, width: size.width, height: size.height, maximized }
        // 关阴影：shadow 让客户区每边比窗口矩形缩 ~8px，不关的话全屏四边露缝。
        // 禁 resizable：wry 给无边框窗口挂的拖边子窗口每次 hit-test 都查父窗口 WS_SIZEBOX，不禁的话屏幕边缘就是活的 resize 热区，全屏窗口能被拖着缩放；顺带 Win+方向键的吸附缩放也随样式失效
        await win.setResizable(false)
        await win.setShadow(false)
        await win.setPosition(new PhysicalPosition(monitor.position.x, monitor.position.y))
        await win.setSize(new PhysicalSize(monitor.size.width, monitor.size.height))
        isFullscreen.value = true
      } else {
        await win.setResizable(true)
        await win.setShadow(true)
        if (savedBounds) {
          await win.setPosition(new PhysicalPosition(savedBounds.x, savedBounds.y))
          await win.setSize(new PhysicalSize(savedBounds.width, savedBounds.height))
          if (savedBounds.maximized) await win.maximize()
        }
        savedBounds = null
        isFullscreen.value = false
      }
    } catch (err) {
      // 失败不改状态：界面与真实窗口保持一致，下次按键重试
      if (DEBUG) console.error('[ui] 全屏切换失败', err)
    } finally {
      fullscreenBusy = false
    }
  }

  function showToast(message: string) {
    toastMessage.value = message
    toastVisible.value = true
    setTimeout(() => {
      toastVisible.value = false
    }, 3000)
  }

  return {
    contextMenuVisible,
    contextMenuX,
    contextMenuY,
    selectedCloudPlatform,
    pendingNavigation,
    settingsSearch,
    settingsSearchMiss,
    requestSettingsSearch,
    isFullscreen,
    toggleFullscreen,
    toastMessage,
    toastVisible,
    dialogVisible,
    dialogTitle,
    dialogMessage,
    showToast,
  }
})
