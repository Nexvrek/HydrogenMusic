// 窗口标题投影：当前曲目 → 任务栏悬停、Alt+Tab、窗口列表里显示的那行字。
// 单例服务型，App.vue 根级调用一次。
// 未加载态回落应用名，不然任务栏会一直挂着上一首的残留
import { watch } from 'vue'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { usePlayerStore } from '@/stores/playerStore'
import { getArtistDisplayName } from '@/utils/trackInfo'
import { DEBUG } from '@/utils/debug'
import type { Track } from '@/types/track'

// 用户可见位置一律这个写法，别改成带空格或短横线的形态
const APP_NAME = 'HydrogenMusic'

/**
 * 曲目 → 标题文本。纯函数，单测钉住。
 *
 * 没有曲目、标题只有空白、歌手只有空白，各自回落：空标题挂在任务栏上不如显示应用名。
 */
export function formatWindowTitle(track: Track | null): string {
  if (!track) return APP_NAME
  const title = track.title.trim()
  if (title === '') return APP_NAME
  const artist = getArtistDisplayName(track).trim()
  return artist === '' ? title : `${title} - ${artist}`
}

export function useWindowTitle() {
  const player = usePlayerStore()
  const win = getCurrentWindow()

  // watch 的是最终字符串不是 track 本身：曲目对象因为别的字段变化重新赋值时，标题没变就不会白调一次 IPC；反过来元数据补全（云端歌手后到）也能跟上
  watch(
    () => formatWindowTitle(player.currentTrack),
    (title) => {
      win.setTitle(title).catch((err) => {
        // 标题设不上不影响任何功能，用户顶多看到任务栏名字没跟着换，不值得占用通知位
        if (DEBUG) console.error('[title] setTitle 失败', err)
      })
    },
    { immediate: true },
  )
}
