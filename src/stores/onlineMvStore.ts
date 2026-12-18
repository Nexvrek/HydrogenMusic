import { defineStore } from 'pinia'
import { ref } from 'vue'
import { usePlayerStore } from '@/stores/playerStore'
import { useOfflineMvStore } from '@/stores/offlineMvStore'
import { describePluginErrorForLog } from '@/services/pluginHost'
import type { CloudProvider } from '@/types/cloudProvider'
import type { OnlineMvPlaybackVM, OnlineMvSummaryVM } from '@/types/cloudVM'
import { debugFileLog, errorFileLog } from '@/utils/debug'

/** 绑 provider 的真实签名：作废是 undefined、没有可用源是 null、调用失败会 reject，免得漏接其中一种结果 */
type LoadPlayback = NonNullable<CloudProvider['getOnlineMvPlayback']>

// 平台标识由插件 manifest 的 id 决定，取值集合运行时才知道，所以是 string。
// 选中态比较必须同时比 platform 与 id，光比 id 会跨平台撞车

export type OnlineMvPlayerMode = 'centered' | 'floating' | 'app-full'

/**
 * HydrogenMusic 自有的在线 MV 播放器状态。
 * 平台仅适配数据；所有来源共用这一份播放器，并与播放面板内的离线 MV互斥。
 */
export const useOnlineMvStore = defineStore('onlineMv', () => {
  const open = ref(false)
  const currentId = ref<string | null>(null)
  const currentPlatform = ref<string | null>(null)
  const title = ref('')
  const poster = ref<string | null>(null)
  const sources = ref<OnlineMvPlaybackVM['sources']>([])
  const loading = ref(false)
  const error = ref('')
  const mode = ref<OnlineMvPlayerMode>('centered')
  let requestGen = 0
  // 播放代次：每次 play（含同 MV 重试）递增，参与 <video> key 与媒体 error 身份。同 MV 原地重试时旧尝试的迟到 error 代次对不上即被丢弃，且 key 变化强制销毁重建旧媒体元素
  const playbackGen = ref(0)
  // 最近一次 play 的参数（非响应式）：媒体错误后"重试"走全新 play 流程重新取地址不复用旧 URL（可能正是过期才失败的）
  let lastPlayArgs: {
    platform: string
    summary: OnlineMvSummaryVM
    loadPlayback: LoadPlayback
  } | null = null

  // 这里不持有任何播放意图快照：打开 MV = 请播放器代用户按一次暂停，关闭 = 代他按回去，"要不要恢复"由播放器按自己那一个意图位裁决（见 playerStore 的 mvIntentRestore）。跨 store 各存一份快照会让交错操作读到过期的播放意图

  async function play(
    platform: string,
    summary: OnlineMvSummaryVM,
    loadPlayback: LoadPlayback,
  ) {
    const gen = ++requestGen
    playbackGen.value++
    lastPlayArgs = { platform, summary, loadPlayback }
    const player = usePlayerStore()
    const offlineMv = useOfflineMvStore()
    // 应用内同一时刻只允许一个 MV：在线 MV 抢占播放面板内的离线 MV。
    offlineMv.disable()
    if (!open.value) {
      // 代按暂停的作用域是播放器会话：只在 closed→open 执行一次。
      // 在线 MV 不自动切换，会话内切 MV 都是用户手动操作；用户点过歌曲播放就是明确要放，切 MV 不再暂停、不撤销他的叠加表态
      player.pauseForOnlineMv()
    }

    open.value = true
    currentPlatform.value = platform
    currentId.value = summary.id
    title.value = summary.name
    poster.value = summary.coverSmall
    sources.value = []
    loading.value = true
    error.value = ''
    mode.value = 'centered'
    void debugFileLog('online-mv', 'load-start', {
      generation: gen,
      platform,
    })

    // loadPlayback 真实 reject（Tauri/网络异常）不得让 loading 永挂：统一收敛为错误态，用户有文案有重试
    let result: OnlineMvPlaybackVM | null | undefined = null
    let loadError: unknown = null
    try {
      result = await loadPlayback(summary.id)
    } catch (e) {
      loadError = e
    }
    if (gen !== requestGen || currentPlatform.value !== platform || currentId.value !== summary.id || !open.value) {
      void debugFileLog('online-mv', 'load-stale', { generation: gen, platform })
      return
    }
    loading.value = false
    // 作废（登出、插件被停用）不是故障，不进错误日志；但地址确实没拿到，界面照样收在错误态，不让加载圈一直转
    if (result === undefined && loadError === null) {
      error.value = 'MV 播放地址获取失败'
      void debugFileLog('online-mv', 'load-voided', { generation: gen, platform })
      return
    }
    if (loadError !== null || !result || result.sources.length === 0) {
      error.value = 'MV 播放地址获取失败'
      void errorFileLog('online-mv', 'load-failed', {
        generation: gen,
        platform,
        // 插件调用失败交回来的是结构化对象，直接 String 只得到 [object Object]
        error: loadError === null ? 'empty-sources' : describePluginErrorForLog(loadError),
      })
      return
    }
    // 地址落地成功：清掉加载期间可能迟到写入的媒体错误，错误层不得残留
    error.value = ''
    title.value = result.title || summary.name
    poster.value = result.poster || summary.coverSmall
    sources.value = result.sources
    void debugFileLog('online-mv', 'load-ready', {
      generation: gen,
      platform,
      sourceCount: result.sources.length,
    })
  }

  /** 媒体元素实际播放失败（URL 失效/解码错误）：提升为用户可见错误态。
   * 由 OnlineMvPlayer 的 error 事件调用，携带事件所属的 MV 身份，A 的迟到 error 不得在切到 B 后污染 B（代次纪律）。
   * 返回事件是否属于当前播放：调用方按这个决定日志级别，旧元素销毁时的例行 error 不该以错误级留痕（那不是故障，是正常回收） */
  function reportMediaError(platform: string, mvId: string, generation: number): boolean {
    if (!open.value) return false
    if (
      currentPlatform.value !== platform
      || currentId.value !== mvId
      || generation !== playbackGen.value
    ) {
      void debugFileLog('online-mv', 'media-error-stale', { platform, mvId, generation })
      return false
    }
    loading.value = false
    error.value = 'MV 视频播放失败（地址失效或解码错误）'
    return true
  }

  /** 播放器自身初始化失败（非媒体错误）：文案与"地址失效"分开，重取地址救不了这类问题。
   * 身份检查同 reportMediaError，旧实例迟到的失败不污染当前 */
  function reportPlayerInitError(platform: string, mvId: string, generation: number): boolean {
    if (!open.value) return false
    if (
      currentPlatform.value !== platform
      || currentId.value !== mvId
      || generation !== playbackGen.value
    ) {
      void debugFileLog('online-mv', 'player-init-error-stale', { platform, mvId, generation })
      return false
    }
    loading.value = false
    error.value = 'MV 播放器初始化失败，请关闭后重试'
    return true
  }

  /** 错误态重试：全新 play 流程重新取地址（不复用旧 URL） */
  async function retry() {
    if (!lastPlayArgs || !open.value) return
    const { platform, summary, loadPlayback } = lastPlayArgs
    await play(platform, summary, loadPlayback)
  }

  function close() {
    requestGen++
    open.value = false
    currentId.value = null
    currentPlatform.value = null
    loading.value = false
    error.value = ''
    sources.value = []
    mode.value = 'centered'
    lastPlayArgs = null

    // 收尾无条件调：是否代用户按回播放由播放器自己裁决（只在这次暂停确实是它代按的、且期间用户没自己表过态时才恢复）
    usePlayerStore().onOnlineMvClosed()
  }

  function setMode(value: OnlineMvPlayerMode) {
    mode.value = value
  }

  return {
    open,
    currentId,
    currentPlatform,
    title,
    poster,
    sources,
    loading,
    error,
    mode,
    playbackGen,
    play,
    reportMediaError,
    reportPlayerInitError,
    retry,
    close,
    setMode,
  }
})
