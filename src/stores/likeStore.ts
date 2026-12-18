import { defineStore } from 'pinia'
import { computed, ref, watch } from 'vue'

import { backupAppData, loadAppData, saveAppData } from '@/services/appData'
import { registerFlush } from '@/services/flushRegistry'
import { describePluginErrorForLog } from '@/services/pluginHost'
import { usePluginRegistryStore } from '@/stores/pluginRegistryStore'
import type { CloudProvider } from '@/types/cloudProvider'
import type { LegacyLikeData, LikeData, LikeImportResult } from '@/types/like'
import type { CloudTrackSnapshot } from '@/types/track'
import type { Track } from '@/types/track'
import {
  isSafeObjectKey,
  isTrackKeyShape,
  refreshSnapshotPool,
  sanitizeSnapshotPool,
} from '@/utils/cloudSnapshot'
import { sourceOfKey, trackKey, type TrackKeySource } from '@/utils/trackKey'
import { errorFileLog } from '@/utils/debug'

// 喜欢是点一下就变的操作，连点几下也只写一次盘
const SAVE_DEBOUNCE_MS = 600

/** 云端曲目要留快照才能在插件不在场时显示，本地曲目的元数据在音乐库里，不重复存 */
type LikeInput = TrackKeySource & Partial<Omit<CloudTrackSnapshot, 'id' | 'source'>>

export const useLikeStore = defineStore('like', () => {
  const keys = ref<string[]>([])
  const cloudTracks = ref<Record<string, CloudTrackSnapshot>>({})

  // 导入会话嵌套深度与"这期间被用户取消掉的 key"。语义见 unlike 与 withImportSession
  let importDepth = 0
  const unlikedDuringImport = new Set<string>()

  let saveTimer: ReturnType<typeof setTimeout> | null = null
  let hydrated = false
  // 语义见 persist 内注释：排队目标去重，失败置 null 强制重写
  let lastQueuedJson: string | null = null
  let lastQueuedWrite: Promise<boolean> | null = null

  /** 最近一次落盘是否失败。喜欢是用户数据，存不下必须让用户看得见 */
  const saveFailed = ref(false)

  /** 启动读取失败（unavailable）＝本次会话喜欢真源不可信，session 恢复据此跳过来源对账 */
  const loadFailed = ref(false)

  /** 启动时数据被备份重置的告知文案。用户进到本地库 UI 时消费一次（弹全局通知后清空） */
  const recoveryNotice = ref<string | null>(null)

  /** 有效集就是名单本身，包成 Set 供查询；Set 保加入序，展示层反转即"最近喜欢在顶" */
  const likedKeys = computed(() => new Set(keys.value))

  const likedCount = computed(() => likedKeys.value.size)

  function isLiked(track: TrackKeySource | null | undefined): boolean {
    if (!track) return false
    return likedKeys.value.has(trackKey(track))
  }

  /** 切换喜欢状态，只给"点一下切换"的入口用 */
  function toggle(track: LikeInput): void {
    if (likedKeys.value.has(trackKey(track))) {
      unlike(track)
      return
    }
    like(track)
  }

  /**
   * 明确喜欢，幂等，与 unlike 对称。已在名单里的不挪位：没有状态转换就不重排播放队列。
   * 收藏面板的勾选确认走这条而不是 toggle：用户勾的是"要喜欢"这个目标状态，而 toggle 在状态已被异步导入改过的边缘情况下会反过来把它取消掉
   */
  function like(track: LikeInput): void {
    const key = trackKey(track)
    if (!keys.value.includes(key)) keys.value = [...keys.value, key]
    if (track.source !== 'local') rememberSnapshot(key, track)
  }

  /**
   * 批量喜欢按输入首次出现稳定去重。已有成员不挪位，新增成员整体追加到自然序末端，展示反转后就是整批按页面顺序插顶。返回真正新增的条数，已经在名单里的不计入。
   */
  function likeMany(tracks: LikeInput[]): number {
    const unique: Array<{ key: string; track: LikeInput }> = []
    const seen = new Set<string>()
    for (const track of tracks) {
      const key = trackKey(track)
      if (seen.has(key)) continue
      seen.add(key)
      unique.push({ key, track })
    }

    const existing = new Set(keys.value)
    const inserted = unique.filter(item => !existing.has(item.key))
    if (inserted.length > 0) keys.value = [...keys.value, ...inserted.map(item => item.key)]
    for (const { key, track } of unique) {
      if (track.source !== 'local') rememberSnapshot(key, track)
    }
    return inserted.length
  }

  /**
   * 明确取消喜欢，幂等。
   *
   * 喜欢列表里的"移除"走这条而不是 toggle：那个位置用户的意图是确定的，而 toggle 在状态已经被别处改过的边缘情况下会反过来把它加回去
   */
  function unlike(track: TrackKeySource): void {
    const key = trackKey(track)
    keys.value = keys.value.filter(k => k !== key)
    // 在途导入发出请求时还没有这次取消，回来时却会把它并回去（更早的请求盖掉更晚的意图）。
    // 记下来让在途的那几次跳过它，导入全部结束即清空，这不是墓碑，取消之后用户再点一次导入照样能把它带回来
    if (importDepth > 0) unlikedDuringImport.add(key)
  }

  /** 云端曲目的展示信息只在喜欢的那一刻拍一次，之后不跟着平台数据更新 */
  function rememberSnapshot(key: string, track: LikeInput): void {
    if (cloudTracks.value[key]) return
    cloudTracks.value[key] = {
      id: track.id,
      source: track.source,
      title: track.title ?? '',
      artist: track.artist ?? '',
      album: track.album ?? '',
      duration: track.duration ?? 0,
      coverUrl: track.coverUrl ?? '',
      artists: track.artists ?? [],
      albumInfo: track.albumInfo ?? null,
      qualitySr: track.qualitySr,
      playable: track.playable,
      unplayableReason: track.unplayableReason ?? null,
    }
  }

  /**
   * 数据刷新：用插件新查到的曲目覆盖快照池里的同 key 条目。只刷新已存在的，名单一个字不动，刷新的是"信息"不是"成员"
   */
  function refreshSnapshots(tracks: Track[]): number {
    const result = refreshSnapshotPool(cloudTracks.value, tracks)
    if (result.updated > 0) cloudTracks.value = result.pool
    return result.updated
  }

  /**
   * 有效喜欢里的云端曲目，键是 trackKey 值是快照里的曲名与歌手。数据刷新按这份集合去查曲目详情，曲名歌手是给报告用的：刷不到的那几首要点名，光有键没法读。
   *
   * 取的是名单而不是快照池的键：这个池只增不减（取消喜欢不删快照），拿池当集合会让刷新去查一首用户早就取消、界面上根本看不到的歌，然后把它报进"这几首不可播"
   */
  function cloudMembers(): Map<string, { title: string; artist: string }> {
    const members = new Map<string, { title: string; artist: string }>()
    for (const key of likedKeys.value) {
      if (sourceOfKey(key) === 'local') continue
      const snapshot = cloudTracks.value[key]
      if (snapshot) members.set(key, { title: snapshot.title, artist: snapshot.artist })
    }
    return members
  }

  /**
   * 从插件导入一次云端喜欢列表，只合并不删，走的就是批量喜欢那条入口。
   *
   * 云端永不写回，所以这个方向是单向的：读进来，然后本地说了算。
   * merged 是真正新增的条数，第二次导入没新歌就是 0，不是拿回来多少报多少。
   *
   * voided 与 merged=0 必须分开：前者是这次调用作废（插件被停用/卸载，契约见 getLikedTracks 的 null 语义），后者是真的读到了一份没有新歌的列表。混成一个会让"读取中断"被报成"都已存在"，那是一句假话
   */
  async function importFrom(provider: CloudProvider): Promise<LikeImportResult> {
    if (!provider.loggedIn) return { status: 'failed' }
    if (!provider.getLikedTracks) return { status: 'failed' }
    // 单独调用时自己开一次会话；已经在会话里就沿用外层那次
    const standalone = importDepth === 0
    if (standalone) importDepth += 1
    try {
      const tracks = await provider.getLikedTracks()
      if (tracks === null) return { status: 'voided' }
      // 发出请求时还没有的取消意图，回来时不能被这次导入盖掉
      const fresh = unlikedDuringImport.size === 0
        ? tracks
        : tracks.filter(track => !unlikedDuringImport.has(trackKey(track)))
      return { status: 'merged', count: likeMany(fresh) }
    } catch (error) {
      void errorFileLog('like', 'import-failed', {
        plugin: provider.platformId,
        error: describePluginErrorForLog(error),
      })
      return { status: 'failed' }
    } finally {
      if (standalone) endImportSession()
    }
  }

  /**
   * 一次"导入"用户动作的边界。多插件是串行 await 的，用在途计数当边界会在插件之间归零：A 回来时清空，用户在 A 在途时的取消就挡不住随后才发出的 B。
   * 取消意图该盖住的是整个用户动作，而不是其中某一次网络请求。
   *
   * 收成一个作用域函数而不是 begin/end 一对：调用方漏掉 end 就等于把这批取消意图变成永久墓碑，挡住用户之后主动发起的导入
   */
  async function withImportSession<T>(run: () => Promise<T>): Promise<T> {
    importDepth += 1
    try {
      return await run()
    } finally {
      endImportSession()
    }
  }

  function endImportSession(): void {
    importDepth -= 1
    // 会话结束这批取消意图就完成使命了，留着会挡住用户之后主动发起的导入
    if (importDepth === 0) unlikedDuringImport.clear()
  }

  /**
   * 喜欢列表里的云端曲目，转成 Track 形状供列表复用。
   *
   * 插件被停用或卸载之后条目仍然保留，只是标成不可用（压暗不可播），喜欢是本地数据，不该因为某个插件不在了就凭空少几条
   */
  const likedCloudTracks = computed<Track[]>(() => {
    const registry = usePluginRegistryStore()
    const usable = new Set(registry.usable.map(p => p.id))
    const result: Track[] = []
    for (const key of likedKeys.value) {
      const snapshot = cloudTracks.value[key]
      if (!snapshot) continue
      result.push({
        id: snapshot.id,
        title: snapshot.title,
        artist: snapshot.artist,
        album: snapshot.album,
        duration: snapshot.duration,
        coverUrl: snapshot.coverUrl,
        filePath: '',
        source: snapshot.source,
        unavailable: usable.has(snapshot.source) ? undefined : 'missing',
        // 老快照没有这几个字段，缺了就是跳不动/标签少一段而不是崩
        artists: snapshot.artists ?? [],
        albumInfo: snapshot.albumInfo ?? null,
        qualitySr: snapshot.qualitySr,
        playable: snapshot.playable,
        unplayableReason: snapshot.unplayableReason ?? null,
      })
    }
    return result
  })

  // ── 持久化 ──

  function snapshotData(): LikeData {
    return {
      version: 2,
      keys: keys.value,
      cloudTracks: cloudTracks.value,
    }
  }

  function persist(): Promise<boolean> {
    if (!hydrated) return Promise.resolve(false)
    const json = JSON.stringify(snapshotData())
    // 去重基准是"最后已排队的写入目标"：状态 A→B→A 时 B 还在保存队列里，只跟已完成的 A 比对会跳过回写，排队的 B 最后落盘，磁盘和内存就分家了。
    // 命中在途写入时跟那次的结果走，flush 也能等到真实落盘
    if (json === lastQueuedJson && lastQueuedWrite) return lastQueuedWrite
    lastQueuedJson = json
    // 排队 payload 用提交时刻的不可变拷贝，写盘内容不随后续修改漂移
    const write: Promise<boolean> = saveAppData('like', JSON.parse(json) as LikeData).then(ok => {
      // 失败回退基线按写入身份判断而不是比内容：状态 A→B→A 时两个 A 内容相同但代次不同，更早的 A 失败不能替最新在途的 A 作废基线（会引来一次多余重写）
      if (!ok && lastQueuedWrite === write) lastQueuedJson = null
      saveFailed.value = !ok
      if (!ok) void errorFileLog('like', 'save-failed', { liked: keys.value.length })
      return ok
    })
    lastQueuedWrite = write
    return write
  }

  /**
   * version 1 的三段结构（云端桶 / added / 墓碑）折成一份名单，一次性迁移。
   *
   * 顺序按旧的有效集口径还原，保住用户现有的"最近喜欢在顶"排布：桶按 syncedAt 排（同时刻按桶键兜底，对象键序经 Rust JSON 往返会被按键名重排，不能当顺序用），重复键取最后出现的位置，最后减墓碑。折完墓碑就不存在了，以后重新导入会把取消过的歌带回来，那是预期的。结构非法仍按损坏走备份重置，不静默迁出一份缺斤少两的名单
   */
  function migrateLegacy(data: Record<string, unknown>): LikeData | 'malformed' {
    if (!data.cloudBases || typeof data.cloudBases !== 'object' || Array.isArray(data.cloudBases)) return 'malformed'
    if (!Array.isArray(data.added) || data.added.some(k => typeof k !== 'string')) return 'malformed'
    if (!Array.isArray(data.removed) || data.removed.some(k => typeof k !== 'string')) return 'malformed'
    const cloudTracks = sanitizeSnapshotPool(data.cloudTracks)
    if (cloudTracks === 'malformed') return 'malformed'

    const buckets: Array<[string, LegacyLikeData['cloudBases'][string]]> = []
    for (const [bucket, value] of Object.entries(data.cloudBases)) {
      // 桶键是 插件:账号，撞上原型属性名只可能是外部改坏，直接丢桶（安全方向）
      if (!isSafeObjectKey(bucket)) continue
      if (!value || typeof value !== 'object' || Array.isArray(value)) return 'malformed'
      const bucketValue = value as Record<string, unknown>
      if (!Array.isArray(bucketValue.keys) || bucketValue.keys.some(k => typeof k !== 'string')
        || typeof bucketValue.syncedAt !== 'string') {
        return 'malformed'
      }
      buckets.push([bucket, {
        keys: (bucketValue.keys as string[]).filter(isTrackKeyShape),
        syncedAt: bucketValue.syncedAt,
      }])
    }
    buckets.sort(([ka, a], [kb, b]) =>
      a.syncedAt < b.syncedAt ? -1 : a.syncedAt > b.syncedAt ? 1 : ka < kb ? -1 : ka > kb ? 1 : 0)

    // delete 再 add 把重复键挪到末端：Set.add 对已有键是无操作，不删先前位置的话"取消再重新喜欢"会停在最早的导入位置
    const merged = new Set<string>()
    for (const [, base] of buckets) {
      for (const key of base.keys) {
        merged.delete(key)
        merged.add(key)
      }
    }
    for (const key of (data.added as string[]).filter(isTrackKeyShape)) {
      merged.delete(key)
      merged.add(key)
    }
    for (const key of data.removed as string[]) merged.delete(key)
    return { version: 2, keys: sanitizeKeys([...merged], cloudTracks), cloudTracks }
  }

  /**
   * 名单键的清洗，口径与 playlistStore 的成员清洗一致。
   *
   * trackKey 形状非法的键（原型属性名/空段）会让 likedCloudTracks 从对象原型链上读出函数造出假曲目；云端键还必须有快照撑着，孤儿键的条目在列表里根本画不出来（likedCloudTracks 与 likedQueueTracks 都跳过它），却照样计进 likedCount、让心形显示成已喜欢，正常 UI 里找不到它也就取消不掉
   */
  function sanitizeKeys(raw: string[], cloudTracks: LikeData['cloudTracks']): string[] {
    return [...new Set(raw)].filter(key => isTrackKeyShape(key)
      && (sourceOfKey(key) === 'local' || Object.prototype.hasOwnProperty.call(cloudTracks, key)))
  }

  /**
   * 结构校验，口径与 playlistStore 对齐：文件是应用自己写的，结构对不上=外部改坏，备份后重置；version 更高是别的程序版本写的，读不懂不能拿空状态覆盖
   */
  function sanitizeData(raw: unknown): LikeData | 'malformed' | 'foreign-version' {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'malformed'
    const data = raw as Record<string, unknown>
    if (data.version === 1) return migrateLegacy(data)
    if (data.version !== 2) return 'foreign-version'
    if (!Array.isArray(data.keys) || data.keys.some(k => typeof k !== 'string')) return 'malformed'
    const cloudTracks = sanitizeSnapshotPool(data.cloudTracks)
    if (cloudTracks === 'malformed') return 'malformed'
    return {
      version: 2,
      keys: sanitizeKeys(data.keys as string[], cloudTracks),
      cloudTracks,
    }
  }

  /** 启动加载（main.ts bootstrap 调用） */
  async function hydrate(): Promise<void> {
    // 重置类分支（corrupt / 备份成功的 malformed / foreign-version）置位：原文件已被改名挪走，原位置空着，而空状态就是各 ref 的初始值不会触发 watcher 写盘，末尾要主动写一版规范文件，不然正常退出前崩溃会让下次启动静默当成首次使用
    let resetPending = false
    const result = await loadAppData<LikeData>('like')
    if (result.status === 'unavailable') {
      // 读不出来时不进入可保存态：退出 flush 不能拿空列表把原文件覆盖掉。
      // saveFailed 让 UI 说明本次会话的喜欢改动不会保存
      saveFailed.value = true
      loadFailed.value = true
      return
    }
    if (result.status === 'corrupt') {
      // Rust 已把非法 JSON 改名隔离保留现场（时间戳命名），这里补用户可见的告知
      const backup = result.backup ?? '数据目录中的 .corrupt 文件'
      recoveryNotice.value = `喜欢数据文件损坏，原文件已备份为 ${backup}，喜欢列表已重置`
      resetPending = true
    } else if (result.status === 'loaded') {
      const data = sanitizeData(result.data)
      if (data === 'malformed' || data === 'foreign-version') {
        // 原文件改名备份放一边（名单与快照不能说没就没），重置后正常可写。
        // 版本进标签前按字面校验，规则与 playlistStore 相同
        const version = result.data && typeof result.data === 'object'
          ? (result.data as { version?: unknown }).version
          : undefined
        const label = data === 'foreign-version'
          ? (typeof version === 'number' && /^[0-9]{1,9}$/.test(String(version)) ? `v${version}` : 'unknown-version')
          : 'invalid'
        const backup = await backupAppData('like', label)
        if (backup === null) {
          // 备份不了就不动原文件：只读会话，真源也不可信
          saveFailed.value = true
          loadFailed.value = true
          void errorFileLog('like', 'backup-failed', { reason: data })
          return
        }
        void errorFileLog('like', data === 'foreign-version' ? 'foreign-version-backed-up' : 'malformed-backed-up', { backup })
        recoveryNotice.value = data === 'foreign-version'
          ? `喜欢数据来自更新的程序版本，无法读取，原文件已备份为 ${backup}，喜欢列表已重置`
          : `喜欢数据结构损坏，原文件已备份为 ${backup}，喜欢列表已重置`
        resetPending = true
      } else {
        keys.value = data.keys
        cloudTracks.value = data.cloudTracks
        // 这里不种去重基线：sanitize 的归一化回填与清洗是读入边界的一次性迁移，把结果登记成"已落盘"会让写回被内容去重跳过，磁盘永远停在旧格式、每次启动重复清洗。留空基线后迁移结果由启动后的首个防抖周期落盘（上面的赋值已把 watcher 排进微任务队列，回调跑时 hydrated 已置位，这个"启动后 600ms 自动写一次"是预期行为：迁移越早落盘越不怕中途崩溃），提前退出也有 flush 兜底
      }
    }
    hydrated = true
    registerFlush('like', flush)
    // 重置是一次性事件，立即写不走防抖：越早落盘越不怕中途崩溃
    if (resetPending) void persist()
  }

  watch([keys, cloudTracks], () => {
    if (!hydrated) return
    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = setTimeout(() => { void persist() }, SAVE_DEBOUNCE_MS)
  }, { deep: true })

  /** 退出前 flush：取消防抖立即落盘 */
  function flush(): Promise<boolean> {
    if (saveTimer) {
      clearTimeout(saveTimer)
      saveTimer = null
    }
    return persist()
  }

  return {
    likedKeys,
    likedCount,
    likedCloudTracks,
    saveFailed,
    loadFailed,
    recoveryNotice,
    isLiked,
    toggle,
    like,
    likeMany,
    unlike,
    importFrom,
    withImportSession,
    refreshSnapshots,
    cloudMembers,
    hydrate,
    flush,
  }
})
