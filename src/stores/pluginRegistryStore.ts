// 已装插件列表
//
// Rust 侧是真源，这里只缓存一份供 UI 渲染与 provider 解析用。任何改动（装、卸、启停、登录、登出）之后都重新拉一次全量，不做增量维护：插件数量是个位数，全量拉的成本可以忽略，而增量维护要处理"部分失败"这类分裂状态，不划算。
//
// Rust 摘要只声明凭证文件是否存在，不猜上游登录态。真实认证结果在 provider，设置页与插件管理面板都应读取 provider.loggedIn，避免过期凭证导致两处 UI 各说各话

import { defineStore } from 'pinia'
import { computed, ref } from 'vue'

import { listPlugins, pluginIcon, takePluginResetNotices, type PluginSummary } from '@/services/pluginHost'
import { useNoticeStore } from '@/stores/noticeStore'
import { debugFileLog, errorFileLog } from '@/utils/debug'

export const usePluginRegistryStore = defineStore('pluginRegistry', () => {
  const plugins = ref<PluginSummary[]>([])
  const loading = ref(false)
  /** 读不到列表时置位，管理面板据此显示错误而不是显示"一个插件都没装" */
  const loadFailed = ref(false)
  const refreshRevision = ref(0)
  let hydrated = false

  /**
   * 插件 id → 图标 data URL。值为 null 表示包里确实没放图标，UI 走占位；键根本不存在表示还没拉过。图标不进 plugin_list 是因为它按 256 KB 上限算能把列表响应撑大几百 KB，而列表每次装卸启停都要重拉
   */
  const icons = ref<Record<string, string | null>>({})
  /** 已拉取图标对应的 id@version，版本没变就不重复读包 */
  const iconVersions = new Map<string, string>()

  /** 已启用且包能读出来的插件，provider 解析只认这些 */
  const usable = computed(() => plugins.value.filter(p => p.enabled && p.brokenReason === null))

  async function refresh() {
    loading.value = true
    try {
      const result = await listPlugins()
      plugins.value = result.plugins
      loadFailed.value = false
      refreshRevision.value += 1
      hydrated = true
      await loadIcons()
    } catch (error) {
      // 读不到不能折叠成空列表：那会让 UI 显示"没装插件"，用户以为自己的插件丢了
      loadFailed.value = true
      void errorFileLog('plugin', 'list-failed', { error: String(error) })
    } finally {
      loading.value = false
    }
  }

  /** 图标是展示资源，读不到就占位，不影响插件本身可用 */
  async function loadIcons() {
    await Promise.all(
      plugins.value
        .filter(p => p.brokenReason === null)
        .map(async plugin => {
          const version = `${plugin.id}@${plugin.version}`
          if (iconVersions.get(plugin.id) === version) return
          try {
            icons.value[plugin.id] = await pluginIcon(plugin.id)
            iconVersions.set(plugin.id, version)
          } catch (error) {
            icons.value[plugin.id] = null
            void debugFileLog('plugin', 'icon-failed', {
              plugin: plugin.id,
              error: String(error),
            })
          }
        }),
    )
  }

  /** 启动时拉一次。重复调用无副作用 */
  async function hydrate() {
    if (hydrated) return
    await refresh()
    await showResetNotices()
  }

  /** 安装包签名不再通过的插件，Rust 在起任何 actor 之前已经清掉了它的登录与数据并停用，这里只负责告诉用户 */
  async function showResetNotices() {
    try {
      const notice = useNoticeStore()
      for (const item of await takePluginResetNotices()) {
        notice.push(`插件「${item.displayName}」的安装包与安装时不一致，已清除它的登录与数据并停用`, { type: 'error' })
      }
    } catch (error) {
      void errorFileLog('plugin', 'reset-notices-failed', { error: String(error) })
    }
  }

  function find(id: string): PluginSummary | null {
    return plugins.value.find(p => p.id === id) ?? null
  }

  return { plugins, usable, icons, loading, loadFailed, refreshRevision, refresh, hydrate, find }
})
