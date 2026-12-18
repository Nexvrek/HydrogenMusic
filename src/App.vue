<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { RouterView, useRoute } from 'vue-router'
import TitleBar from '@/components/layout/TitleBar.vue'
import AppBackground from '@/components/layout/AppBackground.vue'
import { useAppBackgroundSpec } from '@/services/appBackgroundSpec'
import MusicWidget from '@/components/player/MusicWidget.vue'
import MusicPlayerView from '@/views/MusicPlayer.vue'
import OnlineMvPlayer from '@/components/onlineMv/OnlineMvPlayer.vue'
import UpdateNotice from '@/components/UpdateNotice.vue'
import GlobalNotice from '@/components/shared/GlobalNotice.vue'
import ActionConfirmDialog from '@/components/shared/ActionConfirmDialog.vue'
import { usePlayerStore } from '@/stores/playerStore'
import { useOnlineMvStore } from '@/stores/onlineMvStore'
import { useUpdaterStore } from '@/stores/updaterStore'
import { useCloudBatchImportStore } from '@/stores/cloudBatchImportStore'
import { useKeyboardShortcuts } from '@/composables/useKeyboardShortcuts'
import { useMediaControls } from '@/composables/useMediaControls'
import { useWindowTitle } from '@/composables/useWindowTitle'
import { useThumbbarEvents } from '@/platform/useThumbbarEvents'
import { useFramePump } from '@/platform/useFramePump'

const player = usePlayerStore()
const backgroundSpec = useAppBackgroundSpec()
const onlineMv = useOnlineMvStore()
const updater = useUpdaterStore()
const batchImport = useCloudBatchImportStore()
const pendingBatchDecision = computed(() => batchImport.pendingDecisions[0] ?? null)
useKeyboardShortcuts()
useMediaControls(player)
useThumbbarEvents()
useWindowTitle()
useFramePump()
const route = useRoute()

const routeOrder = ['/cloud', '/', '/settings']
const slideDirection = ref<'slide-left' | 'slide-right'>('slide-left')

const updateAnimationNotice = computed(() => {
  const current = updater.animation
  if (!current) return null
  return {
    version: current.version,
    emergency: false,
    reason: '',
    announcement: current.kind === 'ready'
      ? '新版本已下载并通过签名校验，重启应用后生效。'
      : '检测到新版本。自动更新已关闭，可前往 GitHub 下载安装。',
  }
})

const updateAnimationTitle = computed(() =>
  updater.animation?.kind === 'ready' ? '更新准备就绪' : '发现新版本',
)

async function onUpdateAnimationPrimary() {
  const current = updater.animation
  if (!current) return
  if (current.kind === 'ready') {
    await updater.restartNow()
    return
  }
  if (await updater.openReleasesPage()) updater.dismissAnimation()
}

watch(() => route.path, (to, from) => {
  const toIdx = routeOrder.indexOf(to)
  const fromIdx = routeOrder.indexOf(from)
  slideDirection.value = toIdx > fromIdx ? 'slide-left' : 'slide-right'
})
</script>

<template>
  <div class="main-window">
    <!-- 设置里的主窗口背景。z-index -1 出不了 .main-window 这个层叠上下文，所以画在它自己的渐变之上、其余内容之下；默认档各层透明，露出的就是那份渐变 -->
    <AppBackground class="main-app-background" :spec="backgroundSpec" :cover="player.currentCover" />
    <TitleBar />
    <Transition name="home">
      <div class="content-area" v-show="player.widgetState">
        <RouterView v-slot="{ Component }">
          <Transition :name="slideDirection" mode="out-in">
            <component :is="Component" />
          </Transition>
        </RouterView>
      </div>
    </Transition>

    <!-- 两个指令各管一件事，刻意不合并成一个条件：v-if 管"还有没有当前曲目"，队列删光时整棵子树连同 MusicWidget 一起被摘下，摘下之后 props 不再更新，离场过渡期间条上的内容还在（合并写成一个 v-show 的话，MusicWidget 会在同一帧因为 currentTrack 变 null 自己清空，滑走的是个透明空壳）；v-show 管"收起还是展开"，用 display 切换才能保住 widget 内部的本地状态（队列面板开合） -->
    <Transition name="widget">
      <div class="widget-bar" v-if="player.currentTrack" v-show="player.widgetState">
        <MusicWidget :currentTrack="player.currentTrack" :cover="player.currentCover" />
      </div>
    </Transition>

    <Transition name="player">
      <div class="player-fullscreen" v-show="player.currentTrack && !player.widgetState">
        <MusicPlayerView />
      </div>
    </Transition>

    <!-- MV 页面中的在线 MV，全局挂载以支持路由切换时继续浮窗播放。 -->
    <Transition name="online-mv">
      <div class="online-mv-layer" v-if="onlineMv.open">
        <OnlineMvPlayer />
      </div>
    </Transition>

    <ActionConfirmDialog
      :open="pendingBatchDecision !== null"
      title="歌曲数据未完整获取"
      :message="pendingBatchDecision ? `已获取 ${pendingBatchDecision.count} 首。失败原因：${pendingBatchDecision.reason}。是否使用已获取的部分结果继续？` : ''"
      code="QRY / IMP"
      confirmLabel="使用部分结果"
      cancelLabel="不导入"
      @confirm="pendingBatchDecision && batchImport.confirm(pendingBatchDecision.taskId)"
      @cancel="pendingBatchDecision && batchImport.cancel(pendingBatchDecision.taskId)"
    />

    <!-- 全局通知（异步事件提醒通道，与红震操作反馈分工）。它与下面的更新公告都在组件内部 Teleport 到 body，层级由 $z-float-* 决定，不受这里的声明位置影响；强制更新公告压过通知（$z-float-critical > $z-float-toast） -->
    <GlobalNotice />

    <UpdateNotice
      v-if="updater.notice"
      :notice="updater.notice"
      :failed="updater.notice.failed"
      @close="updater.dismissNotice()"
    />
    <UpdateNotice
      v-else-if="updater.animation && updateAnimationNotice"
      :notice="updateAnimationNotice"
      :variant="updater.animation.kind"
      :title="updateAnimationTitle"
      @close="updater.dismissAnimation()"
      @primary="onUpdateAnimationPrimary"
    />
    <UpdateNotice
      v-else-if="updater.previewNotice"
      :notice="updater.previewNotice"
      :title="updater.previewNotice.title"
      :failed="updater.previewNotice.failed === true"
      @close="updater.dismissNoticePreview()"
    />
  </div>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

.main-window {
  width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
  // 给背景层当定位基准。启动动画留下的 transform 本来也会，但那是副作用，别靠它
  position: relative;
  background: linear-gradient(
    $color-primary-light -20%,
    $color-primary-dim 50%,
    $color-primary-light 120%
  );
  // 这两行让 .main-window 成为层叠上下文，而且是永久的：opacity 小于 1 会创建，动画终态的 transform: scale(1) 也会（浏览器只看是不是 none，恒等变换照样算），forwards 又让它永远停在那一帧，叠在 #app 的 fixed 之上是第二层封闭；想靠调大 z-index 让窗口内的东西浮到最上层是做不到的，只能 Teleport 出去
  opacity: 0;
  animation: app-startup 0.8s $ease-out-smooth forwards;

  .main-app-background {
    z-index: -1;
  }

  .content-area {
    flex: 1;
    overflow: hidden;
    position: relative;
    // 内容区自成层叠上下文：路由页里写的 z-index 都是页内层序（A 域），关在这里面比，整块内容区在主窗口里始终低于标题栏、小组件条这些 $z-shell-* 层；不封的话页内随手写个 100 就会直接跟 $z-shell-chrome 比，下拉菜单盖到小组件条上
    isolation: isolate;
  }

  .widget-bar {
    width: $widget-width;
    height: $widget-height;
    position: fixed;
    left: 0;
    right: 0;
    bottom: $widget-bottom;
    margin: 0 auto;
    box-shadow: 0 0 15px 2px $color-shadow;
    z-index: $z-shell-chrome;
  }

  .player-fullscreen {
    width: 100%;
    height: 100%;
    position: absolute;
    top: 0;
    left: 0;
    z-index: $z-shell-fullscreen-player;
  }

  .online-mv-layer {
    position: fixed;
    inset: 0;
    z-index: $z-shell-online-mv;
    pointer-events: none;
  }
}

.online-mv-enter-active,
.online-mv-leave-active {
  transition: opacity 0.1s, transform 0.1s;
}

.online-mv-enter-from,
.online-mv-leave-to {
  opacity: 0;
  transform: scale(0.8);
}

// 路由滑动切换
.slide-left-enter-active,
.slide-left-leave-active,
.slide-right-enter-active,
.slide-right-leave-active {
  transition: all 0.3s cubic-bezier(0.22, 1, 0.36, 1);
}

.slide-left-enter-from {
  opacity: 0;
  transform: translateX(30px);
}
.slide-left-leave-to {
  opacity: 0;
  transform: translateX(-30px);
}

.slide-right-enter-from {
  opacity: 0;
  transform: translateX(-30px);
}
.slide-right-leave-to {
  opacity: 0;
  transform: translateX(30px);
}
</style>
