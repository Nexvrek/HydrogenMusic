// 安装管理器前端入口。独立 realm：不 import 主应用的 router / store / 服务，这个窗口跑在 src-tauri/setup 那个小程序里，主应用的东西在这儿一个都不存在
import { createApp } from 'vue'
import SetupApp from './SetupApp.vue'
import './setup.scss'

// 桌面程序不给浏览器右键菜单
document.addEventListener('contextmenu', (e) => e.preventDefault())

createApp(SetupApp).mount('#app')
