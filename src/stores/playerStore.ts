import { defineStore } from 'pinia'
import { ref, shallowRef, computed, watch } from 'vue'
import { convertFileSrc } from '@tauri-apps/api/core'
import { useAudioPlayer, type PlaybackFailure } from '@/composables/useAudioPlayer'
import { useSettingsStore } from '@/stores/settingsStore'
import { useLibraryStore } from '@/stores/libraryStore'
import { useLikeStore } from '@/stores/likeStore'
import { useNoticeStore } from '@/stores/noticeStore'
import { usePlaylistStore } from '@/stores/playlistStore'
import { fisherYatesShuffle } from '@/utils/shuffle'
import { getProvider, selectedQuality } from '@/services/cloudProviders'
import { tierForLog } from '@/services/pluginProvider'
import { trackKey, sameTrack, type TrackKeySource } from '@/utils/trackKey'
import { filterLibraryTracks } from '@/utils/librarySearch'
import { setQueueSourceUpdateHandler } from '@/services/queueSourceUpdates'
import { loadAppData, saveAppData } from '@/services/appData'
import type { Track } from '@/types/track'
import type { AudioSource } from '@/types/audioSource'
import { isReactiveLocalSource, sameQueueSource, type QueueSource } from '@/types/queue'
import {
  AUTO_ADVANCE,
  AUTO_REPLAY,
  FAILURE_ADVANCE,
  isFailureChainStep,
  isNamedTrackPick,
  isNaturalEnd,
  isReplayOfCurrent,
  isUserDriven,
  notifiesFailure,
  type NextOrigin,
  type PlayOrigin,
  type PlaySurface,
  type PrevOrigin,
} from '@/types/playOrigin'
import { STREAM_CANCEL_GROUP, type StreamInfo } from '@/types/cloudProvider'
import { createPlaybackPreloader } from '@/services/playbackPreloader'
import { preloadBand, preloadNextCountOf, preloadPrevCountOf } from '@/utils/playbackPreload'
import { stableStringify } from '@/utils/stableJson'
import { DEBUG, debugFileLog, errorFileLog } from '@/utils/debug'

export type PlayMode = 'sequential' | 'loop' | 'single' | 'shuffle'
type FailureDirection = 'next' | 'prev'
/** 单次播放会话里签名 URL 过期最多自动重取地址恢复这么多次，防止插件反复返回过期地址死循环 */
const EXPIRED_RECOVERY_MAX_PER_SESSION = 5

/**
 * 交出去等待删除的本地文件。只冻结身份，不冻结意图与位置，等待期间用户按暂停、按播放、拖进度条都算数，收尾时现读最新状态兑现
 *
 * 只有删的是当前曲时才持有释放令牌：令牌是那张冻结自己的身份，收尾只撤得到自己这一张（两个文件的删除事务交错时不能误撤别人的）。删的不是当前曲时没有卸载音频、也没挂令牌，凭据不该持有任何撤销权；借用当时 playGen 会撞上当前曲正在删除、顺手清理另一条非当前记录这种时序，后者收尾会把前者的令牌撤掉
 */
export type ReleasedLocalFile =
  | {
      readonly filePath: string
      readonly wasCurrent: false
      readonly releaseToken?: never
    }
  | {
      readonly filePath: string
      readonly wasCurrent: true
      readonly releaseToken: symbol
      /** 释放时刻的播放代次：用户等待期间已经去播别的（同一个文件在队列里可能还有另一份副本，光比 filePath 挡不住）时迟到的恢复不落地 */
      readonly playGenAtRelease: number
    }

/** 不持有释放令牌的凭据（删的不是当前曲，或压根没发起过释放事务） */
export function noReleaseCredential(filePath: string): ReleasedLocalFile {
  return { filePath, wasCurrent: false }
}

/** 删除收尾的路径以 Rust 回执为准：持有令牌的凭据保留身份只换路径，其余情况仍是不持令牌的凭据 */
export function withReleasedFilePath(released: ReleasedLocalFile, filePath: string): ReleasedLocalFile {
  if (!released.wasCurrent) return noReleaseCredential(filePath)
  return { ...released, filePath }
}

export const usePlayerStore = defineStore('player', () => {
  const audio = useAudioPlayer()
  const settings = useSettingsStore()
  audio.onEnd(handleAudioEnd)
  // 音频层不读设置，淡入淡出开关由这里同步进去（依赖注入，音频层单测不必拉起设置 store）
  watch(() => settings.playbackFade, enabled => audio.setFadeEnabled(enabled), { immediate: true })

  const queue = ref<Track[]>([])
  const shuffledQueue = ref<Track[]>([])
  const currentIndex = ref(-1)
  // 来源只描述用户当时播放的真实列表，不保存 resolver 或回调。云端列表只在对应请求完整成功后由页面提交更新；本地列表按捕获的搜索/过滤条件从 store 重算，之后切 Tab 或改搜索不会偷偷改掉已播放队列
  const queueSource = ref<QueueSource | null>(null)
  // 当前曲已不在更新后的来源中时，把它临时放在新来源前面继续播放。自动前进在这里停住，用户按下一首/点新来源条目/移除临时曲，或 single 模式自然结束时才进入新来源
  const currentDetachedFromSource = ref(false)
  const playMode = ref<PlayMode>('sequential')
  // 用户当前希望歌曲播放还是暂停。它与引擎是否已经出声正交：URL 解析、灰歌核对、缓冲期间 audio.playing 都是 false，但用户的播放意图仍为 true。
  const desiredPlaying = ref(false)
  // 顺序模式自然播完队尾后保持当前末曲暂停；下一次播放从队首开启新一轮。
  let sequentialEndPaused = false
  const widgetState = ref(true)
  // 自定义曲绘（用户选择的，持久化到 data/customizations.json）：key=trackKey, value=原始文件路径。不存 convertFileSrc URL（asset URL 跨会话可能失效），显示时再转
  const customCovers = ref<Record<string, string>>({})
  // 按曲目的歌词时间偏移（秒，正数=歌词延后出现），与自定义曲绘同存 customizations.json。
  // 只存非零值，归零即删键
  const lyricOffsets = ref<Record<string, number>>({})
  // 自动提取的内嵌封面（getCoverArt 的 data URL）：派生数据，仅内存，不持久化
  const autoCovers = ref<Record<string, string>>({})
  // session 恢复后的待续播位置（秒）：恢复时不加载音频，首次按播放时从这里续播
  const pendingSeek = ref<number | null>(null)
  // 进度条拖动预览只供歌词/MV 等画面跟随，不在 mousemove 中频繁 seek 音频。
  const seekPreviewTime = ref<number | null>(null)
  // 相同时间也可能被重复提交，用递增代次通知视频立即同步，不依赖 progress 值变化。
  const seekVersion = ref(0)

  const currentTrack = computed(() => {
    const list = playMode.value === 'shuffle' ? shuffledQueue.value : queue.value
    if (currentIndex.value >= 0 && currentIndex.value < list.length) {
      return list[currentIndex.value]
    }
    return null
  })

  const activeQueue = computed(() => {
    return playMode.value === 'shuffle' ? shuffledQueue.value : queue.value
  })

  // 当前播放的码率信息。cloudLevel 是服务端实际给的档位，跟用户给这个插件选的档位不是一回事：账号权限不够时平台会静默降到低一档，界面要显示实际拿到的那个，插件给不出才退回显示选定档位
  const cloudBitrate = ref<number>(0)
  const cloudFormat = ref<string>('')
  const cloudLevel = ref<string>('')
  // 当前曲的流信息，single 原地重播的无缝预排要用同一个地址。按曲目认，别的歌的不拿来用
  const currentStream = shallowRef<{ key: string; stream: StreamInfo } | null>(null)
  /** 引擎正在放的当前曲的网络地址（不是这首的、本地歌都是 null）。BPM 分析按它去读引擎的下载缓存，不另下一份 */
  const currentStreamUrl = computed(() => {
    const own = currentStream.value
    const track = currentTrack.value
    return own !== null && track !== null && own.key === trackKey(track) ? own.stream.url : null
  })

  // ── 播放代次 + 失败熔断 ──
  // playGen：每次 playTrack 递增（本地分支也递增，同步落地天然作废在途云端请求）。
  // 快速切歌时旧的 getStreamUrl 响应比对代次后静默丢弃：不 play、不写码率、失败也绝不基于新 index 跳歌（旧请求失败会把新歌跳掉）
  let playGen = 0
  // 连续失败计数：自动前进链中累计、成功播放清零。达到队列长度=整个队列都放不出来，停止前进（否则 loop/shuffle 模式 playNext→playTrack→playNext 无限递归）
  let failStreak = 0
  // 当前播放会话的过期恢复回合标记：同一失败回合只自动恢复一次，真正出声（onStarted）、新 playTrack 或用户手动从头重播时清除
  let expiredRecoveryAttempted = false
  // 用户按上一首时记住出发曲目和位置。顺序模式一路撞到队首仍没有可播项，就回到原曲目原进度保持暂停
  let prevFallback: { track: Track; progress: number } | null = null
  // 当前音频实例尚未 started 时的失败方向。播放键接管上一首候选后切回 next，不重建正在加载的音频
  let activeFailureDirection: FailureDirection = 'next'
  // single 模式从已更新来源首项接管时，先沿新来源向后找到第一首真正能播的歌；成功开播后恢复正常单曲循环。
  // 做成 ref 是因为无缝预排按它算"自然播完去哪一首"，它在起播成功那一刻翻回 false，预排要跟着重算
  const seekingUpdatedSourceTrack = ref(false)
  // 用户对预载实例按过播放：实例这时失效（云端流地址过期/本地文件没了）不能让点击落空，自动回落完整加载链重解析。后台静默失效不设位=拆实例不惊动人
  let primedRetryArmed = false
  // 来源刷新命中当前曲时，本轮播放期间保留旧展示快照；离开当前曲或自然结束后再换成服务器最新元数据
  let deferredCurrentSnapshot: Track | null = null
  // 熔断触发标记（UI 播放键红震消费；成功播放自动清除）
  const playError = ref(false)
  // 准备任务 token（灰歌核对、URL 解析或释放文件）：带代次+曲目身份的所有权标记。
  // 旧请求完成时只有持有同一 token 才能清理，主动作废路径同步撤销自己的 token，不会像裸 boolean 那样 gen 切换后旧任务返回时无人清理导致永久 true。
  // 当前清理只比对 gen（每个播放代次最多一个准备任务）。如果将来同一代次内有并发准备（备用源解析/流地址刷新），需要同时比对 trackKey+kind 防旧阶段清掉新阶段 token
  type PreparingTask =
    | { gen: number; trackKey: string; kind: 'verify' | 'stream' }
    | { gen: number; trackKey: string; kind: 'release'; releaseToken: symbol }
  const preparingTask = ref<PreparingTask | null>(null)
  const resolvingStream = computed(() => preparingTask.value !== null)
  // "正在为出声做准备"：release 是等 Rust 把文件删掉，跟播放准备不是一回事，拿它当准备信号会让纯暂停展示的本地曲在删除等待期去读文件做 BPM 分析
  const preparingPlayback = computed(() => {
    const task = preparingTask.value
    return task !== null && task.kind !== 'release'
  })
  const networkBuffering = computed(() => {
    const track = currentTrack.value
    return track !== null
      && track.source !== 'local'
      && (preparingPlayback.value || audio.loading.value || audio.buffering.value)
  })
  const networkBufferedRanges = computed(() => {
    const track = currentTrack.value
    return track !== null && track.source !== 'local' ? audio.bufferedRanges.value : []
  })
  /** 当前来源是否可定位（未知/加载中按可用来，只有引擎明确报 false 才禁用） */
  const seekable = computed(() => audio.seekable.value !== false)
  let seekRejectedNoticeKey: string | null = null

  /** 当前来源不可定位：拒绝这次用户 seek，并按曲目给一次可见提示 + 配对错误日志 */
  function rejectUnseekableSeek(): boolean {
    if (audio.seekable.value !== false) return false
    const track = currentTrack.value
    const key = track ? trackKey(track) : ''
    if (seekRejectedNoticeKey !== key) {
      seekRejectedNoticeKey = key
      useNoticeStore().push('当前来源不支持拖动进度')
      void errorFileLog('player', 'seek-rejected', {
        source: track?.source,
        title: track?.title,
        reason: 'unseekable',
      })
    }
    return true
  }

  function markPlaySuccess() {
    failStreak = 0
    prevFallback = null
    seekingUpdatedSourceTrack.value = false
    playError.value = false
  }

  /** 失败链到此为止：停播、按钮亮错误态。cause 区分是失败次数到顶还是预判扫描已无可试 */
  function openFailureCircuit(
    cause: 'failure-limit' | 'scan-exhausted',
    detail: { playback?: number; source?: string } = {},
  ) {
    desiredPlaying.value = false
    playError.value = true
    seekingUpdatedSourceTrack.value = false
    void debugFileLog('player', 'failure-circuit-open', {
      cause,
      failStreak,
      queueLength: activeQueue.value.length,
      ...detail,
    })
  }

  /** 当前代次的播放失败：single 不重试，其他模式熔断前按当前方向继续。只有用户直接点播某首歌时显示该首失败原因，导航和自动跳过保持安静 */
  const CLOUD_FAILURE_NOTICE: Record<string, string> = {
    'unknown-provider': '插件不可用，无法播放',
    'no-stream-url': '当前歌曲无法播放',
    'stream-error': '歌曲地址解析失败',
  }

  /**
   * afterStart 是"这次失败发生时歌已经真的响过了"。它与 origin 是两个维度：origin 是这次播放请求的属性、入参一次定死，afterStart 是失败发生那一刻才知道的。歌响过之后再断流，与当初谁点的已经没关系了，那就是一条全新的失败链，向后走、不通知、也不算重播失败。
   * 把它折进 origin 会让来源在同一个值上说谎，所以是独立参数
   */
  function handlePlayFailure(
    track: Track,
    gen: number,
    reason: string,
    noticeOverride: string | undefined,
    direction: FailureDirection,
    origin: PlayOrigin,
    afterStart = false,
  ) {
    // 插件给了具体原因就用它的，没有才退回按失败类型给的通用文案
    const noticeText = noticeOverride ?? CLOUD_FAILURE_NOTICE[reason]
    if (currentDetachedFromSource.value) {
      useNoticeStore().push(noticeText ?? '当前歌曲播放失败', { type: 'error' })
      void errorFileLog('player', 'detached-play-failed', {
        source: track.source,
        title: track.title,
        reason,
      })
      failStreak++
      if (queue.value.length <= 1) {
        desiredPlaying.value = false
        playError.value = true
        return
      }
      failStreak = 0
      // 让到宏任务，理由同下方主失败链
      setTimeout(() => {
        if (gen !== playGen) return
        void enterUpdatedSource(FAILURE_ADVANCE)
      }, 0)
      return
    }
    const notified = !afterStart && notifiesFailure(origin) && noticeText !== undefined
    if (notified) useNoticeStore().push(noticeText)
    failStreak++
    void debugFileLog('player', 'play-failed', {
      playback: gen,
      source: track.source,
      reason,
      origin: origin.kind,
      notified,
      failStreak,
      queueLength: activeQueue.value.length,
      mode: playMode.value,
      direction,
    })
    // single 只熔断两类失败：重播当前曲失败（继续重播是死循环）、用户点名播放失败（single 不擅自换歌）。
    // 切歌推进链落到坏曲照常按方向跳过，由总熔断兜底。
    // 歌已经响过再断流的不算这两类，那是一条新的失败链
    const namedOrReplay = isReplayOfCurrent(origin) || isNamedTrackPick(origin)
    if ((playMode.value === 'single' && !afterStart && namedOrReplay && !seekingUpdatedSourceTrack.value) || failStreak >= activeQueue.value.length) {
      openFailureCircuit('failure-limit', { playback: gen, source: track.source })
      return
    }
    // 递进必须让出当前调用栈，而且要让出到宏任务：云端歌在 playTrack 里同步失败，直接切歌会形成同步递归把栈打爆；只让到微任务的话栈是保住了，但整条链在一次微任务清空里跑完，界面一帧都画不出来（实测 362 首冻 8.5 秒）。
    // 上一首失败链保持向上找，不能又掉头向下
    setTimeout(() => {
      if (gen !== playGen) return
      void (direction === 'prev' ? playPrev(FAILURE_ADVANCE) : playNext(FAILURE_ADVANCE))
    }, 0)
  }

  // 打开在线 MV 等于程序代用户按了一次暂停，这里记的就是"这次暂停是我们代按的"。
  // 关闭 MV 时代他按回播放；用户自己一表态、或上下文换了人，代按就失去恢复权。
  // 没有第三个暂停位：MV 期间的不出声就是 desiredPlaying 为 false 本身，自动落地（就绪、失败前进）读同一个位，不需要另一套跨跳传承机制
  let mvIntentRestore = false

  /** 用户自己表了态，或当前曲换了人：程序代按的那次暂停不再有恢复权 */
  function dropMvIntentRestore() {
    mvIntentRestore = false
  }

  /**
   * 用户按下的重播/导航动作：提交播放意图并作废 MV 代按。
   *
   * 调用点要放在确定会发生播放动作的分支里，不能提到函数入口，上下首都有"找不到可播目标就直接 return"的早退，在入口提交会留下"界面显示播放、实际没声音"
   */
  function commitUserPlayIntent() {
    dropMvIntentRestore()
    desiredPlaying.value = true
  }

  /**
   * 准备任务在途时的"从头重播"：只落逻辑位置与展示，不起加载链。
   * 那条在途的链（灰歌核对 / URL 解析 / 等 Rust 删文件）落地时会读最新意图与 pendingSeek
   */
  function markReplayFromStart() {
    pendingSeek.value = 0
    audio.primeDisplay(0, currentTrack.value?.duration ?? audio.duration.value)
  }

  /**
   * 把当前播放意图兑现到引擎。意图位是业务真源，但要不要真出声还取决于引擎处在哪个阶段：
   * 引擎里有这首就直接恢复；有在途准备任务（URL 解析 / 灰歌核对 / 文件释放）就交给它的落地点按意图兑现；什么都没有（比如删除收尾后只建了展示、或会话恢复后还没加载过）就现从逻辑位置加载。少了最后一条，"意图为播放却没有任何东西在响"会静默留住：界面显示播放，一点声都没有，用户还得按两下才能救回来
   */
  function fulfillPlaybackIntent() {
    if (!desiredPlaying.value) return
    const track = currentTrack.value
    if (!track) return
    if (audio.hasTrack.value) {
      // 在场的可能是预载实例：授权它失效时自动回落完整加载链
      primedRetryArmed = true
      audio.resume()
      return
    }
    if (resolvingStream.value) return
    void playTrack(track, pendingSeek.value ?? undefined, { kind: 'auto-resume', reason: 'fulfill' })
  }

  /**
   * 打开在线 MV（onlineMvStore.play 在 closed→open 时调一次）：程序代用户按暂停。
   *
   * 记下代按之前的意图，再把意图落成暂停，之后所有"会不会出声"的判断（就绪落地、失败前进、跨跳传承）读的都是同一个 desiredPlaying，不再需要按音频状态分支挑着记位（按音频状态挑分支会漏掉异步窗口）。
   * audio.pause 是"对任何状态按下去"的原语：出声中直接停，加载中记音频层就绪暂停，无音频是空操作
   */
  function pauseForOnlineMv() {
    mvIntentRestore = desiredPlaying.value
    desiredPlaying.value = false
    audio.pause()
  }

  /**
   * 关闭在线 MV（onlineMvStore.close 无条件调用）：代用户按回播放。
   *
   * 只在"这次暂停确实是我们代按的、且期间用户没自己表过态"时恢复。恢复必须走 fulfillPlaybackIntent 而不是直接 audio.resume()，MV 开着的期间当前曲可能已经被删除收尾换成了只有展示、引擎里没有它的下一首，那时 resume 是空转，界面显示播放却没有声音
   */
  function onOnlineMvClosed() {
    if (!mvIntentRestore) return
    mvIntentRestore = false
    desiredPlaying.value = true
    fulfillPlaybackIntent()
  }

  async function playTrack(
    track: Track,
    startAt: number | undefined,
    origin: PlayOrigin,
    failureDirection: FailureDirection = 'next',
  ) {
    const userIntent = isUserDriven(origin)
    const gen = ++playGen
    expiredRecoveryAttempted = false
    // 从发起到出声的耗时记进 play-started，切歌间隔（取流、加载、后台预载接没接上）都看这一个数
    const requestedAt = performance.now()
    activeFailureDirection = failureDirection
    const playback = gen
    preparingTask.value = null
    primedRetryArmed = false // 新的完整加载链启动，预载实例的回落权作废
    // 有 startAt 时保留值（失败后重试继续用），undefined 时清空（切新曲不带旧位置）。
    // 不能无条件 null：togglePlay 传入 42 后如果 URL 失败，42 要留着给下次重试
    pendingSeek.value = startAt ?? null
    seekRejectedNoticeKey = null
    if (userIntent) {
      desiredPlaying.value = true
      sequentialEndPaused = false
      dropMvIntentRestore()
    }
    seekPreviewTime.value = null
    cloudBitrate.value = 0
    cloudFormat.value = ''
    cloudLevel.value = ''
    currentStream.value = null
    // 切歌是唯一走淡出退场的 stop：正在响的旧歌自己淡完再卸载，新歌等它淡完才起播。
    // 旧歌已经不响（自然播完、失败链、本来就暂停着）时与立刻断没有区别
    audio.stop('fade-out')
    // 带位置的加载（会话恢复续播/失败重试）期间进度条不归零：stop 把 progress 清零了，把显示钉回目标位置，onplay 的 seek 落地后无缝衔接，不出现"归零、加载、再跳回原进度"的三段跳
    if (pendingSeek.value !== null) audio.primeDisplay(pendingSeek.value, track.duration)
    void debugFileLog('player', 'play-requested', {
      playback,
      source: track.source,
      origin: origin.kind,
      index: currentIndex.value,
      queueLength: activeQueue.value.length,
      mode: playMode.value,
      startAt,
    })
    if (DEBUG) console.log(`[player] playTrack: "${track.title}" index=${currentIndex.value} total=${activeQueue.value.length} mode=${playMode.value}`)
    // 不可用（标灰）曲目轮到时现场核对：文件修好了就直接播（顺便恢复彩色），确认还是坏的走失败前进+熔断。
    // 标记优先查库实时状态：队列存的是入队时快照，标灰发生在入队之后（启动恢复队列+后台对账）时快照上没有标记。
    // 能走到这里的灰歌是用户点的、传输键路过的、或自然播完顺序轮到的；失败前进在扫描时就跳过灰歌，不会逐首读盘。同值核对不写库，路过不会作废在途对账
    if (track.source === 'local') {
      const library = useLibraryStore()
      const live = library.tracks.find(t => sameTrack(t, track))
      const unavailable = live ? live.unavailable : track.unavailable
      if (unavailable) {
        // 核对等待也算加载中：期间打开在线 MV 时默认暂停协议要有钩子可挂
        preparingTask.value = { gen, trackKey: trackKey(track), kind: 'verify' }
        let verdict: Awaited<ReturnType<typeof library.verifyTrack>>
        try {
          verdict = await library.verifyTrack(live ?? track)
        } catch {
          if (gen === playGen && preparingTask.value?.gen === gen) preparingTask.value = null
          if (gen !== playGen) return
          handlePlayFailure(track, gen, 'verify-error', undefined, failureDirection, origin)
          return
        }
        if (gen !== playGen) return
        // 本代次仍持有 token 才清理；期间用户切歌（新 playTrack 开头复位）token 已归新代次所有
        if (preparingTask.value?.gen === gen) preparingTask.value = null
        let playable = verdict === 'ok'
        if (verdict === 'stale') {
          // 核对作废=期间有更新的裁决落地（重扫提交/重新导入），按最新库状态定：恢复了就照播，还灰就失败前进；库里没了（被移除）按快照标记处理
          const nowLive = library.tracks.find(t => sameTrack(t, track))
          playable = !(nowLive ? nowLive.unavailable : track.unavailable)
        }
        if (!playable) {
          handlePlayFailure(track, gen, `unavailable-${unavailable}`, undefined, failureDirection, origin)
          return
        }
        // 核对通过：库里已是刷新过的记录，队列快照跟着换，不然歌名/时长/音质显示旧的一直到重建队列或重扫
        const fresh = library.tracks.find(t => sameTrack(t, track))
        if (fresh) {
          refreshQueueSnapshot(fresh)
          track = fresh
        }
      }
    }
    let started = false
    // 单次播放会话（这次 playTrack 起）累计自动恢复次数，防止过期地址无限循环
    let expiredRecoveryCount = 0
    const recoverExpiredStream = (failure: PlaybackFailure): boolean => {
      if (track.source === 'local') return false
      if (expiredRecoveryAttempted || expiredRecoveryCount >= EXPIRED_RECOVERY_MAX_PER_SESSION) return false
      const provider = getProvider(track.source)
      if (!provider) return false
      expiredRecoveryAttempted = true
      expiredRecoveryCount += 1
      const attempt = expiredRecoveryCount
      const failurePosition = Number.isFinite(failure.position) ? failure.position : 0
      void errorFileLog('player', 'url-expired-recover-start', {
        playback,
        source: track.source,
        title: track.title,
        position: failurePosition,
        attempt,
      })
      void (async () => {
        const quality = selectedQuality(provider)
        let result: Awaited<ReturnType<typeof provider.getStreamUrl>>
        try {
          result = await provider.getStreamUrl(track.id, quality, STREAM_CANCEL_GROUP)
        } catch (error) {
          if (gen !== playGen) return
          void errorFileLog('player', 'url-expired-recover-error', {
            playback,
            source: track.source,
            title: track.title,
            error: String(error instanceof Error ? error.message : error),
          })
          handlePlayFailure(track, gen, 'stream-error', undefined, failureDirection, origin)
          return
        }
        if (gen !== playGen) {
          void debugFileLog('player', 'url-expired-recover-stale', { playback })
          return
        }
        if (result === undefined) return
        if (result !== null && 'unavailableReason' in result) {
          handlePlayFailure(track, gen, 'unplayable', result.unavailableReason, failureDirection, origin)
          return
        }
        if (!result?.url) {
          handlePlayFailure(track, gen, 'no-stream-url', undefined, failureDirection, origin)
          return
        }
        cloudBitrate.value = result.br ?? 0
        cloudFormat.value = result.type ?? ''
        cloudLevel.value = result.level ?? ''
        currentStream.value = { key: trackKey(track), stream: result }
        // 恢复期间用户可能拖过进度（pendingSeek 已更新）；否则从失败那一刻位置续播
        const restartAt = pendingSeek.value ?? failurePosition
        pendingSeek.value = restartAt
        audio.primeDisplay(restartAt, track.duration)
        void debugFileLog('player', 'url-expired-recover-play', { playback, position: restartAt, attempt })
        audio.play(
          { kind: 'url', url: result.url },
          {
            startAt: restartAt,
            onLoadError,
            onStarted,
            onSeekRejected,
            // 恢复期间用户按过暂停：用最新意图决定起不起播
            autoStart: desiredPlaying.value,
          },
        )
      })()
      return true
    }
    const onLoadError = (failure: PlaybackFailure) => {
      if (gen !== playGen) return
      if (failure.code === 'url-expired' && recoverExpiredStream(failure)) return
      // 本地文件放不出来（刚删/刚坏，还没标灰的）：后台核对刷新不可用标记，列表行随之变灰，用户下次点它走核对弹框。播放行为本身照旧失败前进
      if (track.source === 'local') void useLibraryStore().verifyTrack(track)
      // 歌响过之后再断流就是一条全新的失败链：向后走、不通知、也不算重播或点名失败。
      // 方向那一半留在这里而不是折进来源，因为方向与来源正交，用户按上一首与失败链向前都要 'prev'
      handlePlayFailure(
        track,
        gen,
        'media-error',
        undefined,
        started ? 'next' : activeFailureDirection,
        origin,
        started,
      )
    }
    const onStarted = () => {
      if (gen !== playGen) return
      started = true
      // 真正出声后，下一次中途过期又是新的一回合，可以再恢复一次（总次数仍受 EXPIRED_RECOVERY_MAX_PER_SESSION 限制）
      expiredRecoveryAttempted = false
      // 兜底：意图是暂停时不出声。正常情况下 audio.play 已经按意图决定过要不要起播，这里挡的是"起播之后意图才翻成暂停"的窗口
      if (!desiredPlaying.value) audio.pause()
      markPlaySuccess()
      pendingSeek.value = null
      void debugFileLog('player', 'play-started', {
        playback,
        latencyMs: Math.round(performance.now() - requestedAt),
      })
    }
    const onSeekRejected = (rejection: { position: number; reason: string }) => {
      if (gen !== playGen) return
      pendingSeek.value = null
      seekPreviewTime.value = null
      void debugFileLog('player', 'play-seek-rejected', {
        playback,
        position: rejection.position,
        reason: rejection.reason,
      })
      rejectUnseekableSeek()
    }
    if (track.source === 'local') {
      // 准备期间（灰歌核对）用户可能 seek 过，读最新 pendingSeek 而非入口时的 startAt
      const effectiveStart = pendingSeek.value ?? startAt
      // 意图是暂停就不起播（比如加载期间打开了在线 MV、或用户在解析中按了暂停）：加载照常进行，只是引擎不出声。不能"先播再 pause"，暂停命令到引擎之前已经响出去一截
      audio.play(
        { kind: 'file', path: track.filePath },
        { startAt: effectiveStart, onLoadError, onStarted, onSeekRejected, autoStart: desiredPlaying.value },
      )
    } else {
      // 插件已经判过这首放不了就别再去要地址了。平台对没权限的歌照样会给一个能下载的链接，播放器分辨不出那是完整音频还是一段试听，所以这个判断只认插件的结论，自己不猜；原因也照它给的原样展示
      if (track.playable === false) {
        const reason = track.unplayableReason ?? '当前歌曲无法播放'
        void errorFileLog('player', 'unplayable', {
          source: track.source,
          tier: tierForLog(getProvider(track.source)),
          title: track.title,
          reason,
        })
        handlePlayFailure(track, gen, 'unplayable', reason, failureDirection, origin)
        return
      }
      // 云端歌曲：由平台 provider 解析播放 URL（getStreamUrl 内部已捕获异常，失败返回 null）
      const p = getProvider(track.source)
      if (!p) {
        // 插件没装、被停用或包坏了。喜欢列表里点一首已卸载插件的歌就是这条
        void errorFileLog('player', 'no-provider', { source: track.source, title: track.title })
        handlePlayFailure(track, gen, 'unknown-provider', undefined, failureDirection, origin)
        return
      }
      preparingTask.value = { gen, trackKey: trackKey(track), kind: 'stream' }
      const quality = selectedQuality(p)
      void debugFileLog('player', 'stream-resolve-start', {
        playback,
        quality,
      })
      let result: Awaited<ReturnType<typeof p.getStreamUrl>>
      // 播放预载已经取好（或正在取）这首的地址就直接用：取好的省掉一次取流，正在取的接上那一次，不再排第二次队。
      // 预载的取流不报错，拿到 null 就照常走下面这条正路，放不了的原因由它来报。
      // 取好的那支到下面 audio.play 之间不能有 await：让出去的空隙里 watcher 会先同步新的预载带，把引擎里这首的预载当成离带放掉
      const claim = preloader.takeStream(track)
      let preloadedStream: StreamInfo | null = null
      if (claim?.kind === 'ready') {
        preloadedStream = claim.stream
      } else if (claim?.kind === 'pending') {
        preloadedStream = await claim.promise
        if (gen !== playGen) {
          void debugFileLog('player', 'stream-resolve-stale', { playback })
          return
        }
      }
      try {
        // 只有这一条路径参与作废：用户连点下一首时，前面几十次解析早已无人认领，让它们照常排队执行的话，最后停下那首要等它们全跑完才轮得到。
        // 后台预载、BPM 取样、下载任务都不带组，它们被顺手作废的后果分别是预载顶掉真正要播的那首、白等一轮、下载直接失败
        result = preloadedStream ?? await p.getStreamUrl(track.id, quality, STREAM_CANCEL_GROUP)
      } catch (e) {
        if (gen === playGen && preparingTask.value?.gen === gen) preparingTask.value = null
        if (gen !== playGen) return
        void errorFileLog('player', 'stream-resolve-error', {
          source: track.source,
          tier: tierForLog(getProvider(track.source)),
          title: track.title,
          error: String(e instanceof Error ? e.message : e),
        })
        handlePlayFailure(track, gen, 'stream-error', undefined, failureDirection, origin)
        return
      }
      if (gen !== playGen) {
        void debugFileLog('player', 'stream-resolve-stale', { playback })
        return
      }
      if (preparingTask.value?.gen === gen) preparingTask.value = null
      if (result === undefined) {
        void debugFileLog('player', 'stream-resolve-canceled', { playback })
        return
      }
      if (result !== null && 'unavailableReason' in result) {
        // 插件取流时才发现放不了（列表上没判出来，比如会员等级没查到），原因与列表标灰走同一条失败路径
        void errorFileLog('player', 'unplayable', {
          source: track.source,
          tier: tierForLog(getProvider(track.source)),
          title: track.title,
          reason: result.unavailableReason,
        })
        handlePlayFailure(track, gen, 'unplayable', result.unavailableReason, failureDirection, origin)
        return
      }
      if (result?.url) {
        cloudBitrate.value = result.br ?? 0
        cloudFormat.value = result.type ?? ''
        cloudLevel.value = result.level ?? ''
        void debugFileLog('player', 'stream-resolve-success', {
          playback,
          preloaded: preloadedStream !== null,
          bitrate: cloudBitrate.value,
          format: cloudFormat.value,
          level: cloudLevel.value,
        })
        // URL 解析期间用户可能 seek 过，读最新 pendingSeek 而非入口时的 startAt
        const effectiveStart = pendingSeek.value ?? startAt
        currentStream.value = { key: trackKey(track), stream: result }
        // 解析期间用户按过暂停、或打开了在线 MV：地址落地照常建立音频，只是不起播（理由同本地分支）
        audio.play(
          { kind: 'url', url: result.url },
          { startAt: effectiveStart, onLoadError, onStarted, onSeekRejected, autoStart: desiredPlaying.value },
        )
      } else {
        // 插件解析成功但没给出可播地址：VIP、无版权、下架都会走到这
        void errorFileLog('player', 'no-stream-url', {
          source: track.source,
          tier: tierForLog(getProvider(track.source)),
          title: track.title,
        })
        handlePlayFailure(track, gen, 'no-stream-url', undefined, failureDirection, origin)
      }
    }
  }

  /** 不用试就知道播不了：插件不在场或插件已判不可播。本地灰歌不算，playTrack 的现场核对可能救活它，预判排除会丢掉核对机会 */
  function definitelyUnplayable(track: Track): boolean {
    if (track.source === 'local') return false
    return track.playable === false || getProvider(track.source) === null
  }

  /**
   * 点播一首注定播不了的歌是无效点播：只报原因，队列、当前曲、播放状态零变更。
   * 插件不在场也算（只拦插件判的不可播，点损坏插件的歌会建好队列再跑一整条失败链）。
   * 返回 true 表示已拒绝
   */
  function rejectUnplayableClick(clicked: Track): boolean {
    if (!definitelyUnplayable(clicked)) return false
    const reason = clicked.playable === false
      ? (clicked.unplayableReason ?? '当前歌曲无法播放')
      : CLOUD_FAILURE_NOTICE['unknown-provider']
    useNoticeStore().push(reason)
    void errorFileLog('player', 'unplayable-click', {
      source: clicked.source,
      tier: tierForLog(getProvider(clicked.source)),
      title: clicked.title,
      reason,
    })
    return true
  }

  /** 当前曲注定播不了、播放键又找不到替代曲目或 single 模式不换歌时，只置 playError 并沿用列表点播的通知与日志，不改暂停意图 */
  function rejectUnplayableTransport(track: Track) {
    rejectUnplayableClick(track)
    playError.value = true
  }

  /**
   * 预判扫描跳过哪些歌。
   * user：用户按传输键。只跳注定播不了的，路过灰歌照旧现场核对
   * failure：失败前进。灰歌也跳，只有用户直接点灰歌才核对（自动链如果逐首核对灰歌，全灰大库就要逐首读盘）
   */
  type ScanPurpose = 'user' | 'failure'

  /**
   * 本地灰歌的判定。灰歌标记以库里实时状态为准，队列只是入队时快照（与 playTrack 的核对口径一致）：标灰发生在入队之后（启动恢复队列、后台对账）时快照上没有标记。
   * 先取一次整表再逐首判，逐首 find 在几千首的队列上是平方级
   */
  function localGrayJudge(): (track: Track) => boolean {
    const live = new Map(useLibraryStore().tracks.map(t => [trackKey(t), t.unavailable] as const))
    return track => {
      if (track.source !== 'local') return false
      const key = trackKey(track)
      return (live.has(key) ? live.get(key) : track.unavailable) !== undefined
    }
  }

  /**
   * 从当前位置按方向找第一个值得一试的候选，整队都没有则返回 -1。
   * wrap 决定到头之后绕不绕圈，由调用方按各自的模式规则传：下一首在 sequential 之外都绕，上一首只有 loop 绕。
   *
   * 播放键、下一首、上一首、失败前进共用它。只有播放键做预判的话，上一首仍会逐首试错：整队来自停用插件时，一次点击会连锁出几十次注定失败的 playTrack，每次写日志、抖 UI，末了还弹一条通知。失败前进逐首硬试时，实测本地喜欢 362 首全来自损坏插件，界面冻结 8.5 秒
   */
  function findPromisingIndex(step: 1 | -1, wrap: boolean, purpose: ScanPurpose): number {
    const list = activeQueue.value
    const start = currentIndex.value
    // 失败前进才跳灰歌；别的用途轮到灰歌要现场核对（见 playTrack）
    const isGray = purpose === 'failure' ? localGrayJudge() : null
    const skip = (track: Track): boolean => definitelyUnplayable(track) || (isGray !== null && isGray(track))
    for (let offset = 1; offset < list.length; offset += 1) {
      const raw = start + step * offset
      if (!wrap && (raw < 0 || raw >= list.length)) return -1
      const index = ((raw % list.length) + list.length) % list.length
      if (!skip(list[index])) return index
    }
    return -1
  }

  /** 失败前进扫描路过（没去试）的首数，计进熔断：扫满一圈就该停，不能让少数几首异步失败的歌轮流被试到凑满队列长度 */
  function skippedBetween(from: number, to: number, step: 1 | -1): number {
    const length = activeQueue.value.length
    return (((to - from) * step) % length + length) % length - 1
  }

  /**
   * 播放/暂停统一入口（UI 播放键一律调这个，不自己去碰音频层）。
   * session 恢复后音频引擎未加载，此时按播放 = 加载当前曲目并从上次进度续播
   */
  // 收界面标识而不是整个来源：播放键的来源恒是"用户按传输键"，只有从哪个面按的是变量。
  // 让调用方传整个对象等于给它一个传错 kind 的机会
  async function togglePlay(surface: PlaySurface) {
    // 播放和暂停都是用户播放意图，作废必须在 hasTrack 早退分支之前：用户暂停正在放的歌之后，在途灰歌核对成功不能把播放又拉起来反转暂停
    useLibraryStore().invalidatePlayIntent()
    prevFallback = null
    activeFailureDirection = 'next'
    const track = currentTrack.value
    if (!track) return
    // 用户表了态，程序代按的那次 MV 暂停就不再有恢复权，无论这次按的是播还是停
    dropMvIntentRestore()
    // 先按业务意图裁决，不拿“引擎里有没有这首”猜按钮含义。解析/核对中尚无引擎时，desiredPlaying 仍为 true，再按一次就是暂停在途播放，不能重启一条加载链。
    if (desiredPlaying.value) {
      desiredPlaying.value = false
      // 用户按键走 pauseByUser：引擎已停而结束/错误回调还在途时，这次表态要压过自动前进
      audio.pauseByUser()
      return
    }
    // 播放意图不在这里提交：下面有"当前曲播不了又没得换"的早退，入口提交会留下界面显示播放、实际没声音。起加载链的分支由 playTrack（用户来源）同步提交，已有引擎或准备任务在途的分支各自调 commitUserPlayIntent
    // MV 压着的那首歌还在引擎里（只是暂停着），所以下面 hasTrack 分支的 resume 就是"一次播放动作恢复叠加播放"，不需要为 MV 单开一条分支
    if (sequentialEndPaused && playMode.value === 'sequential') {
      sequentialEndPaused = false
      applyDeferredCurrentSnapshot()
      currentIndex.value = 0
      await playTrack(activeQueue.value[0], undefined, { kind: 'user-transport', surface }, 'next')
      return
    }
    sequentialEndPaused = false
    if (audio.hasTrack.value) {
      commitUserPlayIntent()
      // 在场的可能是预载实例：授权它失效时自动回落完整加载链，点击不落空
      primedRetryArmed = true
      audio.resume()
      return
    }
    // 准备任务在途（灰歌核对 / URL 解析 / 等 Rust 删文件）：只把意图翻回播放，剩下的交给那条链的落地点兑现，别再起第二条加载链。释放等待期尤其不能起，去打开一个 Rust 正在 rename 的文件只会 404，还会顺手把这首歌标成灰的
    if (resolvingStream.value) {
      commitUserPlayIntent()
      return
    }
    failStreak = 0 // 用户主动重试：熔断计数清零，给整个队列重新一轮机会
    // 当前曲确定播不了（会话恢复后插件被卸载/停用这类）时不发起注定失败的试错链，按播放顺序找下一首有望可播的直接播它；允许的查找范围内没有候选、或 single 不换歌时，当前曲与队列位置零变更、意图保持暂停，播放键亮错误态并通知原因
    if (definitelyUnplayable(track)) {
      if (playMode.value === 'single') {
        rejectUnplayableTransport(track)
        return
      }
      // 顺序模式到队尾为止，loop/shuffle 绕圈把当前曲之前的也找一遍
      const targetIndex = findPromisingIndex(1, playMode.value !== 'sequential', 'user')
      if (targetIndex < 0) {
        rejectUnplayableTransport(track)
        return
      }
      applyDeferredCurrentSnapshot()
      currentIndex.value = targetIndex
      await playTrack(activeQueue.value[targetIndex], undefined, { kind: 'user-transport', surface }, 'next')
      return
    }
    // pendingSeek 不在这里清空：传入 playTrack 后由 onStarted 确认消费，如果 URL/核对失败位置保留，下次按播放仍从上次 seek 的位置继续
    await playTrack(track, pendingSeek.value ?? undefined, { kind: 'user-transport', surface }, 'next')
  }

  /** 系统 play 的幂等入口（系统媒体控件/小组件/托盘/迷你）：已经是播放意图就什么都不做 */
  async function resumePlayback(surface: PlaySurface) {
    if (!currentTrack.value || desiredPlaying.value) return
    await togglePlay(surface)
  }

  /**
   * 系统 pause 的幂等入口：解析/核对/加载期间也照记，不能用 playing=false 把意图吞掉。
   *
   * 意图已经是暂停时也要执行到底，MV 代按暂停期间意图本来就是 false，这时用户按下的暂停如果被当成"状态没变"跳过，播放器就不知道他明确表过态，关掉 MV 又会自动恢复
   */
  function pausePlayback() {
    useLibraryStore().invalidatePlayIntent()
    if (!currentTrack.value) return
    dropMvIntentRestore()
    desiredPlaying.value = false
    prevFallback = null
    activeFailureDirection = 'next'
    // 系统媒体键/小组件/托盘的暂停同样是用户按键，与 togglePlay 一样带否决权
    audio.pauseByUser()
  }

  /**
   * 用户 seek 时保持原播放意图：暂停中只改位置，播放中才在 seek 后继续播放。
   * 所有可交互进度条和歌词跳转统一走这里，避免调用 audio.seek 的默认恢复行为。
   * 引擎里还没有这首时（session 恢复/解析中/核对中）只更新逻辑位置和展示，真正加载时应用
   */
  function seekPreservingPlayback(time: number) {
    if (!currentTrack.value) return
    if (rejectUnseekableSeek()) return
    seekPreviewTime.value = null
    if (!audio.hasTrack.value) {
      pendingSeek.value = time
      // audio.stop 会清 duration，用曲目自身时长保证进度条比例正确
      audio.primeDisplay(time, currentTrack.value?.duration ?? audio.duration.value)
      seekVersion.value++
      return
    }
    // 引擎的定位是异步的，但不需要另拿 pendingSeek 备份：audio.seek 当场把进度写成目标值，引擎接下定位之前报的旧位置一律丢掉，紧接着同步读进度的地方（上一首的回退点、删文件的释放位置、会话进度）读到的就是目标值。之后这首失败前进到下一首的话，新 playTrack 入口会按 startAt 设新的 pendingSeek
    audio.seek(time, audio.playing.value)
    seekVersion.value++
  }

  /** 拖动预览只广播目标时间，不改动音频位置或播放状态。 */
  function previewSeek(time: number) {
    if (!currentTrack.value) return
    if (rejectUnseekableSeek()) return
    seekPreviewTime.value = time
  }

  /**
   * session 恢复队列：只恢复状态与展示，不加载音频（恢复后默认暂停）。
   * 调用前 playMode 须已恢复（shuffle 需要据此重建随机队列）
   */
  function restoreQueue(
    tracks: Track[],
    index: number,
    progress: number,
    source: QueueSource | null = null,
    detached = false,
  ) {
    if (index < -1 || index >= tracks.length) return
    // 真源本次读取失败（unavailable）时不做任何来源裁决：分不清"集合没了"和"没读出来"，摘掉来源保留静态队列，避免误判的清空经退出 flush 把播放上下文永久写没。
    // 本地库读失败对三种本地来源都算真源缺失：歌单/喜欢里的本地曲目也从库现取
    if (source && isReactiveLocalSource(source)) {
      const collectionFailed = source.kind === 'local-playlist'
        ? usePlaylistStore().loadFailed
        : source.kind === 'local-liked'
          ? useLikeStore().loadFailed
          : false
      if (useLibraryStore().loadFailed || collectionFailed) {
        source = null
        detached = false
      }
    }
    // session 是可丢弃的运行痕迹，可能引用已删除的歌单（删除与 session 落盘之间崩溃的窗口）。
    // 死来源整体不恢复：集合已销毁，队列内容也一并丢弃进歌曲未加载态，让用户重新选一首歌开启新的播放上下文，不摆一份来历不明的旧队列。
    // 上面的守卫保证走到这里时歌单数据可信，空数组不会是"本次没读出来"的假象
    if (source?.kind === 'local-playlist') {
      const playlistId = source.id
      if (!usePlaylistStore().playlists.some(p => p.id === playlistId)) {
        source = null
        detached = false
        tracks = []
        index = -1
      }
    }
    // 过时的 detached 两个方向都要收敛，session 与集合两份文件的防抖窗口不同步：
    // false 过时（来源保存完成、session 没赶上的崩溃窗口）时当前曲已不在真源，直接对账会把当前曲连进度一起丢掉，真源可信时先查一次，不在就按 detached 恢复；
    // true 过时（当前曲又被加回来源）由下面不种指纹留给首次对账清除
    if (source && isReactiveLocalSource(source) && !detached && index >= 0 && tracks[index]) {
      const fresh = localSourceTracks(source)
      if (fresh && !fresh.some(track => sameTrack(track, tracks[index]))) detached = true
    }
    // 恢复的队列就是"最后已应用的来源列表"：直接种指纹，watcher 首次触发即是一次对账。
    // 真源与恢复队列一致时指纹命中跳过（进度现场保住），不一致（session 落盘晚于集合变更的崩溃窗口）时立即收敛到真源，不能等下一次无关抖动，否则已移除的歌会一直留在队列里
    // detached 恢复不种指纹：detached 是否还成立要由真源重新裁决（保存后当前曲可能又被加回来源），指纹命中跳过会让过时的 detached 复活，自然结束时错误地暂停收尾
    lastLocalSourceSignature = source && isReactiveLocalSource(source) && !detached
      ? sourceTracksSignature(source, tracks)
      : null
    queueSource.value = source
    currentDetachedFromSource.value = detached && index >= 0 && source !== null
    // 来源队列本身不允许重复；手工静态队列允许同曲多份，并靠 queueEntryId 精确恢复。
    const normalized = source
      ? uniqueTracks(tracks).map(ensureQueueEntryId)
      : tracks.map(ensureQueueEntryId)
    queue.value = normalized
    if (normalized.length === 0) {
      shuffledQueue.value = []
      currentIndex.value = -1
      desiredPlaying.value = false
      pendingSeek.value = null
      widgetState.value = true
      audio.primeDisplay(0, 0)
      return
    }
    if (index < 0) {
      if (source) selectSourceTrackPaused(normalized)
      else {
        shuffledQueue.value = fisherYatesShuffle(normalized)
        currentIndex.value = -1
      }
      pendingSeek.value = null
      if (!source) audio.primeDisplay(0, 0)
      return
    }
    const selected = tracks[index]
    const normalizedIndex = source
      ? normalized.findIndex(track => sameTrack(track, selected))
      : index
    const cur = normalized[normalizedIndex]
    if (playMode.value === 'shuffle') {
      const rest = normalized.filter((_, i) => i !== normalizedIndex)
      shuffledQueue.value = [cur, ...fisherYatesShuffle(rest)]
      currentIndex.value = 0
    } else {
      shuffledQueue.value = fisherYatesShuffle(normalized)
      currentIndex.value = normalizedIndex
    }
    pendingSeek.value = progress > 0 ? progress : null
    // 进度条显示上次位置（纯展示）
    audio.primeDisplay(progress > 0 ? progress : 0, cur.duration)
    // 当前曲预载（建引擎不出声）：按播放键直接出声，免掉点击后现场加载的顿挫。
    // 灰歌不预载（注定失败的 IO 不做）；云端走异步链（登录恢复+流地址解析）。
    // 预载失效的处理见 primedFallback：后台静默拆实例，用户按过播放则自动回落
    if (cur.source === 'local' && cur.filePath && !cur.unavailable) {
      audio.play(
        { kind: 'file', path: cur.filePath },
        {
          startAt: progress > 0 ? progress : undefined,
          onLoadError: primedFallback(cur),
          onStarted: primedLanded(),
          autoStart: false,
        },
      )
    } else if (cur.source !== 'local' && cur.playable !== false) {
      void primeCloudCurrentTrack(cur)
    }
  }

  /**
   * 会话恢复的预载落地了（引擎已经停在续播位置上）：位置交给引擎，待续播位置作废。
   * 不清的话之后会话进度、删文件的释放位置、上一首的回退点都读到这个旧位置。预载是按播放键经 resume 出声的，走不到 playTrack 的 onStarted
   */
  function primedLanded() {
    const gen = playGen
    return () => {
      if (gen !== playGen) return
      pendingSeek.value = null
    }
  }

  /**
   * 预载失效时的回落，按失败那一刻的情形分三种：
   * 歌已经响过（用户按了播放、放了一段才断流）：与正常播放断流一样是一条全新的失败链，向后走、不通知，不能按老位置重载；
   * 还没响过、用户刚按过播放（primedRetryArmed）：走完整加载链从失败时的位置重来，点击不落空；
   * 还没响过、后台静默失效：不惊动人，把位置留给下次按播放（落地时待续播位置已经清了，得从失败信息里拿回来）
   */
  function primedFallback(track: Track) {
    const gen = playGen
    return ({ sounded, position }: PlaybackFailure) => {
      if (gen !== playGen) return
      const retry = primedRetryArmed
      primedRetryArmed = false
      if (sounded) {
        if (track.source === 'local') void useLibraryStore().verifyTrack(track)
        handlePlayFailure(track, gen, 'media-error', undefined, 'next', { kind: 'auto-resume', reason: 'preload-fallback' }, true)
        return
      }
      const resumeAt = position > 0 ? position : undefined
      if (retry) {
        // 后台回落不是新的用户动作：意图在用户按播放那一刻就已经提交过了，这里只负责把加载链补上。传用户来源会把之后更晚的暂停重新翻成播放、还会清掉在线 MV 的代按标记，自动落地不能冒充点播
        void playTrack(track, resumeAt, { kind: 'auto-resume', reason: 'preload-fallback' }, 'next')
        return
      }
      pendingSeek.value = resumeAt ?? null
      audio.primeDisplay(position, track.duration)
    }
  }

  /**
   * 云端当前曲的后台预载：恢复登录态、解析流地址、建引擎不出声。
   * 顺带把码率/格式提前点亮（音质标签播放前就有 Kbps 段）。
   * 全程锦上添花：任何失败静默放弃，播放键有完整加载链兜着。
   * 每个 await 落地都比对代次与引擎状态，期间用户操作过就整体作废
   */
  async function primeCloudCurrentTrack(track: Track) {
    const gen = playGen
    const provider = getProvider(track.source)
    if (!provider) return
    try {
      if (!provider.loggedIn) await provider.checkLoginStatus()
      if (!provider.loggedIn) return
      if (gen !== playGen || audio.hasTrack.value) return
      const result = await provider.getStreamUrl(track.id, selectedQuality(provider))
      // 预热只是提前把地址拿好，放不了的交给用户点播放时那条正路去报
      if (!result || 'unavailableReason' in result || !result.url) return
      if (gen !== playGen || audio.hasTrack.value) return
      if (!currentTrack.value || !sameTrack(currentTrack.value, track)) return
      cloudBitrate.value = result.br ?? 0
      cloudFormat.value = result.type ?? ''
      currentStream.value = { key: trackKey(track), stream: result }
      // 等登录恢复和取流期间用户可能拖过进度条（seek 不递增 playGen，预载照样有效），读最新逻辑位置而不是入口时的快照
      audio.play(
        { kind: 'url', url: result.url },
        {
          startAt: pendingSeek.value ?? undefined,
          onLoadError: primedFallback(track),
          onStarted: primedLanded(),
          autoStart: false,
        },
      )
      void debugFileLog('player', 'cloud-primed', { source: track.source, title: track.title })
    } catch (error) {
      void debugFileLog('player', 'cloud-prime-skipped', { error: String(error) })
    }
  }

  // ── 播放预载 ──
  // 设置里开着时，当前曲在播期间让引擎把上下若干首提前打开、解好开头，切到它们时引擎按路径或地址直接接管，当场出声。
  // 这里只决定预载哪些（预载带）、什么时候补，准备的顺序与放手在 playbackPreloader，预载本身在引擎里

  /** 预载条目的身份：云端带上当前选的音质档位，换了档位就是另一个地址，旧的不能拿来用 */
  function preloadEntryKey(track: Track): string {
    if (track.source === 'local') return trackKey(track)
    const provider = getProvider(track.source)
    return `${trackKey(track)}|${provider === null ? '' : selectedQuality(provider)}`
  }

  // 预载条目备好或作废时加一。预载器的账不是响应式的，无缝预排要等下一首在引擎里备好才排、作废了要撤，靠它重新算一次
  const preloadChangeTick = ref(0)

  const preloader = createPlaybackPreloader({
    entryKey: preloadEntryKey,
    localPath: track => track.filePath === '' ? null : track.filePath,
    async resolveCloud(track) {
      const provider = getProvider(track.source)
      if (provider === null) return null
      try {
        // 不带作废组：用户切歌那次取流带组，预载要是也带，就会被它顶掉或者顶掉它
        const result = await provider.getStreamUrl(track.id, selectedQuality(provider))
        if (result === null || result === undefined || 'unavailableReason' in result) return null
        return result
      } catch (error) {
        void debugFileLog('preload', 'resolve-failed', { source: track.source, error: String(error) })
        return null
      }
    },
    prepareStandby: (source, bitrate, order) => audio.prepareStandby(source, bitrate, order),
    releaseStandbys: keep => audio.releaseStandbys(keep),
    dropStandby: key => audio.dropStandby(key),
    onPreparedChange: () => { preloadChangeTick.value += 1 },
    now: () => Date.now(),
  })

  /**
   * 预载带：方向规则与传输键一致（下一首方向到队尾绕回、上一首方向只有列表循环才绕），注定放不了的与本地灰歌不占名额。
   * 当前曲临时挂在更新后的来源前面（detached）时不预载：那时下一首是新来源的哪一首要到真切过去才定
   */
  const preloadTargets = computed<Track[]>(() => {
    if (!settings.playbackPreload || currentDetachedFromSource.value) return []
    const isGray = localGrayJudge()
    return preloadBand(
      activeQueue.value,
      currentIndex.value,
      {
        next: preloadNextCountOf(settings.playbackPreloadNext),
        prev: preloadPrevCountOf(settings.playbackPreloadPrev),
      },
      { next: true, prev: playMode.value === 'loop' },
      track => definitelyUnplayable(track) || isGray(track),
      trackKey,
    )
  })

  // 只在"用户要播、当前曲的音频已经就绪"时往里补：当前曲还在取流或加载就去抢带宽，等于拿它的起播速度换邻居的。
  // 暂停着、还没就绪时只放不补，已经备好的留着
  const preloadFillable = computed(() => desiredPlaying.value && audio.hasTrack.value && !audio.loading.value)

  watch(
    () => [preloadTargets.value.map(preloadEntryKey).join('\n'), preloadFillable.value] as const,
    () => preloader.sync(preloadTargets.value, preloadFillable.value),
  )

  // ── 无缝预排 ──
  // 开着播放预载时，把"自然播完会去的那一首"提前排进引擎，当前这首最后一个样本后面紧跟它的第一个样本。
  // 关着预载就不排：放完发结束事件、走正常的加载，中间有加载的空，这是预期。
  // 越过拼接点时引擎报 advanced，这边做 playTrack 的状态部分（commitGaplessAdvance），不再调 audio.play

  /**
   * 自然播完会去哪一首、以什么来源算，与 playNext(AUTO_ADVANCE) 的落点逐条一致（有测试按模式、位置、队列长度的矩阵对照）：
   * 临时挂在新来源前面（detached）时不排，那时的去向要到真切过去才定；single 原地重播；其余往下一首走，sequential 到队尾就停
   */
  function naturalAdvanceTarget(): { index: number; origin: typeof AUTO_ADVANCE | typeof AUTO_REPLAY } | null {
    const length = activeQueue.value.length
    if (currentDetachedFromSource.value || currentIndex.value < 0 || length === 0) return null
    if (playMode.value === 'single' && !seekingUpdatedSourceTrack.value) return { index: currentIndex.value, origin: AUTO_REPLAY }
    const next = currentIndex.value + 1
    if (next < length) return { index: next, origin: AUTO_ADVANCE }
    if (seekingUpdatedSourceTrack.value || playMode.value === 'sequential') return null
    return { index: 0, origin: AUTO_ADVANCE }
  }

  /**
   * 一次预排：排的是队列里哪一条、交给引擎的来源、云端的流信息（越过之后要显示码率）。
   * replay 是目标就是当前这首（single 原地重播，或者循环、随机模式下队列只有这一首）：它不在预载带里，来源直接用当前这首的
   */
  interface GaplessPlan {
    index: number
    entryId: string
    track: Track
    source: AudioSource
    stream: StreamInfo | null
    origin: typeof AUTO_ADVANCE | typeof AUTO_REPLAY
    replay: boolean
  }

  // 越过拼接点不经过加载，预排的目标可能与越过之前一样（single 原地重播），靠它让预排重算一次
  const gaplessSerial = ref(0)

  const gaplessPlan = computed<GaplessPlan | null>(() => {
    void preloadChangeTick.value
    void gaplessSerial.value
    if (!settings.playbackPreload || !audio.hasTrack.value || audio.loading.value) return null
    const target = naturalAdvanceTarget()
    if (target === null) return null
    const track = activeQueue.value[target.index]
    // 本地灰歌不用另判：下一首要等预载备好才排，而预载带按库里实时状态排除了灰歌；原地重播的那首正在响
    if (!track?.queueEntryId || definitelyUnplayable(track)) return null
    const replay = target.index === currentIndex.value
    const base = { index: target.index, entryId: track.queueEntryId, track, origin: target.origin, replay }
    if (replay) {
      // 原地重播不经预载器（当前曲不在预载带里），本地直接开文件，云端用当前这次的地址
      if (track.source === 'local') return track.filePath ? { ...base, source: { kind: 'file', path: track.filePath }, stream: null } : null
      const own = currentStream.value
      return own?.key === trackKey(track) ? { ...base, source: { kind: 'url', url: own.stream.url }, stream: own.stream } : null
    }
    // 下一首要等预载器在引擎里把它备好才排：云端的地址本来就只有预载器有；备好说明这个来源打得开、格式认得出，打不开的就不排，放完走正常加载去报原因
    const prepared = preloader.peekPrepared(track)
    return prepared && { ...base, source: prepared.source, stream: prepared.stream }
  })

  watch(
    () => {
      const plan = gaplessPlan.value
      if (plan === null) return ''
      const sourceKey = plan.source.kind === 'file' ? plan.source.path : plan.source.url
      return `${plan.entryId}|${plan.index}|${plan.replay}|${sourceKey}|${gaplessSerial.value}`
    },
    key => {
      const plan = gaplessPlan.value
      if (key === '' || plan === null) {
        audio.armNext(null)
        return
      }
      armGapless(plan)
    },
  )

  function armGapless(plan: GaplessPlan) {
    // 越过之后这首就是当前曲：它出错时的失败处理要认那时的播放代次，提交时才知道
    const binding = { gen: -1 }
    audio.armNext({
      source: plan.source,
      onAdvanced: () => {
        binding.gen = commitGaplessAdvance(plan)
      },
      onLoadError: ({ sounded }) => {
        if (binding.gen < 0 || binding.gen !== playGen) return
        if (plan.track.source === 'local') void useLibraryStore().verifyTrack(plan.track)
        // 越过拼接点时这首已经在响，之后再断流是一条全新的失败链：向后走、不通知
        handlePlayFailure(plan.track, binding.gen, 'media-error', undefined, 'next', plan.origin, sounded)
      },
    })
    void debugFileLog('player', 'gapless-armed', { source: plan.track.source, origin: plan.origin.kind })
  }

  /**
   * 引擎越过了拼接点，预排的那首已经在响：做 playTrack 的状态部分（代次、当前下标、码率、日志、复位熔断），不再调 audio.play。
   * 返回这次的播放代次；队列在拼接那一瞬恰好把这首删了的话按自然播完处理并返回 -1
   */
  function commitGaplessAdvance(plan: GaplessPlan): number {
    applyDeferredCurrentSnapshot()
    const list = activeQueue.value
    const index = list[plan.index]?.queueEntryId === plan.entryId
      ? plan.index
      : list.findIndex(track => track.queueEntryId === plan.entryId)
    if (index < 0) {
      // 重新预排还在路上时引擎就越过了，而那一刻队列已经没有这首：引擎在放的歌不在队列里，停掉它，按刚才那首自然播完往下走
      void errorFileLog('player', 'gapless-target-gone', { source: plan.track.source, origin: plan.origin.kind })
      audio.stop()
      handleAudioEnd()
      return -1
    }
    currentIndex.value = index
    const gen = ++playGen
    activeFailureDirection = 'next'
    preparingTask.value = null
    primedRetryArmed = false
    pendingSeek.value = null
    seekPreviewTime.value = null
    cloudBitrate.value = plan.stream?.br ?? 0
    cloudFormat.value = plan.stream?.type ?? ''
    cloudLevel.value = plan.stream?.level ?? ''
    currentStream.value = plan.stream === null ? null : { key: trackKey(plan.track), stream: plan.stream }
    // 预载器那份已经被引擎接管走了，从账上划掉
    if (!plan.replay) preloader.takeStream(plan.track)
    gaplessSerial.value += 1
    void debugFileLog('player', 'play-requested', {
      playback: gen,
      source: plan.track.source,
      origin: plan.origin.kind,
      index,
      queueLength: list.length,
      mode: playMode.value,
      gapless: true,
    })
    void debugFileLog('player', 'play-started', { playback: gen, latencyMs: 0 })
    markPlaySuccess()
    return gen
  }

  async function setQueue(
    tracks: Track[],
    startIndex = 0,
    source: QueueSource | null = null,
    // 不传就从队列来源推导，这是有语义的默认而不是占位：云端来源就是云端列表，其余是本地列表。
    // 推不出来的只有"播放全部"（它点的是整个列表不是某一首），那个调用点显式传
    surface?: PlaySurface,
  ) {
    // 点播一首明知不可播的歌（VIP 专属/无版权这类插件已判定的）是一次无效点播，不是切换播放上下文的意图：用户可能只是在翻别的歌单，队列、顺序、当前曲全部原样保留，只把插件给的原因告诉用户，跳转与递归找下一首都不该发生
    const clicked = tracks[startIndex]
    if (clicked && rejectUnplayableClick(clicked)) return
    useLibraryStore().invalidatePlayIntent() // 用户新播放动作作废在途灰歌核对，迟到结果不得抢回播放
    const selected = tracks[startIndex]
    const normalized = uniqueTracks(tracks).map(ensureQueueEntryId)
    const normalizedStart = selected
      ? normalized.findIndex(track => sameTrack(track, selected))
      : -1
    prevFallback = null
    seekingUpdatedSourceTrack.value = false
    deferredCurrentSnapshot = null
    failStreak = 0 // 换队列：熔断计数重新开始
    queueSource.value = source
    // 指纹语义是"最后已应用到队列的来源列表"：这里显式应用了传入列表，直接种下，让紧随其后的 watcher 首次响应命中跳过（否则随机模式会被多洗一次）。
    // 传入列表与实时来源不一致时指纹自然不命中，下一次响应照常对账
    lastLocalSourceSignature = source && isReactiveLocalSource(source)
      ? sourceTracksSignature(source, tracks)
      : null
    currentDetachedFromSource.value = false
    queue.value = normalized
    const startTrack = normalized[normalizedStart]
    desiredPlaying.value = startTrack !== undefined

    if (playMode.value === 'shuffle') {
      // 随机模式：把选中的歌放到 shuffledQueue 首位，其余随机排列
      const rest = normalized.filter((_, i) => i !== normalizedStart)
      shuffledQueue.value = [startTrack, ...fisherYatesShuffle(rest)]
      currentIndex.value = 0
    } else {
      shuffledQueue.value = fisherYatesShuffle(normalized)
      currentIndex.value = normalizedStart
    }

    if (startTrack) {
      const pickSurface = surface ?? (source?.kind === 'cloud' ? 'cloud-list' : 'library-list')
      await playTrack(startTrack, undefined, { kind: 'user-pick', surface: pickSurface })
    }
  }

  // 收子集不收全联合：自然结束与失败递进这两个谓词互斥但不穷尽，队尾那段正好按它们分流，让别的来源进来会两个分支都不成立、静默掉进下标回卷。类型在调用点就把那种传法拦掉
  async function playNext(origin: NextOrigin) {
    const userInitiated = isUserDriven(origin)
    const list = activeQueue.value
    if (list.length === 0) return
    if (userInitiated) {
      useLibraryStore().invalidatePlayIntent() // 用户切歌作废在途灰歌核对；自动链不算用户意图，不作废
      prevFallback = null
      failStreak = 0
    }

    if (currentIndex.value < 0) return

    if (currentDetachedFromSource.value) {
      if (!userInitiated && playMode.value !== 'single') return
      if (queue.value.length <= 1) {
        // 这条重播分支不经 playTrack，意图得自己提交。只在确定要重播时提交：放在函数入口的话，"整队都播不了直接 return"那些分支会留下"界面显示播放、实际没有声音"，用户再按一下还被解释成暂停
        if (userInitiated) commitUserPlayIntent()
        // 自动重播（single 自然结束）继承当前意图：MV 压着的时候不能自己响起来
        if (audio.hasTrack.value) {
          if (userInitiated) expiredRecoveryAttempted = false
          audio.seek(0, desiredPlaying.value)
        } else if (resolvingStream.value) markReplayFromStart()
        else {
          const current = currentTrack.value
          if (current) await playTrack(current, 0, origin, 'next')
        }
        seekVersion.value++
        return
      }
      await enterUpdatedSource(origin)
      return
    }

    // 单曲循环只约束自动链：自然播完重播当前曲。用户按下一曲是明确的切歌意图，按队列顺序真切（与上一曲对称），循环模式不拦用户切歌。
    // 只有自然播完才重播：失败递进链落到这里说明刚才那首没放出来，重播它会原地打转，推进链要继续向后走。这件事按来源分辨，不靠熔断计数猜
    if (playMode.value === 'single' && isNaturalEnd(origin) && !seekingUpdatedSourceTrack.value) {
      const track = list[currentIndex.value]
      // 重播是这一步自己决定的，与调用方传进来的来源无关，所以这里换成重播而不是透传
      if (track) await playTrack(track, undefined, AUTO_REPLAY, 'next')
      return
    }

    let nextIndex = currentIndex.value + 1
    if (nextIndex >= list.length) {
      if (seekingUpdatedSourceTrack.value) {
        seekingUpdatedSourceTrack.value = false
        desiredPlaying.value = false
        playError.value = true
        return
      }
      if (playMode.value === 'sequential' && !userInitiated) {
        desiredPlaying.value = false
        // 走到队尾的是失败链还是自然播完，来源自己说了算。这两个判据在可达状态下等价（能自然播完的曲目必然经过成功起播、计数已经清零），但那条推论的地基是成功回调的接线，接线断掉就不成立。留个探针，不一致就留痕
        if (isFailureChainStep(origin) !== (failStreak > 0)) {
          void errorFileLog('player', 'origin-failstreak-mismatch', {
            origin: origin.kind,
            failStreak,
          })
        }
        if (isFailureChainStep(origin)) {
          playError.value = true
          void debugFileLog('player', 'failure-hit-sequential-end', { failStreak, queueLength: list.length })
        } else {
          // 自然播完停在末曲展示；下一次播放从队首开启新一轮，而不是重播末曲。
          sequentialEndPaused = true
        }
        return
      }
      nextIndex = 0
    }
    // 定下的这首若"不用试就知道播不了"，用户切歌时直接跳到下一个有望的，不发起必然失败的试错链：逐首试错每首都要解析、写日志、抖一下 UI，队列整个来自已停用的插件时能卡好几秒。整队都没有可播的就零变更无反应，与播放键同一种行为。只在这一首确定播不了时介入，其余路径原样不动
    if (userInitiated && definitelyUnplayable(list[nextIndex])) {
      const promising = findPromisingIndex(1, playMode.value !== 'sequential', 'user')
      if (promising < 0) return
      nextIndex = promising
    }
    // 失败前进一律预判：注定播不了的与灰歌都不去试，扫不到就地熔断
    if (isFailureChainStep(origin)) {
      const from = currentIndex.value
      const promising = findPromisingIndex(1,playMode.value !== 'sequential', 'failure')
      if (promising < 0) {
        openFailureCircuit('scan-exhausted')
        return
      }
      failStreak += skippedBetween(from, promising, 1)
      nextIndex = promising
    }
    applyDeferredCurrentSnapshot()
    currentIndex.value = nextIndex
    await playTrack(activeQueue.value[nextIndex], undefined, origin, 'next')
  }

  function handleAudioEnd() {
    applyDeferredCurrentSnapshot()
    if (!currentDetachedFromSource.value) {
      void playNext(AUTO_ADVANCE)
      return
    }
    if (playMode.value === 'single') {
      if (queue.value.length <= 1) void playNext(AUTO_ADVANCE)
      else settleDetachedAfterEnd()
      return
    }
    settleDetachedAfterEnd()
  }

  function settleDetachedAfterEnd() {
    deferredCurrentSnapshot = null
    const fresh = queue.value.slice(1)
    queue.value = fresh
    audio.stop()
    if (fresh.length > 0) selectSourceTrackPaused(fresh)
    else {
      shuffledQueue.value = []
      currentIndex.value = -1
      widgetState.value = true
      audio.primeDisplay(0, 0)
    }
    currentDetachedFromSource.value = false
    pendingSeek.value = null
    cloudBitrate.value = 0
    cloudFormat.value = ''
    cloudLevel.value = ''
    currentStream.value = null
    failStreak = 0
    prevFallback = null
    seekingUpdatedSourceTrack.value = false
    playError.value = false
  }

  // 自动的上一首全仓只有失败链一个来源，所以子集只有两个成员
  async function playPrev(origin: PrevOrigin) {
    const userInitiated = isUserDriven(origin)
    const continuingPrevChain = prevFallback !== null
    if (userInitiated) {
      useLibraryStore().invalidatePlayIntent() // 自动失败链不作废更新的播放意图
      const current = currentTrack.value
      // 连按上一首只是在同一条向上搜索链里继续推进，不能把出发点覆盖成尚未开播的候选
      if (!prevFallback) prevFallback = current
        ? { track: current, progress: pendingSeek.value ?? audio.progress.value }
        : null
    }
    const list = activeQueue.value
    if (DEBUG) console.log(`[player] playPrev: currentIndex=${currentIndex.value} total=${list.length} mode=${playMode.value}`)
    if (list.length === 0) return
    if (userInitiated) {
      failStreak = 0
    }

    if (currentIndex.value < 0) return

    if (currentDetachedFromSource.value) {
      // 下面几条重播分支不经 playTrack，意图得自己提交；只在确定要重播时提交，免得"找不到可播目标"的早退留下"界面播放、实际没声音"
      if (userInitiated) commitUserPlayIntent()
      if (audio.hasTrack.value) {
        if (userInitiated) expiredRecoveryAttempted = false
        audio.seek(0, desiredPlaying.value)
      } else if (resolvingStream.value) markReplayFromStart()
      else {
        const current = currentTrack.value
        if (current) await playTrack(current, 0, origin, 'next')
      }
      seekVersion.value++
      prevFallback = null
      return
    }

    if (list.length <= 1) {
      if (DEBUG) console.log('[player] playPrev: only 1 song, seek to 0')
      if (isFailureChainStep(origin)) {
        restorePrevFallback(list)
      } else {
        if (userInitiated) commitUserPlayIntent()
        if (audio.hasTrack.value) {
          if (userInitiated) expiredRecoveryAttempted = false
          audio.seek(0, desiredPlaying.value)
        } else {
          const current = currentTrack.value
          if (current && userInitiated && !resolvingStream.value) await playTrack(current, 0, origin, 'prev')
          else markReplayFromStart()
        }
      }
      seekVersion.value++
      if (userInitiated && !continuingPrevChain) prevFallback = null
      return
    }

    let prevIndex = currentIndex.value - 1
    if (prevIndex < 0) {
      if (playMode.value === 'loop') {
        prevIndex = list.length - 1
        if (DEBUG) console.log(`[player] playPrev: loop wrap to last, prevIndex=${prevIndex}`)
      } else {
        if (DEBUG) console.log('[player] playPrev: first song + non-loop, seek to 0')
        if (isFailureChainStep(origin)) {
          restorePrevFallback(list)
        } else {
          if (userInitiated) commitUserPlayIntent()
          if (audio.hasTrack.value) {
            if (userInitiated) expiredRecoveryAttempted = false
            audio.seek(0, desiredPlaying.value)
          } else {
            const current = currentTrack.value
            if (current && userInitiated && !resolvingStream.value) await playTrack(current, 0, origin, 'prev')
            else markReplayFromStart()
          }
        }
        seekVersion.value++
        if (userInitiated && !continuingPrevChain) prevFallback = null
        return
      }
    }
    // 与下一首对称：定下的这首注定播不了就直接跳到下一个有望的。不预判的话一次点击会连锁出几十次必然失败的 playTrack（失败链沿 prev 方向一路试到队首），整队来自已停用插件时肉眼可见地卡。找不到可播的仍走失败链终点那套处理（回到出发曲目、保持暂停、告知），省掉的只是中间无谓的试错
    if (userInitiated && definitelyUnplayable(list[prevIndex])) {
      const promising = findPromisingIndex(-1, playMode.value === 'loop', 'user')
      if (promising < 0) {
        restorePrevFallback(list)
        return
      }
      prevIndex = promising
    }
    // 失败前进一律预判（同下一首）；扫不到走失败链终点那套：回到出发曲目并告知
    if (isFailureChainStep(origin)) {
      const from = currentIndex.value
      const promising = findPromisingIndex(-1, playMode.value === 'loop', 'failure')
      if (promising < 0) {
        restorePrevFallback(list)
        return
      }
      failStreak += skippedBetween(from, promising, -1)
      prevIndex = promising
    }
    applyDeferredCurrentSnapshot()
    currentIndex.value = prevIndex
    await playTrack(activeQueue.value[prevIndex], undefined, origin, 'prev')
  }

  /**
   * 上一首找不到可播候选：结束这条候选链，回到出发曲的现场。
   *
   * 两条路径都会到这：候选逐个媒体失败的真实失败链，以及"整队都确定不可播"的同步短路。
   * 后者可能发生在出发曲还在响的时候，所以不能一律把意图落成暂停（那就成了"界面显示暂停、歌还在放"）。判据是引擎还在不在场：在场就保持现场，不在场（失败链已经把实例拆掉了）意图才跟着落下，否则又是"看着在播其实哑着、按一下反而变暂停"。
   *
   * 撤销候选的提交权（推代次 + 撤准备令牌）只在真的挪到候选身上时做：向上找的过程中可能有一首正在解析 URL，不撤的话它回来照样会加载而当前曲显示的是出发曲。但"前面全是确定播不了的"是同步短路，当前曲根本没换过人，那时撤销会把出发曲自己在途的 URL 解析、甚至它正在进行的文件释放事务一起作废（释放凭据随后就因代次不符被拒，删除失败也回不来了）。判据是当前曲还是不是出发曲
   */
  function restorePrevFallback(list: Track[]) {
    const fallback = prevFallback
    const leftOrigin = fallback !== null
      && currentTrack.value?.queueEntryId !== fallback.track.queueEntryId
    if (leftOrigin) {
      playGen++
      preparingTask.value = null
    }
    if (fallback) {
      // 按 queueEntryId 回原位。不能退回 sameTrack：那是按 trackKey 认，同曲重复插队时会命中更靠前的另一份副本，回退完当前曲和后续顺序都不是出发时那个。
      // 也不能只靠 indexOf：灰歌核对成功后 refreshQueueSnapshot 会逐队列换成新对象，出发时拍下的那个引用已经不在列表里了
      const index = list.indexOf(fallback.track)
      const fallbackIndex = index >= 0
        ? index
        : list.findIndex(track => track.queueEntryId === fallback.track.queueEntryId)
      if (fallbackIndex >= 0) {
        currentIndex.value = fallbackIndex
        pendingSeek.value = fallback.progress > 0 ? fallback.progress : null
        audio.primeDisplay(fallback.progress, list[fallbackIndex].duration)
      }
    }
    // 意图裁决同样只对"真的离开过出发曲"生效：失败链把引擎拆了，没有东西在响，意图跟着落下。没离开出发曲时一个字都不能动，它可能正在解析 URL 或等文件释放（引擎里没有它但意图是播放），一律按"没有引擎就是暂停"裁决，等地址回来就成了静音落地：一次没找到目标的上一首，把用户原本要听的那首歌变哑了
    if (leftOrigin && !audio.hasTrack.value) desiredPlaying.value = false
    failStreak = 0
    prevFallback = null
    playError.value = false
    useNoticeStore().push('上一首无可播放曲目')
    void debugFileLog('player', 'failure-hit-sequential-start', { queueLength: list.length })
  }

  function setPlayMode(mode: PlayMode) {
    if (playMode.value === mode) return
    const current = currentTrack.value
    playMode.value = mode

    if (!current && currentIndex.value < 0) {
      shuffledQueue.value = fisherYatesShuffle(queue.value)
      return
    }

    if (playMode.value === 'shuffle' && current) {
      // 同曲允许重复插队，当前条目只能按 queueEntryId 从原队列里摘一次，按 trackKey 过滤会把其他合法副本一并吞掉
      const rest = queue.value.filter(track => track.queueEntryId !== current.queueEntryId)
      shuffledQueue.value = [current, ...fisherYatesShuffle(rest)]
      currentIndex.value = 0
    } else if (playMode.value !== 'shuffle' && current) {
      // 从 shuffle 切回顺序：按条目身份恢复，不能落到同曲的第一份副本
      const originalIdx = queue.value.findIndex(track => track.queueEntryId === current.queueEntryId)
      if (originalIdx >= 0) currentIndex.value = originalIdx
    }
  }

  function changePlayMode() {
    const modes: PlayMode[] = ['sequential', 'loop', 'single', 'shuffle']
    const idx = modes.indexOf(playMode.value)
    setPlayMode(modes[(idx + 1) % modes.length])
  }

  /**
   * 从两个队列里各摘掉这一条，按 queueEntryId 定位。
   *
   * 不能按对象引用（indexOf）：两个队列一开始共享同一批 Track 对象，但 refreshQueueSnapshot 与 applyDeferredCurrentSnapshot 是逐队列 splice 新对象的，刷新过一次之后同一条目在两个队列里就是两个对象了，indexOf 只在其中一个命中，删完切个播放模式那首歌就从另一个队列里冒回来，还会被 session 存下来。
   * 也不能按 trackKey：同曲允许重复插队，那会把其他合法副本一并吞掉
   */
  function dropQueueEntry(entry: Track): void {
    for (const list of [queue.value, shuffledQueue.value]) {
      const index = list.findIndex(track => track.queueEntryId === entry.queueEntryId)
      if (index >= 0) list.splice(index, 1)
    }
  }

  function removeFromQueue(index: number) {
    const list = activeQueue.value
    if (index < 0 || index >= list.length) return
    useLibraryStore().invalidatePlayIntent() // 用户改队列也是播放意图动作：作废在途灰歌核对，迟到结果不抢回
    if (currentDetachedFromSource.value && index === 0) {
      if (queue.value.length <= 1) {
        clearQueueAndStop(true)
        return
      }
      // 用户表达的是"删掉这首临时曲"，不是"听下一首"：进新来源属于程序自动落地，与下面普通删除分支对齐，别把它当成新的播放动作去翻意图、清 MV 代按
      void enterUpdatedSource({ kind: 'auto-resume', reason: 'queue-change' })
      return
    }
    if (currentDetachedFromSource.value && index > 0) {
      dropQueueEntry(list[index])
      return
    }
    queueSource.value = null
    currentDetachedFromSource.value = false
    if (prevFallback) {
      // 上一首候选还没开播时队列结构变了，旧下标和回退曲目都不再可靠。作废异步候选，否则它迟到失败后会基于已经移除的原曲目继续回退或发错通知
      playGen++
      preparingTask.value = null
      failStreak = 0
      prevFallback = null
      playError.value = false
      audio.stop()
    }
    dropQueueEntry(list[index])

    // 调整 currentIndex
    if (index < currentIndex.value) {
      currentIndex.value--
    } else if (index === currentIndex.value) {
      // 移除的是当前歌：播放下一首（index 不变，列表缩短后自动指向下一首）
      if (currentIndex.value >= activeQueue.value.length) {
        currentIndex.value = 0
      }
      const next = activeQueue.value[currentIndex.value]
      if (next) {
        // 删除引发的续播是程序自动落地，不是用户点播：用户表达的是"删这首"不是"听下一首"，MV 默认暂停位不清、照常兑现（invalidatePlayIntent 管的是作废在途灰歌核对，与清位是两个语义面）
        void playTrack(next, undefined, { kind: 'auto-resume', reason: 'queue-change' })
      } else {
        // 删除队列中唯一的当前曲：作废在途 URL，并清掉已加载音频，避免无 UI 的幽灵播放
        playGen++
        preparingTask.value = null
        failStreak = 0
        pendingSeek.value = null
        cloudBitrate.value = 0
        cloudFormat.value = ''
        cloudLevel.value = ''
        currentStream.value = null
        dropMvIntentRestore() // 队列空了，代按的恢复权跟着上下文一起没
        desiredPlaying.value = false
        audio.stop()
      }
    }
  }

  // 队列存的是入队时快照：曲目记录被刷新（灰歌核对恢复）后把同键条目换成新对象，显示元数据（歌名/时长/音质）才不会一直陈旧到重建队列
  function refreshQueueSnapshot(fresh: Track) {
    for (const list of [queue.value, shuffledQueue.value]) {
      for (let index = 0; index < list.length; index++) {
        const existing = list[index]
        if (!sameTrack(existing, fresh)) continue
        list.splice(index, 1, { ...fresh, queueEntryId: existing.queueEntryId })
      }
    }
  }

  /**
   * 把一份独立条目塞到当前曲之后。同曲也照样复制，queueEntryId 才是队列身份。
   * 这是手工改队列，动态来源从此转静态；当前音频对象与进度完全不动。
   */
  async function queueNext(track: Track) {
    if (track.playable === false) return
    const current = currentTrack.value
    if (!current) {
      // 队列空时"下一首播放"退化成直接播。来源为 null 推导不出这首歌是从哪个列表来的，按曲目自己的归属定：云端曲目算云端列表，本地曲目算本地列表
      const surface = track.source === 'local' ? 'library-list' : 'cloud-list'
      await setQueue([{ ...track, queueEntryId: crypto.randomUUID() }], 0, null, surface)
      return
    }

    useLibraryStore().invalidatePlayIntent()
    queueSource.value = null
    currentDetachedFromSource.value = false
    deferredCurrentSnapshot = null
    const entry = { ...track, queueEntryId: crypto.randomUUID() }

    const originalCurrent = queue.value.findIndex(item => item.queueEntryId === current.queueEntryId)
    const originalInsert = originalCurrent >= 0 ? originalCurrent + 1 : queue.value.length
    queue.value.splice(originalInsert, 0, entry)

    if (playMode.value === 'shuffle') {
      shuffledQueue.value.splice(currentIndex.value + 1, 0, entry)
    } else {
      // 顺序模式 activeQueue 就是 queue；插在当前项后面不改变 currentIndex
      shuffledQueue.value = fisherYatesShuffle(queue.value)
    }
  }

  // hydrateCustomizations 读取失败（unavailable）时保持 false：本会话新设的曲绘只留内存，不得用不完整映射覆盖用户原文件（Rust 侧写禁兜底）
  let customizationsWritable = false

  /** 用户选择的自定义曲绘：收原始文件路径（非 asset URL），持久化 */
  function setCustomCover(track: Track, rawPath: string) {
    customCovers.value[trackKey(track)] = rawPath
    persistCustomizations()
  }

  // customizations.json 是整份写入的，每次都要带齐全部字段，只写一个会把另一个抹掉
  function persistCustomizations() {
    if (!customizationsWritable) return
    saveAppData('customizations', {
      customCovers: customCovers.value,
      lyricOffsets: lyricOffsets.value,
    })
  }

  function lyricOffsetFor(track: TrackKeySource): number {
    return lyricOffsets.value[trackKey(track)] ?? 0
  }

  /** 设定某首歌的歌词偏移（秒）。调用方负责拒绝非有限值；这里只把浮点尾巴收到百分之一秒 */
  function setLyricOffset(track: TrackKeySource, seconds: number) {
    const key = trackKey(track)
    const normalized = Math.round(seconds * 100) / 100
    if (normalized === 0) {
      delete lyricOffsets.value[key]
    } else {
      lyricOffsets.value[key] = normalized
    }
    persistCustomizations()
  }

  /** 文件内嵌封面（data URL）：派生数据仅内存 */
  function setAutoCover(track: Track, dataUrl: string) {
    autoCovers.value[trackKey(track)] = dataUrl
  }

  /**
   * 删除本地文件前先把它交出来：卸载音频、作废在途请求、挂上"释放中"令牌。
   *
   * 冻结的只有身份（哪个文件、哪一代、当时是不是当前曲）。"要不要接着播"和"从哪接着播"都留到收尾时现读，等待期间用户完全可能按暂停、按播放、拖进度条，拿出门那一刻的快照去兑现就是把这些操作吞掉。
   *
   * 令牌挂在 preparingTask 上（与灰歌核对、URL 解析同一套所有权标记）：等待期间的播放键因此只翻意图、不起加载链，真起了会去打开一个 Rust 正在 rename 的文件，404 之后这首歌还会被标灰，删除失败回滚回来也回不到原状。
   *
   * 身份冻结、挂令牌、停音频都在第一个 await 之前同步做完；resolve 时引擎里所有打开过这个文件的解码线程都已经放掉句柄（删的不是当前曲也要等：预排的下一首、预载都可能开着它）
   */
  async function releaseLocalFile(filePath: string): Promise<ReleasedLocalFile> {
    // 预载也开着这个文件：先放掉，删除等待期间也不许重建；它若正是预排的下一首，预载器通知预排重算，预排跟着撤
    preloader.discard(filePath)
    const released = freezeLocalFile(filePath)
    await audio.releaseFile(filePath)
    return released
  }

  function freezeLocalFile(filePath: string): ReleasedLocalFile {
    const current = currentTrack.value
    const wasCurrent = current?.source === 'local' && current.filePath === filePath
    if (!wasCurrent) return noReleaseCredential(filePath)
    // 逻辑位置优先：audio.stop 后 audio.progress 清零，pendingSeek 才是加载中的真实目标
    const at = pendingSeek.value ?? audio.progress.value
    const gen = ++playGen
    const releaseToken = Symbol('release')
    preparingTask.value = { gen, trackKey: trackKey(current), kind: 'release', releaseToken }
    audio.stop()
    pendingSeek.value = at > 0 ? at : null
    // stop 把进度清零了，不 prime 的话进度条会在等待期间掉到 0、恢复时再跳回来
    audio.primeDisplay(at, current.duration)
    return { filePath, wasCurrent: true, releaseToken, playGenAtRelease: gen }
  }

  /** 收尾时撤掉自己那张释放令牌：别人（更新的准备任务、别的文件的删除事务）的不许碰 */
  function clearReleaseToken(releaseToken: symbol) {
    const task = preparingTask.value
    if (task && task.kind === 'release' && task.releaseToken === releaseToken) preparingTask.value = null
  }

  /**
   * 删除失败：把交出去的文件收回来。
   *
   * 按最新意图与最新位置恢复，等待期间用户按过暂停就别出声，拖过进度条就从新位置接着放。代次门保留：那判的是"用户已经去播别的了"（同一个文件在队列里还可能有另一份副本，光比 filePath 挡不住），与意图无关
   */
  function restoreReleasedLocalFile(released: ReleasedLocalFile) {
    if (!released.wasCurrent) return
    clearReleaseToken(released.releaseToken)
    if (playGen !== released.playGenAtRelease) return
    const current = currentTrack.value
    if (!current || current.source !== 'local' || current.filePath !== released.filePath) return
    const at = pendingSeek.value ?? 0
    if (desiredPlaying.value) {
      pendingSeek.value = null
      // 程序自动还原，不算用户播放动作：MV 代按的暂停不作废，落地时照样静音
      void playTrack(current, at > 0 ? at : undefined, { kind: 'auto-resume', reason: 'release-restore' })
    } else {
      pendingSeek.value = at > 0 ? at : null
      audio.primeDisplay(at, current.duration)
    }
  }

  /**
   * 删除成功：把条目从队列里摘掉，当前曲被删就按最新意图决定续不续播。
   *
   * 收的是 releaseLocalFile 给的那张凭据而不是一个布尔：既要按它撤自己的释放令牌（别的文件的删除事务可能正挂着自己的令牌，无条件清会把人家的保护抹掉），也不该把"删除前在不在播"当成收尾时的意图，等待期间用户按过播放就该续上
   */
  function purgeLocalFile(released: ReleasedLocalFile) {
    const { filePath } = released
    if (released.wasCurrent) clearReleaseToken(released.releaseToken)
    const oldList = [...activeQueue.value]
    const oldCurrent = currentTrack.value
    const oldIndex = currentIndex.value
    const removedTracks = oldList.filter(track => track.source === 'local' && track.filePath === filePath)
    queue.value = queue.value.filter(track => track.source !== 'local' || track.filePath !== filePath)
    shuffledQueue.value = shuffledQueue.value.filter(track => track.source !== 'local' || track.filePath !== filePath)
    for (const track of removedTracks) delete autoCovers.value[trackKey(track)]

    if (!oldCurrent) return
    const currentWasDeleted = oldCurrent.source === 'local' && oldCurrent.filePath === filePath
    if (!currentWasDeleted) {
      const index = activeQueue.value.indexOf(oldCurrent)
      currentIndex.value = index
      return
    }

    playGen++
    preparingTask.value = null
    failStreak = 0
    deferredCurrentSnapshot = null
    pendingSeek.value = null
    cloudBitrate.value = 0
    cloudFormat.value = ''
    cloudLevel.value = ''
    currentStream.value = null
    audio.stop()
    if (activeQueue.value.length === 0) {
      currentIndex.value = -1
      // 删到没歌了：播放上下文没了，代按的恢复权一并作废，留着的话，之后来源自动恢复出一首新歌，关掉 MV 会把这首用户从没点过的歌播起来
      dropMvIntentRestore()
      desiredPlaying.value = false
      widgetState.value = true
      currentDetachedFromSource.value = false
      audio.primeDisplay(0, 0)
      return
    }
    if (currentDetachedFromSource.value) {
      currentDetachedFromSource.value = false
      const next = playMode.value === 'shuffle'
        ? shuffledQueue.value[0] ?? queue.value[0]
        : queue.value[0]
      currentIndex.value = playMode.value === 'shuffle'
        ? shuffledQueue.value.findIndex(track => sameTrack(track, next))
        : 0
      if (next && desiredPlaying.value) void playTrack(next, undefined, { kind: 'auto-resume', reason: 'queue-change' })
      else if (next) pauseAfterPurge(next)
      return
    }
    const removedBefore = oldList.slice(0, oldIndex).filter(
      track => track.source === 'local' && track.filePath === filePath,
    ).length
    currentIndex.value = Math.min(oldIndex - removedBefore, activeQueue.value.length - 1)
    const next = currentTrack.value
    // 续播同属程序自动落地（用户表达的是"删这首"不是"听下一首"）：MV 代按的暂停不作废
    if (next && desiredPlaying.value) void playTrack(next, undefined, { kind: 'auto-resume', reason: 'queue-change' })
    else if (next) pauseAfterPurge(next)
  }

  /**
   * 删掉当前曲但不续播时的收尾：停了音频就得把播放意图一起落下。
   *
   * togglePlay 是先按 desiredPlaying 裁决再看引擎的，意图留着 true 而实际没在放，用户看到的是暂停、按下去却被解释成"暂停在途播放"，得按第二下才出声。
   * 队列空那条分支与这两条不续播的分支都得清掉意图
   */
  function pauseAfterPurge(next: Track): void {
    desiredPlaying.value = false
    audio.primeDisplay(0, next.duration)
  }

  /** 从当前活动队列中按 index 播放（小组件播放列表点击用，不重建队列不改 shuffle 顺序） */
  // 同一个面产出两种来源：点别的行是点名播放，点当前那条是从头重播。这正是"用户驱动的两种来源共享同一个界面集合"的由来，拆成两个不相交集合的话这里就没法表达了
  async function playFromQueue(index: number, surface: PlaySurface) {
    const list = activeQueue.value
    if (index < 0 || index >= list.length) return
    // 与 setQueue 同一条规则：点播不可播曲目是无效点播，播放状态零变更只报原因。
    // 面板里这类行本来就灰显不可点，这里是兜底（快捷键、其他入口）
    const clicked = list[index]
    if (clicked && rejectUnplayableClick(clicked)) return
    useLibraryStore().invalidatePlayIntent()
    prevFallback = null
    failStreak = 0
    seekingUpdatedSourceTrack.value = false
    const selected = list[index]
    if (!sameTrack(selected, currentTrack.value)) applyDeferredCurrentSnapshot()
    if (currentDetachedFromSource.value) {
      if (index === 0) {
        // 点播当前这条 = 从头重播，与按上一首同属用户播放动作，不是"点名要听这首"。
        // 归成传输键那一类，失败时才不会多弹一条通知
        commitUserPlayIntent()
        if (audio.hasTrack.value) {
          expiredRecoveryAttempted = false
          audio.seek(0, true)
        } else if (resolvingStream.value) markReplayFromStart()
        else await playTrack(selected, 0, { kind: 'user-transport', surface }, 'next')
        seekVersion.value++
        return
      }
      dropDetachedCurrent(selected)
    } else {
      currentDetachedFromSource.value = false
      currentIndex.value = index
    }
    await playTrack(selected, undefined, { kind: 'user-pick', surface })
  }

  function dropDetachedCurrent(selected: Track) {
    deferredCurrentSnapshot = null
    queue.value = queue.value.slice(1)
    if (playMode.value === 'shuffle') {
      shuffledQueue.value = shuffledQueue.value.slice(1)
      currentIndex.value = shuffledQueue.value.findIndex(track => sameTrack(track, selected))
    } else {
      shuffledQueue.value = fisherYatesShuffle(queue.value)
      currentIndex.value = queue.value.findIndex(track => sameTrack(track, selected))
    }
    currentDetachedFromSource.value = false
  }

  // 收全联合不收子集：三个调用方分别是失败链、playNext 的透传、以及删掉临时曲后进新来源，收窄会把最后那个挡在门外
  async function enterUpdatedSource(origin: PlayOrigin) {
    const fresh = queue.value.slice(1)
    const next = playMode.value === 'shuffle'
      ? shuffledQueue.value[1] ?? fresh[0]
      : fresh[0]
    if (!next) return
    queue.value = fresh
    currentDetachedFromSource.value = false
    deferredCurrentSnapshot = null
    seekingUpdatedSourceTrack.value = playMode.value === 'single'
    if (playMode.value === 'shuffle') {
      const rest = fresh.filter(track => !sameTrack(track, next))
      shuffledQueue.value = [next, ...fisherYatesShuffle(rest)]
      currentIndex.value = 0
    } else {
      shuffledQueue.value = fisherYatesShuffle(fresh)
      currentIndex.value = 0
    }
    await playTrack(next, undefined, origin, 'next')
  }

  function applyDeferredCurrentSnapshot() {
    const fresh = deferredCurrentSnapshot
    const current = currentTrack.value
    if (!fresh || !current || !sameTrack(fresh, current)) return
    for (const list of [queue.value, shuffledQueue.value]) {
      const index = list.findIndex(track => track.queueEntryId === current.queueEntryId)
      if (index >= 0) list.splice(index, 1, { ...fresh, queueEntryId: current.queueEntryId })
    }
    deferredCurrentSnapshot = null
  }

  function ensureQueueEntryId(track: Track): Track {
    return track.queueEntryId ? track : { ...track, queueEntryId: crypto.randomUUID() }
  }

  // queueEntryId 只属于播放队列，不能进入来源内容指纹；否则恢复时给队列补身份会让同一批真源曲目看起来发生了业务变化，首次对账无故重建队列
  function sourceTracksSignature(source: QueueSource, tracks: Track[]): string {
    const sourceTracks = tracks.map(({ queueEntryId: _queueEntryId, ...track }) => track)
    return `${stableStringify(source)}|${stableStringify(sourceTracks)}`
  }

  function uniqueTracks(tracks: Track[]): Track[] {
    const seen = new Set<string>()
    return tracks.filter(track => {
      const key = trackKey(track)
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
  }

  function selectSourceTrackPaused(tracks: Track[]) {
    // 后台把当前曲换成了另一首：程序代按的那次暂停对新的这首没有恢复权，不作废的话关掉 MV 会去播一首用户从没点过的歌
    dropMvIntentRestore()
    desiredPlaying.value = false
    if (playMode.value === 'shuffle') {
      shuffledQueue.value = fisherYatesShuffle(tracks)
      currentIndex.value = 0
      audio.primeDisplay(0, shuffledQueue.value[0].duration)
    } else {
      shuffledQueue.value = fisherYatesShuffle(tracks)
      currentIndex.value = 0
      audio.primeDisplay(0, tracks[0].duration)
    }
  }

  function clearQueueAndStop(keepSource = false) {
    playGen++
    preparingTask.value = null
    failStreak = 0
    prevFallback = null
    dropMvIntentRestore() // 播放上下文整个没了，代按的恢复权跟着作废
    seekingUpdatedSourceTrack.value = false
    deferredCurrentSnapshot = null
    pendingSeek.value = null
    cloudBitrate.value = 0
    cloudFormat.value = ''
    cloudLevel.value = ''
    currentStream.value = null
    queue.value = []
    shuffledQueue.value = []
    currentIndex.value = -1
    desiredPlaying.value = false
    widgetState.value = true
    if (!keepSource) queueSource.value = null
    currentDetachedFromSource.value = false
    playError.value = false
    audio.stop()
    audio.primeDisplay(0, 0)
  }

  /** 来源列表完整更新后按 trackKey 重定位。当前曲找不到时临时置顶，新来源仍完整展示在后面 */
  function updateQueueSource(source: QueueSource, tracks: Track[]) {
    if (!sameQueueSource(queueSource.value, source)) return
    const current = currentTrack.value
    // 进队列的每一条都必须带身份，来源更新这条路也不例外：少了它整队的 queueEntryId 全是 undefined，凡是按身份找条目的地方（切随机时摘当前曲、切回顺序时定位、延迟快照落地）都会退化成 undefined === undefined 恒真，随机队列会只剩当前曲这一首。
    //
    // 留下来的那些曲目要沿用原来的身份，不能每次刷新都重新发一批：来源里的曲目本来就不允许重复，按 trackKey 认回去是确定的。重发一批的话，任何跨刷新持有身份的东西都会指向不存在的条目，上一首的回退候选也会丢（它记的是出发时那条的身份，刷新之后既找不到对象也找不到 id，于是回不到出发曲却还提示"上一首无可播放曲目"）
    const knownIds = new Map(activeQueue.value.map(track => [trackKey(track), track.queueEntryId]))
    const fresh = uniqueTracks(tracks).map((track) => {
      const kept = knownIds.get(trackKey(track))
      return kept ? { ...track, queueEntryId: kept } : ensureQueueEntryId(track)
    })
    if (!current) {
      queue.value = fresh
      if (fresh.length === 0) {
        shuffledQueue.value = []
        currentIndex.value = -1
        widgetState.value = true
        audio.stop()
        audio.primeDisplay(0, 0)
      } else if (playMode.value === 'shuffle') {
        audio.stop()
        selectSourceTrackPaused(fresh)
      } else {
        audio.stop()
        selectSourceTrackPaused(fresh)
      }
      pendingSeek.value = null
      cloudBitrate.value = 0
      cloudFormat.value = ''
      cloudLevel.value = ''
      currentStream.value = null
      failStreak = 0
      prevFallback = null
      seekingUpdatedSourceTrack.value = false
      playError.value = false
      currentDetachedFromSource.value = false
      deferredCurrentSnapshot = null
      return
    }
    const freshIndex = fresh.findIndex(track => sameTrack(track, current))
    if (freshIndex >= 0) {
      if (!audio.hasTrack.value && !resolvingStream.value) {
        queue.value = fresh
        deferredCurrentSnapshot = null
        const progress = pendingSeek.value ?? 0
        if (playMode.value === 'shuffle') {
          const selected = fresh[freshIndex]
          const rest = fresh.filter((_, index) => index !== freshIndex)
          shuffledQueue.value = [selected, ...fisherYatesShuffle(rest)]
          currentIndex.value = 0
          audio.primeDisplay(progress, selected.duration)
        } else {
          shuffledQueue.value = fisherYatesShuffle(fresh)
          currentIndex.value = freshIndex
          audio.primeDisplay(progress, fresh[freshIndex].duration)
        }
        currentDetachedFromSource.value = false
        return
      }
      const anchored = [...fresh]
      // 当前音频仍在播放，不用 fresh 对象替换锚点，避免一次元数据刷新触发歌词/MV 等跟随模块重载
      anchored.splice(freshIndex, 1, current)
      deferredCurrentSnapshot = fresh[freshIndex]
      queue.value = anchored
      if (playMode.value === 'shuffle') {
        const rest = anchored.filter((_, index) => index !== freshIndex)
        shuffledQueue.value = [current, ...fisherYatesShuffle(rest)]
        currentIndex.value = 0
      } else {
        shuffledQueue.value = fisherYatesShuffle(anchored)
        currentIndex.value = freshIndex
      }
      currentDetachedFromSource.value = false
      return
    }

    // 自动恢复只建立暂停展示，没有音频也没有准备任务。来源再次变化时这种纯展示选择直接跟着新来源改选，不能升级成“临时曲”继续占着；只有已经加载或正在准备的曲目才保留到本轮结束
    if (!audio.hasTrack.value && !resolvingStream.value && !currentDetachedFromSource.value) {
      queue.value = fresh
      audio.stop()
      pendingSeek.value = null
      if (fresh.length > 0) selectSourceTrackPaused(fresh)
      else {
        shuffledQueue.value = []
        currentIndex.value = -1
        widgetState.value = true
        audio.primeDisplay(0, 0)
      }
      currentDetachedFromSource.value = false
      deferredCurrentSnapshot = null
      return
    }

    queue.value = [current, ...fresh]
    shuffledQueue.value = playMode.value === 'shuffle'
      ? [current, ...fisherYatesShuffle(fresh)]
      : fisherYatesShuffle(queue.value)
    currentIndex.value = 0
    currentDetachedFromSource.value = true
    deferredCurrentSnapshot = null
    failStreak = 0
    prevFallback = null
    seekingUpdatedSourceTrack.value = false
    playError.value = false
  }

  // 穷尽 switch，新增来源 kind 时漏接分支直接编译报错
  function localSourceTracks(source: QueueSource): Track[] | null {
    const library = useLibraryStore()
    switch (source.kind) {
      case 'local-library':
        return filterLibraryTracks(library.tracks, '', source.filter)
      case 'local-liked':
        // 消费 libraryStore 的统一真源：喜欢视图是"最近喜欢在顶"的反转序，这里自己组装会用回旧序，来源一更新队列顺序就和看到的列表对不上
        return filterLibraryTracks(library.likedQueueTracks, '', source.filter)
      case 'local-playlist':
        // 歌单被删时返回空列表，走"来源清空"的既有语义（临时曲/未加载态）
        return filterLibraryTracks(usePlaylistStore().tracksOf(source.id), '', source.filter)
      case 'cloud':
        return null
      default: {
        const exhaustive: never = source
        return exhaustive
      }
    }
  }

  /**
   * 删除歌单 = 集合销毁：歌都还在，只是不在一个集合里了，正在播的队列保持原样继续放。
   * 只解除来源关联（队列变静态、session 不留死 id），不触发任何重建。
   * 调用方（删除入口）必须在 playlistStore.remove 之前调它，否则 watcher 会先看到空来源把队列清掉
   */
  function releasePlaylistSource(id: string): void {
    const source = queueSource.value
    if (source?.kind === 'local-playlist' && source.id === id) {
      queueSource.value = null
      // 来源没了，"临时脱离来源"也就无从谈起：不清的话当前曲自然结束会走 detached 收尾（选中下一首但保持暂停），静态队列该继续播下去
      currentDetachedFromSource.value = false
    }
  }

  // 上次已处理的来源内容指纹（来源身份+曲目列表）。守卫必须比对"处理时刻拍下的快照"：无过滤的 local-library 会把 library.tracks 原引用返回，watcher 收到的新旧值是同一个被原位修改过的数组，直接比较新旧参数必然相等，真实更新会被误杀
  let lastLocalSourceSignature: string | null = null

  // 本地来源有真实的响应式真源，删除曲目/目录、取消喜欢和元数据刷新都立即重算；云端没有推送能力，只接受 provider 在真实请求完整成功后的提交
  watch(
    () => {
      const source = queueSource.value
      return source && isReactiveLocalSource(source) ? localSourceTracks(source) : null
    },
    tracks => {
      const source = queueSource.value
      if (!source || !isReactiveLocalSource(source) || !tracks) return
      // 稳定序列化：session 数据经 Rust 往返后对象键序被重排，语义相同的云端快照曲目用普通 JSON.stringify 会因键序差异恒不相等，恢复对账被误判
      const signature = sourceTracksSignature(source, tracks)
      // 无关变更（别的歌单增删、横条排序）会让 getter 重算出内容相同的结果，指纹没变就跳过：随机模式下 updateQueueSource 会重洗当前曲之外的队列，不能让一次跟当前来源无关的操作改变正在播放的随机顺序。
      // session 恢复的首次触发也走这里：restoreQueue 种的是恢复队列的指纹，真源没变就命中跳过，变了就立即收敛，恢复路径没有独立的抑制分支
      if (signature === lastLocalSourceSignature) return
      lastLocalSourceSignature = signature
      updateQueueSource(source, tracks)
    },
    { deep: true },
  )
  setQueueSourceUpdateHandler(({ source, tracks }) => updateQueueSource(source, tracks))

  /** 启动加载自定义曲绘（main.ts bootstrap 调用） */
  async function hydrateCustomizations() {
    const result = await loadAppData<{
      customCovers?: Record<string, string>
      lyricOffsets?: Record<string, unknown>
    }>('customizations')
    if (result.status === 'unavailable') return // 只读会话，见 customizationsWritable
    customizationsWritable = true
    if (result.status !== 'loaded') return
    if (result.data.customCovers && typeof result.data.customCovers === 'object') {
      customCovers.value = result.data.customCovers
    }
    if (result.data.lyricOffsets && typeof result.data.lyricOffsets === 'object') {
      // 手改坏的值（非数字、NaN、Infinity、0）丢掉，下次保存时自然从文件里消失
      const offsets: Record<string, number> = {}
      for (const [key, value] of Object.entries(result.data.lyricOffsets)) {
        if (typeof value === 'number' && Number.isFinite(value) && value !== 0) offsets[key] = value
      }
      lyricOffsets.value = offsets
    }
  }

  /** 单曲封面解析的统一门面，任何要显示曲绘的地方（播放器/歌单 chip）都走这条。
   * 优先级：用户自定义（存原始路径，显示时转 asset URL）> 内嵌封面 > 平台封面。
   * 参数收最小形状：云端展示快照没有完整 Track 也能查 */
  function coverFor(track: TrackKeySource & { coverUrl?: string | null }): string | null {
    const key = trackKey(track)
    const custom = customCovers.value[key]
    if (custom) return convertFileSrc(custom)
    return autoCovers.value[key] || track.coverUrl || null
  }

  /** 一组曲目的代表封面：第一首解析得出封面的歌（歌单 chip 与专辑卡共用） */
  function firstCoverOf(tracks: (TrackKeySource & { coverUrl?: string | null })[]): string | null {
    for (const track of tracks) {
      const cover = coverFor(track)
      if (cover) return cover
    }
    return null
  }

  const currentCover = computed(() =>
    currentTrack.value ? coverFor(currentTrack.value) : null,
  )

  return {
    audio,
    queue,
    shuffledQueue,
    currentIndex,
    queueSource,
    currentDetachedFromSource,
    playMode,
    desiredPlaying,
    widgetState,
    customCovers,
    currentTrack,
    currentCover,
    coverFor,
    firstCoverOf,
    activeQueue,
    pendingSeek,
    seekPreviewTime,
    seekVersion,
    resolvingStream,
    preparingPlayback,
    setQueue,
    playNext,
    playPrev,
    togglePlay,
    resumePlayback,
    pausePlayback,
    seekPreservingPlayback,
    previewSeek,
    restoreQueue,
    pauseForOnlineMv,
    onOnlineMvClosed,
    setPlayMode,
    changePlayMode,
    queueNext,
    removeFromQueue,
    releasePlaylistSource,
    playFromQueue,
    updateQueueSource,
    setCustomCover,
    lyricOffsets,
    lyricOffsetFor,
    setLyricOffset,
    setAutoCover,
    releaseLocalFile,
    restoreReleasedLocalFile,
    purgeLocalFile,
    hydrateCustomizations,
    cloudBitrate,
    cloudFormat,
    cloudLevel,
    playError,
    seekable,
    networkBuffering,
    networkBufferedRanges,
    currentStreamUrl,
  }
})
