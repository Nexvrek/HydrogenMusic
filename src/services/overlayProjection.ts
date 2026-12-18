import { computed, watch } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import { emitTo, type listen } from '@tauri-apps/api/event'
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'
import { useBpmDetector } from '@/composables/useBpmDetector'
import { useLikeStore } from '@/stores/likeStore'
import { useLyricStore } from '@/stores/lyricStore'
import { usePlayerStore } from '@/stores/playerStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useAppBackgroundSpec } from '@/services/appBackgroundSpec'
import { trackKey } from '@/utils/trackKey'
import { debugFileLog, errorFileLog } from '@/utils/debug'
import {
  AUX_EVENTS,
  acceptsAuxEnvelope,
  type AuxActionMessage,
  type AuxEnvelope,
  type AuxReadyMessage,
  type DesktopLyricDisplaySettings,
  type DesktopLyricProjection,
  type DesktopLyricSecondary,
  type MiniPlayerProjection,
  type TrayMenuProjection,
} from '@/overlay/protocol'
import { desktopLyricOpacityLevel, desktopLyricSecondaryFor } from '@/overlay/desktopLyricModel'
import type { AppSettings } from '@/types/settings'
import type { LyricLine } from '@/types/lyrics'
import type { Track } from '@/types/track'

const DESKTOP_LYRIC_LABEL = 'desktop-lyric'
const MINI_PLAYER_LABEL = 'mini-player'
const TRAY_MENU_LABEL = 'tray-menu'
const MAIN_SOURCE = 'main'

// 反向动作里的 role 是窗口身份（按它分桶去乱序投递），播放来源要的是"用户从哪个界面按的"，两者语义不同，在这里翻译一次。直接把 role 传进 playerStore 的话，主 realm 就认识了悬浮窗的 label，overlay 那层隔离等于漏了一格
const AUX_SURFACE = { trayMenu: 'tray-menu', miniPlayer: 'mini-player' } as const

interface ProjectionSource {
  track: Track | null
  lines: LyricLine[]
  activeLineIndex: number
  position: number
  playing: boolean
  buffering: boolean
  bpm: number | null
  hasTranslation: boolean
  hasRomanization: boolean
  display: DesktopLyricDisplaySettings
}

/** 行的显示主文本：三轨开关裁剪后取首个非空轨道（关原文只留翻译/罗马音时不能空白） */
function linePrimaryText(line: LyricLine | null): string {
  if (!line) return ''
  return line.text || line.translation || line.romanization || ''
}

export function buildDesktopLyricProjection(source: ProjectionSource): DesktopLyricProjection {
  const display = source.display
  const current = source.activeLineIndex >= 0
    ? source.lines[source.activeLineIndex] ?? null
    : null
  const next = source.activeLineIndex >= 0
    ? source.lines[source.activeLineIndex + 1] ?? null
    : null
  const start = current?.time ?? 0
  const trackEnd = source.track?.duration ?? start
  const end = Math.max(start, next?.time ?? trackEnd)

  return {
    trackKey: source.track ? trackKey(source.track) : null,
    primary: linePrimaryText(current),
    nextPrimary: linePrimaryText(next),
    current: {
      original: current?.text ?? '',
      translation: current?.translation ?? '',
      romanization: current?.romanization ?? '',
    },
    lineIndex: current ? source.activeLineIndex : -1,
    alternating: source.lines.length > 1
      && display.secondary === 'next',
    hasTranslation: source.hasTranslation,
    hasRomanization: source.hasRomanization,
    start,
    end,
    position: source.position,
    playing: source.playing,
    buffering: source.buffering,
    noLyrics: current === null,
    bpm: source.bpm,
    display,
  }
}

export interface TrayMenuSource {
  playing: boolean
  hasCurrentTrack: boolean
  lyricEnabled: boolean
  lyricLocked: boolean
  playerAlwaysOnTop: boolean
}

export function buildTrayMenuProjection(source: TrayMenuSource): TrayMenuProjection {
  return {
    playing: source.playing,
    canPlay: source.hasCurrentTrack,
    lyricEnabled: source.lyricEnabled,
    lyricLocked: source.lyricLocked,
    playerAlwaysOnTop: source.playerAlwaysOnTop,
  }
}

interface ProjectionRuntimeWindow {
  __overlay_projection_gen?: number
  __overlay_projection_seq?: number
  __overlay_projection_cleanup?: () => void
}

function nextProjectionSeq(w: ProjectionRuntimeWindow): number {
  const timeBase = Date.now() * 1000
  const current = Math.max(w.__overlay_projection_seq ?? 0, timeBase)
  const next = current + 1
  w.__overlay_projection_seq = next
  return next
}

// 导出是为了让测试里的假 transport 能被这个契约检查住，而不是靠断言绕过去。
// 不导出的话测试只能把假对象断言成 never，那样它和真契约脱钩，这里改了签名测试不会红
export interface OverlayProjectionTransport {
  invoke: typeof invoke
  emitTo: typeof emitTo
  listen: typeof listen
}

// listen 必须窗口定向：顶层 listen 是 EventTarget.Any，会收到 emitTo 发给辅助窗口的投影事件
const tauriTransport: OverlayProjectionTransport = {
  invoke,
  emitTo,
  listen: (event, handler) => getCurrentWebviewWindow().listen(event, handler),
}

/** 歌词窗控制条 action → settings 落库的字段映射（目标状态语义，直接写 patch） */
export function auxActionToSettingsPatch(message: AuxActionMessage): Partial<AppSettings> | null {
  switch (message.action) {
    case 'setEnabled': return { desktopLyricEnabled: message.enabled }
    case 'setLocked': return { desktopLyricLocked: message.locked }
    case 'setLineCount': return { desktopLyricLineCount: message.lineCount }
    case 'setSecondary': return { desktopLyricSecondary: message.secondary }
    case 'setFontSize': return { desktopLyricFontSize: message.fontSize }
    case 'setOpacityLevel': return { desktopLyricOpacityLevel: desktopLyricOpacityLevel(message.opacityLevel) }
    case 'setWidth': return { desktopLyricWidth: Math.round(message.width) }
    default: return null
  }
}

export async function startOverlayProjection(
  transport: OverlayProjectionTransport = tauriTransport,
  runtime: ProjectionRuntimeWindow = window as unknown as ProjectionRuntimeWindow,
): Promise<void> {
  runtime.__overlay_projection_cleanup?.()
  const gen = (runtime.__overlay_projection_gen = (runtime.__overlay_projection_gen ?? 0) + 1)
  const player = usePlayerStore()
  const like = useLikeStore()
  const lyric = useLyricStore()
  const settings = useSettingsStore()
  const bpmDetector = useBpmDetector()
  const effectiveBpm = computed(() => player.currentTrack?.bpm ?? bpmDetector.detectedBpm.value ?? null)
  const displaySettings = computed<DesktopLyricDisplaySettings>(() => ({
    fontSize: settings.desktopLyricFontSize,
    opacityLevel: desktopLyricOpacityLevel(settings.desktopLyricOpacityLevel),
    lineCount: settings.desktopLyricLineCount === 1 ? 1 : 2,
    // 设置文件是用户能编辑的外部输入，认不出的值回落 next。
    // 双行下的 'original' 也折成 'next'：那是单行档位的取值，双行没有对应渲染，折了之后布局与按钮标签都回到双行该有的样子，而设置里存的原值不动，切回单行还在
    secondary: desktopLyricSecondaryFor(
      settings.desktopLyricSecondary,
      settings.desktopLyricLineCount === 1 ? 1 : 2,
    ),
    locked: settings.desktopLyricLocked,
  }))
  function captureProjection(): DesktopLyricProjection {
    return buildDesktopLyricProjection({
      track: player.currentTrack,
      lines: lyric.displayLines,
      activeLineIndex: lyric.activeLineIndex,
      // 歌词时钟而不是原始进度：start/end 是歌词行时间，position 得和它们同一把尺子，偏移才会一起生效
      position: lyric.lyricClock,
      playing: player.audio.playing,
      buffering: player.audio.buffering,
      bpm: effectiveBpm.value,
      // 有效轨道能力 = 数据里有该轨 且 主播放器开关开着：displayLines 已按开关裁剪，只按原始能力报会让"次"循环进入被关掉的轨道，实际却兜底显示下一句
      hasTranslation: (lyric.lyricData?.hasTranslation ?? false) && lyric.showTranslation,
      hasRomanization: (lyric.lyricData?.hasRomanization ?? false) && lyric.showRomanization,
      display: displaySettings.value,
    })
  }

  function captureTrayProjection(): TrayMenuProjection {
    return buildTrayMenuProjection({
      playing: player.desiredPlaying,
      hasCurrentTrack: player.currentTrack !== null,
      lyricEnabled: settings.desktopLyricEnabled,
      lyricLocked: settings.desktopLyricLocked,
      playerAlwaysOnTop: settings.playerAlwaysOnTop,
    })
  }

  // 悬浮播放器的背景：它那边没有 settingsStore，取主窗口侧已解析好的那份原样投过去
  const backgroundSpec = useAppBackgroundSpec()

  function captureMiniProjection(): MiniPlayerProjection {
    const track = player.currentTrack
    return {
      track: track ? {
        key: trackKey(track),
        title: track.title,
        artist: track.artist,
        cover: player.currentCover,
      } : null,
      position: player.audio.progress,
      duration: player.audio.duration,
      desiredPlaying: player.desiredPlaying,
      volume: player.audio.volume,
      playMode: player.playMode,
      liked: like.isLiked(track),
      buffering: player.networkBuffering,
      bufferedRanges: player.networkBufferedRanges,
      seekable: player.seekable,
      playError: player.playError,
      background: backgroundSpec.value,
    }
  }

  let latest = captureProjection()
  let latestTray = captureTrayProjection()
  let latestMini = captureMiniProjection()
  let ready = false
  let trayReady = false
  let miniReady = false
  const lastActionSeqBySource = new Map<string, number>()
  const unlistens: Array<() => void> = []
  const lineClockStarted = computed(() => {
    const line = lyric.displayLines[lyric.activeLineIndex]
    return line === undefined || lyric.lyricClock >= line.time
  })

  function envelope(): AuxEnvelope<DesktopLyricProjection> {
    return { source: MAIN_SOURCE, seq: nextProjectionSeq(runtime), payload: latest }
  }

  function emitProjection(event: typeof AUX_EVENTS.bootstrap | typeof AUX_EVENTS.state) {
    void transport.emitTo(DESKTOP_LYRIC_LABEL, event, envelope())
  }

  function refreshProjection() {
    latest = captureProjection()
    if (ready) emitProjection(AUX_EVENTS.state)
  }

  function emitTrayProjection(event: typeof AUX_EVENTS.bootstrap | typeof AUX_EVENTS.state) {
    void debugFileLog('overlay', 'tray-projection-sent', {
      event,
      playing: latestTray.playing,
      canPlay: latestTray.canPlay,
      lyricEnabled: latestTray.lyricEnabled,
    })
    void transport.emitTo(TRAY_MENU_LABEL, event, {
      source: MAIN_SOURCE,
      seq: nextProjectionSeq(runtime),
      payload: latestTray,
    } satisfies AuxEnvelope<TrayMenuProjection>)
  }

  function refreshTrayProjection() {
    latestTray = captureTrayProjection()
    if (trayReady) emitTrayProjection(AUX_EVENTS.state)
  }

  function emitMiniProjection(event: typeof AUX_EVENTS.bootstrap | typeof AUX_EVENTS.state) {
    void transport.emitTo(MINI_PLAYER_LABEL, event, {
      source: MAIN_SOURCE,
      seq: nextProjectionSeq(runtime),
      payload: latestMini,
    } satisfies AuxEnvelope<MiniPlayerProjection>)
  }

  function refreshMiniProjection() {
    latestMini = captureMiniProjection()
    if (miniReady) emitMiniProjection(AUX_EVENTS.state)
  }

  // activeLineIndex 直接跟原始 audio.progress，主播放器的 200ms 采样只优化 DOM，不扩散到投影协议。
  const stopProjection = watch([
    () => player.currentTrack ? trackKey(player.currentTrack) : null,
    () => lyric.lyricData,
    () => lyric.displayLines,
    () => lyric.activeLineIndex,
    // 改偏移不一定换行，但行内滚动节奏的基准变了，要补发一次
    () => lyric.lyricOffset,
    () => player.audio.playing,
    () => player.audio.buffering,
    lineClockStarted,
    () => player.seekVersion,
    effectiveBpm,
    displaySettings,
  ], refreshProjection)

  const stopTrayProjection = watch([
    () => player.desiredPlaying,
    () => player.currentTrack !== null,
    () => settings.desktopLyricEnabled,
    () => settings.desktopLyricLocked,
    () => settings.playerAlwaysOnTop,
  ], refreshTrayProjection)

  const stopMiniProjection = watch([
    () => player.currentTrack ? trackKey(player.currentTrack) : null,
    () => player.currentTrack?.title,
    () => player.currentTrack?.artist,
    () => player.currentCover,
    () => player.audio.duration,
    () => player.desiredPlaying,
    () => player.audio.volume,
    () => player.playMode,
    () => like.likedKeys,
    () => player.networkBuffering,
    () => player.networkBufferedRanges,
    () => player.seekable,
    () => player.playError,
    () => player.seekVersion,
    backgroundSpec,
  ], refreshMiniProjection, { deep: true })

  // mini 的进度条需要持续前进，但不把主窗口 rAF 每帧跨 WebView 扩散；5Hz 足够平滑，隐藏时只更新 latest。
  const miniProgressTimer = setInterval(refreshMiniProjection, 200)

  runtime.__overlay_projection_cleanup = () => {
    stopProjection()
    stopTrayProjection()
    stopMiniProjection()
    clearInterval(miniProgressTimer)
    for (const fn of unlistens) fn()
    unlistens.length = 0
  }

  // 已接受的 action 落库串行提交：invoke 大响应走 fetch 通道，多个 fire-and-forget 的 update 完成顺序可能与提交顺序相反，旧目标状态后落盘会盖掉新的
  let actionSettingsChain: Promise<unknown> = Promise.resolve()

  const listenResults = await Promise.allSettled([
    transport.listen<AuxReadyMessage>(AUX_EVENTS.ready, event => {
      void debugFileLog('overlay', 'ready-received', { role: event.payload.role })
      if (event.payload.role === 'desktopLyric') {
        ready = true
        latest = captureProjection()
        emitProjection(AUX_EVENTS.bootstrap)
      } else if (event.payload.role === 'trayMenu') {
        trayReady = true
        latestTray = captureTrayProjection()
        emitTrayProjection(AUX_EVENTS.bootstrap)
      } else if (event.payload.role === 'miniPlayer') {
        miniReady = true
        latestMini = captureMiniProjection()
        emitMiniProjection(AUX_EVENTS.bootstrap)
      }
    }),
    // 辅助窗口 action：按 source 分桶、桶内按 seq 丢乱序（目标状态动作防重复不防乱序）。
    // 歌词窗动作映射成 settings patch 落库，设置变化经 displaySettings watcher 推回投影，歌词窗以回推为准；托盘菜单播放动作走 playerStore 统一入口，播放态变化经 tray watcher 推回
    transport.listen<AuxEnvelope<AuxActionMessage>>(AUX_EVENTS.action, event => {
      if (!acceptsAuxEnvelope(lastActionSeqBySource, event.payload)) {
        void debugFileLog('overlay', 'action-rejected', {
          source: event.payload.source,
          seq: event.payload.seq,
        })
        return
      }
      lastActionSeqBySource.set(event.payload.source, event.payload.seq)
      const message = event.payload.payload
      if (message.role === 'trayMenu') {
        void debugFileLog('overlay', 'tray-action', { action: message.action })
        // setPlaying 是目标状态：重复投递不会把播放翻回去。但只有"要播"这一侧能按目标态跳过，显式暂停必须一路送到播放器，哪怕意图本来就是 false：在线 MV 代按暂停期间正是这种局面，过滤掉的话播放器不知道用户表过态，关掉 MV 又会自动恢复
        if (message.action === 'setPlaying') {
          if (message.playing) void player.resumePlayback(AUX_SURFACE.trayMenu)
          else player.pausePlayback()
        } else if (message.action === 'playPrev') {
          void player.playPrev({ kind: 'user-transport', surface: AUX_SURFACE.trayMenu })
        } else if (message.action === 'playNext') {
          void player.playNext({ kind: 'user-transport', surface: AUX_SURFACE.trayMenu })
        }
        return
      }
      if (message.role === 'miniPlayer') {
        // 同托盘：要播可按目标态跳过，显式暂停一律送达（理由见上）
        if (message.action === 'setPlaying') {
          if (message.playing) void player.resumePlayback(AUX_SURFACE.miniPlayer)
          else player.pausePlayback()
        } else if (message.action === 'setVolume') {
          player.audio.setVolume(message.volume)
        } else if (message.action === 'seek') {
          player.seekPreservingPlayback(message.position)
        } else if (message.action === 'setLiked') {
          const track = player.currentTrack
          if (track && message.liked !== like.isLiked(track)) {
            if (message.liked) like.like(track)
            else like.unlike(track)
          }
        } else if (message.action === 'setPlayMode') {
          player.setPlayMode(message.mode)
        } else if (message.action === 'playPrev') {
          void player.playPrev({ kind: 'user-transport', surface: AUX_SURFACE.miniPlayer })
        } else if (message.action === 'playNext') {
          void player.playNext({ kind: 'user-transport', surface: AUX_SURFACE.miniPlayer })
        }
        return
      }
      if (message.role !== 'desktopLyric') return
      const patch = auxActionToSettingsPatch(message)
      if (!patch) return
      actionSettingsChain = actionSettingsChain
        .then(() => settings.update(patch))
        .catch((error: unknown) => {
          void errorFileLog('overlay', 'action-settings-update-failed', {
            action: message.action,
            reason: String(error),
          })
        })
    }),
  ])
  // 部分注册失败不能留半套监听（成功那半的 unlisten 句柄要么登记要么撤销，不能丢）
  const granted = listenResults
    .filter((r): r is PromiseFulfilledResult<() => void> => r.status === 'fulfilled')
    .map(r => r.value)
  if (listenResults.some(r => r.status === 'rejected')) {
    for (const fn of granted) fn()
    void errorFileLog('overlay', 'listener-install-failed', {
      reasons: listenResults
        .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
        .map(r => String(r.reason)).join('; '),
    })
    return
  }
  if (runtime.__overlay_projection_gen !== gen) {
    for (const fn of granted) fn()
    return
  }
  unlistens.push(...granted)

  // 窗口生命周期归 Rust（启动恢复 + update_settings 侧效应），这里不建窗。
  // 兜底：窗口可能已在监听装好前就绪（Rust 先建窗），主动补一次 bootstrap，窗口不存在时 emitTo 无害
  latest = captureProjection()
  emitProjection(AUX_EVENTS.bootstrap)
  ready = true
  latestTray = captureTrayProjection()
  emitTrayProjection(AUX_EVENTS.bootstrap)
  trayReady = true
  latestMini = captureMiniProjection()
  emitMiniProjection(AUX_EVENTS.bootstrap)
  miniReady = true
}
