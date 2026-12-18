// 单例服务型 composable：常驻一个空的 requestAnimationFrame 循环，App.vue 根级调用一次。它什么都不做，但删不得。Windows 上 WebView 的渲染进程没有自己的窗口，对系统来说永远算"不可见"，而 Windows 11 起这类进程拿不到高精度定时器保证，主线程的唤醒粒度掉回 15.6 毫秒。
// 主线程动画（clip-path、颜色、宽高这些非合成属性）每帧都要主线程醒来重算样式再重绘，醒不准就一顿一顿，高刷屏上尤其明显（144Hz 的帧间隔只有 6.9 毫秒）；transform/opacity 跑在合成器上不受影响。挂上这个循环之后，主线程的唤醒改由帧回调驱动，不再看定时器脸色。
// 为什么回调是空的：需要的只是"每帧被叫醒"这件事本身，在里面做任何事都是多余的重绘。为什么不用担心功耗：页面不可见时浏览器本来就不派发 rAF，最小化或隐藏到托盘时自动停。播歌时本来就不卡，是因为进度条和旋转的菱形每帧都在改 DOM，等于一直有人在做同一件事。
import { onScopeDispose } from 'vue'
import { invoke } from '@tauri-apps/api/core'

export function useFramePump() {
  let running = false

  function tick() {
    if (running) requestAnimationFrame(tick)
  }

  void invoke<boolean>('needs_frame_pump')
    .then(needed => {
      if (!needed) return
      running = true
      requestAnimationFrame(tick)
    })
    .catch(() => {
      // 拿不到平台判据就不开，动画掉帧不影响功能
    })

  onScopeDispose(() => {
    running = false
  })
}
