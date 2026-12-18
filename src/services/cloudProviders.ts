// 在线播放 provider 注册表
//
// 本体不含任何平台实现，在线播放能力全部来自已启用的插件。
// 解析只有一条规则：id 命中已启用插件就给 provider，否则没有，不认识的平台不兜底、不猜测、不降级。

import { useNoticeStore } from '@/stores/noticeStore'
import { usePluginRegistryStore } from '@/stores/pluginRegistryStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { debugFileLog } from '@/utils/debug'
import { createPluginProvider } from '@/services/pluginProvider'
import type { CloudProvider } from '@/types/cloudProvider'

// provider 持有响应式状态，必须每个插件只建一次；重建会把歌单搜索结果全丢了。
// 插件停用或卸载时清掉，下次启用是全新一份（旧实例的残留状态不该跟过来）
const providers = new Map<string, CloudProvider>()
const suspendedProviders = new Map<string, { active: boolean; revision: number }>()

export function getProvider(platform: string | null): CloudProvider | null {
  if (!platform) return null

  const registry = usePluginRegistryStore()
  const suspension = suspendedProviders.get(platform)
  if (suspension) {
    if (suspension.active || registry.refreshRevision <= suspension.revision) return null
    suspendedProviders.delete(platform)
  }
  const summary = registry.usable.find(p => p.id === platform)
  if (!summary) {
    // 插件没装、被停用或包坏了，连带丢掉它的响应式状态
    dropProvider(platform)
    return null
  }
  let provider = providers.get(platform)
  if (!provider) {
    // 登录态真源在 provider 的 authCheck 结果；回调仍刷新摘要，让凭证存在位及其他 manifest 展示保持最新，但 UI 不再把摘要的凭证存在位当成认证结果
    provider = createPluginProvider(
      summary,
      () => usePluginRegistryStore().refresh(),
      text => useNoticeStore().push(text, { type: 'error' }),
    )
    providers.set(platform, provider)
  }
  return provider
}

export type SearchAvailability = 'ok' | 'login-required' | 'unsupported'

/**
 * 标题栏在插件页按回车时能不能搜。搜索不看登录态本身，只看"这个插件现在能不能进主视图"：要登录的得先登录，纯匿名插件 provider 就绪即可，与 CloudMusic.vue 里 cloud 的准入是同一条判据。
 * 要登录却没登录时云音乐页显示的是登录面板，就算搜成功结果也没地方放，所以当作不能搜给反馈
 */
export function searchAvailability(provider: CloudProvider, requiresAuth: boolean): SearchAvailability {
  if (!provider.search) return 'unsupported'
  if (requiresAuth && !provider.loggedIn) return 'login-required'
  return 'ok'
}

/** 平台选择项。标题副标题图标全部来自插件 manifest，本体不认识任何具体平台 */
export interface PlatformEntry {
  id: string
  title: string
  subtitle: string
  /** 插件包里的图标（icon.png 或 icon.svg 编成的 data URL），没放就是 null，UI 自己占位 */
  icon: string | null
}

/**
 * 可选插件清单。与 getProvider 共用同一份来源（已启用且包能读出来的插件），两边分裂会出现"卡片点得进去但没有实现"这种状态
 */
export function listPlatforms(): PlatformEntry[] {
  const registry = usePluginRegistryStore()
  return registry.usable.map(p => ({
    id: p.id,
    title: p.displayName,
    subtitle: p.description,
    icon: registry.icons[p.id] ?? null,
  }))
}

/** 当前可用的全部 provider。跨平台反查（如按歌手名找 id）遍历这个，不认识具体平台 */
export function listProviders(): CloudProvider[] {
  const registry = usePluginRegistryStore()
  const result: CloudProvider[] = []
  for (const summary of registry.usable) {
    const provider = getProvider(summary.id)
    if (provider) result.push(provider)
  }
  return result
}

/**
 * 这个插件现在该用哪一档音质。所有取流调用方（播放、预载、下载、BPM 取样）都走这里，不各自拼：用户选过且仍在插件声明的档位里就用它，否则用插件的默认档。
 * 选过的值不在 qualities 里说明插件升级改了档位名，回落默认档并留一条调试日志
 */
export function selectedQuality(provider: CloudProvider): string {
  const saved = useSettingsStore().pluginQualities[provider.platformId]
  if (saved === undefined) return provider.defaultQuality
  if (provider.qualities.includes(saved)) return saved
  void debugFileLog('quality', 'saved-quality-not-declared', {
    plugin: provider.platformId,
    saved,
    fallback: provider.defaultQuality,
  })
  return provider.defaultQuality
}

/** 为这个插件记下选定的档位（从下一次取流开始生效，不重载正在播的那首） */
export async function setSelectedQuality(provider: CloudProvider, quality: string): Promise<void> {
  if (!provider.qualities.includes(quality)) {
    throw new Error(`档位 ${quality} 不在插件 ${provider.platformId} 声明的 qualities 里`)
  }
  const settings = useSettingsStore()
  await settings.update({
    pluginQualities: { ...settings.pluginQualities, [provider.platformId]: quality },
  })
}

/** 插件停用或卸载后调用，丢掉它的响应式状态 */
export function dropProvider(platform: string) {
  providers.get(platform)?.dispose()
  providers.delete(platform)
}

/** 插件管理操作期间禁止 registry 旧快照把刚作废的 provider 重新建回来 */
export function suspendProvider(platform: string) {
  const registry = usePluginRegistryStore()
  suspendedProviders.set(platform, { active: true, revision: registry.refreshRevision })
  providers.get(platform)?.invalidateRequests()
}

export function resumeProvider(platform: string) {
  suspendedProviders.delete(platform)
}

/** 宿主操作已成功，继续阻止旧 registry 快照复活 provider，直到下一次列表刷新成功 */
export function finalizeProviderSuspension(platform: string) {
  const suspension = suspendedProviders.get(platform)
  if (suspension) suspension.active = false
}
