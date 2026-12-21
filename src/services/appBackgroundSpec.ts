// 单例服务：主窗口 realm 里的背景取值（BackgroundSpec），全应用一份。
// 主窗口、大播放器、小组件条、悬浮播放器投影都读这一份，图片文件名只在这里解析一次，不在每个使用点各发一次 resolve_background_image。
// 悬浮播放器那边不 import 这里（它的 realm 没有 settingsStore），拿的是投影过去的结果
import { computed, effectScope, ref, watch, type ComputedRef } from 'vue'
import { convertFileSrc } from '@tauri-apps/api/core'
import { resolveBackgroundImage } from '@/services/tauriCommands'
import { useSettingsStore } from '@/stores/settingsStore'
import { buildBackgroundSpec, type BackgroundSpec } from '@/utils/appBackground'
import { errorFileLog } from '@/utils/debug'

let spec: ComputedRef<BackgroundSpec> | null = null

export function useAppBackgroundSpec(): ComputedRef<BackgroundSpec> {
  if (spec) return spec
  // 独立 effect scope：第一次调用多半发生在某个组件的 setup 里，不脱开的话 watch 与 computed 会挂在那个组件上，它一卸载（大播放器收起）这份单例就停了，别处拿到的是一个不再更新的值
  const created = effectScope(true).run(createSpec)
  if (!created) throw new Error('background spec scope did not run')
  spec = created
  return spec
}

function createSpec(): ComputedRef<BackgroundSpec> {
  const settings = useSettingsStore()

  // 设置里只存文件名，绝对路径由 Rust 按 data/backgrounds/ 解析；文件不在（卸载时只删了数据分区之类）就当没选过，回落默认背景
  const imageUrl = ref<string | null>(null)
  let imageGen = 0
  watch(() => settings.backgroundImage, async (name) => {
    const gen = ++imageGen
    if (name === null) {
      imageUrl.value = null
      return
    }
    try {
      const path = await resolveBackgroundImage(name)
      if (gen !== imageGen) return
      imageUrl.value = path === null ? null : convertFileSrc(path)
    } catch (e) {
      if (gen !== imageGen) return
      imageUrl.value = null
      void errorFileLog('background', 'resolve-failed', { error: String(e) })
    }
  }, { immediate: true })

  return computed(() => buildBackgroundSpec(settings, imageUrl.value))
}
