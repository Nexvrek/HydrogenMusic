<script setup lang="ts">
// 背景（设置「主窗口背景」）。四个使用点：主窗口最底下、关了背景封面模糊时的大播放器里、小组件条、悬浮播放器窗口。
//
// 纯展示组件，不读任何 store：悬浮播放器在另一个 JS realm 里，没有 settingsStore 也没有 playerStore，取值经投影协议过去。所以设置与当前曲绘都由调用方给（主窗口 realm 用 services/appBackgroundSpec）。
//
// 自己不画默认档：宿主本来就铺着自己的默认底色（主窗口与大播放器是那份渐变，悬浮播放器是浅青色），这里各层都透明时露出来的就是它。纯色、图片、跟随歌曲三层常驻 DOM，靠不透明度过渡切换，换档是淡过去的而不是一刀切；图片换图与切歌走同一套叠层淡出（useCoverCrossfade）。图片档的兜底色挂在图片栈自身上，垫在图片底下给透明的部分用
import { computed } from 'vue'
import { useCoverCrossfade } from '@/composables/useCoverCrossfade'
import CoverBlurBackdrop from '@/components/shared/CoverBlurBackdrop.vue'
import type { BackgroundSpec } from '@/utils/appBackground'

const props = defineProps<{
  spec: BackgroundSpec
  // 当前曲绘，跟随歌曲档用；没有当前曲目时为 null，那一层淡空露出默认底色
  cover: string | null
}>()

const mode = computed(() => props.spec.mode)
const veil = computed(() => props.spec.veil)

// 不在对应档位时源给 null：不在后台白白预载图片，切回来时从空栈淡入
const image = useCoverCrossfade(() => mode.value === 'image' ? props.spec.imageUrl : null)
const cover = useCoverCrossfade(() => mode.value === 'cover' ? props.cover : null)

const imageShown = computed(() => mode.value === 'image' && image.hasContent.value)

// 图片档的兜底色挂到图片栈上，跟图片进同一层滤镜和裁切；独立纯色层在启动缩放的裁剪边缘会从图片层缝里露出来
const solidShown = computed(() => mode.value === 'solid')

// 根底色：纯色档直接给目标色，纯色层淡入淡出时不会露出宿主底色；图片层显示后透明，交给图片栈自己托底
const rootBackground = computed(() => {
  if (mode.value === 'solid') return props.spec.color
  if (imageShown.value) return 'transparent'
  return 'var(--app-background-base, transparent)'
})

// 图片模糊。模糊会把边缘往里吃成半透明，四周各往外撑两倍半径，把那圈虚边推到窗口外面
const imageStackStyle = computed(() => {
  const blur = props.spec.imageBlur
  return {
    filter: blur > 0 ? `blur(${blur}px)` : 'none',
    inset: `${-2 * blur}px`,
    backgroundColor: props.spec.color,
  }
})

function imageStyle(url: string, index: number) {
  return { backgroundImage: `url(${JSON.stringify(url)})`, zIndex: index }
}
</script>

<template>
  <div class="app-background" :style="{ backgroundColor: rootBackground }">
    <div
      class="bg-layer bg-solid"
      :class="{ shown: solidShown }"
      :style="{ backgroundColor: spec.color }"
    ></div>

    <div class="bg-layer" :class="{ shown: imageShown }">
      <div class="bg-image-stack" :style="imageStackStyle">
        <div
          v-for="(layer, i) in image.layers.value"
          :key="layer.id"
          class="bg-image-layer"
          :class="{ 'cover-layer-fading': layer.fading }"
          :style="imageStyle(layer.cover, i)"
        ></div>
      </div>
      <div class="bg-veil" :style="{ opacity: veil }"></div>
    </div>

    <div class="bg-layer" :class="{ shown: mode === 'cover' && cover.hasContent.value }">
      <CoverBlurBackdrop :layers="cover.layers.value" :veil="veil" />
    </div>
  </div>
</template>

<style scoped lang="scss">
.app-background {
  position: absolute;
  inset: 0;
  // 底色由 rootBackground 给：默认/跟随档用宿主 --app-background-base，纯色档给目标色，图片层显示后透明
  overflow: hidden;
  pointer-events: none;
  // 自成层叠上下文：里面的层序只在组件内比。否则图层淡入完成（opacity 回到 1、不再成上下文）之后，里面带 z-index 的东西会漏到宿主里去跟兄弟元素比，白纱就会盖到小组件条的文字和按钮上
  isolation: isolate;
}

// 换档时的淡入淡出，时长与大播放器曲绘模糊层的进场一致
.bg-layer {
  position: absolute;
  inset: 0;
  opacity: 0;
  transition: opacity 0.6s;

  &.shown { opacity: 1; }
}

.bg-image-stack {
  position: absolute;
  // 层的 z-index 关在里面，白纱不必跟着层数抬高度
  isolation: isolate;
  // 换模糊档时渐变过去，与换档的淡入淡出同一个时长
  transition: filter 0.6s, inset 0.6s;
}

.bg-image-layer {
  position: absolute;
  inset: 0;
  background-size: cover;
  background-position: center;
}

// 换图时旧图淡出，时长与 useCoverCrossfade 的 COVER_FADE_MS 一致
.cover-layer-fading {
  opacity: 0;
  transition: opacity 0.8s cubic-bezier(0.4, 0, 0.2, 1);
}

.bg-veil {
  position: absolute;
  inset: 0;
  // 不写 z-index：图层栈自己关着层序（isolation），白纱排在它后面自然盖在上面
  background: white;
  // 换白纱档时渐变过去，与换档、换模糊同一个时长
  transition: opacity 0.6s;
}
</style>
