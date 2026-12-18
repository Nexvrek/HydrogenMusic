import { defineStore } from 'pinia'
import { watch } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { usePlayerStore, type PlayMode } from '@/stores/playerStore'
import { usePlaylistStore } from '@/stores/playlistStore'
import { registerFlush } from '@/services/flushRegistry'
import { trackKey } from '@/utils/trackKey'
import { errorFileLog } from '@/utils/debug'
import { useNoticeStore } from '@/stores/noticeStore'
import type { Track } from '@/types/track'
import { parseQueueSource } from '@/types/queue'
import { LIBRARY_PLAYLIST_ID, RESERVED_PLAYLIST_IDS } from '@/types/playlist'

// 会话痕迹 store（session/session.json），与"设置"分开存：高频写、可丢弃
//
// 覆盖范围：音量、播放模式、窗口尺寸（由 Rust 在 setup 时读取应用，这里只写）、播放队列 + 当前曲目 + 播放进度（恢复后默认暂停，按播放时从上次进度续播）。
//
// 写盘策略：字段变化 → 1s 防抖整包 save_session（原子写）；播放中每 15s 存一次进度
const SAVE_DEBOUNCE_MS = 1000
const PROGRESS_SAVE_INTERVAL_MS = 15000

const PLAY_MODES: PlayMode[] = ['sequential', 'loop', 'single', 'shuffle']

export const useSessionStore = defineStore('session', () => {
  const player = usePlayerStore()
  const playlist = usePlaylistStore()

  let saveTimer: ReturnType<typeof setTimeout> | null = null

  /** 收集当前会话状态（整包） */
  async function collect(): Promise<Record<string, unknown>> {
    // outerSize 与 Rust set_size 语义对称（decorations:false + shadow 下 inner/outer 差 ~8px/边，混用会导致窗口每次重启缩一圈）
    const size = await getCurrentWindow().outerSize()
    return {
      // player.audio 经 Pinia reactive 深层解包，volume 直接是 number
      volume: player.audio.volume,
      playMode: player.playMode,
      windowWidth: size.width,
      windowHeight: size.height,
      // 横条选中的歌单：运行痕迹归 session，放歌单数据文件里会让切 chip 重写整个 playlists.json
      activePlaylistId: playlist.activeId,
      // 队列存原始顺序（shuffle 队列恢复时按模式重建）
      queue: player.queue,
      queueSource: player.queueSource,
      currentDetachedFromSource: player.currentDetachedFromSource,
      currentQueueEntryId: player.currentTrack?.queueEntryId ?? null,
      currentTrackKey: player.currentTrack ? trackKey(player.currentTrack) : null,
      // 逻辑播放位置：pendingSeek 优先（session 恢复后用户 seek 过但没按播放，或 releaseLocalFile 期间 audio.stop 清零了 progress），其次读音频引擎实际进度
      progress: player.pendingSeek ?? player.audio.progress,
    }
  }

  // save 串行链：15s 进度节拍、防抖触发与退出 flush 可能并发，排队保证 save_session 调用不交叠（每次都现 collect 最新快照，后写覆盖前写是安全的）
  let saveChain: Promise<void> = Promise.resolve()

  function save(): Promise<void> {
    saveChain = saveChain.then(async () => {
      try {
        await invoke('save_session', { data: await collect() })
      } catch (e) {
        // session 是可丢弃的运行痕迹，保存失败不打断播放，但用户得知道进度可能丢：通知同文本自动聚合成 xN 不轰炸，排查依据落 err 日志
        console.error('保存 session 失败:', e)
        void errorFileLog('session', 'save-failed', { error: String(e) })
        useNoticeStore().push('播放状态保存失败，退出后可能无法恢复本次进度', { type: 'error' })
      }
    })
    return saveChain
  }

  function scheduleSave() {
    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = setTimeout(save, SAVE_DEBOUNCE_MS)
  }

  /** 退出前 flush：取消防抖，立即存一版最新快照并等待落盘 */
  async function flush() {
    if (saveTimer) {
      clearTimeout(saveTimer)
      saveTimer = null
    }
    await save()
  }

  /** 启动恢复 + 注册变更监听，main.ts bootstrap 专用（settings hydrate 之后调用） */
  async function restore() {
    try {
      const s = await invoke<Record<string, unknown>>('get_session')
      if (typeof s.volume === 'number') {
        player.audio.setVolume(s.volume)
      }
      if (typeof s.playMode === 'string' && (PLAY_MODES as string[]).includes(s.playMode)) {
        player.playMode = s.playMode as PlayMode
      }
      // 上次选中的歌单。恢复不了（悬空 id 或歌单数据本次没读出来）就保持默认本地歌曲，不留悬空引用；loadFailed 会话里用户歌单列表是空的，校验自然不过，回默认与横幅"显示不全"的说明一致
      if (
        typeof s.activePlaylistId === 'string'
        && (RESERVED_PLAYLIST_IDS.includes(s.activePlaylistId)
          || playlist.playlists.some(p => p.id === s.activePlaylistId))
      ) {
        playlist.activeId = s.activePlaylistId
      } else {
        playlist.activeId = LIBRARY_PLAYLIST_ID
      }
      // 队列 + 当前曲目 + 进度（playMode 已就位，restoreQueue 按模式重建 shuffle 队列）
      if (Array.isArray(s.queue)) {
        const queue = (s.queue as Track[])
          .filter(t => t && typeof t.id === 'string' && typeof t.source === 'string' && typeof t.title === 'string')
          // session 是可丢弃运行痕迹；老数据没有条目身份时在读入边界一次补齐，之后保存的就是新形态，不在业务代码长期维护两套队列模型
          .map(t => typeof t.queueEntryId === 'string' ? t : { ...t, queueEntryId: crypto.randomUUID() })
        const idx = typeof s.currentQueueEntryId === 'string'
          ? queue.findIndex(t => t.queueEntryId === s.currentQueueEntryId)
          : typeof s.currentTrackKey === 'string'
            ? queue.findIndex(t => trackKey(t) === s.currentTrackKey)
            : -1
        const source = parseQueueSource(s.queueSource)
        if (queue.length > 0 || source !== null) {
          player.restoreQueue(
            queue,
            idx,
            typeof s.progress === 'number' ? s.progress : 0,
            source,
            s.currentDetachedFromSource === true && idx === 0 && source !== null,
          )
        }
      }
      // windowWidth/windowHeight 由 Rust setup 读取应用，前端不处理
    } catch (e) {
      // 恢复失败=队列/进度回不来了，应用照常从空状态起，但要让用户知道不是数据凭空消失
      console.error('恢复 session 失败:', e)
      void errorFileLog('session', 'restore-failed', { error: String(e) })
      useNoticeStore().push('上次的播放状态恢复失败，已从空队列启动', { type: 'error' })
    }

    // 恢复完成后才开始监听变化，避免恢复过程本身触发保存
    watch(() => player.audio.volume, scheduleSave)
    watch(() => player.playMode, scheduleSave)
    watch(() => playlist.activeId, scheduleSave)
    watch(() => player.queue, scheduleSave, { deep: true })
    watch(() => player.queueSource, scheduleSave, { deep: true })
    watch(() => player.currentDetachedFromSource, scheduleSave)
    watch(() => player.currentTrack, scheduleSave)
    // 播放中定期存进度（防抖通道会被频繁变化重置，进度走独立节拍）
    setInterval(() => {
      if (player.audio.playing) save()
    }, PROGRESS_SAVE_INTERVAL_MS)
    const win = getCurrentWindow()
    await win.onResized(scheduleSave)

    registerFlush('session', flush)
  }

  return { restore, scheduleSave, flush }
})
