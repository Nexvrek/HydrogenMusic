// 单例服务型 composable：任务栏缩略图按钮（thumbbar）的前端接线，App.vue 根级调用一次。平台适配入口：按钮的播放状态与可用性经 update_thumbbar_playing 送进 Rust 平台层，按钮动作以 thumbbar-* 事件回来，跟系统媒体控件是两件事各接各的（绑在一起会让一边出问题时连另一边的监听也不注册）。
// 没有缩略图按钮的平台上这些事件永远不会来，监听挂着无害，所以这里不按平台开关
import { watch } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import { listenTauriSingleton } from '@/services/tauriEvents'
import { usePlayerStore } from '@/stores/playerStore'
import { debugFileLog } from '@/utils/debug'

// 平台层发出的按钮动作事件名。字面量只允许出现在这里，别处一律 import 这个常量（tests/platformLayerBoundary.test.ts 机械验收）
export const THUMBBAR_EVENTS = ['thumbbar-prev', 'thumbbar-next', 'thumbbar-playpause'] as const

export function useThumbbarEvents() {
  const player = usePlayerStore()

  // 可用性与图标独立于系统媒体控件：暂停恢复或来源静默选中当前曲时也要主动启用按钮，真正歌曲未加载态则三键灰掉。watch immediate 覆盖冷启动按钮创建后的首个状态
  watch(
    [() => player.desiredPlaying, () => player.currentTrack !== null],
    ([playing, canPlay]) => {
      // 失败只是按钮图标跟不上，不打扰用户，但日志里要有，不然"按钮状态不对"无从查起；每次切播放状态都会调，走受开关控制的调试日志，别用错误级刷屏
      invoke('update_thumbbar_playing', { playing, canPlay }).catch(error => {
        void debugFileLog('thumbbar', 'update-failed', { error: String(error) })
      })
    },
    { immediate: true },
  )

  // 三个事件各自一个槽位，同事件重注册由 listenTauriSingleton 接管，HMR 不叠加
  const [prevEvent, nextEvent, playPauseEvent] = THUMBBAR_EVENTS
  const listen = (event: string, handler: () => void) => {
    void listenTauriSingleton(event, 'thumbbar', handler).catch(error => {
      void debugFileLog('thumbbar', 'listen-failed', { event, error: String(error) })
    })
  }
  listen(prevEvent, () => { player.playPrev({ kind: 'user-transport', surface: 'thumbbar' }) })
  listen(nextEvent, () => { player.playNext({ kind: 'user-transport', surface: 'thumbbar' }) })
  listen(playPauseEvent, () => { player.togglePlay('thumbbar') })
}
