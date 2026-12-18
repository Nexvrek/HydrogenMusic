import type { QueueSourceUpdate } from '@/types/queue'

// 主窗口只有一个 playerStore 实例。handler 放 globalThis 防 HMR 只替换本模块时丢注册；provider 不反向 import playerStore，避免形成 cloudProviders 的模块循环
const KEY = '__hydrogen_queue_source_update_handler'
type Runtime = typeof globalThis & { [KEY]?: (update: QueueSourceUpdate) => void }
const runtime = globalThis as Runtime

export function setQueueSourceUpdateHandler(next: (update: QueueSourceUpdate) => void): void {
  runtime[KEY] = next
}

export function publishQueueSourceUpdate(update: QueueSourceUpdate): void {
  runtime[KEY]?.(update)
}
