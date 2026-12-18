// 应用内全局快捷键（实例型 composable，App.vue 根级调用一次）
//
// 键位来源：utils/shortcuts.ts 动作注册表（默认）+ settingsStore.shortcuts（用户自定义），每次按键时现算生效键位，设置页改键立即生效，无需重启。
// 匹配基于 e.code（物理键位），避免输入法干扰。
import { onMounted, onUnmounted } from 'vue'
import { usePlayerStore } from '@/stores/playerStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useOnlineMvStore } from '@/stores/onlineMvStore'
import { useUiStore } from '@/stores/uiStore'
import { effectiveBindings, matchesBinding } from '@/utils/shortcuts'
import type { NextOrigin, PlaySurface, PrevOrigin } from '@/types/playOrigin'

export interface ShortcutTargetLike {
  tagName?: string
  isContentEditable?: boolean
  closest?: (selector: string) => unknown
}

interface ShortcutPlayer {
  widgetState: boolean
  togglePlay: (surface: PlaySurface) => unknown
  playNext: (origin: NextOrigin) => unknown
  playPrev: (origin: PrevOrigin) => unknown
}

/** 文本编辑区域优先消费键盘输入，歌曲快捷键不得抢占。 */
export function isEditableShortcutTarget(target: EventTarget | null): boolean {
  const element = target as ShortcutTargetLike | null
  if (!element) return false
  const tag = element.tagName?.toUpperCase()
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || element.isContentEditable) return true
  return Boolean(element.closest?.('[contenteditable]:not([contenteditable="false"]), [role="textbox"]'))
}

/**
 * 媒体键按下了就分发并返回 true。播放/暂停键是切换键，走 togglePlay，与系统媒体控件的播放、暂停两个按钮不同。
 * 按 e.key 认而不是 e.code：媒体键的 key 由虚拟键码定、不受输入法影响，code 要靠扫描码，没有扫描码的按键（程序模拟的、部分键盘）code 是空的
 */
function handleMediaKey(e: KeyboardEvent, player: ShortcutPlayer): boolean {
  switch (e.key) {
    case 'MediaPlayPause':
      player.togglePlay('media-session')
      break
    case 'MediaTrackNext':
      player.playNext({ kind: 'user-transport', surface: 'media-session' })
      break
    case 'MediaTrackPrevious':
      player.playPrev({ kind: 'user-transport', surface: 'media-session' })
      break
    default:
      return false
  }
  e.preventDefault()
  return true
}

/** 单次按键分发；独立导出便于覆盖真实事件分支，不依赖组件挂载环境。 */
export function handleKeyboardShortcut(
  e: KeyboardEvent,
  customBindings: Record<string, string>,
  player: ShortcutPlayer,
  onlineMvOpen: boolean,
  toggleFullscreen: () => unknown,
) {
  // 播放/切歌属于离散动作，长按产生的 repeat 不应连续触发。
  if (e.repeat || e.defaultPrevented) return
  // 键盘上的媒体键。窗口不在前台时它们经系统媒体控件过来（useMediaControls）；窗口在前台时 WebView 把它们当普通按键收下，到不了系统那边，只能在这里接。
  // 媒体键只归歌曲：不让位给输入框，在线 MV 开着也照样控制歌曲，不走可自定义的键位表
  if (handleMediaKey(e, player)) return
  // 编辑区域只让出文本输入；Escape 仍用于关闭当前应用层级。
  if (isEditableShortcutTarget(e.target) && e.key !== 'Escape') return
  // 在线 MV 有自己的 Plyr 键盘控制；播放面板内的离线 MV仍属于歌曲播放，不走此状态。
  // 全屏也一并停用：键位可自定义，绑到 Plyr 在用的键上就是一键双触发
  if (onlineMvOpen) return

  const bindings = effectiveBindings(customBindings)
  if (matchesBinding(e, bindings.togglePlay)) {
    e.preventDefault()
    player.togglePlay('shortcut')
  } else if (matchesBinding(e, bindings.nextTrack)) {
    e.preventDefault()
    player.playNext({ kind: 'user-transport', surface: 'shortcut' })
  } else if (matchesBinding(e, bindings.prevTrack)) {
    e.preventDefault()
    player.playPrev({ kind: 'user-transport', surface: 'shortcut' })
  } else if (matchesBinding(e, bindings.toggleFullscreen)) {
    e.preventDefault()
    toggleFullscreen()
  } else if (matchesBinding(e, bindings.escape)) {
    // ESC：退出播放大界面
    if (!player.widgetState) {
      player.widgetState = true
    }
  }
}

export function useKeyboardShortcuts() {
  function handleKeyDown(e: KeyboardEvent) {
    const settings = useSettingsStore()
    const player = usePlayerStore()
    const onlineMv = useOnlineMvStore()
    const ui = useUiStore()
    handleKeyboardShortcut(e, settings.shortcuts, player, onlineMv.open, () => ui.toggleFullscreen())
  }

  onMounted(() => {
    window.addEventListener('keydown', handleKeyDown)
  })

  onUnmounted(() => {
    window.removeEventListener('keydown', handleKeyDown)
  })
}
