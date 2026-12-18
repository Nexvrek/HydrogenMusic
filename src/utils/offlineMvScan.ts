// 离线 MV 导入的全流扫描：离屏 video 静音 16 倍速播完全片。
//
// 能力边界（实测认知，非缺陷）：浏览器解码器对坏帧容错，花屏/跳帧不会抛 error，只有结构性损坏（截断、容器坏、流无法继续解码）才报错。因此本扫描的可达上限是"结构完整、可解码到结尾"，耗时 ≈ 片长 ÷ 16。通过后由调用方按 sha256 记白名单，同一文件之后免扫。

/** 浏览器普遍支持的最高倍速；超过会被静默钳制 */
const SCAN_PLAYBACK_RATE = 16
/** 扫描停滞判定：进度无前进超过该时长视为解码卡死 */
const SCAN_STALL_TIMEOUT_MS = 10_000
/** 播放头距离时长小于该值视为已到结尾。25fps 下 0.5s 约 12 帧，真截断的文件卡点远在这之前 */
const SCAN_END_TOLERANCE_S = 0.5

/** 失败瞬间的元素现场快照，随 err 日志落盘。区分数据饿死（readyState 低且 networkState 空闲、bufferedEnd 停在卡住的位置附近）和解码卡死（数据够但 currentTime 不走）就靠这组数字 */
export interface OfflineMvScanDiagnostics {
  currentTime: number
  duration: number
  readyState: number
  networkState: number
  bufferedRanges: number
  bufferedEnd: number
  mediaErrorCode: number
}

export interface OfflineMvScanResult {
  ok: boolean
  /** 失败原因（用户可读） */
  error?: string
  diagnostics?: OfflineMvScanDiagnostics
}

/** 扫描视频能否完整解码。onProgress 收 0-100 整数（长任务必须有进度输出）。返回而非抛出，调用方以返回值分支，不需要 try/catch。signal 中止 → resolve({ok:false, error:'已取消'})，调用方靠任务代次丢弃结果，不依赖该文案 */
export function scanOfflineMvVideo(
  src: string,
  onProgress: (percent: number) => void,
  signal?: AbortSignal,
): Promise<OfflineMvScanResult> {
  return new Promise(resolve => {
    const video = document.createElement('video')
    video.muted = true
    video.preload = 'auto'
    let stallTimer: ReturnType<typeof setTimeout> | null = null
    let lastTime = -1
    // settled 幂等守卫：error/ended/abort 可能相邻触发，只第一个终态生效
    let settled = false
    const onAbort = () => finish({ ok: false, error: '已取消' })

    const snapshotDiagnostics = (): OfflineMvScanDiagnostics => {
      const ranges = video.buffered.length
      return {
        currentTime: Number(video.currentTime.toFixed(2)),
        duration: Number.isFinite(video.duration) ? Number(video.duration.toFixed(2)) : -1,
        readyState: video.readyState,
        networkState: video.networkState,
        bufferedRanges: ranges,
        bufferedEnd: ranges > 0 ? Number(video.buffered.end(ranges - 1).toFixed(2)) : -1,
        mediaErrorCode: video.error?.code ?? -1,
      }
    }

    const finish = (result: OfflineMvScanResult) => {
      if (settled) return
      settled = true
      if (stallTimer) clearTimeout(stallTimer)
      signal?.removeEventListener('abort', onAbort)
      video.removeAttribute('src')
      video.load() // 释放解码器资源
      resolve(result)
    }

    if (signal?.aborted) {
      finish({ ok: false, error: '已取消' })
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    const armStallTimer = () => {
      if (stallTimer) clearTimeout(stallTimer)
      stallTimer = setTimeout(() => {
        // 有些机器的 WebView2 高倍速播到流末尾不发 ended，时钟停在结尾也不再有 timeupdate，只剩停滞计时器醒来。扫描目标是可解码到结尾，播放头已到结尾就是达成，按成功收束；真截断/损坏的文件是中途卡住，播放头远够不到时长，照常判失败
        const reachedEnd = video.ended
          || (Number.isFinite(video.duration) && video.duration > 0
            && video.currentTime >= video.duration - SCAN_END_TOLERANCE_S)
        if (reachedEnd) {
          finish({ ok: true })
          return
        }
        finish({ ok: false, error: '解码停滞，视频可能已损坏', diagnostics: snapshotDiagnostics() })
      }, SCAN_STALL_TIMEOUT_MS)
    }

    video.addEventListener('error', () => {
      finish({ ok: false, error: '视频无法解码（格式不支持或文件损坏）', diagnostics: snapshotDiagnostics() })
    })
    video.addEventListener('ended', () => {
      finish({ ok: true })
    })
    video.addEventListener('timeupdate', () => {
      if (video.currentTime > lastTime) {
        lastTime = video.currentTime
        armStallTimer()
      }
      if (Number.isFinite(video.duration) && video.duration > 0) {
        onProgress(Math.min(100, Math.round(video.currentTime / video.duration * 100)))
      }
    })
    video.addEventListener('canplay', () => {
      video.playbackRate = SCAN_PLAYBACK_RATE
      video.play().catch(() => {
        finish({ ok: false, error: '视频无法开始播放', diagnostics: snapshotDiagnostics() })
      })
    }, { once: true })

    armStallTimer()
    video.src = src
  })
}
