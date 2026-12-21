// 单例服务型 composable（App.vue 根级调用一次）：把歌曲的元数据、播放状态、进度推给系统媒体控件（媒体浮层、键盘媒体键、锁屏），系统那边的按钮与拖进度经 media-controls 事件回来，一律走 playerStore 的统一入口。
// 系统媒体控件由宿主原生接管（src-tauri/src/platform）。WebView 的 navigator.mediaSession 不再用：歌曲不从 WebView 出声，Chromium 不会为它建媒体会话；WebView 的硬件媒体键处理也关了，媒体键只归歌曲，在线 MV 只能用它自己播放器上的按钮。
// 任务栏缩略图按钮是另一件事，在 src/platform/useThumbbarEvents.ts
import { watch, onScopeDispose } from 'vue'
import { updateMediaControls } from '@/services/tauriCommands'
import { listenTauri, MEDIA_CONTROLS_EVENT } from '@/services/tauriEvents'
import type { usePlayerStore } from '@/stores/playerStore'
import { trackKey } from '@/utils/trackKey'
import { debugFileLog, errorFileLog } from '@/utils/debug'
import type { Track } from '@/types/track'

/** 与 Rust platform/mod.rs 的 MediaControlsState 一致。显示面跟播放意图走，没有当前曲是 none（系统控件里不出现） */
export interface MediaControlsState {
  status: 'none' | 'playing' | 'paused'
  title: string
  artist: string
  album: string
  cover: MediaCover | null
  /** 秒，不知道就 null */
  duration: number | null
  position: number | null
}

/** 封面的来处：网络地址交给系统自己去取；内嵌封面是 data URL；用户自定义曲绘是本地文件路径 */
export type MediaCover =
  | { kind: 'url'; url: string }
  | { kind: 'dataUrl'; dataUrl: string }
  | { kind: 'file'; path: string }

/** 系统媒体控件上的按钮与拖进度，与 Rust 的 MediaControlsAction 一致 */
export type MediaControlsAction =
  | { action: 'play' }
  | { action: 'pause' }
  | { action: 'next' }
  | { action: 'previous' }
  | { action: 'seek'; position: number }

/** 在响时进度至多隔这么久推一次。系统进度条自己会走，推只是校准，平台层那边还会再节流 */
const POSITION_PUSH_INTERVAL_MS = 1000

declare global {
  interface Window {
    __media_controls_unlisten?: () => void
    __media_controls_gen?: number
  }
}

export interface MediaControlsInput {
  track: Track | null
  desiredPlaying: boolean
  /** 用户自定义曲绘的原始路径（不是 asset 地址：系统那边要自己读文件） */
  customCoverPath: string | null
  /** 界面上显示的封面地址：内嵌封面是 data URL，云端是网络地址 */
  cover: string | null
  /** 引擎报的时长，还没加载时是 0 */
  audioDuration: number
  progress: number
}

/** 当前状态翻成推给系统的那一份 */
export function mediaControlsStateOf(input: MediaControlsInput): MediaControlsState {
  const { track } = input
  if (track === null) {
    return { status: 'none', title: '', artist: '', album: '', cover: null, duration: null, position: null }
  }
  const duration = input.audioDuration > 0 ? input.audioDuration : track.duration > 0 ? track.duration : null
  return {
    status: input.desiredPlaying ? 'playing' : 'paused',
    title: track.title,
    artist: track.artist,
    album: track.album,
    cover: mediaCoverOf(input.customCoverPath, input.cover),
    duration,
    position: duration === null ? null : Math.max(0, Math.min(input.progress, duration)),
  }
}

/** 自定义曲绘给原始路径；其余按地址形态分：data URL、http(s) 地址。asset 地址系统读不了，不给 */
function mediaCoverOf(customCoverPath: string | null, cover: string | null): MediaCover | null {
  if (customCoverPath !== null) return { kind: 'file', path: customCoverPath }
  if (cover === null) return null
  if (cover.startsWith('data:')) return { kind: 'dataUrl', dataUrl: cover }
  if (/^https?:\/\//i.test(cover)) return { kind: 'url', url: cover }
  return null
}

export type MediaControlsPlayer = Pick<
  ReturnType<typeof usePlayerStore>,
  'resumePlayback' | 'pausePlayback' | 'playPrev' | 'playNext' | 'seekPreservingPlayback'
>

/** 推送要读的播放器状态加上按钮要走的入口。由调用方传进来（App.vue 传 playerStore），测试塞一个假的 */
export interface MediaControlsHost extends MediaControlsPlayer {
  readonly currentTrack: Track | null
  readonly desiredPlaying: boolean
  readonly customCovers: Readonly<Record<string, string>>
  readonly currentCover: string | null
  readonly seekVersion: number
  readonly audio: { readonly duration: number; readonly progress: number }
}

/**
 * 系统媒体控件的命令分发。播放与暂停是显式目标状态，走幂等入口，不用 toggle 反推；拖进度保持原播放意图。
 * 在线 MV 打开期间照常生效：歌曲与 MV 允许叠加播放（打开 MV 只默认暂停一次），用户用媒体键把歌播回来是用户的自由
 */
export function handleMediaControlsAction(player: MediaControlsPlayer, event: MediaControlsAction) {
  switch (event.action) {
    case 'play':
      void player.resumePlayback('media-session')
      return
    case 'pause':
      player.pausePlayback()
      return
    case 'next':
      void player.playNext({ kind: 'user-transport', surface: 'media-session' })
      return
    case 'previous':
      void player.playPrev({ kind: 'user-transport', surface: 'media-session' })
      return
    case 'seek':
      player.seekPreservingPlayback(event.position)
      return
    default: {
      const exhaustive: never = event
      return exhaustive
    }
  }
}

export function useMediaControls(player: MediaControlsHost) {
  let lastPush = 0
  // 推送一次只让一份在路上：invoke 底下是并发请求，连着发的两份到 Rust 不保证先后，旧状态后到会把系统控件盖回去，而暂停之后不再有下一次推送去纠正它。
  // 路上有一份时再要推只记一笔，等它回来按那一刻的最新状态补推
  let inFlight = false
  let pending = false
  // 作用域销毁了（HMR 换了新实例）就不再补推，免得旧实例在新实例之后推一份
  let disposed = false

  function push() {
    lastPush = performance.now()
    if (inFlight) {
      pending = true
      return
    }
    inFlight = true
    const track = player.currentTrack
    const state = mediaControlsStateOf({
      track,
      desiredPlaying: player.desiredPlaying,
      customCoverPath: track === null ? null : (player.customCovers[trackKey(track)] ?? null),
      cover: player.currentCover,
      audioDuration: player.audio.duration,
      progress: player.audio.progress,
    })
    // 包一层再调 invoke：它同步抛出的话也落进 catch，在路上的标记照样复位，不然之后的推送全被挡住
    void Promise.resolve()
      .then(() => updateMediaControls(state))
      .catch((error: unknown) => {
        void debugFileLog('media-controls', 'update-failed', { error: String(error) })
      })
      .finally(() => {
        inFlight = false
        if (pending && !disposed) {
          pending = false
          push()
        }
      })
  }

  // 曲目、播放意图、封面、用户拖进度、时长一变当场推；进度在响时按间隔推
  watch(
    () => [player.currentTrack, player.desiredPlaying, player.currentCover, player.seekVersion, player.audio.duration] as const,
    push,
    { immediate: true },
  )
  watch(
    () => player.audio.progress,
    () => {
      if (performance.now() - lastPush >= POSITION_PUSH_INTERVAL_MS) push()
    },
  )

  // HMR 防叠加：listen 是异步的，旧代次晚到的注销句柄当场用掉，不入表
  const w = window
  w.__media_controls_unlisten?.()
  w.__media_controls_unlisten = undefined
  const gen = (w.__media_controls_gen = (w.__media_controls_gen ?? 0) + 1)
  void listenTauri<MediaControlsAction>(MEDIA_CONTROLS_EVENT, event => handleMediaControlsAction(player, event.payload)).then(
    unlisten => {
      if (w.__media_controls_gen !== gen) {
        unlisten()
        return
      }
      w.__media_controls_unlisten = unlisten
    },
    (error: unknown) => {
      void errorFileLog('media-controls', 'listen-failed', { error: String(error) })
    },
  )

  onScopeDispose(() => {
    disposed = true
    if (w.__media_controls_gen === gen) {
      w.__media_controls_unlisten?.()
      w.__media_controls_unlisten = undefined
      // listen 还没回来的话，回来时看到代次变了当场注销，不留一个已经销毁的实例接着收按钮
      w.__media_controls_gen = gen + 1
    }
  })
}
