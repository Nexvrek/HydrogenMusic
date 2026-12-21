import {
  backupAppData as backupAppDataCommand,
  getAppData,
  saveAppData as saveAppDataCommand,
} from '@/services/tauriCommands'

// data/ 分区用户数据读写封装（Rust 侧 commands/appdata.rs）
// name 只允许小写字母+下划线；内容 schema 由各调用方自定义
//
// 保存走按名串行队列：同名保存严格按提交顺序落盘（防旧写覆盖新写），异名并行互不阻塞。Rust 侧唯一临时名原子写是并发防线的第二层。

// 每个数据文件名一条 promise 链（链上的 promise 永不 reject，见 saveAppData）
const saveChains = new Map<string, Promise<unknown>>()
let saveVersion = 0

// Rust get_app_data 的状态化结果。调用方必须区分四种状态：
// missing：正常首次启动，用空初始值就行
// loaded：正常返回数据
// corrupt：原文件损坏但已隔离为 .corrupt（现场保住了），可以用空初始值继续
// unavailable：临时 IO 错误/隔离失败，本会话禁止写回该文件（Rust 侧同步拒绝写入），store 不得进入"已 hydrate 可保存"状态，否则退出 flush 会把空数据覆盖用户原文件
export type AppDataLoad<T> =
  | { status: 'missing' }
  | { status: 'loaded'; data: T }
  | { status: 'corrupt'; backup?: string }
  | { status: 'unavailable'; error: string }

export async function loadAppData<T>(name: string): Promise<AppDataLoad<T>> {
  try {
    return await getAppData<AppDataLoad<T>>(name)
  } catch (e) {
    // command 层异常（名称校验失败/IPC 故障）同样视为不可用，不折叠成"没有数据"
    console.error(`读取用户数据 ${name} 失败:`, e)
    return { status: 'unavailable', error: String(e) }
  }
}

/**
 * 结构校验不过的合法 JSON 改名备份保留（Rust 侧编号找空位，绝不覆盖已有备份）。
 * 与 loadAppData 的 corrupt 隔离互补：那层管"不是 JSON"，这层管"是 JSON 但前端读不懂"。
 * 返回实际备份文件名供通知引用；失败返回 null，调用方应转只读处理，不得拿空数据覆盖原文件
 */
export async function backupAppData(name: string, label: string): Promise<string | null> {
  try {
    return await backupAppDataCommand(name, label)
  } catch (e) {
    console.error(`备份用户数据 ${name} 失败:`, e)
    return null
  }
}

/**
 * 排队保存。返回本次保存是否成功，失败不 reject（多数调用点 fire-and-forget，不强迫全员 catch），关心结果的调用方（如 MV 创作数据）检查返回值。
 */
export function saveAppData(name: string, data: unknown): Promise<boolean> {
  saveVersion++
  const prev = saveChains.get(name) ?? Promise.resolve()
  const next = prev.then(async () => {
    try {
      await saveAppDataCommand(name, data)
      return true
    } catch (e) {
      console.error(`保存用户数据 ${name} 失败:`, e)
      return false
    }
  })
  saveChains.set(name, next)
  return next
}

/** 等待所有已排队的保存落盘（退出前 flush 用） */
export async function flushAppData(): Promise<void> {
  // 保存可能在等待期间继续追加到同名链后面；循环到版本稳定，不能只等调用瞬间的快照
  while (true) {
    const version = saveVersion
    await Promise.allSettled([...saveChains.values()])
    if (version === saveVersion) return
  }
}
