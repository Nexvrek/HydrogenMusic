// 单例服务型 composable：检测结果与请求代次在模块级，全应用一份
import { ref } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import { DEBUG, debugFileLog } from '@/utils/debug'

const detectedBpm = ref<number | null>(null)
// 每次分析一个递增的编号，同时交给 Rust：切歌叫停与新一次开始到达那边的先后不保证，按编号认谁新谁旧
let currentId = 0

/** 分析谁：本地文件按路径；云端歌按曲目身份记结果，数据读播放引擎里正在放的那个地址的下载缓存 */
export type BpmTarget = { kind: 'file'; path: string } | { kind: 'stream'; cacheKey: string; url: string }

export function useBpmDetector() {
  /**
   * 先按开头 45 秒给初值，再按整首纠正一次。整首的结果 Rust 那边记下来，之后再放这首两次都直接给它。
   * 云端歌不另下载，整首那次要等这首在引擎里下完才出结果
   */
  async function analyze(target: BpmTarget) {
    const id = ++currentId
    detectedBpm.value = null
    for (const whole of [false, true]) {
      try {
        const result = target.kind === 'file'
          ? await invoke<number | null>('analyze_bpm', { filePath: target.path, whole, token: id })
          : await invoke<number | null>('analyze_bpm_url', { cacheKey: target.cacheKey, url: target.url, whole, token: id })
        if (id !== currentId) return
        if (result !== null) {
          detectedBpm.value = Math.round(result)
          if (DEBUG) console.log(`[BPM] stratum-dsp ${whole ? '整首' : '开头'}: ${detectedBpm.value}`)
        } else if (DEBUG) {
          console.log(`[BPM] stratum-dsp ${whole ? '整首' : '开头'}: 未检测到`)
        }
      } catch (e) {
        if (id === currentId) void debugFileLog('bpm', whole ? 'whole-failed' : 'head-failed', { kind: target.kind, error: String(e) })
        return
      }
    }
  }

  function stopDetection() {
    currentId++
    detectedBpm.value = null
    // 叫停 Rust 那边编号更早的分析：读网络缓存的那一路会放掉手里的下载缓存，不让上一首在后台接着下
    void invoke('cancel_bpm', { before: currentId }).catch((e: unknown) => {
      void debugFileLog('bpm', 'cancel-failed', { error: String(e) })
    })
  }

  return {
    detectedBpm,
    analyze,
    stopDetection,
  }
}
