import { flushAppData } from '@/services/appData'

// 退出前 flush 注册表
//
// 带防抖/节拍的 store（session、mv 等）把自己的 flush 注册进来，退出路径（Rust emit "app-flush-exit" → main.ts 监听）统一调 flushAll()：各 store 先把防抖中的最新快照提交进保存队列，再等队列全部落盘。
// 同 id 重复注册覆盖旧条目：store 的 hydrate/restore 在 HMR 下可能重跑，不叠加。

// 返回值不消费（flushAll 只等完成）：允许 flush 实现顺带返回落盘结果给直接调用方
type FlushFn = () => Promise<unknown>

const registry = new Map<string, FlushFn>()

export function registerFlush(id: string, fn: FlushFn): void {
  registry.set(id, fn)
}

export async function flushAll(): Promise<void> {
  // 各 store flush（把防抖挂起的内容推进队列）→ 等保存队列清空
  await Promise.allSettled([...registry.values()].map(fn => fn()))
  await flushAppData()
}
