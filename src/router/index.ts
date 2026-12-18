import { createRouter, createWebHashHistory } from 'vue-router'
import { collapsePlayer } from '@/utils/navigation'

// 一级路由 = Vue Router + 浏览器历史。鼠标侧键触发 WebView2 原生 back/forward，天然作用于这一层，零拦截代码；平台内内容导航（歌单→歌手→专辑）是二级历史，由各平台 store 的 navStack 管理，不进这里。
//
// 侧键让每一条 push 过的路由都是用户可达状态，不要放占位空壳路由（/player、/search、/library/:type/:id 全项目无 push 点、页面是空壳，不注册这些路由）
const router = createRouter({
  history: createWebHashHistory(),
  routes: [
    {
      path: '/',
      name: 'library',
      component: () => import('@/views/LocalLibrary.vue'),
    },
    {
      path: '/cloud',
      name: 'cloud',
      component: () => import('@/views/CloudMusic.vue'),
    },
    {
      path: '/settings',
      name: 'settings',
      component: () => import('@/views/Settings.vue'),
    },
  ],
})

// 任何路由离开都收起全屏播放器（幂等）；各跳转函数手动调 collapsePlayer 只覆盖代码路径，鼠标侧键后退绕过它们直接改路由，这里兜底覆盖所有路径（包括未来新增的）
router.afterEach(() => {
  collapsePlayer()
})

export default router
