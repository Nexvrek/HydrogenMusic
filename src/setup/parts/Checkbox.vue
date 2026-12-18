<script setup lang="ts">
// 深底上的复选框：主应用设置页那只的反色版，选中黄底黑勾
defineProps<{
  checked: boolean
  label: string
  desc?: string
  disabled?: boolean
}>()

defineEmits<{ toggle: [] }>()
</script>

<template>
  <button class="check-row" :class="{ checked, disabled }" :disabled="disabled" @click="$emit('toggle')">
    <span class="box">
      <svg v-if="checked" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
        <path d="M4 12.5 9.5 18 20 6.5" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="square" />
      </svg>
    </span>
    <span class="text">
      <span class="label">{{ label }}</span>
      <span v-if="desc" class="desc">{{ desc }}</span>
    </span>
  </button>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

.check-row {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  width: 100%;
  padding: 6px 0;
  text-align: left;
  color: white;
  cursor: pointer;

  &:disabled {
    opacity: 0.4;
    cursor: default;
  }

  &:not(:disabled):hover .box {
    border-color: #f5c400;
  }
}

.box {
  flex-shrink: 0;
  width: 18px;
  height: 18px;
  margin-top: 1px;
  display: flex;
  align-items: center;
  justify-content: center;
  border: 2px solid rgba(255, 255, 255, 0.35);
  color: black;
  transition: background 0.15s, border-color 0.15s;

  svg {
    width: 13px;
    height: 13px;
  }
}

.checked .box {
  background: #f5c400;
  border-color: #f5c400;
}

.text {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.label {
  font: 13px/1.4 $font-cn-bold;
}

.desc {
  color: rgba(255, 255, 255, 0.42);
  font: 11px/1.5 $font-cn-bold;
}
</style>
