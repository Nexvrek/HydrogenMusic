<script setup lang="ts">
// 安装欢迎页：目录（已装则锁定）+ 桌面快捷方式勾选
import { overwriteVerb } from '../flow'
import type { Bootstrap } from '../protocol'
import Checkbox from '../parts/Checkbox.vue'

const props = defineProps<{
  boot: Bootstrap
  dir: string
  desktopShortcut: boolean
}>()

const emit = defineEmits<{
  pickDir: []
  toggleShortcut: []
}>()

function note(): string {
  const { boot } = props
  if (boot.installed) {
    const from = boot.installed.version ? `v${boot.installed.version}` : '未知版本'
    return `检测到已安装（${from}），将原地${overwriteVerb(boot.installed.version, boot.version)}为 v${boot.version}。要换目录请先卸载。`
  }
  if (boot.residualRecord) {
    return '发现上次未完成或未清理的安装记录，将覆盖。'
  }
  return '程序文件装进这个目录；设置与数据在用户目录里，卸载时可以选择保留。'
}
</script>

<template>
  <div class="welcome">
    <section class="block">
      <span class="caption">INSTALL LOCATION</span>
      <div class="dir-row">
        <span class="dir" :class="{ locked: boot.dirLocked }">{{ dir }}</span>
        <button class="browse" :disabled="boot.dirLocked" @click="emit('pickDir')">浏览</button>
      </div>
      <p class="note">{{ note() }}</p>
    </section>

    <section class="block">
      <span class="caption">OPTIONS</span>
      <Checkbox
        :checked="desktopShortcut"
        label="创建桌面快捷方式"
        desc="开始菜单项总是创建，媒体浮层与任务栏靠它识别应用"
        @toggle="emit('toggleShortcut')"
      />
    </section>
  </div>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

.welcome {
  display: flex;
  flex-direction: column;
  gap: 22px;
}

.block {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.caption {
  color: #f5c400;
  font: 9px $font-en-geo;
  letter-spacing: 0.12em;
}

.dir-row {
  display: flex;
  gap: 8px;
}

.dir {
  flex: 1;
  min-width: 0;
  padding: 0 12px;
  height: 34px;
  line-height: 34px;
  border: 1px solid rgba(255, 255, 255, 0.2);
  background: rgba(0, 0, 0, 0.3);
  font: 13px/34px $font-cn-bold;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  direction: rtl;
  text-align: left;

  &.locked { color: rgba(255, 255, 255, 0.55); }
}

.browse {
  width: 82px;
  height: 34px;
  border: 1px solid rgba(255, 255, 255, 0.3);
  color: white;
  font: 12px $font-cn-bold;
  transition: background 0.2s, color 0.2s;

  &:not(:disabled):hover {
    background: white;
    color: black;
  }

  &:disabled {
    opacity: 0.3;
    cursor: default;
  }
}

.note {
  margin: 0;
  color: rgba(255, 255, 255, 0.55);
  font: 12px/1.6 $font-cn-bold;
}
</style>
