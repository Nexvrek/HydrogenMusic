export type DownloadStatus =
  | 'queued'
  | 'resolving'
  | 'running'
  | 'paused'
  | 'canceling'
  | 'completed'
  | 'failed'
  | 'canceled'
  | 'interrupted'
  | 'missing'

export interface DownloadTask {
  taskId: string
  trackKey: string
  /** 下载任务只可能来自云端来源，即某个插件 id。本地曲目不进下载队列 */
  source: string
  trackId: string
  title: string
  artist: string
  artistNames?: string[]
  album: string
  coverUrl?: string
  quality: string
  status: DownloadStatus
  progress: number
  receivedBytes: number
  totalBytes: number | null
  filename: string | null
  filePath: string | null
  manifestPresent: boolean
  error: string
  createdAt: number
  completedAt: number | null
}

export interface DownloadProgressEvent {
  taskId: string
  receivedBytes: number
  totalBytes: number | null
}
