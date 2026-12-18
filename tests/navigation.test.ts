import { describe, it, expect, vi, beforeEach } from 'vitest'
import { reactive } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { createNavStack } from '@/utils/navStack'
import type { CloudProvider } from '@/types/cloudProvider'

// 去插件首页只碰 provider 的这两样
type FakeProvider = Pick<CloudProvider, 'nav' | 'clearSearch'>

const { routerPush, providers } = vi.hoisted(() => ({
  routerPush: vi.fn(),
  providers: new Map<string, FakeProvider>(),
}))
vi.mock('@/router', () => ({ default: { push: routerPush } }))
vi.mock('@/services/cloudProviders', () => ({
  getProvider: (platform: string | null): FakeProvider | null =>
    platform === null ? null : providers.get(platform) ?? null,
}))
// 被测的两个函数用不到播放器，桩掉免得拉起整条音频层
vi.mock('@/stores/playerStore', () => ({ usePlayerStore: () => ({ widgetState: true }) }))

import { navigateToCloud, navigateToCloudHome } from '@/utils/navigation'
import { useUiStore } from '@/stores/uiStore'

function fakeProvider(): FakeProvider {
  return reactive({ nav: createNavStack(), clearSearch: vi.fn<() => void>() })
}

// 停在歌手页、前进链上还有一张专辑：回首页之前的典型现场
function providerOnArtistPage(): FakeProvider {
  const provider = fakeProvider()
  provider.nav.push({ view: 'playlist', id: '1' })
  provider.nav.push({ view: 'artist', id: '2' })
  provider.nav.push({ view: 'album', id: '3' })
  provider.nav.back()
  return provider
}

beforeEach(() => {
  setActivePinia(createPinia())
  routerPush.mockClear()
  providers.clear()
})

describe('navigateToCloudHome：Logo 去插件首页', () => {
  it('清空这个插件的导航历史与搜索层，再进它的插件页', () => {
    const provider = providerOnArtistPage()
    providers.set('demo', provider)

    navigateToCloudHome('demo')

    expect(provider.nav.entries).toEqual([])
    expect(provider.nav.current).toBe(null)
    expect(provider.nav.canBack).toBe(false)
    expect(provider.nav.canForward).toBe(false)
    expect(provider.clearSearch).toHaveBeenCalledTimes(1)
    expect(routerPush).toHaveBeenCalledWith({ path: '/cloud', query: { platform: 'demo' } })
    expect(useUiStore().selectedCloudPlatform).toBe('demo')
  })

  it('只清去的那个插件，别的插件的历史原样留着', () => {
    const target = providerOnArtistPage()
    const other = providerOnArtistPage()
    providers.set('demo', target)
    providers.set('other', other)

    navigateToCloudHome('demo')

    expect(other.nav.current).toEqual({ view: 'artist', id: '2' })
    expect(other.nav.canForward).toBe(true)
    expect(other.clearSearch).not.toHaveBeenCalled()
  })

  it('还没选过插件：去插件卡片选择页，没有要清的', () => {
    navigateToCloudHome(null)

    expect(routerPush).toHaveBeenCalledWith('/cloud')
    expect(useUiStore().selectedCloudPlatform).toBe(null)
  })

  it('插件不可用（getProvider 给不出）时照常跳转，由插件页自己显示不可用', () => {
    navigateToCloudHome('gone')

    expect(routerPush).toHaveBeenCalledWith({ path: '/cloud', query: { platform: 'gone' } })
  })
})

describe('navigateToCloud：其余入口回插件当前那一页', () => {
  it('不动导航历史与搜索层', () => {
    const provider = providerOnArtistPage()
    providers.set('demo', provider)

    navigateToCloud('demo')

    expect(provider.nav.current).toEqual({ view: 'artist', id: '2' })
    expect(provider.nav.canForward).toBe(true)
    expect(provider.clearSearch).not.toHaveBeenCalled()
  })
})
