<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useRouter, useRoute } from 'vue-router'
import { usePlayerStore } from '@/stores/playerStore'
import { useOfflineMvStore } from '@/stores/offlineMvStore'
import { useUiStore } from '@/stores/uiStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useLibraryStore } from '@/stores/libraryStore'
import { useNoticeStore } from '@/stores/noticeStore'
import { usePluginRegistryStore } from '@/stores/pluginRegistryStore'
import { getProvider, listPlatforms, searchAvailability } from '@/services/cloudProviders'
import { errorFileLog } from '@/utils/debug'
import { formatTime } from '@/utils/formatTime'
import { collapsePlayer, navigateToCloudHome } from '@/utils/navigation'
import WindowControls from './WindowControls.vue'
import NavigationBar from './NavigationBar.vue'
import SearchInput from './SearchInput.vue'
import Slider from '@/components/shared/Slider.vue'

const router = useRouter()
const route = useRoute()
const player = usePlayerStore()
const offlineMv = useOfflineMvStore()
const ui = useUiStore()
const settings = useSettingsStore()
const library = useLibraryStore()

/** 按当前路由上下文分发搜索，不认识具体平台：插件页交给当前 provider，它支不支持搜索由插件 manifest 说了算。结果落在内容区的搜索，回车时把展开的大播放器收起一次，否则结果被它盖着；只在标题栏红震的（插件不能搜、设置项没命中）不收，那一震大播放器盖不住 */
function onSearch(query: string) {
  if (route.path === '/cloud') {
    void searchCloud(query)
    return
  }
  if (route.path === '/') {
    // 本地音乐库：库列表就地过滤（歌名/歌手/专辑模糊匹配），清除靠列表页过滤标签的 ×
    library.setSearchQuery(query)
    collapsePlayer()
    return
  }
  if (route.path === '/settings') {
    // 设置页搜的是设置项本身，不回落本地搜索。匹配、定位、命中时收起大播放器都在 Settings.vue，没命中会回写 settingsSearchMiss
    ui.requestSettingsSearch(query)
  }
}

// 设置页没搜到：搜索框红震
const searchInputRef = ref<InstanceType<typeof SearchInput> | null>(null)
watch(() => ui.settingsSearchMiss, () => searchInputRef.value?.shake())

/** 插件页搜索。一个插件都没装时按了等于没按；装了插件但还停在插件卡片选择页（没选搜索源）、或插件不能搜（不支持、要登录还没登录）就红震并说明；能搜就去搜，没搜成同样红震。搜索失败的通知与结果区红字由 provider 那边给，这里只管搜索框自己这一下 */
async function searchCloud(query: string) {
  const platform = (route.query.platform as string | undefined) ?? null
  if (platform === null) {
    // 选择页一张卡都没有时页面自己写着去设置里添加，不再另外提示
    if (listPlatforms().length === 0) return
    void errorFileLog('search', 'unavailable', { reason: 'no-source-selected' })
    searchInputRef.value?.shake()
    useNoticeStore().push('未选择搜索源', { type: 'error' })
    return
  }
  const provider = getProvider(platform)
  if (!provider) return
  const requiresAuth = usePluginRegistryStore().usable.find(p => p.id === platform)?.requiresAuth === true
  const availability = searchAvailability(provider, requiresAuth)
  if (availability !== 'ok') {
    void errorFileLog('search', 'unavailable', { plugin: provider.platformId, reason: availability })
    searchInputRef.value?.shake()
    useNoticeStore().push(
      availability === 'unsupported' ? `${provider.displayName}不支持搜索` : `请先登录${provider.displayName}`,
      { type: 'error' },
    )
    return
  }
  collapsePlayer()
  await provider.search?.(query)
  // 搜索框是全局的一个，等结果期间人可能已经去了设置页或别的插件：那时这一震对着的是别的页面的输入，不震，失败照样有通知
  const isOnSamePage = route.path === '/cloud' && route.query.platform === platform
  if (provider.searchError && isOnSamePage) searchInputRef.value?.shake()
}

// MV 全屏时显示迷你播放器
const showOfflineMvMiniPlayer = computed(() =>
  offlineMv.segmentActive && !offlineMv.playerPanelVisible && !player.widgetState
)

function goHome() {
  if (!player.widgetState) {
    player.widgetState = true
  }
  const target = settings.logoHomePath
  if (target === '/cloud') {
    // Logo 回的是插件首页，不是插件当前那一页，那个插件的导航历史一并清掉
    navigateToCloudHome(ui.selectedCloudPlatform)
  } else if (route.path !== target) {
    router.push(target)
  }
}

function restoreOfflineMvPlayerPanel() {
  offlineMv.playerPanelVisible = true
}
</script>

<template>
  <!-- 全屏时摘掉拖动区属性（绑 null 即移除）：窗口不可移动，内建的双击最大化也一并失效 -->
  <div class="titlebar" :data-tauri-drag-region="ui.isFullscreen ? null : ''">
    <div class="titlebar-left">
      <!-- Logo：MV 全屏时隐藏，显示迷你播放器 -->
      <Transition name="fade">
        <span v-if="!showOfflineMvMiniPlayer" class="app-logo" @click="goHome">HydrogenMusic</span>
      </Transition>

      <!-- MV 全屏时的迷你播放器 -->
      <div
        class="offline-mv-mini-player"
        :class="{ 'offline-mv-mini-player-in': showOfflineMvMiniPlayer }"
        @click="restoreOfflineMvPlayerPanel"
      >
        <div class="offline-mv-mini-content" :class="{ 'offline-mv-mini-content-in': showOfflineMvMiniPlayer }">
          <div class="offline-mv-mini-cover">
            <img v-if="player.currentCover" :src="player.currentCover" />
            <div v-else class="offline-mv-mini-cover-placeholder"></div>
          </div>
          <div class="offline-mv-mini-info">
            <span class="offline-mv-mini-name">{{ player.currentTrack?.title }}</span>
            <div class="offline-mv-mini-time">
              <Slider
                class="offline-mv-mini-progress"
                :modelValue="player.audio.progress"
                :min="0"
                :max="player.audio.duration || 1"
                :step="0.5"
                :bufferedRanges="player.networkBufferedRanges"
                :buffering="player.networkBuffering"
                :error="player.playError"
                :disabled="!player.seekable"
                @click.stop
                @preview="player.previewSeek($event)"
                @change="player.seekPreservingPlayback($event)"
              />
              <span class="offline-mv-mini-remaining">{{ formatTime((player.audio.duration || 0) - player.audio.progress) }}</span>
            </div>
          </div>
        </div>
      </div>

      <SearchInput v-if="!showOfflineMvMiniPlayer" ref="searchInputRef" class="titlebar-search" @search="onSearch" />
    </div>

    <NavigationBar class="titlebar-nav" />

    <div class="titlebar-right">
      <WindowControls />
    </div>
  </div>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

.titlebar {
  width: 100%;
  height: 46px;
  display: grid;
  grid-template-columns: 1fr auto 1fr;
  align-items: center;
  padding: 0 0 0 24px;
  position: relative;
  z-index: $z-shell-chrome;
  flex-shrink: 0;

  .titlebar-left {
    display: flex;
    align-items: center;
    gap: 16px;
    -webkit-app-region: no-drag;
    position: relative;

    .app-logo {
      font: 28px $font-en-gilroy;
      color: rgb(26, 26, 26);
      cursor: pointer;
      flex-shrink: 0;
    }

    .titlebar-search {
    }
  }

  .titlebar-nav {
    justify-self: center;
    -webkit-app-region: no-drag;
  }

  .titlebar-right {
    justify-self: end;
    align-self: start;
    -webkit-app-region: no-drag;
  }
}

// 迷你播放器（MV 全屏时替代 Logo），定位在歌词区域顶部以下，四周有间距
.offline-mv-mini-player {
  width: 0;
  height: 120px;
  background: rgba(255, 255, 255, 0.35);
  box-shadow: 0 0 12px 2px rgba(0, 0, 0, 0.02);
  backdrop-filter: blur(4px);
  position: fixed;
  top: 56px;
  left: 16px;
  transition:
    width 0.5s cubic-bezier(0.3, 0.79, 0.55, 0.99),
    visibility 0s 0.5s;
  visibility: hidden;
  overflow: hidden;
  cursor: pointer;

  &.offline-mv-mini-player-in {
    width: 40vh;
    visibility: visible;
    transition:
      width 0.5s cubic-bezier(0.3, 0.79, 0.55, 0.99),
      visibility 0s 0s;
  }

  .offline-mv-mini-content {
    height: 100%;
    padding: 12px 14px;
    display: flex;
    align-items: center;
    gap: 10px;
    opacity: 0;
    transform: translateX(-4px);
    transition: all 0.2s 1s cubic-bezier(0.06, 0.52, 0.29, 1);

    &.offline-mv-mini-content-in {
      opacity: 1;
      transform: translateX(0);
      transition: all 0.8s 0.3s cubic-bezier(0.06, 0.52, 0.29, 1);
    }
  }

  .offline-mv-mini-cover {
    width: 90px;
    height: 90px;
    flex-shrink: 0;

    img {
      width: 100%;
      height: 100%;
      object-fit: cover;
    }

    .offline-mv-mini-cover-placeholder {
      width: 100%;
      height: 100%;
      background: rgba(0, 0, 0, 0.08);
    }
  }

  .offline-mv-mini-info {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;

    .offline-mv-mini-name {
      font: 14px $font-cn-bold;
      color: black;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .offline-mv-mini-time {
      display: flex;
      align-items: center;
      gap: 6px;

      .offline-mv-mini-progress {
        flex: 1;
        height: 14px;

        :deep(.slider-track) {
          height: 5px;
        }

        &:hover :deep(.slider-track) {
          height: 5px;
        }
      }

      .offline-mv-mini-remaining {
        font: 12px $font-en-title;
        color: black;
        white-space: nowrap;
      }
    }
  }
}

.fade-enter-active { transition: 0.2s; }
.fade-leave-active { transition: 0.2s; }
.fade-enter-from,
.fade-leave-to { opacity: 0; transform: scale(0.9); }
</style>
