import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import { scanMusicDirectory, getTrackMetadata, rawMetaToTrack } from '@/services/tauriCommands'
import { loadAppData, saveAppData } from '@/services/appData'
import { isPathInsideFolder, localTrackIdFromPath, windowsPathKey } from '@/utils/fsPath'
import { useSettingsStore } from '@/stores/settingsStore'
import { useNoticeStore } from '@/stores/noticeStore'
import { useLikeStore } from '@/stores/likeStore'
import { debugFileLog, errorFileLog } from '@/utils/debug'
import { trackKey } from '@/utils/trackKey'
import type { LibraryViewFilter } from '@/utils/librarySearch'
import type { Track } from '@/types/track'

// 本地音乐库持久化模型（data/library.json）：
// scanFolders（用户意图）存在 settings，这个文件只存扫描产物和增补信息。
// tracks 是全部曲目缓存，启动直接加载省一次扫描。
// extraFiles 是单独添加的文件路径（不在任何扫描目录下，重扫时单独恢复）。
// excludedKeys 是用户手动移除的曲目 trackKey，长期排除，重扫不复活。
interface LibraryCache {
  tracks: Track[]
  extraFiles: string[]
  excludedKeys: string[]
}

interface DownloadedTrackInfo {
  originSource: string
  originTrackId: string
  title: string
  artist: string
  album: string
  coverUrl?: string
}

interface ScanFolderOptions {
  /** 用户明确重新选择目录时，成功扫到的文件解除旧的单曲移除记录 */
  reimport?: boolean
  /** 同路径黑名单确认后，与添加扫描根作为一次设置事务提交 */
  removeExactBlacklist?: boolean
}

export const useLibraryStore = defineStore('library', () => {
  const settings = useSettingsStore()

  const tracks = ref<Track[]>([])
  const scanning = ref(false)
  // 扫描态用计数不用布尔：两个扫描任务重叠时，先结束的那个不能把还在跑的那个的"扫描中"标志关掉
  let scanningCount = 0
  function beginScanning() {
    scanningCount++
    scanning.value = true
  }
  function endScanning() {
    scanningCount--
    scanning.value = scanningCount > 0
  }
  const lastScanTime = ref<number | null>(null)
  // 单独添加的文件（不属于任何扫描目录）
  const extraFiles = ref<string[]>([])
  // 手动移除的曲目：重扫时跳过，不复活
  const excludedKeys = ref<Set<string>>(new Set())

  // 扫描目录属于用户意图，真源在 settings（settings.scanFolders）
  const scanFolders = computed(() => settings.scanFolders)

  // 列表视图的过滤态（会话级不持久化）：搜索词来自标题栏搜索框（回车触发），点击过滤来自专辑/歌手入口。两者对选中的任何歌单生效，展示/建队的派生列表在 LocalLibrary.vue 按选中歌单组装（这里不知道选中态）；搜索只帮用户定位歌，不缩小播放范围，专辑/歌手过滤是"你在听什么"的条件所以保留进建队
  const searchQuery = ref('')
  const viewFilter = ref<LibraryViewFilter | null>(null)

  /**
   * 喜欢歌单的列表真源。数据源比本地库宽：喜欢过的云端曲目也要列出来，插件不在场时压暗展示。组装必须按 likedKeys 的自然序统一走本地与云端（"云快照导入序在前、新喜欢追加在后"），再整体反转让最近喜欢浮在顶上；本地、云端分组拼接再反转会把最近喜欢的本地歌压到云端导入曲目之后。
   * 展示与建队共用同一份顺序，切歌跟着看到的列表走
   */
  const likedQueueTracks = computed(() => {
    const like = useLikeStore()
    const localByKey = new Map(tracks.value.map(t => [trackKey(t), t]))
    const cloudByKey = new Map(like.likedCloudTracks.map(t => [trackKey(t), t]))
    const result: Track[] = []
    for (const key of like.likedKeys) {
      // 本地键库里没有（被移除）或云端键无快照时跳过，集合里只显示有元数据的曲目
      const track = localByKey.get(key) ?? cloudByKey.get(key)
      if (track) result.push(track)
    }
    return result.reverse()
  })

  function setSearchQuery(query: string) {
    searchQuery.value = query
  }
  function clearSearch() {
    searchQuery.value = ''
  }
  function filterByArtist(artist: string) {
    viewFilter.value = { type: 'artist', artist }
  }
  function filterByAlbum(album: string, artist: string) {
    viewFilter.value = { type: 'album', album, artist }
  }
  function clearViewFilter() {
    viewFilter.value = null
  }

  // restore 读取失败（unavailable）时置 false：只读运行，重扫/删除产生的重建结果不得覆盖用户原缓存现场（Rust 侧写禁是第二道防线）
  let persistAllowed = true
  // 读取失败的用户可见状态：本地音乐库页面显示"无法读取音乐库文件 + 打开日志目录"，不展示音乐列表（console 不是用户反馈渠道）
  const loadFailed = ref(false)

  async function persist(): Promise<boolean> {
    if (!persistAllowed) {
      console.error('音乐库缓存本次会话只读（启动读取失败），跳过写回以保护原文件')
      return false
    }
    const cache: LibraryCache = {
      tracks: tracks.value,
      extraFiles: extraFiles.value,
      excludedKeys: Array.from(excludedKeys.value),
    }
    const ok = await saveAppData('library', cache)
    if (!ok) {
      // 写入失败必须可见（UI 提示与 err 日志配对纪律）：内存看着成功、重启后修改消失是最阴的静默丢失。相同通知自动聚合 xN
      void errorFileLog('library', 'persist-failed', { tracks: tracks.value.length })
      useNoticeStore().push('音乐库数据保存失败，本次修改可能在重启后丢失', { type: 'error' })
    }
    return ok
  }

  // 去重（按 trackKey）+ 排除名单过滤后并入目标数组。
  // 接受一条就立刻把 key 记进集合：同一批里的重复（ID 规范化后等价路径拼写会撞出相同 ID）也得挡住，不然列表出现重复 key
  function mergeInto(target: Track[], newTracks: Track[]) {
    const existing = new Set(target.map(t => trackKey(t)))
    for (const track of newTracks) {
      const key = trackKey(track)
      if (existing.has(key) || excludedKeys.value.has(key)) continue
      existing.add(key)
      target.push(track)
    }
  }

  // 并入当前库
  function mergeTracks(newTracks: Track[]) {
    mergeInto(tracks.value, newTracks)
  }

  // 下载文件以本地解析结果为底，云端任务只覆盖展示信息与来源标记。
  function applyDownloadedInfo(track: Track, info: DownloadedTrackInfo): Track {
    return {
      ...track,
      title: info.title,
      artist: info.artist,
      album: info.album,
      coverUrl: info.coverUrl,
      source: 'local',
      originSource: info.originSource,
      originTrackId: info.originTrackId,
    }
  }

  function restoreDownloadedInfo(track: Track, previous?: Track): Track {
    if (!previous?.originSource || !previous.originTrackId) return track
    return applyDownloadedInfo(track, {
      originSource: previous.originSource,
      originTrackId: previous.originTrackId,
      title: previous.title,
      artist: previous.artist,
      album: previous.album,
      coverUrl: previous.coverUrl,
    })
  }

  /** 本扫描根之下的其他显式扫描根：白名单穿透黑名单祖先 */
  function whitelistUnder(root: string): string[] {
    return settings.scanFolders.filter(f => f !== root && isPathInsideFolder(f, root))
  }

  /** 覆盖 path 的最长前缀长度（条目与 path 相等或是 path 的祖先才算覆盖），没有覆盖返回 -1 */
  function deepestCovering(path: string, entries: string[]): number {
    const key = windowsPathKey(path)
    let deepest = -1
    for (const entry of entries) {
      const entryKey = windowsPathKey(entry)
      if (key === entryKey || isPathInsideFolder(path, entry)) {
        if (entryKey.length > deepest) deepest = entryKey.length
      }
    }
    return deepest
  }

  /** 跟 Rust is_kept 同构的最具体意图裁决：覆盖该路径的最长黑名单前缀比最长显式根前缀更深才算"扫描时被黑名单拦下"（等深取白胜） */
  function isEffectivelyBlacklisted(filePath: string, blacklist: string[], roots: string[]): boolean {
    const black = deepestCovering(filePath, blacklist)
    if (black < 0) return false
    return deepestCovering(filePath, roots) < black
  }

  /**
   * 覆盖本扫描根的黑名单条目（跟根相等、或是根的祖先）对这个根的扫描不生效，这是"显式扫描根 > 黑名单"优先级的另一半：不过滤的话，把黑名单里的目录加为扫描根，walk 在根节点就被剪掉了，添加成功却静默扫出 0 首。根内部的条目照常剪枝。
   */
  function blacklistFor(root: string, blacklist: string[]): string[] {
    const rootKey = windowsPathKey(root)
    return blacklist.filter(
      b => windowsPathKey(b) !== rootKey && !isPathInsideFolder(root, b),
    )
  }

  async function scanFolder(path: string, options: ScanFolderOptions = {}) {
    // 等价路径判重：大小写/斜杠差异按身份键比较，C:\Music 和 c:/music/ 不能并存成两条。读改写段要串行，跟并发的 removeFolder 交错时不能拿旧快照把人家刚删的根写回去
    const pathKey = windowsPathKey(path)
    try {
      await settings.runExclusive(async () => {
        const rootExists = settings.scanFolders.some(f => windowsPathKey(f) === pathKey)
        const nextBlacklist = options.removeExactBlacklist
          ? settings.scanBlacklist.filter(b => windowsPathKey(b) !== pathKey)
          : settings.scanBlacklist
        if (rootExists && nextBlacklist === settings.scanBlacklist) return
        await settings.update({
          scanFolders: rootExists ? settings.scanFolders : [...settings.scanFolders, path],
          ...(options.removeExactBlacklist ? { scanBlacklist: nextBlacklist } : {}),
        })
      })
    } catch (e) {
      // 设置保存失败必须让用户知道，不然目录没加上却毫无动静（UI 提示与 err 日志配对）。代次也不能提前动：设置没变，在途的全量重扫结果照样有效，不该被作废
      void errorFileLog('library', 'scan-folder-settings-failed', { error: String(e) })
      useNoticeStore().push('设置保存失败，未做任何更改', { type: 'error' })
      return
    }
    commitOwnership({ kind: 'add-root' }) // 根真的加上了才作废在途整表重扫（旧快照不含新根，整表替换会丢掉本次的歌）
    // 复核基线只记删除事件，不用全局代次：期间的下载入库/添加文件/另一个目录的扫描都是合法新增（mergeTracks 增量合并互不干扰），不该把这次扫描作废
    const seq = trackRemovalBaseline()
    const verifyBase = verifySeq
    beginScanning()
    try {
      const metas = await scanMusicDirectory(
        path, blacklistFor(path, settings.scanBlacklist), whitelistUnder(path),
      )
      // 提交前复核：扫描期间这个根（或它的祖先）被删了 → 结果整体丢弃，不得把已删目录的歌曲写成幽灵记录
      if (removedSince(seq, [path])) return
      if (!settings.scanFolders.some(f => windowsPathKey(f) === pathKey)) return
      // 扫描期间有任何导入/核对裁决落地（verifySeq 推进）就放弃本轮对既有记录的一切改动（标灰和同路径刷新都算）：大响应经 fetch 通道回传可能晚于期间小响应 resolve，旧扫描的元数据/损坏裁决都不得反转更晚的成功导入，宁可等下次扫描。
      // 纯新增的 merge 不受影响（既有键不覆盖）
      const adjudicationStale = verifySeq !== verifyBase
      // 库里已有记录被这次扫描确认损坏的标 broken（子根被父根扫过时会有旧记录）；增量扫描不做 missing 判定
      if (metas.unsupported.length > 0 && !adjudicationStale) {
        const brokenKeys = new Set(metas.unsupported.map(windowsPathKey))
        for (let i = 0; i < tracks.value.length; i++) {
          if (brokenKeys.has(windowsPathKey(tracks.value[i].filePath)) && tracks.value[i].unavailable !== 'broken') {
            tracks.value.splice(i, 1, { ...tracks.value[i], unavailable: 'broken' })
          }
        }
      }
      // 逐文件复核：扫描期间被精确删除的文件（下载管理物理删除等）不能借迟到的元数据复活成幽灵曲目。
      // 部分结果（complete=false）对增量合并无害：少扫到的下次重扫补上，这里不删任何旧记录
      const fresh = metas.tracks.filter(meta => !removedSince(seq, [meta.filePath])).map(rawMetaToTrack)
      if (!adjudicationStale) {
        // 读成功的同路径刷新既有记录并清灰（与 addFiles 对齐）：修好的文件重扫这个根就恢复，不用等全库重扫
        const freshByKey = new Map(fresh.map(t => [windowsPathKey(t.filePath), t]))
        for (let i = 0; i < tracks.value.length; i++) {
          const freshTrack = freshByKey.get(windowsPathKey(tracks.value[i].filePath))
          if (freshTrack) tracks.value.splice(i, 1, restoreDownloadedInfo(freshTrack, tracks.value[i]))
        }
        verifySeq++ // 刷新既有记录也是裁决更新：在途核对的旧结果不得写回反转刚做的清灰
        // 重新选择目录是明确的重新导入意图，只解除本次成功解析且通过删除复核的文件。普通重扫、失败、unsupported 和过期裁决都不能复活手动移除的歌
        if (options.reimport) {
          for (const track of fresh) excludedKeys.value.delete(trackKey(track))
        }
      } else {
        void debugFileLog('library', 'scan-adjudication-stale', { path, unsupported: metas.unsupported.length })
      }
      mergeTracks(fresh)
      lastScanTime.value = Date.now()
      persist()
    } catch (e) {
      // 目录本身扫不了（权限/IO/IPC）也得说：不然设置里目录躺着、面板也显示，就是没有歌，用户不知道发生了什么
      void errorFileLog('library', 'scan-folder-failed', { path, error: String(e) })
      useNoticeStore().push('目录扫描失败，请检查文件夹权限后重试', { type: 'error' })
    } finally {
      endScanning()
      releaseRemovalBaseline(seq)
    }
  }

  // 增量导入串行链：addFiles/importDownloadedFile 按发起顺序排队执行。这类操作会按裁决主动改全局记录（gone 清理删记录、同键替换），并发乱序落地会让先发起的旧裁决反转后发起的新裁决：旧 gone 迟到会删掉刚成功导入的同路径曲目，旧成功迟到会把刚确认无效清掉的记录复活。
  // 排队后裁决顺序=用户操作顺序；只排队不取消，无关路径的操作互不影响，别把这里改成代次作废
  let importChain: Promise<unknown> = Promise.resolve()
  function runQueuedImport<T>(fn: () => Promise<T>): Promise<T> {
    const run = importChain.then(fn)
    importChain = run.then(() => undefined, () => undefined)
    return run
  }

  function addFiles(paths: string[]): Promise<void> {
    // 删除基线在发起时取而不是排队轮到时：前面有导入占着队列时用户先点添加又点移除，后发的移除必须赢过先发的添加。轮到执行才取基线会看不到排队期间的删除，导入落地反转移除
    const seq = trackRemovalBaseline()
    return runQueuedImport(async () => {
      // 发起之后的删除事件覆盖这些路径的话，旧结果整体扔掉，不能把已删的内容又合并回去还持久化了。只看跟自己相关的删除，无关删除都不该把这次取消掉
      commitOwnership({ kind: 'add-tracks' }) // 作废在途整表重扫（重扫的旧快照里没有本次新增，整表替换会把它丢了）
      try {
        const metas = await getTrackMetadata(paths)
        // 删除事件只作废被覆盖的路径：批内删了 A 不能把 B 的导入也静默取消掉，逐路径过滤（同 scanFolder 的逐文件复核模式），全被覆盖才整体返回
        const removed = (p: string) => removedSince(seq, [p])
        const keptPaths = paths.filter(p => !removed(p))
        if (keptPaths.length === 0) return
        const imported = metas.tracks.filter(meta => !removed(meta.filePath)).map(rawMetaToTrack)
        // 手动添加文件跟重新下载一样是明确的重新导入意图：把旧的"从列表移除"排除记录解掉，不然 merge 会把用户这次明明白白选中的文件静默过滤掉
        for (const track of imported) excludedKeys.value.delete(trackKey(track))
        const importedByKey = new Map(imported.map(t => [windowsPathKey(t.filePath), t]))
        // 读成功的同键刷新既有记录（灰歌重新选一次=修好了就恢复），新键随后 merge 入库
        for (let i = 0; i < tracks.value.length; i++) {
          const fresh = importedByKey.get(windowsPathKey(tracks.value[i].filePath))
          if (fresh) tracks.value.splice(i, 1, restoreDownloadedInfo(fresh, tracks.value[i]))
        }
        mergeTracks(imported)
        // 确认读不出的（快捷方式模型）：库里已有的标灰不删；库里没有的不入库、当场通知，用户在场的同步交互不搞静默入库变灰。同键既读成功又被判没了（等价拼写重复输入撞上文件状态变化）成功胜出，宁可留着等下次核对也不误标
        const gone = new Map<string, 'missing' | 'broken'>()
        for (const p of metas.missing) if (!removed(p)) gone.set(windowsPathKey(p), 'missing')
        for (const p of metas.unsupported) if (!removed(p)) gone.set(windowsPathKey(p), 'broken')
        for (const key of importedByKey.keys()) {
          if (gone.delete(key)) void debugFileLog('library', 'gone-read-conflict', { key })
        }
        let rejected = 0
        if (gone.size > 0) {
          let grayed = 0
          for (let i = 0; i < tracks.value.length; i++) {
            const key = windowsPathKey(tracks.value[i].filePath)
            const reason = gone.get(key)
            if (!reason) continue
            grayed++
            if (tracks.value[i].unavailable !== reason) {
              tracks.value.splice(i, 1, { ...tracks.value[i], unavailable: reason })
            }
          }
          rejected = gone.size - grayed
          void debugFileLog('library', 'add-files-gone', {
            missing: metas.missing.join('; '),
            unsupported: metas.unsupported.join('; '),
            grayed,
            rejected,
          })
        }
        // 记录为单独添加，重扫时恢复；等价路径（大小写/斜杠差异）按身份键去重，同一批里的等价拼写也要挡（接受一条就把 key 记进集合），不然持久化列表留两条重复。
        // gone 的路径一律不新增入列：库里已有的记录存续由原有机制保证，库里没有的当场拒绝了
        const known = new Set(extraFiles.value.map(windowsPathKey))
        for (const p of keptPaths) {
          const key = windowsPathKey(p)
          if (known.has(key) || gone.has(key)) continue
          known.add(key)
          extraFiles.value.push(p)
          // 显式重选也是重新导入意图，即使这次读不出（临时占用，三边不在）也要解旧排除键：只对成功解析的 Track 解会留下"恢复记录在、排除仍生效"的永久矛盾，文件修好后重扫也进不了库
          excludedKeys.value.delete(trackKey({ source: 'local', id: localTrackIdFromPath(p) }))
        }
        verifySeq++ // 导入落地也是裁决更新：在途核对的旧 IPC 结果不得写回反转刚导入的清灰/标灰
        persist()
        if (rejected > 0) {
          useNoticeStore().push(`${rejected} 个文件无法读取，未加入音乐库`, { type: 'error' })
        }
      } catch (error) {
        // 常规文件问题走 Rust 四分结果表达，这里兜的是 IPC/command 层异常：不能穿透成视图事件处理器的未处理 rejection，也不能没有用户反馈和错误留痕
        void errorFileLog('library', 'add-files-command-failed', { error: String(error) })
        useNoticeStore().push('文件导入失败，请查看日志或重试', { type: 'error' })
      } finally {
        releaseRemovalBaseline(seq)
      }
    })
  }

  /** 下载完成后读取磁盘元数据并立即加入本地库。
   * 返回三态：saved=入库且落盘成功；persist-failed=已进内存但落盘失败（重启可能丢）；stale=读元数据期间用户做了删除类操作，本次入库整体作废、根本没进内存。
   * 别把后两种混成一个 false，它们该给用户的说法完全相反 */
  function importDownloadedFile(
    path: string,
    info: DownloadedTrackInfo,
  ): Promise<'saved' | 'persist-failed' | 'stale'> {
    // 基线在发起时取，理由同 addFiles：排队期间的用户移除必须能作废这次导入
    const seq = trackRemovalBaseline()
    return runQueuedImport(async () => {
      commitOwnership({ kind: 'add-tracks' }) // 作废在途整表重扫
      try {
        const metas = await getTrackMetadata([path])
        if (removedSince(seq, [path])) return 'stale' as const
        const meta = metas.tracks.find(item => item.filePath === path) ?? metas.tracks[0]
        if (!meta) throw new Error('未读取到下载文件元数据')

        const imported = applyDownloadedInfo(rawMetaToTrack(meta), info)
        // 用户再次下载是明确的重新导入动作，不应被旧的"从列表移除"记录挡住。
        excludedKeys.value.delete(trackKey(imported))
        const importedKey = windowsPathKey(imported.filePath)
        const existingIndex = tracks.value.findIndex(track => windowsPathKey(track.filePath) === importedKey)
        if (existingIndex >= 0) tracks.value.splice(existingIndex, 1, imported)
        else mergeTracks([imported])

        if (!extraFiles.value.some(p => windowsPathKey(p) === importedKey)) {
          extraFiles.value.push(imported.filePath)
        }
        verifySeq++ // 同 addFiles：下载导入落地作废在途核对的写回
        return (await persist()) ? 'saved' as const : 'persist-failed' as const
      } finally {
        releaseRemovalBaseline(seq)
      }
    })
  }

  // 库所有权代次：扫描根/曲目集合的每次变更递增。后台重扫按开始时的所有权构建结果，提交前复核代次：扫描期间用户删了扫描根/移除了曲目时，旧扫描结果整体丢弃，不得把已删根的曲目重新写回并持久化成幽灵数据
  let ownershipGen = 0
  // 曲库所有权唯一写入口：改变根集合/曲目集合/灰白裁决的路径必须经 commitOwnership 推进代次。
  // remove-* 变体必填 covers，非删除变体带 covers?: never（联合的对象字面量多余属性检查不严格，显式 never 才能让编译器拒绝给非删除变体传 covers）
  type RemovalMutationKind =
    | 'remove-root'
    | 'remove-track'
    | 'remove-extra'
    | 'remove-all-unavailable'
    | 'remove-deleted-file'
  type NonRemovalMutationKind = 'add-root' | 'detach-subroot' | 'add-tracks' | 'verify-verdict'
  type OwnershipMutation =
    | { kind: NonRemovalMutationKind; covers?: never }
    | { kind: RemovalMutationKind; covers: (path: string) => boolean }
  // 删除事件表：每次删除类操作（删根/删曲目/删已删文件）记一条"覆盖哪些路径"的判断。
  // 在途的导入/单根扫描完成时只问"我的目标路径被我开始之后的删除覆盖了吗"，命中才作废。删无关目录/无关歌曲不影响别人，全局代次闸刀砍太宽（一次无关删除就把合法导入取消了）
  let removalSeq = 0
  const removalEvents: { seq: number; covers: (path: string) => boolean }[] = []
  function recordRemoval(covers: (path: string) => boolean) {
    removalSeq++
    // 没有任何在途操作时事件没有观众（之后开始的操作基线都在它后面），不用存，顺便把旧的清了：长期只删不导入的会话里事件才不会白积一堆
    if (activeBaselines.length === 0) {
      removalEvents.length = 0
      return
    }
    removalEvents.push({ seq: removalSeq, covers })
  }
  function commitOwnership(mutation: OwnershipMutation): void {
    ownershipGen++
    if (mutation.covers !== undefined) recordRemoval(mutation.covers)
  }
  function removedSince(seq: number, paths: string[]): boolean {
    return removalEvents.some(e => e.seq > seq && paths.some(p => e.covers(p)))
  }
  // 事件表回收：记录每个在途操作开始时的基线 seq，操作结束时把不再会被任何在途操作查询的旧事件裁掉。
  // 不回收的话长会话里频繁删下载会让表和闭包持有的路径串一直涨
  const activeBaselines: number[] = []
  function trackRemovalBaseline(): number {
    const seq = removalSeq
    activeBaselines.push(seq)
    return seq
  }
  function releaseRemovalBaseline(seq: number) {
    const i = activeBaselines.indexOf(seq)
    if (i >= 0) activeBaselines.splice(i, 1)
    const floor = activeBaselines.length > 0 ? Math.min(...activeBaselines) : removalSeq
    let cut = 0
    while (cut < removalEvents.length && removalEvents[cut].seq <= floor) cut++
    if (cut > 0) removalEvents.splice(0, cut) // 一次性切片，别逐个 shift 反复挪数组
  }

  // 重扫自身的代次：两个并发 rescanAll 乱序返回时（先发起的后完成），旧结果不得盖掉新结果
  let rescanGen = 0

  async function rescanAll() {
    // 快捷方式模型：重扫从不删除任何记录。以旧表为底合并更新：扫到的刷新元数据并清掉不可用标记，本次真实核对过且确认没了的标灰，核对不到的（partial 根/黑名单区/临时故障）原样保留。
    // 删除只由用户操作触发（单条移除/移除所有不可用/删除扫描根），程序不替用户判断"永久没了"
    beginScanning()
    const gen = ownershipGen
    const myRescan = ++rescanGen
    // 扫描根快照：迭代期间 settings 变更不影响本次构建（提交与否由代次裁决）。
    // 层级规范化：被其他根覆盖的子根跳过，扫父即含子，不重复走盘
    const allRoots = [...settings.scanFolders]
    const roots = allRoots.filter(
      root => !allRoots.some(other => other !== root && isPathInsideFolder(root, other)),
    )
    const blacklist = [...settings.scanBlacklist]
    // 过期判定：期间库所有权变了，或有更新的重扫发起（乱序返回时只有最后发起的拥有提交权）。
    // 每个 await 落地点都要先查：过期任务除了没有提交权，也不该继续扫剩余根、更不该拿自己的失败去弹通知写错误日志误导用户
    const stale = () => gen !== ownershipGen || myRescan !== rescanGen
    try {
      const freshByKey = new Map<string, Track>() // 本次真实读到的（可用）
      const toGray = new Map<string, 'missing' | 'broken'>() // 本次核对确认不可用的
      const partialRoots: string[] = []
      const failedRoots: string[] = []
      for (const folder of roots) {
        let result: Awaited<ReturnType<typeof scanMusicDirectory>>
        try {
          result = await scanMusicDirectory(
            folder, blacklistFor(folder, blacklist), whitelistUnder(folder),
          )
        } catch (e) {
          if (stale()) return
          // 根打不开（拔盘/权限/根被换成同名文件）：该根曲目全部标灰，其他根照常扫。
          // 不再中止整次重扫，中止会让一个永久坏根（比如根被换成文件）把重扫功能整个卡死；标灰可逆，拔掉的盘插回来重扫就恢复
          failedRoots.push(folder)
          void debugFileLog('library', 'rescan-root-failed', { folder, error: String(e) })
          continue
        }
        if (stale()) return
        for (const meta of result.tracks) {
          freshByKey.set(windowsPathKey(meta.filePath), rawMetaToTrack(meta))
        }
        // 扫描器枚举到但解析失败的文件标 broken：文件明明在盘上，跟着"没扫到"标成 missing 的话弹框原因就是错的。
        // partial 根也标（这些文件真实读过、确认是坏的，跟"没扫到不知道状态"是两回事）
        for (const p of result.unsupported) toGray.set(windowsPathKey(p), 'broken')
        if (result.complete) {
          // 完整扫描的根：覆盖区域内旧曲目没被扫到 = 确认不在了，标灰。
          // 黑名单区域本次没扫（isEffectivelyBlacklisted 与 Rust is_kept 同构的最具体意图裁决），不知道状态不标；穿透黑名单的显式子根区域真实扫过，没扫到照标
          for (const t of tracks.value) {
            const key = windowsPathKey(t.filePath)
            if (freshByKey.has(key) || !isPathInsideFolder(t.filePath, folder)) continue
            if (isEffectivelyBlacklisted(t.filePath, blacklist, allRoots)) continue
            if (!toGray.has(key)) toGray.set(key, 'missing') // 已判 broken 的别降成 missing
          }
        } else {
          // 部分结果：没扫到的不知道状态，原样保留不标灰（临时读不到的子树不等于文件没了）
          partialRoots.push(folder)
        }
      }
      for (const folder of failedRoots) {
        for (const t of tracks.value) {
          const key = windowsPathKey(t.filePath)
          if (!freshByKey.has(key) && isPathInsideFolder(t.filePath, folder)) toGray.set(key, 'missing')
        }
      }
      // 单独添加的文件逐一核对，四分：读到的刷新；missing/unsupported 标灰；临时读不出的原样保留
      if (extraFiles.value.length > 0) {
        let metaResult: Awaited<ReturnType<typeof getTrackMetadata>>
        try {
          metaResult = await getTrackMetadata(extraFiles.value)
        } catch (e) {
          if (stale()) return
          // 单独添加文件核对不了（IPC/IO 故障）就中止本次重扫保留旧表。
          // 这里不接住的话异常会穿到后台对账的兜底 catch 只剩 console，用户不知道这轮重扫压根没完成
          void errorFileLog('library', 'rescan-extra-files-failed', { error: String(e) })
          useNoticeStore().push('音乐库重扫失败，已保留原有曲目', { type: 'error' })
          return
        }
        if (stale()) return
        for (const meta of metaResult.tracks) {
          freshByKey.set(windowsPathKey(meta.filePath), rawMetaToTrack(meta))
        }
        for (const p of metaResult.missing) toGray.set(windowsPathKey(p), 'missing')
        for (const p of metaResult.unsupported) toGray.set(windowsPathKey(p), 'broken')
      }
      // 同键既读成功又被判没了（等价拼写重复输入撞上文件状态变化）：成功胜出，宁可留着等下次核对也不误标
      for (const key of freshByKey.keys()) {
        if (toGray.delete(key)) void debugFileLog('library', 'gone-read-conflict', { key })
      }
      // 合并更新：旧表逐条映射（刷新/标灰/原样），再追加新增。追加走 mergeInto，排除名单和批内重复照过滤
      const rebuilt = tracks.value.map(t => {
        const key = windowsPathKey(t.filePath)
        const fresh = freshByKey.get(key)
        if (fresh) return restoreDownloadedInfo(fresh, t) // 读到了就是可用：新元数据接管，不可用标记自然消失
        const reason = toGray.get(key)
        if (reason && t.unavailable !== reason) return { ...t, unavailable: reason }
        return t
      })
      const knownKeys = new Set(tracks.value.map(t => windowsPathKey(t.filePath)))
      mergeInto(rebuilt, [...freshByKey.entries()].filter(([key]) => !knownKeys.has(key)).map(([, t]) => t))
      // 提交前最后一道复核，语义同上
      if (stale()) return
      verifySeq++ // 整表已换新：还挂着的旧核对 IPC 结果不得再写回盖掉新表
      const grayCount = rebuilt.filter(t => t.unavailable).length
      tracks.value = rebuilt
      lastScanTime.value = Date.now()
      persist()
      void debugFileLog('library', 'rescan-committed', {
        total: rebuilt.length,
        unavailable: grayCount,
        partialRoots: partialRoots.join('; '),
        failedRoots: failedRoots.join('; '),
      })
      // 通知放在提交成功之后：被代次复核丢弃的重扫弹了也是误导
      if (failedRoots.length > 0) {
        void errorFileLog('library', 'rescan-root-failed-committed', { folders: failedRoots.join('; ') })
        useNoticeStore().push('有扫描目录无法访问，其中曲目已标记为不可用', { type: 'error' })
      }
      if (partialRoots.length > 0) {
        void errorFileLog('library', 'rescan-root-partial', { folders: partialRoots.join('; ') })
        useNoticeStore().push('部分目录读取不完整，未能核对其中全部曲目', { type: 'error' })
      }
    } finally {
      endScanning()
    }
  }

  /** 手动播放不可用曲目前的现场核对：文件可能已经修好/盘插回来了。
   * ok=能读了（已刷新记录并清掉标记，直接播）；missing/broken=确认不可用（已按新原因刷新标记）；
   * unknown=存在性确认不了或暂时读不出（保留原标记，弹框按其他原因说） */
  // 核对写回代次：连发核对（快速双击同一首）乱序返回、或核对期间库裁决已被更新（重扫提交/增量导入落地）时，旧核对的 IPC 结果不得再写回覆盖更新的裁决。
  // 各裁决写入点递增它，反方向由 ownershipGen 管
  let verifySeq = 0

  /** stale 与 unknown 是两种语义：stale=核对期间库被更新过或目标没了，结果作废，调用方应按最新库状态重新裁决，不能当"暂时读不出"处理（会对着明明恢复的歌弹框/跳过）；
   * unknown=真的暂时确认不了（占用/IPC 故障），保留现有标记 */
  async function verifyTrack(track: Track): Promise<'ok' | 'missing' | 'broken' | 'unknown' | 'stale'> {
    const key = windowsPathKey(track.filePath)
    const seq = ++verifySeq
    let metas: Awaited<ReturnType<typeof getTrackMetadata>>
    try {
      metas = await getTrackMetadata([track.filePath])
    } catch (e) {
      // 异常也要先查代次：过期核对的失败不算数（期间裁决已被更新，按 stale 让调用方重查），不然对着刚恢复的歌弹"暂时无法读取"。只有当前核对的真实故障才算 unknown
      if (seq !== verifySeq) return 'stale'
      // 目标已被删除（删除类不推进代次，靠存在性早退）：跟正常路径同款检查，不算故障不写错误日志
      if (!tracks.value.some(t => windowsPathKey(t.filePath) === key)) return 'stale'
      // IPC/IO 故障当"暂时确认不了"处理：保留现有标记，调用方按其他原因弹框。
      // 不接住的话手动入口炸 unhandled rejection，播放失败的 fire-and-forget 核对也一样。
      // 弹了用户可见的框就得配错误级日志，dbg 默认关着，用户反馈时拿不到依据
      void errorFileLog('library', 'verify-track-failed', { path: track.filePath, error: String(e) })
      return 'unknown'
    }
    if (seq !== verifySeq) return 'stale' // 已有更新的核对/裁决落地，旧结果不写回
    const index = tracks.value.findIndex(t => windowsPathKey(t.filePath) === key)
    if (index < 0) return 'stale' // 核对期间被移除了，别把结果写回去
    const meta = metas.tracks[0]
    let verdict: 'ok' | 'missing' | 'broken' | 'unknown'
    if (meta) {
      // 本来就没标灰的（播放失败核对到的好文件）不动库：元数据刷新交给重扫，别在这白白作废在途对账
      if (!tracks.value[index].unavailable) {
        void debugFileLog('library', 'verify-track', { path: track.filePath, verdict: 'ok' })
        return 'ok'
      }
      tracks.value.splice(index, 1, restoreDownloadedInfo(rawMetaToTrack(meta), tracks.value[index]))
      verdict = 'ok'
    } else if (metas.missing.length > 0) {
      verdict = 'missing'
    } else if (metas.unsupported.length > 0) {
      verdict = 'broken'
    } else {
      verdict = 'unknown'
    }
    void debugFileLog('library', 'verify-track', { path: track.filePath, verdict })
    if (verdict === 'missing' || verdict === 'broken') {
      // 结果跟现状一样就不动库：写回+作废在途重扫的代价只在状态真变了才付。
      // 启动对账期间双击一首还是灰的歌，不能白白作废整轮一次性对账
      if (tracks.value[index].unavailable === verdict) return verdict
      tracks.value.splice(index, 1, { ...tracks.value[index], unavailable: verdict })
    }
    if (verdict !== 'unknown') {
      // 现场核对的状态变更作废在途整表重扫：重扫开始前拍的旧状态迟到提交，会把刚核对出的结果又反转回去
      commitOwnership({ kind: 'verify-verdict' })
      persist()
    }
    return verdict
  }

  // 手动播放意图代次：灰歌核对是 async 的，快速连点两首乱序返回时只认最后一次意图，旧意图的结果整体作废（不播放也不弹框，不然先点的迟到会盖掉正在播的）
  let playIntentGen = 0

  /** 其他播放入口（小组件/云音乐/切歌键）的用户播放动作调这个：灰歌核对挂起期间用户在别处播了歌，迟到的核对结果不得再抢回播放或弹旧框 */
  function invalidatePlayIntent() {
    playIntentGen++
  }

  /** 手动播放前的裁决，播放动作本身留给调用方（store 不反向依赖 playerStore）。
   * play=按返回的 index 播（灰歌核对通过后已按曲目身份重新定位，await 期间删行/替换不会指错歌）；
   * prompt=确认不可用，按 reason 弹框问怎么处理；stale=期间有更新的播放意图或目标已被移除，什么都不做 */
  async function resolvePlayIntent(track: Track, index: number): Promise<
    { action: 'play'; index: number }
    | { action: 'prompt'; reason: 'missing' | 'broken' | 'unknown' }
    | { action: 'stale' }
  > {
    const intent = ++playIntentGen
    if (track.source !== 'local' || !track.unavailable) return { action: 'play', index }
    const verdict = await verifyTrack(track)
    if (intent !== playIntentGen) return { action: 'stale' }
    const liveIndex = tracks.value.findIndex(t => trackKey(t) === trackKey(track))
    // 核对期间曲目被移除（单条移除/删根）：对不存在的歌弹确认框没意义，"移除所有不可用"还会误伤别的歌
    if (liveIndex < 0) return { action: 'stale' }
    if (verdict === 'stale') {
      // 核对作废=期间有更新的裁决落地（重扫提交/重新导入），按最新库状态重新裁决：已经恢复彩色就直接播，还灰就按当前标记弹框，不能当"暂时读不出"对着恢复的歌弹错框
      const current = tracks.value[liveIndex].unavailable
      if (!current) return { action: 'play', index: liveIndex }
      return { action: 'prompt', reason: current }
    }
    if (verdict !== 'ok') return { action: 'prompt', reason: verdict }
    return { action: 'play', index: liveIndex }
  }

  /** 弹框"移除所有不可用歌曲"：唯一的批量删除入口，只删当前带不可用标记的 */
  function removeAllUnavailable() {
    const targets = tracks.value.filter(t => t.unavailable)
    if (targets.length === 0) return
    const keys = new Set(targets.map(t => windowsPathKey(t.filePath)))
    commitOwnership({ kind: 'remove-all-unavailable', covers: p => keys.has(windowsPathKey(p)) })
    for (const t of targets) excludedKeys.value.add(trackKey(t))
    tracks.value = tracks.value.filter(t => !t.unavailable)
    extraFiles.value = extraFiles.value.filter(p => !keys.has(windowsPathKey(p)))
    void debugFileLog('library', 'remove-all-unavailable', { count: targets.length })
    persist()
  }

  async function removeFolder(path: string) {
    const removedKey = windowsPathKey(path)
    // 读改写段要串行：快速删多个根时，后一次要是拿旧快照构造 patch，会把前一次已经删掉的根写回来。覆盖判断也得基于收敛后的设置算
    let existed: boolean
    let coveredByOther: boolean
    try {
      ({ existed, coveredByOther } = await settings.runExclusive(async () => {
        // 目标已经不在列表（快速双击第二发、并发删除）就整个 no-op：不能白写一次设置、更不能发伪删除事件把之后开始的合法导入错杀成 stale
        if (!settings.scanFolders.some(f => windowsPathKey(f) === removedKey)) {
          return { existed: false, coveredByOther: false }
        }
        // 被其他根覆盖的子根，条目本质上就是个展示记录+黑名单穿透凭据，删它只是从列表上拿掉，曲目不消失（父根还拥有它们，真想排除这个路径去加黑名单）。
        // 要是这个子根之前穿透过黑名单祖先，删掉后下次重扫自然就收回来了
        const covered = settings.scanFolders.some(
          f => windowsPathKey(f) !== removedKey && isPathInsideFolder(path, f),
        )
        // 级联删除：删父目录连同其下子根一并移出扫描列表；自身比较用身份键（等价路径不漏删）
        await settings.update({
          scanFolders: settings.scanFolders.filter(
            f => windowsPathKey(f) !== removedKey && !isPathInsideFolder(f, path),
          ),
        })
        return { existed: true, coveredByOther: covered }
      }))
    } catch (e) {
      // 设置删不掉就整个不动（曲目也不删，代次也不动，删了/作废了就跟"未做任何更改"的提示对不上了），告诉用户并留日志
      void errorFileLog('library', 'remove-folder-settings-failed', { error: String(e) })
      useNoticeStore().push('扫描目录移除失败，未做任何更改', { type: 'error' })
      return
    }
    if (!existed) return
    // 删除确实发生了才作废别人：设置事务成功是删除成立的标志
    if (coveredByOther) {
      // 删被父根覆盖的子根只是从列表拿掉条目，内容一首没删，不发内容删除事件：该目录下的在途导入/扫描照常有效（父根还拥有这片路径）
      commitOwnership({ kind: 'detach-subroot' })
      persist()
      return
    }
    // 顶层根删除 = 该目录下全部消失：纯按路径处理，不区分扫描/手动导入/下载入库等所有权来源，手动导入清单同步清理。
    // 组件级祖先判断见 isPathInsideFolder（字符串前缀会误伤 C:\Music2）
    commitOwnership({
      kind: 'remove-root',
      covers: p => windowsPathKey(p) === removedKey || isPathInsideFolder(p, path),
    }) // 内容真的删了，作废目标在该目录下的在途导入/扫描
    tracks.value = tracks.value.filter(t => !isPathInsideFolder(t.filePath, path))
    extraFiles.value = extraFiles.value.filter(p => !isPathInsideFolder(p, path))
    persist()
  }

  // 从音乐库移除单首歌曲（不删除硬盘文件）；加入长期排除名单，重扫不复活。没找到目标就什么都不做，也不动代次，不然一次无效点击就把在途的合法导入取消了
  function removeTrack(trackId: string) {
    const target = tracks.value.find(t => t.id === trackId)
    if (!target) return
    const targetKey = windowsPathKey(target.filePath)
    commitOwnership({ kind: 'remove-track', covers: p => windowsPathKey(p) === targetKey }) // 只作废同一文件的在途导入，无关导入不受影响
    excludedKeys.value.add(trackKey(target))
    tracks.value = tracks.value.filter(t => t.id !== trackId)
    extraFiles.value = extraFiles.value.filter(p => windowsPathKey(p) !== targetKey)
    persist()
  }

  // 文件管理面板移除单独添加的文件：统一走 removeTrack 语义（曲目消失+排除名单，即使文件位于某个扫描根内重扫也不复活；重新添加同文件会解除排除）。
  // 曲目缺席的分支（打开阶段临时失败的文件进了 extraFiles 但没入库）同样要建排除并记删除事件，否则文件在扫描根内时重扫会把它加回来，违背这个入口"不复活"的语义。
  // 本地曲目 id 是路径键的 FNV-1a 哈希不是路径键本身，排除键必须经 localTrackIdFromPath 构造，直接拿 windowsPathKey 当 id 拼出来的键与重扫产出的 trackKey 永远对不上
  function removeExtraFile(path: string) {
    const key = windowsPathKey(path)
    const target = tracks.value.find(t => t.source === 'local' && windowsPathKey(t.filePath) === key)
    if (target) {
      removeTrack(target.id)
      return
    }
    commitOwnership({ kind: 'remove-extra', covers: p => windowsPathKey(p) === key })
    excludedKeys.value.add(trackKey({ source: 'local', id: localTrackIdFromPath(path) }))
    extraFiles.value = extraFiles.value.filter(p => windowsPathKey(p) !== key)
    persist()
  }

  // 硬盘文件已被下载管理删除：移除直接引用，但不加入排除名单，重新下载后允许重扫复活
  async function removeDeletedFile(filePath: string): Promise<boolean> {
    // 无条件推进代次并记删除事件，不按库里有没有这条记录分支：在途 rescanAll 可能已扫到这个新文件还没提交（库里尚无记录），跳过提交会让重扫把已删文件写回库
    const removedKey = windowsPathKey(filePath)
    commitOwnership({ kind: 'remove-deleted-file', covers: p => windowsPathKey(p) === removedKey })
    tracks.value = tracks.value.filter(track => windowsPathKey(track.filePath) !== removedKey)
    extraFiles.value = extraFiles.value.filter(path => windowsPathKey(path) !== removedKey)
    return persist()
  }

  /** 启动直载缓存（main.ts bootstrap 调用），免扫描立即可用 */
  async function restore() {
    const result = await loadAppData<LibraryCache>('library')
    if (result.status === 'unavailable') {
      persistAllowed = false
      loadFailed.value = true
      return
    }
    if (result.status !== 'loaded') return // missing/corrupt（已隔离）：空库起步，可正常保存
    const cache = result.data
    tracks.value = Array.isArray(cache.tracks) ? cache.tracks : []
    extraFiles.value = Array.isArray(cache.extraFiles) ? cache.extraFiles : []
    excludedKeys.value = new Set(Array.isArray(cache.excludedKeys) ? cache.excludedKeys : [])
  }

  /** 后台对账：挂载后静默重扫，同步磁盘变化（新增/删除的文件） */
  async function reconcileInBackground() {
    if (loadFailed.value) return // 读取失败会话：页面在展示错误状态，不做任何扫描
    if (settings.scanFolders.length === 0 && extraFiles.value.length === 0) return
    try {
      await rescanAll()
    } catch (e) {
      // 已知故障（根不可访问/文件核对失败）rescanAll 内部各自有日志和通知，能走到这的是意外 bug，至少留下日志痕迹
      void errorFileLog('library', 'reconcile-unexpected', { error: String(e) })
      console.error('音乐库后台重扫失败:', e)
    }
  }

  return {
    tracks,
    loadFailed,
    scanFolders,
    scanning,
    lastScanTime,
    searchQuery,
    viewFilter,
    likedQueueTracks,
    setSearchQuery,
    clearSearch,
    filterByArtist,
    filterByAlbum,
    clearViewFilter,
    scanFolder,
    addFiles,
    importDownloadedFile,
    rescanAll,
    verifyTrack,
    resolvePlayIntent,
    invalidatePlayIntent,
    removeAllUnavailable,
    removeFolder,
    removeTrack,
    removeExtraFile,
    removeDeletedFile,
    extraFiles,
    restore,
    reconcileInBackground,
  }
})
