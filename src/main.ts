import { createApp } from 'vue'
import pinia from '@/stores'
import router from '@/router'
import App from './App.vue'
import '@/assets/styles/global.scss'
import { useSettingsStore } from '@/stores/settingsStore'
import { useSessionStore } from '@/stores/sessionStore'
import { useOfflineMvStore } from '@/stores/offlineMvStore'
import { useOfflineMvImportStore } from '@/stores/offlineMvImportStore'
import { usePlayerStore } from '@/stores/playerStore'
import { useLyricStore } from '@/stores/lyricStore'
import { useLibraryStore } from '@/stores/libraryStore'
import { useDownloadStore } from '@/stores/downloadStore'
import { useLikeStore } from '@/stores/likeStore'
import { usePlaylistStore } from '@/stores/playlistStore'
import { usePluginRegistryStore } from '@/stores/pluginRegistryStore'
import { useUpdaterStore } from '@/stores/updaterStore'
import { flushAll } from '@/services/flushRegistry'
import { exitApp } from '@/services/tauriCommands'
import { APP_FLUSH_EXIT_EVENT, listenTauri } from '@/services/tauriEvents'
import { startOverlayProjection } from '@/services/overlayProjection'
import { installPlayerWindowModeListeners } from '@/services/playerWindowMode'
import { DEBUG, debugFileLog, errorFileLog } from '@/utils/debug'

function installUpdatePreviewCommand() {
  if (!DEBUG) {
    delete window.update
    return
  }

  window.update = (title, content, options = {}) => {
    const preview = {
      title: String(title || '更新完成'),
      announcement: String(content || ''),
      version: String(options.version || '0.0.0-preview'),
      emergency: options.emergency === true,
      reason: options.emergency ? String(options.reason || '调试预览：模拟紧急安全补丁闪断。') : '',
      failed: options.failed === true,
    }
    useUpdaterStore(pinia).showNoticePreview(preview)
  }

  console.log(
    '%c更新公告预览已启用%c\nupdate("更新标题", "更新内容\\n可换行")\nupdate("安全补丁", "补丁内容", { emergency: true, version: "0.2.0", reason: "闪断原因" })\nupdate("更新未能安装", "内容", { failed: true }) — 未安装公告样式',
    'color: #f5c400; font-weight: bold',
    'color: inherit',
  )
}

// 显式 bootstrap：设置 → 用户数据 → 会话 → 挂载，全部就绪后其余代码不需要"设置还没加载"的分支
async function bootstrap() {
  // 全局压掉 WebView 默认右键菜单（返回/刷新/另存为/检查是浏览器痕迹）：应用自定义的右键入口在各元素上已自带 prevent，这里只兜住没人接的右键让它空响应；dev 也一并禁，调试用 F12 开 devtools
  document.addEventListener('contextmenu', e => e.preventDefault())

  const app = createApp(App)
  app.use(pinia)
  app.use(router)

  // 退出监听必须先于任何启动 I/O 安装：Rust 窗口/托盘已可用，hydrate 期间退出事件不应丢失；unlisten 存 window 全局键，防 HMR 监听叠加
  const w = window as unknown as { __flush_exit_unlisten?: () => void }
  w.__flush_exit_unlisten?.()
  w.__flush_exit_unlisten = await listenTauri(APP_FLUSH_EXIT_EVENT, async () => {
    // 校验中的 MV 导入任务先同步作废，flush 期间迟到的扫描结果不得再落盘；已进 saving 的候选事务不可撤销，cancelAllTasks 会保留它，flush 排在其后等它写完
    useOfflineMvImportStore(pinia).cancelAllTasks()
    try {
      await flushAll()
    } finally {
      await exitApp()
    }
  })

  // 窗口形态事务可能由托盘在主界面挂载前发起，先装回执监听；真正准备动作仍要等 store hydrate 完成。
  const modeListenersReady = installPlayerWindowModeListeners()

  // 用户设置（持久化真源在 Rust，await 保证挂载时已 hydrated）
  await useSettingsStore(pinia).hydrate()
  void debugFileLog('app', 'frontend-bootstrap-start')
  // 用户数据（MV 映射 / 自定义曲绘 / 本地音乐库缓存直载）
  const library = useLibraryStore(pinia)
  const lyric = useLyricStore(pinia)
  await Promise.all([
    useOfflineMvStore(pinia).hydrate(),
    usePlayerStore(pinia).hydrateCustomizations(),
    library.restore(),
    useDownloadStore(pinia).hydrate(),
    lyric.loadBlacklist(),
    useLikeStore(pinia).hydrate(),
    // 歌单要在会话恢复之前就位：恢复的队列可能关联 local-playlist 来源
    usePlaylistStore(pinia).hydrate(),
    // 已装插件列表要在会话恢复之前就位：恢复队列里的云端曲目要靠它解析 provider
    usePluginRegistryStore(pinia).hydrate(),
  ])
  // 会话痕迹恢复（音量/播放模式/队列+进度）+ 注册变更监听
  await useSessionStore(pinia).restore()
  await modeListenersReady

  app.mount('#app')
  void debugFileLog('app', 'frontend-mounted')

  // 辅助窗投影在主窗口挂载后启动，监听先装再建窗，首帧靠 bootstrap 回拉完整状态；启动失败留错误级痕迹（监听装不上时悬浮窗全部失灵，不能只是静默 rejection）
  startOverlayProjection().catch((error: unknown) => {
    void errorFileLog('overlay', 'projection-start-failed', { error: String(error) })
  })

  // 仅 DEBUG 编译期开关开启时暴露控制台 UI 预览，不接触 Rust updater 或持久化公告。
  installUpdatePreviewCommand()

  // 更新检查在挂载后启动，不阻塞设置、用户数据和会话恢复。
  void useUpdaterStore(pinia).start()

  // 挂载后后台对账：静默重扫同步磁盘变化，不阻塞启动
  library.reconcileInBackground()
}

bootstrap()
