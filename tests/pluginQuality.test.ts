import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  debugFileLog: vi.fn(),
}))

vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }))
vi.mock('@/utils/debug', () => ({
  DEBUG: false,
  errorFileLog: vi.fn(),
  debugFileLog: mocks.debugFileLog,
  setFrontendFileLogging: vi.fn(),
}))

import { createPluginProvider } from '@/services/pluginProvider'
import { selectedQuality, setSelectedQuality } from '@/services/cloudProviders'
import { useSettingsStore } from '@/stores/settingsStore'
import type { PluginSummary } from '@/services/pluginHost'
import type { AppSettings } from '@/types/settings'

function appSettings(overrides: Partial<AppSettings>): AppSettings {
  return {
    schemaVersion: 1,
    minimizeToTray: false,
    playerAlwaysOnTop: false,
    playbackFade: true,
    playbackPreload: false,
    playbackPreloadNext: 1,
    playbackPreloadPrev: 1,
    debugFileLogging: false,
    automaticUpdatesEnabled: true,
    logoHomePath: '/',
    downloadDir: '',
    pluginQualities: {},
    coverBlur: false,
    lyricBlur: false,
    backgroundMode: 'default',
    backgroundColor: '#b0d1d9',
    backgroundImage: null,
    backgroundImageBlur: 0,
    backgroundVeil: 15,
    playerFollowsBackground: true,
    scanFolders: [],
    scanBlacklist: [],
    shortcuts: {},
    desktopLyricEnabled: false,
    desktopLyricLocked: false,
    desktopLyricLineCount: 2,
    desktopLyricSecondary: 'next',
    desktopLyricFontSize: 32,
    desktopLyricOpacityLevel: 10,
    desktopLyricWidth: null,
    ...overrides,
  }
}

function summary(): PluginSummary {
  return {
    id: 'demo',
    enabled: true,
    installedAt: '2026-09-29T00:00:00Z',
    displayName: '测试插件',
    description: '测试',
    author: 'test',
    version: '1.0.0',
    hosts: ['example.com'],
    qualities: ['std', 'hq', 'sq'],
    defaultQuality: 'hq',
    pageSize: 500,
    schemaVersion: 5,
    capabilities: {
      search: true,
      playlist: false,
      collect: false,
      albumArtistDetail: true,
      onlineMv: false,
      lyric: false,
      recommendPublic: false,
      recommendPersonal: false,
      likeImport: false,
      trackDetail: false,
    },
    requiresAuth: false,
    signature: { status: 'verified' },
    brokenReason: null,
    hasCredentials: false,
  }
}

describe('按插件选音质', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
  })

  it('没选过时用插件的默认档', () => {
    const provider = createPluginProvider(summary())
    expect(selectedQuality(provider)).toBe('hq')
  })

  it('选过且仍在声明里就用选过的', () => {
    const provider = createPluginProvider(summary())
    useSettingsStore().pluginQualities = { demo: 'sq' }
    expect(selectedQuality(provider)).toBe('sq')
  })

  it('别的插件的选择不影响这个插件', () => {
    const provider = createPluginProvider(summary())
    useSettingsStore().pluginQualities = { other: 'sq' }
    expect(selectedQuality(provider)).toBe('hq')
  })

  // 插件升级改了档位名：存的值已经不是它声明的任何一档，不能原样发给插件
  it('选过的档位不在声明里时回落默认档并留日志', () => {
    const provider = createPluginProvider(summary())
    useSettingsStore().pluginQualities = { demo: 'exhigh' }
    expect(selectedQuality(provider)).toBe('hq')
    expect(mocks.debugFileLog).toHaveBeenCalledWith('quality', 'saved-quality-not-declared', {
      plugin: 'demo',
      saved: 'exhigh',
      fallback: 'hq',
    })
  })

  it('保存时只改这个插件那一项，其余插件的选择原样带上', async () => {
    const provider = createPluginProvider(summary())
    const settings = useSettingsStore()
    settings.pluginQualities = { other: 'lossless' }
    const saved = { other: 'lossless', demo: 'sq' }
    mocks.invoke.mockResolvedValue({ revision: 2, settings: appSettings({ pluginQualities: saved }) })
    await setSelectedQuality(provider, 'sq')
    expect(mocks.invoke).toHaveBeenCalledWith('update_settings', {
      patch: { pluginQualities: saved },
    })
    // 以 Rust 返回的快照回填
    expect(settings.pluginQualities).toEqual(saved)
  })

  it('拒绝保存插件没声明的档位，不发请求', async () => {
    const provider = createPluginProvider(summary())
    await expect(setSelectedQuality(provider, 'master')).rejects.toThrow('master')
    expect(mocks.invoke).not.toHaveBeenCalled()
  })

  it('摘要缺默认档（只有包坏了才会）时拒绝创建 provider', () => {
    expect(() => createPluginProvider({ ...summary(), defaultQuality: null })).toThrow('默认音质')
  })
})
