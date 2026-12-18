<script setup lang="ts">
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'
import DesktopLyric from '@/overlay/DesktopLyric.vue'
import MiniPlayer from '@/overlay/MiniPlayer.vue'
import TrayMenu from '@/overlay/TrayMenu.vue'

const label = getCurrentWebviewWindow().label
</script>

<template>
  <DesktopLyric v-if="label === 'desktop-lyric'" />
  <MiniPlayer v-else-if="label === 'mini-player'" />
  <TrayMenu v-else-if="label === 'tray-menu'" />
</template>
