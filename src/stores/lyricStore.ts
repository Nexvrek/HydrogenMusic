import { computed, ref, watch } from 'vue'
import { defineStore } from 'pinia'
import { usePlayerStore } from '@/stores/playerStore'
import { loadAppData, saveAppData } from '@/services/appData'
import { getProvider } from '@/services/cloudProviders'
import { describePluginErrorForLog } from '@/services/pluginHost'
import {
  loadLyricForTrack,
  networkFallbackForTrack,
} from '@/services/lyricService'
import { findActiveLineIndex, projectLyricLines } from '@/utils/lyricDisplay'
import { sameTrack, trackKey } from '@/utils/trackKey'
import { errorFileLog } from '@/utils/debug'
import { useNoticeStore } from '@/stores/noticeStore'
import type { LyricData } from '@/types/lyrics'
import type { Track } from '@/types/track'

interface BlacklistEntry {
  title: string
  artist: string
}

const LEGACY_BLACKLIST_KEY = 'lyric-blacklist'

export const useLyricStore = defineStore('lyric', () => {
  const player = usePlayerStore()

  const lyricData = ref<LyricData | null>(null)
  /** 当前曲歌词这次没读成（读文件或插件出错），与"这首歌没有歌词"分开：空歌词态据此显示可点的 LOAD FAILED */
  const loadFailed = ref(false)
  const showOriginal = ref(true)
  const showTranslation = ref(true)
  const showRomanization = ref(true)
  const lyricsVisible = ref(true)

  const lyricBlacklist = ref<Record<string, BlacklistEntry>>({})
  // 读取失败时保持只读，不能拿空映射覆盖用户原文件。
  const blacklistWritable = ref(false)
  const networkSaveBusy = ref(false)
  const networkSaveError = ref('')
  let blacklistReady: Promise<void> | null = null

  function loadBlacklist(): Promise<void> {
    if (blacklistReady) return blacklistReady
    blacklistReady = (async () => {
      const result = await loadAppData<Record<string, BlacklistEntry>>('lyric_blacklist')
      if (result.status === 'unavailable') {
        // 黑名单是歌词渲染偏好不是安全边界，读不到按空处理继续联网（fail-open）；但被禁过的歌可能重新取词，这件事必须让用户知道且日志可查
        void errorFileLog('lyric', 'blacklist-load-unavailable')
        useNoticeStore().push('网络歌词黑名单读取失败，本次启动按未禁用处理', { type: 'error' })
        return
      }
      blacklistWritable.value = true
      if (result.status === 'loaded' && result.data && typeof result.data === 'object') {
        lyricBlacklist.value = result.data
        return
      }

      // missing/corrupt 已由 Rust 处理好，旧 localStorage 只迁移这一次。
      const legacy = localStorage.getItem(LEGACY_BLACKLIST_KEY)
      if (!legacy) return
      try {
        lyricBlacklist.value = JSON.parse(legacy)
      } catch (error) {
        // 旧数据损坏就放弃迁移，用户的歌词黑名单等于没了，日志里得留一笔
        void errorFileLog('lyric', 'legacy-blacklist-corrupt', { error: String(error) })
      }
      // 保存成功才删迁移源：失败就删等于把唯一旧数据丢了，下次启动还能重试迁移
      if (await saveAppData('lyric_blacklist', lyricBlacklist.value)) {
        localStorage.removeItem(LEGACY_BLACKLIST_KEY)
      } else {
        void errorFileLog('lyric', 'blacklist-migration-save-failed')
      }
    })()
    return blacklistReady
  }

  function saveBlacklist(): Promise<boolean> {
    if (!blacklistWritable.value) return Promise.resolve(false)
    return saveAppData('lyric_blacklist', lyricBlacklist.value)
  }

  // 下载入库曲目沿用原平台身份，普通本地键只给旧数据兼容。
  function getLyricKey(track: Track): string {
    if (track.originSource && track.originTrackId) {
      return trackKey({ source: track.originSource, id: track.originTrackId })
    }
    return track.source === 'local' ? track.filePath : trackKey(track)
  }

  function isNetworkLyricDisabled(track: Track): boolean {
    if (getLyricKey(track) in lyricBlacklist.value) return true
    // 下载入库曲目过去按 filePath 存键，重新开启网络时会一并清理。
    return track.source === 'local' && !!track.originSource && !!track.originTrackId
      && track.filePath in lyricBlacklist.value
  }

  const isCurrentBlacklisted = computed(() => {
    const track = player.currentTrack
    return track ? isNetworkLyricDisabled(track) : false
  })

  const networkLyricAvailable = computed(() => {
    const track = player.currentTrack
    return !!track && (track.source !== 'local' || !!(track.originSource && track.originTrackId))
  })

  const networkLyricDescription = computed(() => {
    const track = player.currentTrack
    if (!track || !networkLyricAvailable.value) return '普通本地曲目没有可关联的网络来源'
    const source = track.source === 'local' ? track.originSource! : track.source
    const providerName = getProvider(source)?.displayName ?? source
    return track.source === 'local'
      ? `本地歌词缺失时从${providerName}补充`
      : `允许从${providerName}获取当前曲目的歌词`
  })

  let lyricGen = 0

  async function loadLyric(track: Track) {
    const gen = ++lyricGen
    lyricData.value = null
    loadFailed.value = false
    try {
      await loadBlacklist()
      if (gen !== lyricGen) return
      const result = await loadLyricForTrack(track, {
        networkFallback: networkFallbackForTrack(track, !isNetworkLyricDisabled(track)),
      })
      if (gen !== lyricGen) return // 期间切歌或改了网络开关，旧歌词不落地。
      lyricData.value = result
      // 读文件出错（被占用、读不出来）与歌词超出解析额度都不抛错，而是交回一份 malformed：那也是没读成，不是没有歌词
      if (result?.availability === 'malformed') markLoadFailed('malformed')
    } catch (error) {
      // 读取/请求异常不能变成未处理 rejection 又静默装成"无歌词"。过期代次的异常不打扰（新一轮加载已接管）
      if (gen !== lyricGen) return
      // 插件调用失败拿到的是结构化对象，String() 只会得到 [object Object]
      markLoadFailed(describePluginErrorForLog(error))
    }
  }

  /** 没读成：空歌词态显示 LOAD FAILED，留错误日志并发带重试的通知 */
  function markLoadFailed(error: string) {
    loadFailed.value = true
    void errorFileLog('lyric', 'load-failed', { error })
    useNoticeStore().push('歌词加载失败', {
      type: 'error',
      // 重试的是点按那一刻的当前曲：通知可能挂到切歌之后才被点，那时重载的就是新的这首，与歌词区那个按钮同一个语义
      action: { label: '重试', handler: reloadCurrentLyric },
    })
  }

  function reloadCurrentLyric() {
    const track = player.currentTrack
    if (track) void loadLyric(track)
  }

  async function toggleCurrentNetworkLyric() {
    const track = player.currentTrack
    if (!track || !networkLyricAvailable.value || networkSaveBusy.value) return
    networkSaveBusy.value = true
    networkSaveError.value = ''
    const previous = { ...lyricBlacklist.value }
    const key = getLyricKey(track)
    if (isNetworkLyricDisabled(track)) {
      delete lyricBlacklist.value[key]
      if (track.source === 'local') delete lyricBlacklist.value[track.filePath]
    } else {
      lyricBlacklist.value[key] = { title: track.title, artist: track.artist }
    }

    try {
      if (!await saveBlacklist()) {
        lyricBlacklist.value = previous
        // 全局通知无条件发：保存中用户切了歌的话，面板文案挂不上（只绑当前歌），静默回滚会让用户回到这首歌时发现操作莫名消失
        void errorFileLog('lyric', 'blacklist-save-failed', { key })
        useNoticeStore().push('网络歌词开关保存失败，设置未生效', { type: 'error' })
        if (sameTrack(player.currentTrack, track)) {
          networkSaveError.value = '网络歌词开关保存失败，请重试'
        }
        return
      }
      if (sameTrack(player.currentTrack, track)) reloadCurrentLyric()
    } finally {
      networkSaveBusy.value = false
    }
  }

  const displayLines = computed(() => projectLyricLines(
    lyricData.value,
    showOriginal.value,
    showTranslation.value,
    showRomanization.value,
  ))

  // 当前曲目已保存的歌词偏移（秒，正数=歌词延后）
  const savedLyricOffset = computed(() => {
    const track = player.currentTrack
    return track ? player.lyricOffsetFor(track) : 0
  })

  // 偏移输入框里改了、还没保存的值：输入当场生效，点保存才落盘。按曲目记，换了歌就不再作用；保存或关掉面板时撤掉
  const offsetPreview = ref<{ key: string; seconds: number } | null>(null)

  // 当前实际起作用的偏移：有这首歌的试听值用试听值，否则用已保存的。
  // 所有"歌词时间 vs 播放进度"的比较都走 lyricClock，点歌词跳转则反过来 seek 到 line.time + lyricOffset
  const lyricOffset = computed(() => {
    const track = player.currentTrack
    if (!track) return 0
    const preview = offsetPreview.value
    return preview !== null && preview.key === trackKey(track) ? preview.seconds : savedLyricOffset.value
  })

  /** 试听一个偏移，不保存。null = 撤掉试听，回到已保存的值。没有当前曲目时只撤不设 */
  function previewLyricOffset(seconds: number | null) {
    const track = player.currentTrack
    offsetPreview.value = seconds === null || !track ? null : { key: trackKey(track), seconds }
  }

  /** 保存当前曲目的偏移并撤掉试听。值由调用方按 parseLyricOffset 的规则校验过；没有当前曲目时面板的偏移行是禁用的，走到这里就是调用方的错 */
  function saveLyricOffset(seconds: number) {
    const track = player.currentTrack
    if (!track) throw new Error('没有当前曲目，歌词偏移无处保存')
    player.setLyricOffset(track, seconds)
    offsetPreview.value = null
  }
  const lyricClock = computed(() => player.audio.progress - lyricOffset.value)

  const activeLineIndex = computed(() => findActiveLineIndex(
    displayLines.value,
    lyricClock.value,
  ))

  // 跟曲目的状态不能绑在播放器大界面生命周期上，主界面收起时桌面歌词也要继续更新。
  watch(() => player.currentTrack, (track) => {
    networkSaveError.value = ''
    if (!track) {
      lyricGen++
      lyricData.value = null
      return
    }
    void loadLyric(track)
  }, { immediate: true })

  return {
    lyricData,
    loadFailed,
    showOriginal,
    showTranslation,
    showRomanization,
    lyricsVisible,
    lyricBlacklist,
    blacklistWritable,
    networkSaveBusy,
    networkSaveError,
    isCurrentBlacklisted,
    networkLyricAvailable,
    networkLyricDescription,
    displayLines,
    savedLyricOffset,
    lyricOffset,
    previewLyricOffset,
    saveLyricOffset,
    lyricClock,
    activeLineIndex,
    loadBlacklist,
    saveBlacklist,
    getLyricKey,
    isNetworkLyricDisabled,
    toggleCurrentNetworkLyric,
    loadLyric,
    reloadCurrentLyric,
  }
})
