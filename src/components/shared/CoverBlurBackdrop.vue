<script setup lang="ts">
// 曲绘模糊背景：大播放器的"背景封面模糊"与主窗口背景的"跟随歌曲"共用这一份，换歌时的叠层淡出（useCoverCrossfade）与模糊参数两处一致；显隐由调用方管（Transition 或外层不透明度），这里只画层栈与白纱
import type { CoverLayer } from '@/composables/useCoverCrossfade'

defineProps<{
  layers: CoverLayer[]
  // 白纱不透明度 0~1
  veil: number
}>()

function layerStyle(cover: string, index: number) {
  return { backgroundImage: `url(${JSON.stringify(cover)})`, zIndex: index }
}
</script>

<template>
  <div class="cover-blur-backdrop">
    <!-- 层栈自成层叠上下文，白纱才能稳稳压在所有曲绘层之上。模糊留在外层容器上，整摞连同白纱一起过一次 blur -->
    <div class="cover-blur-stack">
      <div
        v-for="(layer, i) in layers"
        :key="layer.id"
        class="cover-blur-image"
        :class="{ 'cover-layer-fading': layer.fading }"
        :style="layerStyle(layer.cover, i)"
      ></div>
    </div>
    <div class="cover-blur-veil" :style="{ opacity: veil }"></div>
  </div>
</template>

<style scoped lang="scss">
.cover-blur-backdrop {
  position: absolute;
  inset: -10%;
  filter: blur(50px);
  transform: translate3d(0, 0, 0);
  backface-visibility: hidden;
  contain: paint;
  will-change: opacity;
  pointer-events: none;
}

// 自成层叠上下文，把层的 z-index 关在里面，白纱不必跟着层数抬高度
.cover-blur-stack {
  position: absolute;
  inset: 0;
  isolation: isolate;
}

.cover-blur-image {
  position: absolute;
  inset: 0;
  background-size: contain;
  will-change: opacity;
  // 这里不要写 opacity: 1。它是默认值本来就多余，而这条选择器比下面的 .cover-layer-fading 更具体，写了就把淡出整条压掉，层会变成硬切换
}

// 叠层淡出。时长必须与 useCoverCrossfade 的 COVER_FADE_MS 一致，层是按那个时间移除的；过渡挂在淡出态自己身上，新进栈的层不带这个 class，所以它一出现就是不透明的
.cover-layer-fading {
  opacity: 0;
  transition: opacity 0.8s cubic-bezier(0.4, 0, 0.2, 1);
}

.cover-blur-veil {
  position: absolute;
  inset: 0;
  background: white;
  // 主窗口背景换白纱档时渐变过去（大播放器那份是固定值，不受影响）
  transition: opacity 0.6s;
}
</style>
