import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}))

import { invoke } from '@tauri-apps/api/core'
import { debugFileLog, setFrontendFileLogging } from '@/utils/debug'

const invokeMock = vi.mocked(invoke)

beforeEach(() => {
  vi.clearAllMocks()
  setFrontendFileLogging(false)
})

describe('前端文件日志', () => {
  it('开关关闭时不跨 IPC 写日志', async () => {
    await debugFileLog('audio', 'waiting', { track: 'demo:1' })

    expect(invokeMock).not.toHaveBeenCalled()
  })

  it('开关开启时组装单行结构化消息', async () => {
    setFrontendFileLogging(true)

    await debugFileLog('offline-mv', 'error', {
      track: 'local:1\nforged',
      code: 4,
    })

    expect(invokeMock).toHaveBeenCalledWith('frontend_debug_log', {
      message: '[offline-mv] error track=local:1 forged code=4',
    })
  })
})
