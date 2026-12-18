<script setup lang="ts">
import type { StageView } from '../protocol'
import StageList from '../parts/StageList.vue'

defineProps<{ stages: StageView[] }>()
</script>

<template>
  <div class="progress">
    <StageList :stages="stages" />
  </div>
</template>

<style scoped lang="scss">
.progress {
  padding-top: 4px;
}
</style>
