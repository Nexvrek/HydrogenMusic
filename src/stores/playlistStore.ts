import { defineStore } from 'pinia'
import { computed, ref, watch } from 'vue'
import { convertFileSrc } from '@tauri-apps/api/core'

import { backupAppData, loadAppData, saveAppData } from '@/services/appData'
import { registerFlush } from '@/services/flushRegistry'
import { usePluginRegistryStore } from '@/stores/pluginRegistryStore'
import { useLibraryStore } from '@/stores/libraryStore'
// 与 playerStore 互相引用（它恢复队列查歌单、这里查单曲曲绘门面）：都是函数体内延迟调用，模块求值期不碰对方绑定，循环 import 安全
import { usePlayerStore } from '@/stores/playerStore'
import type { PlaylistData, PlaylistRecord } from '@/types/playlist'
import { LIBRARY_PLAYLIST_ID, LIKED_PLAYLIST_ID, RESERVED_PLAYLIST_IDS } from '@/types/playlist'
import type { CloudTrackSnapshot, Track } from '@/types/track'
import {
  isSafeObjectKey,
  isTrackKeyShape,
  refreshSnapshotPool,
  sanitizeSnapshotPool,
  toCloudSnapshot,
} from '@/utils/cloudSnapshot'
import { errorFileLog } from '@/utils/debug'
import { sourceOfKey, trackKey } from '@/utils/trackKey'

// 增删歌与排序都是点一下就变的操作，连点几下也只写一次盘
const SAVE_DEBOUNCE_MS = 600

export const usePlaylistStore = defineStore('playlist', () => {
  const playlists = ref<PlaylistRecord[]>([])
  const cloudTracks = ref<Record<string, CloudTrackSnapshot>>({})
  // 'liked'/'library' 表示选中内置歌单（喜欢/本地歌曲）；用户歌单是 uuid，撞不上保留值。
  // 首屏默认落在本地歌曲：新用户进来先看到自己的整个音乐库，不是空的喜欢列表。
  // 选中态是运行痕迹不进歌单数据文件（切 chip 不该重写整个 playlists.json），跨重启恢复由 sessionStore 负责（收集/校验/回退都在那边）
  const activeId = ref<string>(LIBRARY_PLAYLIST_ID)

  let saveTimer: ReturnType<typeof setTimeout> | null = null
  let hydrated = false
  // 去重基准是"最后已排队的写入目标"，不是"最后已完成的写入"：状态 A→B→A 时 B 还在保存队列里，若只跟已完成的 A 比对会跳过回写，排队的 B 最后落盘，磁盘和内存就分家了。失败时置 null 强制下次重写
  let lastQueuedJson: string | null = null
  let lastQueuedWrite: Promise<boolean> | null = null

  /** 最近一次落盘是否失败。歌单是用户数据，存不下必须让用户看得见 */
  const saveFailed = ref(false)

  /** 启动读取失败（unavailable）＝本次会话歌单真源不可信。
   * session 恢复要据此区分"歌单确认不存在"与"本次没读出来"，后者不能触发幽灵歌单裁决把播放上下文清掉 */
  const loadFailed = ref(false)

  /** 启动时数据被备份重置的告知文案。用户进到歌单 UI 时消费一次（弹全局通知后清空） */
  const recoveryNotice = ref<string | null>(null)

  const activePlaylist = computed(
    () => playlists.value.find(p => p.id === activeId.value) ?? null,
  )

  function findPlaylist(id: string): PlaylistRecord | null {
    return playlists.value.find(p => p.id === id) ?? null
  }

  /** 新歌单插到最左。横条入口默认直接选中；收藏面板可明确要求只创建不切背景页。 */
  function create(name: string, options: { activate?: boolean } = {}): string | null {
    const trimmed = name.trim()
    if (trimmed === '') return null
    const record: PlaylistRecord = {
      id: crypto.randomUUID(),
      name: trimmed,
      coverPath: null,
      keys: [],
      createdAt: new Date().toISOString(),
    }
    playlists.value = [record, ...playlists.value]
    if (options.activate !== false) activeId.value = record.id
    return record.id
  }

  function remove(id: string): void {
    // 喜欢/本地歌曲是常驻内置歌单，删除入口在 UI 就不存在，这里再兜一道
    if (RESERVED_PLAYLIST_IDS.includes(id)) return
    const removedRecord = findPlaylist(id)
    playlists.value = playlists.value.filter(p => p.id !== id)
    // 删掉当前选中的歌单后回到横条最左，最左永远是喜欢
    if (activeId.value === id) activeId.value = LIKED_PLAYLIST_ID
    if (removedRecord) for (const key of removedRecord.keys) pruneSnapshot(key)
  }

  /** 重命名。名字纯展示身份靠 uuid，允许重名；空名视为取消不落改动 */
  function rename(id: string, name: string): void {
    const playlist = findPlaylist(id)
    const trimmed = name.trim()
    if (!playlist || trimmed === '') return
    playlist.name = trimmed
  }

  /** 自定义封面：存原始路径（持久化跨会话有效），显示时经 coverOf 转 asset URL；null 清除，回退到歌单内最新歌曲封面 */
  function setCover(id: string, path: string | null): void {
    const playlist = findPlaylist(id)
    if (playlist) playlist.coverPath = path
  }

  /** 横条右键的四个排序动作。delta 移动一格，'start'/'end' 移到两端 */
  function move(id: string, target: -1 | 1 | 'start' | 'end'): void {
    const index = playlists.value.findIndex(p => p.id === id)
    if (index < 0) return
    const next = [...playlists.value]
    const [record] = next.splice(index, 1)
    if (target === 'start') next.unshift(record)
    else if (target === 'end') next.push(record)
    else {
      const to = Math.min(Math.max(index + target, 0), next.length)
      next.splice(to, 0, record)
    }
    playlists.value = next
  }

  /** 插顶序：新加的歌排在歌单最前（与喜欢视图"最近在顶"同构，不支持手动排曲）。
   * 重复加同一首是无效操作，只报结果不改状态 */
  function addTrack(id: string, track: Track): 'added' | 'exists' | 'missing' {
    const result = addTracks(id, [track])
    if (result.status === 'missing') return 'missing'
    return result.added === 0 ? 'exists' : 'added'
  }

  /**
   * 批量插顶先按首次出现稳定去重，整批页面顺序原样放到旧成员之前，旧成员不挪位。
   * 目标不存在时在构造任何快照之前返回，调用方可以把它当原子失败。
   */
  function addTracks(id: string, tracks: Track[]): { status: 'ok'; added: number } | { status: 'missing'; added: 0 } {
    const playlist = findPlaylist(id)
    if (!playlist) return { status: 'missing', added: 0 }

    const unique: Array<{ key: string; track: Track }> = []
    const seen = new Set<string>()
    for (const track of tracks) {
      const key = trackKey(track)
      if (seen.has(key)) continue
      seen.add(key)
      unique.push({ key, track })
    }

    const existing = new Set(playlist.keys)
    const inserted = unique.filter(item => !existing.has(item.key))
    playlist.keys = [...inserted.map(item => item.key), ...playlist.keys]

    // 快照池沿用单曲入口的规则：云端只在首次收藏时拍，本地不拍。
    const nextCloudTracks = { ...cloudTracks.value }
    for (const { key, track } of unique) {
      if (track.source !== 'local' && !nextCloudTracks[key]) nextCloudTracks[key] = toCloudSnapshot(track)
    }
    cloudTracks.value = nextCloudTracks
    return { status: 'ok', added: inserted.length }
  }

  function removeTrack(id: string, key: string): void {
    const playlist = findPlaylist(id)
    if (!playlist || !playlist.keys.includes(key)) return
    playlist.keys = playlist.keys.filter(k => k !== key)
    pruneSnapshot(key)
  }

  /** 快照池是共享的，最后一个引用它的歌单放手后才删 */
  function pruneSnapshot(key: string): void {
    if (!cloudTracks.value[key]) return
    const used = playlists.value.some(p => p.keys.includes(key))
    if (!used) {
      const next = { ...cloudTracks.value }
      delete next[key]
      cloudTracks.value = next
    }
  }

  /**
   * 解析歌单曲目为可播放的 Track 列表，按 keys 序（最近加入在顶）。
   * 本地曲目从音乐库现取：本地库是唯一管理器，库里删了这里就不显示（keys 保留，重新扫描回库自动恢复，与喜欢视图同语义）。
   * 云端曲目吃快照，插件不在场标 missing 压暗（映射逻辑与 likeStore.likedCloudTracks 同构）
   */
  function tracksOf(id: string): Track[] {
    const playlist = findPlaylist(id)
    if (!playlist) return []
    const library = useLibraryStore()
    const registry = usePluginRegistryStore()
    const byKey = new Map(library.tracks.map(t => [trackKey(t), t]))
    const usable = new Set(registry.usable.map(p => p.id))
    const result: Track[] = []
    for (const key of playlist.keys) {
      const local = byKey.get(key)
      if (local) {
        result.push(local)
        continue
      }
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
        artists: snapshot.artists ?? [],
        albumInfo: snapshot.albumInfo ?? null,
        qualitySr: snapshot.qualitySr,
        playable: snapshot.playable,
        unplayableReason: snapshot.unplayableReason ?? null,
      })
    }
    return result
  }

  const activeTracks = computed(() => tracksOf(activeId.value))

  /** 这个 key 出现在几个用户歌单里。移除本地歌时的影响面提示用它 */
  function countContaining(key: string): number {
    return playlists.value.filter(p => p.keys.includes(key)).length
  }

  /**
   * 批量导入成一个新歌单（云端歌单导入/拖拽导入这类入口的统一落点）。
   * 先按首次出现稳定去重再倒序入顶：来源列表含重复条目时直接倒序会保留末次位置，显示顺序就和来源对不上了。
   *
   * 导入即克隆，不记云端来源：本地歌单不认识云端歌单，同一个云端歌单导两次就是两个各过各的本地歌单，名字只用来区分是从哪导入的
   */
  function importTracks(name: string, tracks: Track[]): string | null {
    const trimmed = name.trim()
    if (trimmed === '') return null

    // 记录与成员一次替换进响应式状态，外部永远看不到先创建出来的空歌单。
    const record: PlaylistRecord = {
      id: crypto.randomUUID(),
      name: trimmed,
      coverPath: null,
      keys: [],
      createdAt: new Date().toISOString(),
    }
    const seen = new Set<string>()
    const unique = tracks.filter(track => {
      const key = trackKey(track)
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    record.keys = unique.map(trackKey)
    const nextCloudTracks = { ...cloudTracks.value }
    for (const track of unique) {
      const key = trackKey(track)
      if (track.source !== 'local' && !nextCloudTracks[key]) nextCloudTracks[key] = toCloudSnapshot(track)
    }
    cloudTracks.value = nextCloudTracks
    playlists.value = [record, ...playlists.value]
    activeId.value = record.id
    return record.id
  }

  /**
   * 数据刷新：用插件新查到的曲目覆盖快照池里的同 key 条目（只刷新已存在的，不新增成员，keys 一个字不动，刷新的是"信息"不是"成员"）
   */
  function refreshSnapshots(tracks: Track[]): number {
    const result = refreshSnapshotPool(cloudTracks.value, tracks)
    if (result.updated > 0) cloudTracks.value = result.pool
    return result.updated
  }

  /**
   * 全部歌单里的云端成员，键是 trackKey 值是快照里的曲名与歌手。数据刷新按这份集合去查曲目详情，曲名歌手是给报告用的：刷不到的那几首要点名，光有键没法读。
   *
   * 取的是成员而不是快照池的键：池只增不减（remove/removeTrack 之外没人修剪，启动读入的孤儿也不清），拿池当集合会让刷新去查一首用户早就从歌单里删掉、界面上根本看不到的歌，然后把它报进"这几首不可播"
   */
  function cloudMembers(): Map<string, { title: string; artist: string }> {
    const members = new Map<string, { title: string; artist: string }>()
    for (const playlist of playlists.value) {
      for (const key of playlist.keys) {
        if (sourceOfKey(key) === 'local' || members.has(key)) continue
        const snapshot = cloudTracks.value[key]
        if (snapshot) members.set(key, { title: snapshot.title, artist: snapshot.artist })
      }
    }
    return members
  }

  /**
   * 横条 chip 的封面：歌单自定义封面优先，其次歌单内最近加入的一首有曲绘的歌（插顶序，从头往后找第一个就是最新），都没有返回 null 由 UI 落到首字块。
   * 单曲曲绘走 playerStore.coverFor 统一门面：用户给单曲设置的自定义曲绘优先于内嵌封面，本地云端同一条链
   */
  function coverOf(playlist: PlaylistRecord): string | null {
    // coverPath 存的是本地原始路径，img 只认 asset URL
    if (playlist.coverPath) return convertFileSrc(playlist.coverPath)
    const library = useLibraryStore()
    const player = usePlayerStore()
    const byKey = new Map(library.tracks.map(t => [trackKey(t), t]))
    for (const key of playlist.keys) {
      const track = byKey.get(key) ?? cloudTracks.value[key]
      if (!track) continue
      const cover = player.coverFor(track)
      if (cover) return cover
    }
    return null
  }

  // ── 持久化（likeStore 同款三段式）──

  function snapshotData(): PlaylistData {
    return {
      version: 1,
      playlists: playlists.value,
      cloudTracks: cloudTracks.value,
    }
  }

  function persist(): Promise<boolean> {
    if (!hydrated) return Promise.resolve(false)
    const json = JSON.stringify(snapshotData())
    // 命中在途或已完成的同内容写入时直接跟那次的结果，flush 也能等到真实落盘
    if (json === lastQueuedJson && lastQueuedWrite) return lastQueuedWrite
    lastQueuedJson = json
    // 排队的 payload 必须是提交时刻的不可变拷贝：snapshotData 返回的是活的响应式对象，保存队列排到它之前状态还可能变，直接传引用会让写盘内容和这里比对的 json 对不上
    const write: Promise<boolean> = saveAppData('playlists', JSON.parse(json) as PlaylistData).then(ok => {
      // 失败回退基线按写入身份判断而不是比内容：状态 A→B→A 时两个 A 内容相同但代次不同，更早的 A 失败不能替最新在途的 A 作废基线（会引来一次多余重写）
      if (!ok && lastQueuedWrite === write) lastQueuedJson = null
      saveFailed.value = !ok
      if (!ok) void errorFileLog('playlist', 'save-failed', { playlists: playlists.value.length })
      return ok
    })
    lastQueuedWrite = write
    return write
  }

  /**
   * 结构校验。文件是应用自己写的，结构对不上就是被外部改坏了，整体重置为空重新开始，不做逐字段修复。保留 id 和重复 id 的记录直接丢弃：保留 id 会被解释成内置喜欢（删不掉也点不进去），重复 id 会让选中与删除行为不可预测。
   * version 不是当前值单独处理：那可能是更新的程序版本写的数据，读不懂不能拿空状态覆盖。
   * 备份导入落地时这里要升级成正式的外部输入边界（版本迁移、ID 冲突策略、重复 key 归一）
   */
  function sanitizeData(raw: unknown): PlaylistData | 'malformed' | 'foreign-version' {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'malformed'
    const data = raw as Record<string, unknown>
    if (data.version !== 1) return 'foreign-version'
    if (!Array.isArray(data.playlists)) return 'malformed'
    // 老文件可能带 activeId 字段（选中态现在归 session），多余字段忽略不判损坏
    // 快照池先清洗（keys 的孤儿过滤要用它），口径与喜欢共用
    const cloudTracks = sanitizeSnapshotPool(data.cloudTracks)
    if (cloudTracks === 'malformed') return 'malformed'
    const seen = new Set<string>()
    const cleaned: PlaylistRecord[] = []
    for (const item of data.playlists) {
      if (!item || typeof item !== 'object') return 'malformed'
      const p = item as Record<string, unknown>
      if (
        typeof p.id !== 'string' || p.id.length === 0
        || typeof p.name !== 'string'
        || (p.coverPath !== null && typeof p.coverPath !== 'string')
        || typeof p.createdAt !== 'string'
        || !Array.isArray(p.keys) || p.keys.some(k => typeof k !== 'string')
      ) return 'malformed'
      // 原型属性名 id 与保留 id 同罪：收藏面板 draft[id]/snapshot[id] 的赋值语法会打到原型 setter 上，读还会从 Object.prototype 拿到真值显示成已勾选
      if (RESERVED_PLAYLIST_IDS.includes(p.id) || seen.has(p.id) || !isSafeObjectKey(p.id)) continue
      seen.add(p.id)
      // keys 去重（运行时入口保证唯一，重复=外部改坏，留着会撞 Vue key 且计数分裂）；先过 trackKey 形状（toString 这类原型属性名会从字面量对象的原型链上读出函数，hasOwn 双保险）；云端 key 必须有快照撑着才收：孤儿 key 的条目不可见，addTrack 又因 key 已存在返回 exists，正常 UI 永远修不掉这种幽灵成员
      const keys = [...new Set(p.keys as string[])].filter(
        k => isTrackKeyShape(k)
          && (k.startsWith('local:') || Object.prototype.hasOwnProperty.call(cloudTracks, k)),
      )
      // 老文件带的 removed 墓碑在这里被丢掉：它没有读取方，歌单不跟云端对账，导入是建新歌单而不是往老歌单里塞歌，挡不到任何东西
      cleaned.push({
        id: p.id,
        name: p.name,
        coverPath: p.coverPath as string | null,
        keys,
        createdAt: p.createdAt,
      })
    }
    return {
      version: 1,
      playlists: cleaned,
      cloudTracks,
    }
  }

  /** 启动加载（main.ts bootstrap 调用） */
  async function hydrate(): Promise<void> {
    // 重置类分支（corrupt / 备份成功的 malformed / foreign-version）置位：原文件已被改名挪走，原位置空着，而空状态就是各 ref 的初始值不会触发 watcher 写盘，末尾要主动写一版规范文件，不然正常退出前崩溃会让下次启动静默当成首次使用
    let resetPending = false
    const result = await loadAppData<PlaylistData>('playlists')
    if (result.status === 'unavailable') {
      // 读不出来时不进入可保存态：退出 flush 不能拿空列表把原文件覆盖掉
      saveFailed.value = true
      loadFailed.value = true
      return
    }
    if (result.status === 'corrupt') {
      // Rust 已把非法 JSON 改名隔离保留现场（时间戳命名），这里补用户可见的告知
      const backup = result.backup ?? '数据目录中的 .corrupt 文件'
      recoveryNotice.value = `歌单数据文件损坏，原文件已备份为 ${backup}，歌单已重置`
      resetPending = true
    } else if (result.status === 'loaded') {
      // 不预筛：null、数字、字符串这类合法 JSON 也要进校验按结构损坏处理，不能静默当首次启动（退出 flush 会拿空数据把原文件覆盖掉）
      const data = sanitizeData(result.data)
      if (data === 'malformed' || data === 'foreign-version') {
        // 原文件改名备份放一边（几万首记录不能说没就没），重置后正常可写。
        // 版本号进备份名：将来认识这个版本的程序可以从备份自动迁移
        // 版本进标签前按字面校验：1e21 这类整数 Number.isInteger 也为 true，但字符串化成 "1e+21"，Rust 侧标签字符集会拒绝，本可备份的文件被误转只读。
        // 顶层可能不是对象（null/数字也走到这，都归 malformed），取版本前先看形状
        const version = result.data && typeof result.data === 'object'
          ? (result.data as { version?: unknown }).version
          : undefined
        const label = data === 'foreign-version'
          ? (typeof version === 'number' && /^[0-9]{1,9}$/.test(String(version)) ? `v${version}` : 'unknown-version')
          : 'invalid'
        const backup = await backupAppData('playlists', label)
        if (backup === null) {
          // 备份不了就不动原文件：只读会话，绝不拿空数据覆盖仅存的原始记录。
          // loadFailed 一并置位：此时内存是空数组但真源不可信，session 恢复不得据此把引用的歌单判成已删除
          saveFailed.value = true
          loadFailed.value = true
          void errorFileLog('playlist', 'backup-failed', { reason: data })
          return
        }
        void errorFileLog('playlist', data === 'foreign-version' ? 'foreign-version-backed-up' : 'malformed-backed-up', { backup })
        recoveryNotice.value = data === 'foreign-version'
          ? `歌单数据来自更新的程序版本，无法读取，原文件已备份为 ${backup}，歌单已重置`
          : `歌单数据结构损坏，原文件已备份为 ${backup}，歌单已重置`
        resetPending = true
      } else {
        playlists.value = data.playlists
        cloudTracks.value = data.cloudTracks
        // 这里不种去重基线：sanitize 的清洗（keys 去重/孤儿过滤/互斥收敛）是读入边界的一次性迁移，登记成"已落盘"会让写回被内容去重跳过，磁盘永远停在旧格式、每次启动重复清洗。留空基线后迁移结果由启动后的首个防抖周期落盘（上面的赋值已把 watcher 排进微任务队列，回调跑时 hydrated 已置位，这个"启动后 600ms 自动写一次"是预期行为：迁移越早落盘越不怕中途崩溃），提前退出也有 flush 兜底
      }
    }
    hydrated = true
    registerFlush('playlists', flush)
    // 重置是一次性事件，立即写不走防抖：越早落盘越不怕中途崩溃
    if (resetPending) void persist()
  }

  // activeId 刻意不在触发源里：选中态归 session，切 chip 不重写歌单文件
  watch([playlists, cloudTracks], () => {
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
    playlists,
    activeId,
    activePlaylist,
    activeTracks,
    saveFailed,
    loadFailed,
    recoveryNotice,
    create,
    remove,
    rename,
    setCover,
    move,
    addTrack,
    addTracks,
    removeTrack,
    importTracks,
    refreshSnapshots,
    cloudMembers,
    tracksOf,
    countContaining,
    coverOf,
    hydrate,
    flush,
  }
})
