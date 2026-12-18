<script setup lang="ts">
import { ref, computed, watch, nextTick, onMounted } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useUiStore } from '@/stores/uiStore'
import { listPlatforms } from '@/services/cloudProviders'
import { navigateToCloud } from '@/utils/navigation'

const route = useRoute()
const router = useRouter()
const ui = useUiStore()
const navRef = ref<HTMLElement>()
const indicatorLeft = ref(0)
const indicatorWidth = ref(0)
const ready = ref(false)

const navItems = [
  { path: '/', label: '音乐库' },
  { path: '/settings', label: '设置' },
]

// 插件下拉：装了什么插件就有什么项，标题来自插件 manifest
const cloudOpen = ref(false)
const cloudServices = computed(() => listPlatforms())
// 一个插件都没有时整个入口置灰：进去也只有一张空页，不如在门口就说清楚
const noPlatforms = computed(() => cloudServices.value.length === 0)

const routePlatform = computed(() => route.path === '/cloud'
  ? (route.query.platform as string | undefined) ?? null
  : null)
const cloudLabel = computed(() => {
  const id = routePlatform.value ?? ui.selectedCloudPlatform
  if (!id) return '插件'
  return cloudServices.value.find(s => s.id === id)?.title ?? '插件'
})

// 最后一个插件被卸载时下拉可能还开着，跟着收起来，不留一个空浮层
watch(noPlatforms, none => {
  if (none) cloudOpen.value = false
})

function toggleCloud() {
  cloudOpen.value = !cloudOpen.value
}

function selectCloud(id: string) {
  cloudOpen.value = false
  navigateToCloud(id)
}

function navigateCloud() {
  // 已在插件页时再点整个按钮等于点箭头：切换平台下拉（去处已经在脚下，这一按的意图只剩"换平台"）
  if (route.path === '/cloud') {
    toggleCloud()
    return
  }
  navigateToCloud(ui.selectedCloudPlatform)
}

function closeCloud() {
  cloudOpen.value = false
}

function navigate(path: string) {
  router.push(path)
}

function getOffsetRelativeToNav(el: HTMLElement): number {
  let offset = 0
  let current: HTMLElement | null = el
  while (current && current !== navRef.value) {
    offset += current.offsetLeft
    current = current.offsetParent as HTMLElement | null
  }
  return offset
}

function updateIndicator() {
  if (!navRef.value) return
  const active = navRef.value.querySelector('.nav-item.active') as HTMLElement
  if (!active) return

  const left = getOffsetRelativeToNav(active)
  const newLeft = left + active.offsetWidth / 2

  if (!ready.value) {
    indicatorLeft.value = newLeft
    indicatorWidth.value = 16
    requestAnimationFrame(() => { ready.value = true })
  } else {
    indicatorLeft.value = newLeft
    indicatorWidth.value = 16
  }
}

watch(() => route.path, () => nextTick(updateIndicator))
onMounted(() => {
  nextTick(updateIndicator)
  document.fonts.ready.then(() => nextTick(updateIndicator))
  // 监听容器尺寸变化（字体加载、窗口缩放等导致的重排）
  if (navRef.value) {
    const ro = new ResizeObserver(() => updateIndicator())
    ro.observe(navRef.value)
  }
})
</script>

<template>
  <nav ref="navRef" class="navigation-bar" @click.self="closeCloud">
    <!-- 插件下拉 -->
    <div class="cloud-dropdown" @mouseleave="closeCloud">
      <button
        class="nav-item cloud-btn"
        :class="{ active: route.path === '/cloud', open: cloudOpen }"
        :disabled="noPlatforms"
        @click="navigateCloud"
      >
        {{ cloudLabel }}
        <svg class="arrow" @click.stop="toggleCloud" viewBox="6 7 12 10" xmlns="http://www.w3.org/2000/svg">
          <path d="M7.41 8.59L12 13.17l4.59-4.58L18 10l-6 6-6-6z" fill="currentColor"/>
        </svg>
      </button>
      <Transition name="dropdown">
        <div class="dropdown-menu" v-if="cloudOpen">
          <button
            v-for="svc in cloudServices"
            :key="svc.id"
            class="dropdown-item"
            @click="selectCloud(svc.id)"
          >{{ svc.title }}</button>
        </div>
      </Transition>
    </div>

    <button
      v-for="item in navItems"
      :key="item.path"
      class="nav-item"
      :class="{ active: route.path === item.path }"
      @click="navigate(item.path)"
    >
      {{ item.label }}
    </button>
    <div
      v-if="ready"
      class="nav-indicator"
      :style="{
        left: indicatorLeft + 'px',
        width: indicatorWidth + 'px',
      }"
    />
  </nav>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

.navigation-bar {
  display: flex;
  align-items: center;
  gap: 4px;
  position: relative;

  .nav-item {
    font: 16px $font-cn-bold;
    color: $color-text;
    opacity: 0.35;
    width: 100px;
    text-align: center;
    padding: 4px 0;
    transition: opacity 0.2s;
    position: relative;

    &:hover { opacity: 0.6; }
    &.active { opacity: 1; }
  }

  .nav-indicator {
    position: absolute;
    bottom: -2px;
    height: 2.5px;
    background: $color-text;
    transform: translateX(-50%);
    transition:
      left 0.4s cubic-bezier(0.22, 1, 0.36, 1),
      width 0.3s cubic-bezier(0.22, 1, 0.36, 1);
  }

  // 插件下拉
  .cloud-dropdown {
    position: relative;

    .cloud-btn {
      display: flex;
      align-items: center;
      justify-content: center;
      width: 100px;
      position: relative;

      .arrow {
        position: absolute;
        right: 0;
        width: 8px;
        height: 8px;
        cursor: pointer;
        opacity: 0.5;
        transition: transform 0.3s, opacity 0.2s;

        &:hover { opacity: 1; }
      }

      &.open .arrow {
        transform: rotate(180deg);
      }

      // 一个插件都没装：整个入口不可用，箭头也不再提示可展开
      &:disabled {
        opacity: 0.3;
        cursor: default;

        .arrow { cursor: default; }
      }
    }

    .dropdown-menu {
      position: absolute;
      top: 100%;
      left: 0;
      min-width: 130px;
      background: rgba(255, 255, 255, 0.95);
      backdrop-filter: blur(12px);
      z-index: 100;

      .dropdown-item {
        display: block;
        width: 100%;
        text-align: left;
        font: 13px $font-cn-bold;
        padding: 8px 16px;
        color: black;
        transition: all 0.3s cubic-bezier(0.3, 0, 0.12, 1);

        &:hover {
          background: black;
          color: white;
        }
      }

    }
  }
}

// 下拉动画
.dropdown-enter-active { transition: all 0.2s cubic-bezier(0.16, 1, 0.3, 1); }
.dropdown-leave-active { transition: all 0.15s; }
.dropdown-enter-from,
.dropdown-leave-to {
  opacity: 0;
  transform: translateY(-6px);
}
</style>
