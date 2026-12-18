<script setup lang="ts">
// 整个窗口的壳：五段色 rail + 可拖拽 header（索引块 / 标题 / 模式标 / 窗控）+ 网格正文 + 动作栏；就是 ActionConfirmDialog 放大成一整个窗口的形态，页面只往 default 与 actions 两个插槽里填
import { getCurrentWindow } from '@tauri-apps/api/window'

defineProps<{
  /** 右上角的模式标：SETUP / UPDATE / UNINSTALL */
  level: string
  /** 模式标下面的小字，一般是版本号 */
  code: string
  /** 标题上方的英文小字 */
  eyebrow: string
  title: string
  /** 失败态：rail 与强调色转红 */
  danger?: boolean
  /** 动作栏左侧的状态文字 */
  status?: string
  /** 进行中：关闭按钮不给点 */
  busy?: boolean
}>()

const emit = defineEmits<{ close: [] }>()

function minimize() {
  void getCurrentWindow().minimize()
}
</script>

<template>
  <div class="shell" :class="{ danger }">
    <div class="rail" aria-hidden="true">
      <span></span><span></span><span></span><span></span><span></span>
    </div>

    <header class="head" data-tauri-drag-region>
      <div class="index" data-tauri-drag-region>
        <span>SYS</span>
        <strong>01</strong>
      </div>
      <div class="heading" data-tauri-drag-region>
        <span>{{ eyebrow }}</span>
        <h1>{{ title }}</h1>
      </div>
      <div class="level" data-tauri-drag-region>
        <span>{{ level }}</span>
        <strong>{{ code }}</strong>
      </div>
      <div class="controls">
        <button class="control" @click="minimize">
          <svg viewBox="0 0 1024 1024" xmlns="http://www.w3.org/2000/svg">
            <path d="M65.24 456.15h893.52v111.7H65.24z" />
          </svg>
        </button>
        <button class="control close" :class="{ blocked: busy }" @click="emit('close')">
          <svg viewBox="0 0 1024 1024" xmlns="http://www.w3.org/2000/svg">
            <path d="M956.17 875.41l-80.76 80.76L512 592.76 148.59 956.17l-80.76-80.76L431.24 512 67.83 148.59l80.76-80.76L512 431.24 875.41 67.83l80.76 80.76L592.76 512z" />
          </svg>
        </button>
      </div>
    </header>

    <main class="body">
      <slot></slot>
    </main>

    <footer class="actions">
      <div class="status">
        <span class="square"></span>
        <span>{{ status ?? '' }}</span>
      </div>
      <slot name="actions"></slot>
    </footer>
  </div>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

.shell {
  --accent: #f5c400;
  --cyan: #22c8ed;

  position: absolute;
  inset: 0;
  display: grid;
  grid-template-rows: 5px 72px 1fr 56px;
  background: #111517;
  color: white;

  &.danger {
    --accent: #ff5a48;
    --cyan: #ff5a48;
  }
}

.rail {
  display: grid;
  grid-template-columns: 1fr 12px 12px 12px 52px;
  gap: 4px;
  background: black;

  span { background: var(--accent); }
  span:last-child { background: var(--cyan); }
}

.head {
  display: grid;
  grid-template-columns: 64px 1fr auto auto;
  align-items: stretch;
  background:
    linear-gradient(115deg, transparent 0 72%, rgba(255, 255, 255, 0.035) 72% 73%, transparent 73%),
    #090c0e;
  border-bottom: 1px solid rgba(255, 255, 255, 0.13);
}

.index {
  padding: 12px 10px;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  color: var(--accent);
  border-right: 1px solid rgba(255, 255, 255, 0.14);

  span { font: 9px $font-en-geo; letter-spacing: 0.12em; }
  strong { font: 26px/0.9 $font-en-title; }
}

.heading {
  padding: 12px 18px;
  display: flex;
  flex-direction: column;
  justify-content: center;
  min-width: 0;

  > span {
    margin-bottom: 4px;
    color: var(--accent);
    font: 9px $font-en-geo;
    letter-spacing: 0.12em;
  }

  h1 {
    margin: 0;
    font: 20px/1.2 $font-cn-bold;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
}

.level {
  min-width: 104px;
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  align-items: flex-end;
  color: var(--accent);
  border-left: 1px solid rgba(255, 255, 255, 0.14);

  span { font: 11px $font-en-title; letter-spacing: 0.1em; }
  strong { font: 10px $font-en-geo; color: rgba(255, 255, 255, 0.56); }
}

.controls {
  display: flex;
  align-items: flex-start;
  border-left: 1px solid rgba(255, 255, 255, 0.14);
}

.control {
  width: 40px;
  height: 32px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: white;
  opacity: 0.5;
  transition: background 0.2s, opacity 0.2s;

  svg {
    width: 12px;
    height: 12px;
    fill: currentColor;
  }

  &:hover {
    opacity: 1;
    background: rgba(255, 255, 255, 0.12);
  }

  &.close:hover { background: #c42b1c; }
  &.close.blocked { opacity: 0.25; }
}

.body {
  position: relative;
  min-height: 0;
  padding: 22px 26px 18px;
  overflow: hidden;
  background:
    linear-gradient(rgba(255, 255, 255, 0.035) 1px, transparent 1px),
    linear-gradient(90deg, rgba(255, 255, 255, 0.035) 1px, transparent 1px),
    #15191b;
  background-size: 32px 32px;
}

.actions {
  display: flex;
  align-items: stretch;
  background: #0b0e10;
  border-top: 1px solid rgba(255, 255, 255, 0.12);
}

.status {
  flex: 1;
  min-width: 0;
  padding: 0 18px;
  display: flex;
  align-items: center;
  gap: 9px;
  color: rgba(255, 255, 255, 0.5);
  font: 11px $font-cn-bold;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.square {
  width: 7px;
  height: 7px;
  flex-shrink: 0;
  background: var(--cyan);
}
</style>
