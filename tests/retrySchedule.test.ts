import { describe, expect, it, vi } from 'vitest'

import { RETRY_DELAYS_MS, runWithRetry } from '@/services/retrySchedule'

describe('retrySchedule', () => {
  it('严格按 5/10/30/60/120 秒重试后成功', async () => {
    const waits: number[] = []
    const operation = vi.fn(async (attempt: number) => {
      if (attempt < 5) throw new Error(`fail-${attempt}`)
      return 'ok'
    })

    await expect(runWithRetry(operation, { timer: { wait: async delay => { waits.push(delay) } } })).resolves.toBe('ok')
    expect(waits).toEqual([...RETRY_DELAYS_MS])
    expect(operation).toHaveBeenCalledTimes(6)
  })

  it('shouldContinue 可在等待前终止', async () => {
    const wait = vi.fn(async () => undefined)
    await expect(runWithRetry(async () => { throw new Error('stop') }, {
      timer: { wait },
      shouldContinue: (_error, nextAttempt) => nextAttempt < 2,
    })).rejects.toThrow('stop')
    expect(wait).toHaveBeenCalledTimes(1)
  })
})
