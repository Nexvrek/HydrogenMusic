export const RETRY_DELAYS_MS = [5_000, 10_000, 30_000, 60_000, 120_000] as const

export interface RetryTimer {
  wait(delayMs: number): Promise<void>
}

const defaultTimer: RetryTimer = {
  wait: delayMs => new Promise(resolve => setTimeout(resolve, delayMs)),
}

/** 首次调用立即执行，失败后只按 5/10/30/60/120 秒五档重试，不额外补第六次。 */
export async function runWithRetry<T>(
  operation: (attempt: number) => Promise<T>,
  options: {
    timer?: RetryTimer
    shouldContinue?: (error: unknown, nextAttempt: number) => boolean | Promise<boolean>
  } = {},
): Promise<T> {
  const timer = options.timer ?? defaultTimer
  let attempt = 0
  while (true) {
    try {
      return await operation(attempt)
    } catch (error) {
      const delay = RETRY_DELAYS_MS[attempt]
      if (delay === undefined) throw error
      const nextAttempt = attempt + 1
      if (options.shouldContinue && !await options.shouldContinue(error, nextAttempt)) throw error
      await timer.wait(delay)
      attempt = nextAttempt
    }
  }
}
