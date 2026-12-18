export interface OfflineMvTimingSegment {
  start: number
  end: number
  videoTiming: number
}

export interface OfflineMvData {
  /** 来源命名空间化的曲目键（见 utils/trackKey.ts），形如 <来源 id>:<曲目 id> */
  trackKey: string
  videoPath: string
  timing: OfflineMvTimingSegment[]
}
