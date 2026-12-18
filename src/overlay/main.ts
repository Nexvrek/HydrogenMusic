// 辅助窗口独立入口：只挂 Vue + 极简组件。不 import router/playerStore/sessionStore/updater/系统媒体控件/platform 适配/快捷键/后台对账。与 main.ts 完全隔离，辅助窗口的 JS realm 没有任何主业务 store 实例
import { createApp } from 'vue'
import OverlayApp from './OverlayApp.vue'
import './overlay.scss'

// 与主窗口同款：压掉 WebView 默认右键菜单（浮动歌词/托盘菜单窗上出现浏览器右键是穿帮）。窗口自定义的右键交互各自带 prevent，这里只兜没人接的
document.addEventListener('contextmenu', e => e.preventDefault())

createApp(OverlayApp).mount('#app')
