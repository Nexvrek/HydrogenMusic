// Rust 侧 src-tauri/src/settings.rs AppSettings 的前端镜像类型；字段一一对应（serde camelCase），两边同步增改，新增设置时先加 Rust 字段再加这里。

/** get_settings/update_settings 返回值与 settings-changed 广播载荷：revision 是 Rust 锁内分配的提交序号，回填只接受更大序号（晚到的旧完整快照会把镜像拉回过去） */
export interface VersionedSettings {
  revision: number
  settings: AppSettings
}

export interface AppSettings {
  schemaVersion: number
  /** 关闭窗口时最小化到托盘（而不是退出） */
  minimizeToTray: boolean
  /** 主窗口与悬浮播放器保持在其他窗口上方 */
  playerAlwaysOnTop: boolean
  /** 暂停、继续与切歌时音量淡入淡出，不硬切（时长由音频层定） */
  playbackFade: boolean
  /** 播放预载：播当前曲时把上下若干首的音频实例提前建好、缓冲开头，切歌当场出声 */
  playbackPreload: boolean
  /** 往下一首方向预载几首。文件是外部输入，读的地方经 utils/playbackPreload 归一 */
  playbackPreloadNext: number
  /** 往上一首方向预载几首，同上 */
  playbackPreloadPrev: number
  /** 调试日志写入 logs/debug.log */
  debugFileLogging: boolean
  /** 后台自动检查、下载并验签更新 */
  automaticUpdatesEnabled: boolean
  /** 点击 Logo 跳转的页面：'/' 音乐库 或 '/cloud' 插件 */
  logoHomePath: string
  /** 下载目录；空字符串 = 默认 downloads/ 分区 */
  downloadDir: string
  /** 每个插件选定的音质档位：插件 id → 档位名，只存选过的。读取走 cloudProviders.selectedQuality */
  pluginQualities: Record<string, string>
  /** 播放大界面使用当前曲绘作为模糊背景 */
  coverBlur: boolean
  /** 歌词按当前播放行呈现景深模糊 */
  lyricBlur: boolean
  /** 主窗口背景档位：default / solid / image / cover。文件是外部输入，读的地方经 utils/appBackground 归一 */
  backgroundMode: string
  /** 纯色档的颜色，#RRGGBB */
  backgroundColor: string
  /** 图片档的图片：data/backgrounds/ 下的文件名，null = 没选过 */
  backgroundImage: string | null
  /** 图片档的模糊半径（px），档位见 utils/appBackground */
  backgroundImageBlur: number
  /** 图片与跟随歌曲两档上盖的白纱浓度，百分比 */
  backgroundVeil: number
  /** 大播放器跟随主窗口背景：开着且主窗口背景非默认档时大播放器铺那一套、曲绘模糊让位；关着大播放器独立（由背景封面模糊决定） */
  playerFollowsBackground: boolean
  /** 本地音乐库扫描目录 */
  scanFolders: string[]
  /** 扫描黑名单（文件与文件夹路径混合）：扫描时跳过，不影响已入库曲目与手动导入 */
  scanBlacklist: string[]
  /** 自定义快捷键：actionId → 绑定串（基于 e.code）；只存用户改过的项，默认在 utils/shortcuts.ts */
  shortcuts: Record<string, string>
  /** 桌面歌词悬浮窗开关（窗口生命周期由 Rust update_settings 侧效应驱动） */
  desktopLyricEnabled: boolean
  /** 桌面歌词锁定：OS 级整窗点击穿透，解锁入口在托盘菜单 */
  desktopLyricLocked: boolean
  /** 桌面歌词行数（1 或 2） */
  desktopLyricLineCount: number
  /** 桌面歌词次行内容：next（下一句，触发双行交替布局）/ translation / romanization */
  desktopLyricSecondary: string
  /** 桌面歌词字体大小（主行 px） */
  desktopLyricFontSize: number
  /** 桌面歌词不透明度档位：1..10，一档 10%，10 = 完全不透明（没有 0 档，见 Rust 侧说明） */
  desktopLyricOpacityLevel: number
  /** 桌面歌词窗口宽度（逻辑 px）；null = 未手动调过，按显示器工作区 75% */
  desktopLyricWidth: number | null
}
