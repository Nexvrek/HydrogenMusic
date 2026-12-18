import type { OfflineMvTimingSegment } from '@/types/offlineMv'

export type OfflineMvSeekSettleDecision = 'settled' | 'retry' | 'accept-available' | 'stop'

const AVAILABLE_FRAME_TOLERANCE_SECONDS = 1

/** metadata 可用后，将 seek 目标限制在媒体允许的时间范围内。 */
export function clampOfflineMvSeekTime(targetTime: number, duration: number): number {
  const nonNegativeTarget = Number.isFinite(targetTime) ? Math.max(0, targetTime) : 0
  if (!Number.isFinite(duration) || duration < 0) return nonNegativeTarget
  return Math.min(nonNegativeTarget, duration)
}

/** settle 超限时只接受靠近媒体边界的实际可用帧；其余异常安全停止，避免 seeked 风暴。 */
export function decideOfflineMvSeekSettlement(
  currentTime: number,
  targetTime: number,
  duration: number,
  tolerance: number,
  retryCount: number,
  maxRetries: number,
): OfflineMvSeekSettleDecision {
  if (Number.isFinite(currentTime) && Math.abs(currentTime - targetTime) <= tolerance) {
    return 'settled'
  }
  if (retryCount < maxRetries) return 'retry'

  if (Number.isFinite(currentTime) && Number.isFinite(duration) && duration >= 0) {
    const availableTime = clampOfflineMvSeekTime(currentTime, duration)
    const targetAtBoundary = targetTime === 0 || targetTime === duration
    if (availableTime === currentTime
      && targetAtBoundary
      && Math.abs(currentTime - targetTime) <= Math.max(tolerance, AVAILABLE_FRAME_TOLERANCE_SECONDS)) {
      return 'accept-available'
    }
  }
  return 'stop'
}

/** 时间轴段的运行时身份；不依赖 Vue 响应式代理对象引用。 */
export function offlineMvSegmentKey(segment: OfflineMvTimingSegment): string {
  return `${segment.start}:${segment.end}:${segment.videoTiming}`
}

/** seek 收敛失败后的段级冷却锁：只锁失败的（媒体代次, 段），不停整条媒体会话 */
export interface OfflineMvSeekFailureLock {
  generation: number
  segmentKey: string
  /** performance.now() 时间轴上的冷却截止点 */
  until: number
}

/** 冷却锁是否阻止对给定段发起 seek。代次不符（媒体会话已重建）、冷却过期或段不同时不阻止，失败局部化，后续覆盖段与冷却结束后的自动重试都不受单段失败连坐。 */
export function offlineMvSeekLockBlocks(
  lock: OfflineMvSeekFailureLock | null,
  generation: number,
  segmentKey: string,
  now: number,
): boolean {
  return !!lock
    && lock.generation === generation
    && now < lock.until
    && lock.segmentKey === segmentKey
}

/** 视频文件已在当前覆盖段内自然结束时，抑制同步循环重新显示文件末帧。用户向前 seek 超过校准容差后允许重播。 */
export function shouldSuppressEndedOfflineMvSegment(
  endedSegmentKey: string | null,
  endedVideoTime: number,
  segment: OfflineMvTimingSegment,
  videoTime: number,
): boolean {
  return endedSegmentKey === offlineMvSegmentKey(segment) && videoTime >= endedVideoTime - 0.5
}
