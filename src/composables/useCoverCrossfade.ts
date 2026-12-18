// 实例型 composable：曲绘换图的叠层淡出。
// 新图预载完成才进栈，进去那一刻它已经在缓存里，所以能全程不透明地直接顶在最底；此刻栈里的旧图各自开始淡出，各跑各的时间线，动画没完又切歌也不打断谁,快速连切的观感就是一秒内叠着化开好几张。
// z-index 取栈内下标，栈会随淡完自行收缩，所以它有界（0 到 MAX_LAYERS-1），不随切歌次数累积。
import { computed, onBeforeUnmount, ref, watch } from 'vue'

export const COVER_FADE_MS = 800
// 迟迟备不好就先把上一首的图撤掉，避免旧图一直挂在新歌上；图后到时仍会补上
const PREPARE_TIMEOUT_MS = 10000
// 狂点切歌时层数的硬上限。超出时摘掉最旧的那层，它开始淡出最早、此刻几乎全透明，且被后来的层压在最上面，摘了看不出来
const MAX_LAYERS = 6

export interface CoverLayer {
  id: number
  cover: string
  fading: boolean
}

export function useCoverCrossfade(source: () => string | null) {
  // [0] 是最新的图（画在最底、不透明），其后依次是更旧、正在淡出的层
  const layers = ref<CoverLayer[]>([])
  const preparing = ref(false)

  const hasContent = computed(() => layers.value.length > 0)
  // 稳定态：既没有在途预载，也没有任何层在淡出。调用方拿它表达"正在换图"的视觉（比如切歌期间给曲绘上模糊），连着切歌时它一直为假，模糊就不会中途落地
  const settled = computed(() =>
    !preparing.value && !layers.value.some(layer => layer.fading),
  )

  const removalTimers = new Map<number, ReturnType<typeof setTimeout>>()

  let nextLayerId = 0
  let gen = 0
  let loader: HTMLImageElement | null = null
  let prepareTimer: ReturnType<typeof setTimeout> | null = null

  function clearPrepareTimer() {
    if (!prepareTimer) return
    clearTimeout(prepareTimer)
    prepareTimer = null
  }

  function cancelLoader() {
    if (!loader) return
    loader.onload = null
    loader.onerror = null
    loader = null
  }

  function dropLayer(id: number) {
    const timer = removalTimers.get(id)
    if (timer) {
      clearTimeout(timer)
      removalTimers.delete(id)
    }
    const index = layers.value.findIndex(layer => layer.id === id)
    if (index >= 0) layers.value.splice(index, 1)
  }

  /** 让当前所有层开始淡出，每层带着自己的移除定时器，互不干涉 */
  function fadeOutExisting() {
    for (const layer of layers.value) {
      if (layer.fading) continue
      layer.fading = true
      const id = layer.id
      removalTimers.set(id, setTimeout(() => {
        removalTimers.delete(id)
        dropLayer(id)
      }, COVER_FADE_MS))
    }
  }

  function pushLayer(cover: string) {
    fadeOutExisting()
    layers.value.unshift({ id: nextLayerId++, cover, fading: false })
    while (layers.value.length > MAX_LAYERS) {
      dropLayer(layers.value[layers.value.length - 1].id)
    }
  }

  watch(source, cover => {
    const currentGen = ++gen
    clearPrepareTimer()
    cancelLoader()
    if (cover === layers.value[0]?.cover && !layers.value[0].fading) {
      preparing.value = false
      return
    }
    if (!cover) {
      preparing.value = false
      fadeOutExisting()
      return
    }

    // 预载探到 load 才算备好：URL 写进 DOM 那一刻图必须已在缓存里，否则新层不透明地挂着一块空白，旧层淡完就是一段白
    preparing.value = true
    const img = new Image()
    loader = img
    img.onload = () => {
      if (currentGen !== gen) return
      cancelLoader()
      clearPrepareTimer()
      preparing.value = false
      pushLayer(cover)
    }
    // 取不到图和没有图对观感是同一件事，不必干等满十秒
    img.onerror = () => {
      if (currentGen !== gen) return
      cancelLoader()
      clearPrepareTimer()
      preparing.value = false
      fadeOutExisting()
    }
    img.src = cover

    prepareTimer = setTimeout(() => {
      prepareTimer = null
      if (currentGen !== gen) return
      // 只撤旧图，loader 继续等着，图后到时照常进栈。preparing 在这里落下，否则图永远不来的话调用方的换图视觉会一直挂着
      preparing.value = false
      fadeOutExisting()
    }, PREPARE_TIMEOUT_MS)
  }, { immediate: true })

  onBeforeUnmount(() => {
    gen += 1
    cancelLoader()
    clearPrepareTimer()
    for (const timer of removalTimers.values()) clearTimeout(timer)
    removalTimers.clear()
  })

  return { layers, hasContent, settled }
}
