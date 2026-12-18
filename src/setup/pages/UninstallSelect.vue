<script setup lang="ts">
// 卸载勾选页：五类数据，默认全勾。删除由 NSIS hook 执行，这里只是勾选
import type { Bootstrap } from '../protocol'
import Checkbox from '../parts/Checkbox.vue'

defineProps<{
  boot: Bootstrap
  selected: Set<string>
}>()

const emit = defineEmits<{ toggle: [id: string] }>()
</script>

<template>
  <div class="select">
    <p class="lead">
      程序文件将从 <span class="path">{{ boot.installed?.dir }}</span> 移除，勾选的数据一并删除。
    </p>
    <div class="list">
      <Checkbox
        v-for="category in boot.dataCategories"
        :key="category.id"
        :checked="selected.has(category.id)"
        :label="category.label"
        :desc="category.desc"
        @toggle="emit('toggle', category.id)"
      />
    </div>
  </div>
</template>

<style scoped lang="scss">
@use '@/assets/styles/variables' as *;

.select {
  display: flex;
  flex-direction: column;
  gap: 12px;
  height: 100%;
}

.lead {
  margin: 0;
  color: rgba(255, 255, 255, 0.7);
  font: 12px/1.6 $font-cn-bold;
}

.path {
  color: #f5c400;
  overflow-wrap: anywhere;
}

.list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  overflow-y: auto;
  padding-right: 6px;
}
</style>
