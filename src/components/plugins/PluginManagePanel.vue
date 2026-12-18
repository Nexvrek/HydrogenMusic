<script setup lang="ts">
// 插件管理面板：中央面板形态（CenterPanel 壳），受控 open、遮罩点击与 × 关闭。安装确认框里 hosts 清单必须显眼，认证插件有签名这层信任锚，非认证插件没有，它声明的域名权限就是唯一的实际防线：用户看得懂"这插件能连哪儿"，看不懂一段 JS。

import { ref, watch } from 'vue'
import { open as openDialog } from '@tauri-apps/plugin-dialog'

import CenterPanel from '@/components/shared/CenterPanel.vue'
import PluginInstallDialog from '@/components/plugins/PluginInstallDialog.vue'
import { dropProvider, finalizeProviderSuspension, getProvider, resumeProvider, suspendProvider } from '@/services/cloudProviders'
import {
  commitInstall,
  previewInstallFromFile,
  previewInstallFromUrl,
  setPluginEnabled,
  uninstallPlugin,
  type InstallPreview,
  type PluginSummary,
} from '@/services/pluginHost'
import { useNoticeStore } from '@/stores/noticeStore'
import { usePluginRegistryStore } from '@/stores/pluginRegistryStore'
import { errorFileLog } from '@/utils/debug'

const props = defineProps<{ open: boolean }>()
const emit = defineEmits<{ close: [] }>()

const registry = usePluginRegistryStore()
const notice = useNoticeStore()

const busy = ref(false)
const urlInputOpen = ref(false)
const urlInput = ref('')
const pending = ref<InstallPreview | null>(null)

function pluginLoggedIn(id: string): boolean {
  return getProvider(id)?.loggedIn === true
}

watch(() => props.open, open => {
  if (!open) return
  // 面板每次打开都向上游核一次，过期凭证不能继续显示“已登录”
  for (const plugin of registry.usable) {
    if (plugin.requiresAuth) void getProvider(plugin.id)?.checkLoginStatus()
  }
})

// 安装确认框的全部展示逻辑都在 PluginInstallDialog 里，这里只管拿到预览与提交

function describeSignature(signature: PluginSummary['signature']): string {
  if (!signature) return '包读不出来'
  switch (signature.status) {
    case 'verified':
      return '官方签名'
    case 'unsigned':
      return '未签名，无法确认来源'
    case 'badSignature':
      return '签名校验不通过，可能被篡改'
    case 'hashMismatch':
      return `包内 ${signature.file} 与签名声明不符`
  }
}

function signatureTone(plugin: PluginSummary): 'ok' | 'warn' | 'bad' {
  if (plugin.brokenReason !== null) return 'bad'
  if (plugin.signature?.status === 'verified') return 'ok'
  return 'warn'
}

async function run(action: () => Promise<void>, failure: string, showReason = false, suspendId?: string) {
  if (busy.value) return
  busy.value = true
  if (suspendId) suspendProvider(suspendId)
  let succeeded = false
  try {
    await action()
    succeeded = true
    if (suspendId) finalizeProviderSuspension(suspendId)
  } catch (error) {
    // UI 提示与 err 日志配对，缺一不可
    notice.push(showReason ? `${failure}：${String(error).slice(0, 120)}` : failure, { type: 'error' })
    void errorFileLog('plugin', 'panel-action-failed', { failure, error: String(error) })
  } finally {
    busy.value = false
    await registry.refresh()
    if (suspendId && !succeeded) resumeProvider(suspendId)
  }
}

async function importFromFile() {
  const picked = await openDialog({
    multiple: false,
    filters: [{ name: '插件包', extensions: ['hmplugin'] }],
  })
  if (typeof picked !== 'string') return
  await run(async () => {
    pending.value = await previewInstallFromFile(picked)
  }, '插件包读取失败', true)
}

async function importFromUrl() {
  const url = urlInput.value.trim()
  if (!url) return
  await run(async () => {
    pending.value = await previewInstallFromUrl(url)
    urlInputOpen.value = false
    urlInput.value = ''
  }, '插件下载失败', true)
}

async function confirmInstall() {
  const preview = pending.value
  pending.value = null
  if (!preview) return
  await run(async () => {
    const summary = await commitInstall(preview.token)
    dropProvider(summary.id)
    notice.push(`已安装 ${summary.displayName}，在下方启用后即可使用`)
  }, '插件安装失败', true, preview.id)
}

async function toggleEnabled(plugin: PluginSummary) {
  await run(async () => {
    await setPluginEnabled(plugin.id, !plugin.enabled)
    dropProvider(plugin.id)
  }, plugin.enabled ? '停用失败' : '启用失败', false, plugin.id)
}

async function uninstall(plugin: PluginSummary) {
  await run(async () => {
    await uninstallPlugin(plugin.id)
    dropProvider(plugin.id)
    notice.push(`已卸载 ${plugin.displayName}`)
  }, '卸载失败', false, plugin.id)
}

// 这里没有登出：账号的登入登出统一归设置页的账号项，插件管理只管装卸启停；同一件事两个入口会各自维护一遍状态，也让"插件管理"这个面板的职责变糊
</script>

<template>
  <CenterPanel
    :open="open"
    code="PLG 01"
    subtitle="PLUGIN MANAGEMENT"
    title="插件管理"
    tagline="插件在受限沙箱中运行，播放器本体不含任何平台代码"
    @close="emit('close')"
  >
    <div class="panel-section">
      <div class="section-head">
        <span class="section-label">安装</span>
        <div class="head-actions">
          <button class="mini-btn" :disabled="busy" @click="importFromFile">＋ 本地导入</button>
          <button class="mini-btn" :disabled="busy" @click="urlInputOpen = !urlInputOpen">URL 安装</button>
        </div>
      </div>
      <div class="url-row" v-if="urlInputOpen">
        <input
          v-model="urlInput"
          class="url-input"
          type="text"
          placeholder="https://..."
          @keyup.enter="importFromUrl"
        />
        <button class="mini-btn confirm" :disabled="busy" @click="importFromUrl">安装</button>
      </div>
    </div>

    <div class="panel-section">
      <div class="section-head">
        <span class="section-label">已安装</span>
      </div>
      <p class="section-empty" v-if="registry.loadFailed">插件列表读取失败，请打开日志目录反馈</p>
      <p class="section-empty" v-else-if="registry.plugins.length === 0">尚未安装任何插件</p>
      <div class="plugin-list" v-else>
        <div class="plugin-row" v-for="plugin in registry.plugins" :key="plugin.id">
          <div class="plugin-line">
            <span class="plugin-dot" :class="{ on: plugin.enabled }"></span>
            <span class="plugin-name">{{ plugin.displayName }}</span>
            <span class="plugin-version">{{ plugin.version }}</span>
            <span class="plugin-badge" :class="signatureTone(plugin)">
              {{ plugin.brokenReason === null ? describeSignature(plugin.signature) : '包已损坏' }}
            </span>
          </div>
          <p class="plugin-hosts" v-if="plugin.hosts.length > 0">
            插件通信权限（{{ plugin.hosts.length }}）：{{ plugin.hosts.join('、') }}
          </p>
          <p class="plugin-broken" v-if="plugin.brokenReason !== null">{{ plugin.brokenReason }}</p>
          <p class="plugin-account" v-else-if="plugin.requiresAuth">
            {{ pluginLoggedIn(plugin.id) ? '已登录' : '未登录' }}
          </p>
          <div class="plugin-actions">
            <button
              class="mini-btn"
              :class="plugin.enabled ? 'danger' : 'confirm'"
              :disabled="busy || plugin.brokenReason !== null"
              @click="toggleEnabled(plugin)"
            >{{ plugin.enabled ? '停用' : '启用' }}</button>
            <button class="mini-btn danger" :disabled="busy" @click="uninstall(plugin)">－ 卸载</button>
          </div>
        </div>
      </div>
    </div>

    <!-- 安装确认用专用框：要回答的不是"你确定吗"，而是"你知道你在放进来什么吗"。域名权限与功能清单都得摊开给用户看，通用确认框放不下 -->
    <PluginInstallDialog
      :preview="pending"
      @confirm="confirmInstall"
      @cancel="pending = null"
    />
  </CenterPanel>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

// 壳（遮罩/header/纸面）由 CenterPanel 提供，这里只写正文分区
.panel-section {
  padding: 16px 0 12px;

  & + .panel-section {
    border-top: 1px solid rgba(0, 0, 0, 0.12);
  }
}

.section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 4px;

  .section-label {
    font: 13px $font-cn-bold;
  }

  .head-actions {
    display: flex;
    gap: 6px;
  }
}

.mini-btn {
  font: 11px $font-cn-bold;
  padding: 3px 10px;
  background: transparent;
  border: 1px solid rgba(0, 0, 0, 0.25);
  color: black;
  cursor: pointer;
  transition: all 0.3s cubic-bezier(0.3, 0, 0.12, 1);

  &:hover { background: black; border-color: black; color: white; }
  &.danger {
    color: #c42b1c;
    border-color: rgba(196, 43, 28, 0.55);

    &:hover { background: #c42b1c; border-color: #c42b1c; color: white; }
  }
  &.confirm {
    color: #b26a00;
    border-color: rgba(178, 106, 0, 0.5);

    &:hover { background: #f5c400; border-color: #f5c400; color: black; }
  }
  &:disabled { opacity: 0.4; pointer-events: none; }
}

.section-hint {
  margin: 0 0 8px;
  font: 11px $font-cn-bold;
  opacity: 0.35;
}

.section-empty {
  margin: 6px 0 0;
  font: 12px $font-cn-bold;
  opacity: 0.25;
}

.url-row {
  display: flex;
  gap: 6px;
  margin-top: 6px;
}

.url-input {
  flex: 1;
  font: 12px $font-cn-bold;
  padding: 3px 8px;
  border: 1px solid rgba(0, 0, 0, 0.25);
  background: transparent;
  user-select: text;

  &:focus { border-color: black; }
}

.plugin-list {
  display: flex;
  flex-direction: column;
}

.plugin-row {
  padding: 8px 0;
  border-bottom: 1px solid rgba(0, 0, 0, 0.04);
}

.plugin-line {
  display: flex;
  align-items: center;
  gap: 6px;
}

// 启用态用实心点标记，比一句"已启用"更省地方
.plugin-dot {
  width: 7px;
  height: 7px;
  border: 1px solid rgba(0, 0, 0, 0.4);

  &.on { background: black; border-color: black; }
}

.plugin-name {
  font: 13px $font-cn-bold;
}

.plugin-version {
  font: 11px $font-cn-bold;
  opacity: 0.35;
}

.plugin-badge {
  margin-left: auto;
  font: 10px $font-cn-bold;
  padding: 2px 6px;
  border: 1px solid currentColor;

  &.ok { color: #2f7d32; }
  &.warn { color: #b26a00; }
  &.bad { color: #c42b1c; }
}

// 插件申请的通信权限，装完之后也随时看得见，不是只在安装那一刻闪一下
.plugin-hosts {
  margin: 4px 0 0;
  font: 11px $font-cn-bold;
  opacity: 0.45;
}

.plugin-account {
  margin: 2px 0 0;
  font: 11px $font-cn-bold;
  opacity: 0.35;
}

.plugin-broken {
  margin: 2px 0 0;
  font: 11px $font-cn-bold;
  color: #c42b1c;
}

.plugin-actions {
  display: flex;
  gap: 6px;
  margin-top: 6px;
}
</style>
