<script setup lang="ts">
withDefaults(defineProps<{
  size?: number
  thickness?: number
  color?: string
}>(), {
  size: 12,
  thickness: 2,
  color: 'currentColor',
})
</script>

<template>
  <!-- 尺寸/颜色经 CSS 变量下发：内联只设变量不设 border 本体，各角"哪两条边着色"完全由样式层决定，不需要 important 去压内联 -->
  <div
    class="corner-brackets"
    :style="{
      '--bracket-size': size + 'px',
      '--bracket-thickness': thickness + 'px',
      '--bracket-color': color,
    }"
  >
    <span class="bracket top-left" />
    <span class="bracket top-right" />
    <span class="bracket bottom-left" />
    <span class="bracket bottom-right" />
    <slot />
  </div>
</template>

<style scoped lang="scss">
.corner-brackets {
  position: relative;

  .bracket {
    position: absolute;
    pointer-events: none;
    width: var(--bracket-size);
    height: var(--bracket-size);
    border: var(--bracket-thickness) solid transparent;
  }

  .top-left {
    top: 0; left: 0;
    border-top-color: var(--bracket-color);
    border-left-color: var(--bracket-color);
  }

  .top-right {
    top: 0; right: 0;
    border-top-color: var(--bracket-color);
    border-right-color: var(--bracket-color);
  }

  .bottom-left {
    bottom: 0; left: 0;
    border-bottom-color: var(--bracket-color);
    border-left-color: var(--bracket-color);
  }

  .bottom-right {
    bottom: 0; right: 0;
    border-bottom-color: var(--bracket-color);
    border-right-color: var(--bracket-color);
  }
}
</style>
