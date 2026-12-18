<script setup lang="ts">
// 动作栏的编号按钮：01 取消 / 02 确认 那套。kind 决定强调色：neutral 中性黑白，confirm 黄色主确认，cancel/danger 红色取消与破坏性操作
defineProps<{
  index: string
  label: string
  kind?: 'neutral' | 'cancel' | 'confirm' | 'danger'
  disabled?: boolean
}>()

defineEmits<{ click: [] }>()
</script>

<template>
  <button class="numbered-button" :class="kind ?? 'neutral'" :disabled="disabled" @click="$emit('click')">
    <span class="index">{{ index }}</span>{{ label }}
  </button>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

.numbered-button {
  position: relative;
  min-width: 128px;
  height: 100%;
  padding: 0 18px 0 22px;
  border: 0;
  border-left: 1px solid rgba(255, 255, 255, 0.14);
  background: transparent;
  font: 13px $font-cn-bold;
  cursor: pointer;
  transition: background 0.22s, color 0.22s;

  .index {
    position: absolute;
    top: 7px;
    left: 9px;
    font: 8px $font-en-title;
    opacity: 0.46;
  }

  &:disabled {
    opacity: 0.35;
    cursor: default;
  }
}

.neutral {
  color: white;

  &:not(:disabled):hover {
    color: black;
    background: white;
  }
}

.confirm {
  color: #f5c400;

  &:not(:disabled):hover {
    color: black;
    background: #f5c400;
  }
}

.cancel,
.danger {
  color: #ff5a48;

  &:not(:disabled):hover {
    color: white;
    background: #c42b1c;
  }
}
</style>
