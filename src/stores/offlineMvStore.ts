import { defineStore } from 'pinia'
import { ref, watch } from 'vue'
import { convertFileSrc } from '@tauri-apps/api/core'
import { trackKey, type TrackKeySource } from '@/utils/trackKey'
import { loadAppData, saveAppData } from '@/services/appData'
import { registerFlush } from '@/services/flushRegistry'
import type { OfflineMvData, OfflineMvTimingSegment } from '@/types/offlineMv'

// 离线 MV 映射持久化防抖：时间轴编辑是连续操作，1s 静默后整包写 data/mv.json
const SAVE_DEBOUNCE_MS = 1000

export const useOfflineMvStore = defineStore('offlineMv', () => {
  // 所有曲目的离线 MV 数据（用户创作数据，持久化到稳定契约 data/mv.json），key = trackKey。
  // 对外接口一律收 Track 形状的对象、内部算 key，调用方拿不到裸键，传错无从发生
  const entriesByTrack = ref<Record<string, OfflineMvData>>({})

  let saveTimer: ReturnType<typeof setTimeout> | null = null
  let hydrated = false

  // 最近一次持久化是否失败（离线 MV 是用户创作数据，保存失败必须可见，不能只写 console）
  const saveFailed = ref(false)

  // 播放侧可见错误（seek 收敛失败/媒体解码错误）：编辑面板展示，不只进 debug log。
  // 由 OfflineMvPlayer 设置与清除（成功播放/会话重建时清空）
  const playbackError = ref<string | null>(null)

  /** 启动加载（main.ts bootstrap 调用）。只持久化映射，播放运行态不落盘 */
  async function hydrate() {
    // "mv" 是已发布的 data/mv.json 文件键，不随代码命名迁移。
    const result = await loadAppData<Record<string, OfflineMvData>>('mv')
    if (result.status === 'unavailable') {
      // 用户创作数据读取失败（临时 IO 错误/隔离失败）：不进入可保存状态，退出 flush 不得把空映射写回覆盖原文件（Rust 侧写禁是第二道防线）。
      // saveFailed 让编辑器红字可见，用户知道本次会话 MV 数据不可用且不会保存
      saveFailed.value = true
      return
    }
    // missing/corrupt（已隔离）用空初始值；loaded 用文件数据
    if (result.status === 'loaded' && result.data && typeof result.data === 'object') {
      entriesByTrack.value = result.data
      lastSavedJson = JSON.stringify(result.data)
    }
    hydrated = true
    registerFlush('offlineMv', flush)
  }

  // 最后一次成功落盘的内容。防抖 persist 前先比对，内容没变就不再写：不然候选事务成功落盘后，提交内存又触发 deep watch 再存一遍，纯重复 I/O，而且这次重复保存要是失败了，用户会同时看到"导入完成"和"保存失败"，其实数据早就落好了
  let lastSavedJson: string | null = null

  async function persistPayload(payload: Record<string, OfflineMvData>): Promise<boolean> {
    const json = JSON.stringify(payload)
    if (json === lastSavedJson) {
      saveFailed.value = false // 盘上就是这份内容，之前的失败态已经不成立了，清除失败态红字
      return true
    }
    const ok = await saveAppData('mv', payload)
    if (ok) lastSavedJson = json
    saveFailed.value = !ok
    return ok
  }

  /** mv.json 的所有写入都必须走这里进 commitChain，包括防抖 persist：链外写入会带着旧快照排进 appData 队列，要是排在候选事务后面、又赶上 flush 因内容去重跳过，最后落盘的就是旧快照，刚提交的导入直接被盖掉 */
  function persistQueued(): Promise<boolean> {
    const run = commitChain.then(async () => {
      if (!hydrated) return false
      return persistPayload(entriesByTrack.value)
    })
    commitChain = run.then(() => undefined, () => undefined)
    return run
  }

  // 映射任何变化（含 timing 内部编辑）→ 防抖持久化；hydrate 前的赋值不触发
  watch(entriesByTrack, () => {
    if (!hydrated) return
    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = setTimeout(() => { void persistQueued() }, SAVE_DEBOUNCE_MS)
  }, { deep: true })

  /** 退出前/关键节点 flush：取消防抖，立即持久化当前离线 MV 映射。
   * 同样排进 commitChain 尾部执行：快照必须在所有在途候选事务把内存改完之后再拍。
   * 返回本次落盘是否成功（未 hydrate=不可保存态返回 false） */
  function flush(): Promise<boolean> {
    if (saveTimer) {
      clearTimeout(saveTimer)
      saveTimer = null
    }
    return persistQueued()
  }

  // 当前播放状态（运行态，不持久化）
  const segmentActive = ref(false)
  const activeSegment = ref<OfflineMvTimingSegment | null>(null)
  // 离线 MV 全屏模式：false 时面板隐藏只剩视频，左上角出现迷你播放器
  const playerPanelVisible = ref(true)
  // 离线 MV 总开关：用户可通过左键 MV 按钮切换
  const enabled = ref(false)

  /** 只结束当前覆盖段的视频显示，不改变用户设置的 MV 总开关。 */
  function stopActiveSegment() {
    segmentActive.value = false
    activeSegment.value = null
    playerPanelVisible.value = true
  }

  /** 关闭离线 MV 总开关，供用户主动关闭和在线 MV 抢占复用。普通切歌不调用。 */
  function disable() {
    enabled.value = false
    stopActiveSegment()
  }

  function getForTrack(track: TrackKeySource): OfflineMvData | null {
    return entriesByTrack.value[trackKey(track)] ?? null
  }

  function getVideoSourceForTrack(track: TrackKeySource): string | null {
    const entry = entriesByTrack.value[trackKey(track)]
    if (!entry) return null
    return convertFileSrc(entry.videoPath)
  }

  function saveForTrack(track: TrackKeySource, videoPath: string, timing: OfflineMvTimingSegment[]) {
    const key = trackKey(track)
    entriesByTrack.value[key] = { trackKey: key, videoPath, timing }
  }

  // 提交要排队：两首歌同时导入时如果各自提前抓整表快照当候选，后落盘的旧快照会把先提交的条目盖掉（丢失更新）。
  // 所以候选推迟到轮到自己执行时再构造，那时前一个事务已经把内存改完了。
  let commitChain: Promise<unknown> = Promise.resolve()

  /**
   * 导入专用候选事务，"成功才动数据"落到持久化层：排队执行，轮到时基于最新内存构造候选快照，先写盘，写成了才改内存。
   * 失败或中途退出时内存零变动，旧视频旧轴完好，也不会有"失败候选躺在内存里被后续保存顺带落盘"这种事。
   * 成功后只把自己的条目合并进当前内存，不拿候选整表覆盖，不然写盘那几百毫秒里用户删掉的其他 MV 会被快照复活；此时盘上的候选和内存有点分歧，没关系，deep watch 的防抖持久化马上会把最新内存写回去。
   */
  function commitForTrack(
    track: TrackKeySource,
    videoPath: string,
    timing: OfflineMvTimingSegment[],
  ): Promise<boolean> {
    const run = commitChain.then(async () => {
      if (!hydrated) return false // 不可保存态（启动 unavailable）：直接失败，不动内存
      const key = trackKey(track)
      const entry = { trackKey: key, videoPath, timing }
      const candidate = { ...entriesByTrack.value, [key]: entry }
      const ok = await persistPayload(candidate)
      if (ok) {
        entriesByTrack.value = { ...entriesByTrack.value, [key]: entry }
      }
      return ok
    })
    commitChain = run.then(() => undefined, () => undefined)
    return run
  }

  function removeForTrack(track: TrackKeySource) {
    delete entriesByTrack.value[trackKey(track)]
  }

  function addTimingSegment(track: TrackKeySource, segment: OfflineMvTimingSegment) {
    const entry = entriesByTrack.value[trackKey(track)]
    if (!entry) return
    entry.timing.push(segment)
    entry.timing.sort((a, b) => a.start - b.start)
  }

  function removeTimingSegment(track: TrackKeySource, index: number) {
    const entry = entriesByTrack.value[trackKey(track)]
    if (!entry) return
    entry.timing.splice(index, 1)
  }

  // 同步检查：当前播放进度是否在某个时间段内
  function resolveAtTime(seek: number, track: TrackKeySource): { play: boolean; videoTime: number; segment: OfflineMvTimingSegment | null } {
    const entry = entriesByTrack.value[trackKey(track)]
    if (!entry || entry.timing.length === 0) {
      return { play: false, videoTime: 0, segment: null }
    }

    for (const seg of entry.timing) {
      if (seek >= seg.start && seek < seg.end) {
        const videoTime = seg.videoTiming + (seek - seg.start)
        return { play: true, videoTime, segment: seg }
      }
    }

    return { play: false, videoTime: 0, segment: null }
  }

  return {
    entriesByTrack,
    saveFailed,
    playbackError,
    segmentActive,
    activeSegment,
    playerPanelVisible,
    enabled,
    hydrate,
    flush,
    getForTrack,
    getVideoSourceForTrack,
    saveForTrack,
    commitForTrack,
    removeForTrack,
    addTimingSegment,
    removeTimingSegment,
    resolveAtTime,
    stopActiveSegment,
    disable,
  }
})
