import { describe, expect, it } from 'vitest'
import {
  compareVersions,
  doneActions,
  failureActions,
  formPage,
  overwriteVerb,
  transition,
} from '../src/setup/flow'
import type { Finished } from '../src/setup/protocol'

const okFinished: Finished = { ok: true, error: null, logPath: 'x', notes: [] }
const badFinished: Finished = { ok: false, error: 'boom', logPath: 'x', notes: [] }

describe('安装管理器页面状态机', () => {
  it('bootstrap 按模式落页', () => {
    expect(transition('loading', { type: 'bootstrap', mode: 'install', installed: false, finished: null, busy: false }, 'install')).toBe('welcome')
    expect(transition('loading', { type: 'bootstrap', mode: 'uninstall', installed: true, finished: null, busy: false }, 'uninstall')).toBe('select')
    expect(transition('loading', { type: 'bootstrap', mode: 'uninstall', installed: false, finished: null, busy: false }, 'uninstall')).toBe('noRecord')
    expect(transition('loading', { type: 'bootstrap', mode: 'update', installed: true, finished: null, busy: true }, 'update')).toBe('progress')
  })

  it('更新模式晚到的前端按快照落页', () => {
    expect(transition('loading', { type: 'bootstrap', mode: 'update', installed: true, finished: okFinished, busy: false }, 'update')).toBe('done')
    expect(transition('loading', { type: 'bootstrap', mode: 'update', installed: true, finished: badFinished, busy: false }, 'update')).toBe('failure')
    // 前端热重载时 Rust 还在跑安装：回到进度页而不是欢迎页
    expect(transition('loading', { type: 'bootstrap', mode: 'install', installed: false, finished: null, busy: true }, 'install')).toBe('progress')
  })

  it('运行中检测、返回与强行继续', () => {
    expect(transition('welcome', { type: 'appRunning' }, 'install')).toBe('running')
    expect(transition('select', { type: 'appRunning' }, 'uninstall')).toBe('running')
    expect(transition('running', { type: 'back' }, 'install')).toBe('welcome')
    expect(transition('running', { type: 'back' }, 'uninstall')).toBe('select')
    expect(transition('running', { type: 'started' }, 'install')).toBe('progress')
    // 进度页收到 appRunning 不动（不该发生，但状态机不能被它带偏）
    expect(transition('progress', { type: 'appRunning' }, 'install')).toBe('progress')
  })

  it('完成与失败，失败后重试回进度页', () => {
    expect(transition('progress', { type: 'finished', ok: true }, 'install')).toBe('done')
    expect(transition('progress', { type: 'finished', ok: false }, 'update')).toBe('failure')
    expect(transition('failure', { type: 'started' }, 'update')).toBe('progress')
  })

  it('按钮组按模式定死', () => {
    expect(failureActions('install')).toMatchObject({ openLog: true, retry: true, openDir: false })
    expect(failureActions('update')).toMatchObject({ openLog: true, retry: true, openDir: false })
    expect(failureActions('uninstall')).toMatchObject({ openLog: true, retry: false, openDir: true })
    expect(doneActions('install', false)).toMatchObject({ launch: true, closeLabel: '完成' })
    expect(doneActions('update', false)).toMatchObject({ launch: true, closeLabel: '关闭' })
    expect(doneActions('update', true).launch).toBe(false)
    expect(doneActions('uninstall', false).launch).toBe(false)
    expect(formPage('install')).toBe('welcome')
    expect(formPage('uninstall')).toBe('select')
  })

  it('版本比较按数字段，不按字符串', () => {
    expect(compareVersions('0.1.9', '0.1.10')).toBe(-1)
    expect(compareVersions('0.1.10', '0.1.9')).toBe(1)
    expect(compareVersions('1.0.0', '1.0.0')).toBe(0)
    expect(compareVersions('x', '1.0.0')).toBe(0)
    expect(overwriteVerb('0.1.1', '0.1.2')).toBe('升级')
    expect(overwriteVerb('0.2.0', '0.1.2')).toBe('降级')
    expect(overwriteVerb('0.1.2', '0.1.2')).toBe('重装')
    expect(overwriteVerb(null, '0.1.2')).toBe('覆盖')
  })
})
