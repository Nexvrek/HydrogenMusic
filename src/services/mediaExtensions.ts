// 媒体扩展名清单以 Rust 侧 AUDIO_EXTENSIONS / IMAGE_EXTENSIONS 为唯一真相源，经 get_media_extensions 下发；前端选文件对话框统一走 dialogExtensions，不另存第二份
import { getMediaExtensions, type MediaExtensions } from '@/services/tauriCommands'
import { errorFileLog } from '@/utils/debug'
import { useNoticeStore } from '@/stores/noticeStore'

let cached: MediaExtensions | null = null
let inflight: Promise<MediaExtensions> | null = null

function loadMediaExtensions(): Promise<MediaExtensions> {
  if (cached) return Promise.resolve(cached)
  if (!inflight) {
    inflight = getMediaExtensions()
      .then((result) => {
        cached = result
        return result
      })
      .finally(() => {
        inflight = null
      })
  }
  return inflight
}

/** 取指定类型的扩展名过滤器；失败时通知用户并记 err 日志，返回 null 让调用方放弃打开选择框，下次点击可重试 */
export async function dialogExtensions(kind: 'audio' | 'image'): Promise<string[] | null> {
  try {
    const extensions = await loadMediaExtensions()
    return extensions[kind]
  } catch (error) {
    await errorFileLog('media-extensions', 'load-failed', { kind, error: String(error) })
    useNoticeStore().push(`读取支持的文件类型失败：${String(error)}`, { type: 'error' })
    return null
  }
}
