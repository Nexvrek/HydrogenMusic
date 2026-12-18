// 数据刷新编排（设置页"数据刷新"入口）：重扫本地音乐库 + 按 id 向插件查回本地已有云端曲目的最新信息，覆盖喜欢/歌单的展示快照。
//
// 刷的是"信息"不是"成员"：喜欢名单与歌单 keys 一个字不动，也不拿云端列表跟本地成员对账。本地歌单是导入那一刻的克隆，云端那个歌单后来加了删了跟本地没有关系，唯一有意义的验证信号是曲目自己还在不在、能不能播。
//
// 开始后不可取消（调用方负责确认与模态），单个插件失败记入结果继续下一个
import { getProvider } from '@/services/cloudProviders'
import { useLibraryStore } from '@/stores/libraryStore'
import { useLikeStore } from '@/stores/likeStore'
import { usePlaylistStore } from '@/stores/playlistStore'
import { usePluginRegistryStore } from '@/stores/pluginRegistryStore'
import { debugFileLog, errorFileLog } from '@/utils/debug'
import { sourceOfKey, trackKey } from '@/utils/trackKey'
import type { Track } from '@/types/track'

export interface RefreshProgress {
  /** 当前阶段的人话描述（模态进度文字） */
  detail: string
  /** 已处理曲目数 / 总曲目数。本地库那一段按库里的曲目数计权，云端按集合大小 */
  current: number
  total: number
}

/** 报告里点名的一首歌。展示层一行一首，曲名与歌手分开给，别在这里拼字符串 */
export interface ReportTrack {
  title: string
  artist: string
}

/**
 * 给用户看的情况说明。拆成判别联合而不是拼好的句子，因为展示层要把曲目名单独标出来，字符串一拼就分不出哪段是歌名了
 */
export type RefreshReport =
  /** 整个插件没刷成，没有具体名单可点 */
  | { kind: 'skipped'; scope: string; reason: string; count: number }
  /** 点得出名的一批：没取到信息，或者插件判的某一种不可播原因 */
  | { kind: 'tracks'; scope: string; what: string; tracks: ReportTrack[] }

export interface RefreshResult {
  /** 成功取回信息的云端曲目数 */
  refreshedTracks: number
  /** 整段失败的插件描述，空数组=全部成功 */
  failures: string[]
  /** 跳过了谁、哪几首没取到、哪几首现在不可播 */
  reports: RefreshReport[]
}

/**
 * 一次向插件要多少首。真正的硬约束是宿主的响应体上限与单次调用超时，这个数离两者都还很远，定它是为了进度条：进度只在每批回来时才推得动，批越大跳得越粗（1185 首按 200 一批只有 6 次更新，四秒里跳六下，看着就是一格一格的）。
 * 插件内部通常还会按平台的请求体上限再分一次片，两层互不干扰
 */
export const BATCH_SIZE = 100

/**
 * 连续这么久一首都没落地，进度文字就从速率改报已完成数。
 *
 * 速率说的是"刚过去那一秒有多快"，卡住时它一直是零，光看这个分不出是慢还是死了；这时候用户要的是"停在哪了"。恢复推进后自动换回速率，具体数值跟着藏起来，免得又变成那个整批跳的累计数
 */
export const STALL_HINT_MS = 10_000

export async function refreshAllData(
  onProgress: (progress: RefreshProgress) => void,
): Promise<RefreshResult> {
  const library = useLibraryStore()
  const like = useLikeStore()
  const playlist = usePlaylistStore()
  const registry = usePluginRegistryStore()

  // 集合取真实成员而不是快照池：两个池都只增不减（取消喜欢、重新同步挤掉的旧成员都不删快照），拿池当集合会去查一批界面上根本看不到的歌，然后把它们报进结果里。
  // 两边的 Map 合并天然去重，同一首歌在多个歌单加喜欢里也只查一次
  const members = new Map([...playlist.cloudMembers(), ...like.cloudMembers()])
  const bySource = new Map<string, string[]>()
  for (const key of members.keys()) {
    const source = sourceOfKey(key)
    if (source === '') continue
    const bucket = bySource.get(source)
    if (bucket) bucket.push(key)
    else bySource.set(source, [key])
  }

  // 总数从一开始就是准的。本地库那一段按库里的曲目数计权：它也是在刷曲目信息，按"一格"算的话几千首本地歌会被几千首云端歌挤成进度条上看不见的一丝
  const localTotal = library.tracks.length
  const total = Math.max(1, localTotal + members.size)
  let current = 0
  const failures: string[] = []
  const reports: RefreshReport[] = []
  let refreshedTracks = 0

  const report = (detail: string) => onProgress({ detail, current, total })

  void debugFileLog('refresh', 'start', {
    localTracks: localTotal,
    cloudMembers: members.size,
    sources: [...bySource.keys()].join('、'),
  })

  // 本地库全量重扫：存在性核对、元数据刷新、灰歌恢复都在这一步
  report('正在重新扫描本地音乐库')
  try {
    await library.rescanAll()
    void debugFileLog('refresh', 'rescan-done', { tracks: library.tracks.length })
  } catch (error) {
    failures.push('本地音乐库重扫失败')
    void errorFileLog('refresh', 'rescan-failed', { error: String(error) })
  }
  current += localTotal

  // 云端曲目：每个来源分批按 id 查详情
  for (const [source, keys] of bySource) {
    const summary = registry.usable.find(p => p.id === source)
    const provider = getProvider(source)
    const name = summary?.displayName ?? source
    // 跳过也要把这批算进已处理，否则进度条停在中途被完成态硬拉到 100%
    const skip = (reason: string) => {
      reports.push({ kind: 'skipped', scope: name, reason, count: keys.length })
      current += keys.length
      void debugFileLog('refresh', 'source-skipped', { source, reason, tracks: keys.length })
    }

    if (!summary || !provider) {
      skip('插件不可用')
      continue
    }
    // 要登录的插件先试着恢复登录态（宿主保管的凭证仍有效时会直接登上）。
    // 没登上就整个跳过：权限判定跟着登录态走，匿名结论会把会员歌与已购专辑统统写成不可播，那是一次实打实的数据倒退。纯匿名插件没有这一步，照刷
    if (summary.requiresAuth) {
      report(`正在连接「${name}」`)
      if (!provider.loggedIn) await provider.checkLoginStatus()
      if (!provider.loggedIn) {
        skip('未登录')
        continue
      }
    }
    if (!provider.getTracksByIds) {
      skip('插件不支持刷新曲目信息')
      continue
    }

    report(`正在通过「${name}」更新 ${keys.length} 首曲目信息`)
    const collected: Track[] = []
    const missing: ReportTrack[] = []
    // 每秒结算一次真实吞吐：这一秒里实际落地了多少首。
    //
    // 拿单次请求的耗时去反推速率是不行的：那算的是上游这一趟回得快不快，一趟三秒回来照样能算出"每秒几百首"，而那三秒里用户看到的是不动的界面。
    // 按真实秒结算还让"零速度"有了准确含义，卡住提示才有判据可依
    let doneThisSecond = 0
    let lastRate = 0
    let idleSeconds = 0
    let stalled = false
    const detailNow = () => {
      if (stalled) return `正在等待「${name}」响应（已完成 ${collected.length} / ${keys.length} 首）`
      // 头一秒还没结算出速度，那就先不报数：宁可少一个数字，也别把"还没测到"显示成"每秒零首"（小歌单一秒内就跑完了，那个零会是用户看到的唯一数字）
      if (lastRate === 0) return `正在通过「${name}」更新曲目信息`
      return `正在通过「${name}」更新曲目信息（约 ${lastRate} 首/秒）`
    }
    const ticker = setInterval(() => {
      lastRate = doneThisSecond
      if (doneThisSecond > 0) {
        idleSeconds = 0
        stalled = false
      } else {
        idleSeconds += 1
        if (idleSeconds * 1000 >= STALL_HINT_MS) stalled = true
      }
      doneThisSecond = 0
      report(detailNow())
    }, 1000)

    try {
      for (let offset = 0; offset < keys.length; offset += BATCH_SIZE) {
        const batch = keys.slice(offset, offset + BATCH_SIZE)
        let list: Awaited<ReturnType<NonNullable<typeof provider.getTracksByIds>>>
        try {
          list = await provider.getTracksByIds(batch.map(key => key.slice(source.length + 1)))
        } catch (error) {
          failures.push(`「${name}」刷新失败`)
          void errorFileLog('refresh', 'source-failed', { source, error: String(error) })
          current += keys.length - offset
          break
        }
        // null=这次调用作废（插件被停用或卸载）。当成"一首都没查到"的话，剩下的批次会一路空转，最后报给用户一份几千首的假清单
        if (list === null) {
          failures.push(`「${name}」刷新中断（插件已不可用）`)
          void debugFileLog('refresh', 'source-aborted', { source, done: offset })
          current += keys.length - offset
          break
        }
        // 只收这一批请求过的、每首一次：插件多回的、重复回的都不算数，不然每批小请求都能换回一大份列表攒进 collected
        const requested = new Set(batch)
        const tracks = list.flatMap(track => {
          const fetched = provider.toPlayerTrack(track)
          if (!requested.delete(trackKey(fetched))) return []
          if (fetched.title.trim().length > 0) return [fetched]
          // 已下架曲目的详情偶尔只给空白标题，但可播结论仍然有效。刷新的是已有成员，所以保留本地快照里的名字，避免一次刷新把报告和持久快照都写成空行
          const previous = members.get(trackKey(fetched))
          return [{
            ...fetched,
            title: previous?.title ?? fetched.id,
            artist: fetched.artist.trim().length > 0 ? fetched.artist : (previous?.artist ?? ''),
          }]
        })
        collected.push(...tracks)
        // 对账基准是请求出去的 key，不是返回回来的：平台若对 id 做了归一化，按返回值反推会同时多出一个不认识的和少掉一个请求过的
        const got = new Set(tracks.map(t => trackKey(t)))
        for (const key of batch) {
          if (got.has(key)) continue
          // 查不到的那几首只有本地快照可读，键本身是最后的兜底（正常不会走到）
          missing.push(members.get(key) ?? { title: key, artist: '' })
        }
        current += batch.length
        doneThisSecond += batch.length
        // 进度条跟着这批立即走，文字用最近一整秒的实测值
        report(detailNow())
      }
    } finally {
      clearInterval(ticker)
    }

    // 落盘按来源攒一次再写：每批各写一次的话，批次间的网络往返比落盘防抖还长，两个数据文件会被整份重新序列化几十遍
    if (collected.length > 0) {
      report(`正在保存「${name}」的 ${collected.length} 首曲目信息`)
      const playlistUpdated = playlist.refreshSnapshots(collected)
      const likeUpdated = like.refreshSnapshots(collected)
      refreshedTracks += collected.length
      void debugFileLog('refresh', 'source-done', {
        source,
        fetched: collected.length,
        requested: keys.length,
        playlistUpdated,
        likeUpdated,
        missing: missing.length,
      })
    }

    if (missing.length > 0) {
      reports.push({ kind: 'tracks', scope: name, what: '没能取到信息', tracks: missing })
    }
    // 不可播的按插件给的原因分组。本体不认识 VIP、版权、地区限制这些概念，压成一个笼统的词就跟"不在那个云端歌单里"被说成"这首歌没了"是同一种错
    const byReason = new Map<string, ReportTrack[]>()
    for (const track of collected) {
      if (track.playable !== false) continue
      const reason = track.unplayableReason ?? '不可播放'
      const entry = { title: track.title, artist: track.artist }
      const named = byReason.get(reason)
      if (named) named.push(entry)
      else byReason.set(reason, [entry])
    }
    for (const [reason, tracks] of byReason) {
      reports.push({ kind: 'tracks', scope: name, what: reason, tracks })
    }
  }

  report('刷新完成')
  void debugFileLog('refresh', 'done', {
    refreshedTracks,
    failures: failures.length,
    reports: reports.length,
  })
  return { refreshedTracks, failures, reports }
}
