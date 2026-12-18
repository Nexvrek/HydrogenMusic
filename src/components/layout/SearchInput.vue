<script setup lang="ts">
import { ref } from 'vue'

const searchInput = ref<HTMLInputElement>()
const focused = ref(false)
const query = ref('')

const emit = defineEmits<{
  search: [query: string]
}>()

function onFocus(e: FocusEvent) {
  focused.value = true
  ;(e.target as HTMLInputElement).placeholder = ''
}

function onBlur(e: FocusEvent) {
  focused.value = false
  ;(e.target as HTMLInputElement).placeholder = 'SEARCH'
}

function onEnter() {
  const q = query.value.trim()
  if (q) {
    emit('search', q)
  }
}

// 搜索没有结果时由调用方触发：红震 0.5s，与全局"条件不满足"反馈一致
const shaking = ref(false)
let shakeTimer: ReturnType<typeof setTimeout> | null = null

function shake() {
  // 先摘再挂，连按回车时动画能从头再播一遍
  shaking.value = false
  if (shakeTimer) clearTimeout(shakeTimer)
  requestAnimationFrame(() => {
    shaking.value = true
    shakeTimer = setTimeout(() => { shaking.value = false }, 500)
  })
}

defineExpose({ shake })
</script>

<template>
  <div class="search-container" :class="{ focused, shake: shaking }">
    <input
      ref="searchInput"
      v-model="query"
      class="search-input"
      type="text"
      placeholder="SEARCH"
      spellcheck="false"
      @focus="onFocus"
      @blur="onBlur"
      @keyup.enter="onEnter"
    />
    <!-- 四角 L 形边框 -->
    <span class="corner-l tl" />
    <span class="corner-l tr" />
    <span class="corner-l bl" />
    <span class="corner-l br" />
    <!-- 四角实心方块 -->
    <span class="corner-dot tl" />
    <span class="corner-dot tr" />
    <span class="corner-dot bl" />
    <span class="corner-dot br" />
  </div>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

$border-w: 2px;
$corner-size: 7px;
$dot-size: 4px;
$dot-offset: -1px;

.search-container {
  width: 130px;
  height: 22px;
  position: relative;
  display: flex;
  transition: 0.3s cubic-bezier(0.24, 0.97, 0.59, 1);

  &.focused {
    width: 180px;
  }

  .search-input {
    width: 100%;
    padding: 0 10px;
    color: black;
    border: none;
    background: none;
    outline: none;
    text-align: center;
    font: 12px $font-cn-bold;

    &::placeholder {
      font: 12px $font-en-geo;
      color: black;
      opacity: 0.4;
    }
  }

  .corner-l {
    width: $corner-size;
    height: $corner-size;
    position: absolute;
    border-style: solid;
    border-color: black;
    pointer-events: none;

    &.tl { top: 0; left: 0; border-width: $border-w 0 0 $border-w; }
    &.tr { top: 0; right: 0; border-width: $border-w $border-w 0 0; }
    &.br { bottom: 0; right: 0; border-width: 0 $border-w $border-w 0; }
    &.bl { bottom: 0; left: 0; border-width: 0 0 $border-w $border-w; }
  }

  .corner-dot {
    width: $dot-size;
    height: $dot-size;
    background: black;
    position: absolute;
    pointer-events: none;

    &.tl { top: $dot-offset; left: $dot-offset; }
    &.tr { top: $dot-offset; right: $dot-offset; }
    &.br { bottom: $dot-offset; right: $dot-offset; }
    &.bl { bottom: $dot-offset; left: $dot-offset; }
  }

  // 没搜到：四角与文字变红并震一下
  &.shake {
    animation: search-shake 0.5s;

    .search-input { color: #c42b1c; }
    .corner-l { border-color: #c42b1c; }
    .corner-dot { background: #c42b1c; }
  }
}

@keyframes search-shake {
  0%, 100% { transform: translateX(0); }
  10%, 50%, 90% { transform: translateX(-3px); }
  30%, 70% { transform: translateX(3px); }
}
</style>
