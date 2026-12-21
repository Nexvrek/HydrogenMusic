// 统一设置系统（持久化真源）
//
// 结构：AppSettings 是全部用户设置的类型化定义，serde 逐字段 default，旧版/缺字段文件天然兼容。SettingsState 是 Mutex<AppSettings> 挂 Tauri State，config/settings.json 是唯一落盘位置。对外只有 get_settings / update_settings 两个 command，别再加零散的 get/set 对。
//
// 规则：新增设置就是在 AppSettings 加一个字段（带 default）+ 前端镜像类型加同名字段，其余不用动。MINIMIZE_TO_TRAY / FILE_DEBUG 两个 AtomicBool 只是高频读缓存（事件循环 handler 里不能等锁），持久化真源在这里；update_settings 落盘后同步刷新缓存。写盘走"临时文件 + 原子改名"；文件不存在/损坏/读不到一律重置默认并立即写新文件覆盖。
//
// session.json（运行痕迹：音量/播放模式/窗口尺寸/队列进度）与设置分开存：高频写、丢了无所谓，Rust 侧不解析内容（只有窗口尺寸两个键在启动时读一下），前端整包读写。

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::AppHandle;

use crate::paths::AppPaths;
use crate::updater::UpdateState;

/// 设置文件结构版本，未来不兼容变更时 +1 并在 load 里写迁移
pub const SCHEMA_VERSION: u32 = 1;

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase", default)]
pub struct AppSettings {
    pub schema_version: u32,
    /// 关闭窗口时最小化到托盘（而不是退出）
    pub minimize_to_tray: bool,
    /// 调试日志写入 logs/debug.log
    pub debug_file_logging: bool,
    /// 后台自动检查、下载并验签更新
    pub automatic_updates_enabled: bool,
    /// 点击 Logo 跳转的页面（'/' 音乐库 或 '/cloud' 云音乐）
    pub logo_home_path: String,
    /// 下载目录；空字符串 = 使用默认 downloads/ 分区
    pub download_dir: String,
    /// 每个插件选定的音质档位：插件 id → 档位名。只存用户选过的，没有的插件用它 manifest 的默认档（PluginSummary.defaultQuality）。档位名是插件定的，这里不校验（插件升级改了档位名时，前端发现存的值不在 qualities 里就回落默认档）
    pub plugin_qualities: BTreeMap<String, String>,
    /// 播放大界面使用当前曲绘作为模糊背景
    pub cover_blur: bool,
    /// 歌词按当前播放行呈现景深模糊
    pub lyric_blur: bool,
    /// 本地音乐库扫描目录
    pub scan_folders: Vec<String>,
    /// 扫描黑名单（文件与文件夹路径混合）：扫描时跳过，不影响已入库曲目与手动导入
    pub scan_blacklist: Vec<String>,
    /// 自定义快捷键：actionId → 绑定串（如 "Ctrl+Shift+ArrowRight"，基于 e.code）。只存用户改过的项，默认键位在前端动作注册表（utils/shortcuts.ts）
    pub shortcuts: std::collections::HashMap<String, String>,
    /// 桌面歌词悬浮窗开关（窗口生命周期由 update_settings 侧效应驱动，见 overlay_windows.rs）
    pub desktop_lyric_enabled: bool,
    /// 桌面歌词锁定：OS 级整窗点击穿透，解锁入口在托盘菜单
    pub desktop_lyric_locked: bool,
    /// 桌面歌词行数（1 或 2）
    pub desktop_lyric_line_count: u8,
    /// 桌面歌词次行内容：next（下一句，触发双行交替布局）/ translation / romanization
    pub desktop_lyric_secondary: String,
    /// 桌面歌词字体大小（主行 px）
    pub desktop_lyric_font_size: u32,
    /// 桌面歌词不透明度档位：1..10，一档 10%，10 = 完全不透明。没有 0 档，那等于把歌词藏起来，用户看不见也就找不回控制条了；要不显示走开关
    pub desktop_lyric_opacity_level: u8,
    /// 桌面歌词窗口宽度（逻辑 px）；None = 未手动调过，按显示器工作区 75% 算
    pub desktop_lyric_width: Option<u32>,
    /// 播放器窗口置顶，主窗口与迷你播放器共用
    pub player_always_on_top: bool,
    /// 暂停、继续、切歌与播完接下一首时音量淡入淡出，不硬切（时长由播放引擎定）
    pub playback_fade: bool,
    /// 播放预载：播当前曲时把上下若干首的音频实例提前建好、缓冲开头，切歌当场出声
    pub playback_preload: bool,
    /// 播放预载往下（下一首方向）预载几首。档位由前端定（utils/playbackPreload.ts），这里不校验
    pub playback_preload_next: u8,
    /// 播放预载往上（上一首方向）预载几首，同上
    pub playback_preload_prev: u8,
    /// 主窗口背景档位：default / solid / image / cover。这里不校验取值，前端读的时候归一（认不出的回落 default）
    pub background_mode: String,
    /// 纯色档的颜色，#RRGGBB
    pub background_color: String,
    /// 图片档的图片：data/backgrounds/ 下的文件名（导入时起的名字），None = 没选过。只存文件名不存路径，解析见 commands/background.rs
    pub background_image: Option<String>,
    /// 图片档的模糊半径（px），档位由前端定（utils/appBackground.ts），这里不校验
    pub background_image_blur: u8,
    /// 图片与跟随歌曲两档上盖的白纱浓度，百分比
    pub background_veil: u8,
    /// 大播放器跟随主窗口背景：开着且主窗口背景非默认档时大播放器铺那一套、曲绘模糊让位；关着大播放器独立（由 cover_blur 决定）。两者互斥，不叠加
    pub player_follows_background: bool,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            schema_version: SCHEMA_VERSION,
            minimize_to_tray: false,
            debug_file_logging: false,
            automatic_updates_enabled: true,
            logo_home_path: "/".to_string(),
            download_dir: String::new(),
            plugin_qualities: BTreeMap::new(),
            cover_blur: false,
            lyric_blur: false,
            scan_folders: Vec::new(),
            scan_blacklist: Vec::new(),
            shortcuts: std::collections::HashMap::new(),
            desktop_lyric_enabled: false,
            desktop_lyric_locked: false,
            desktop_lyric_line_count: 2,
            desktop_lyric_secondary: "next".to_string(),
            desktop_lyric_font_size: 32,
            desktop_lyric_opacity_level: 10,
            desktop_lyric_width: None,
            player_always_on_top: false,
            playback_fade: true,
            playback_preload: false,
            playback_preload_next: 1,
            playback_preload_prev: 1,
            background_mode: "default".to_string(),
            background_color: "#b0d1d9".to_string(),
            background_image: None,
            background_image_blur: 0,
            background_veil: 15,
            player_follows_background: true,
        }
    }
}

pub struct SettingsState {
    pub settings: Mutex<AppSettings>,
    path: PathBuf,
    // 提交序号：每次成功落盘递增（settings 锁内），随返回值与广播携带。侧效应与广播在锁外执行、顺序可能与落盘顺序相反，前端靠序号丢弃晚到的旧快照
    revision: std::sync::atomic::AtomicU64,
}

/// 带提交序号的完整设置：get_settings/update_settings 返回值与 settings-changed 广播载荷
#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VersionedSettings {
    pub revision: u64,
    pub settings: AppSettings,
}

impl SettingsState {
    /// 从 config/settings.json 加载。
    /// 文件不存在、损坏或读不到一律重置为默认值并立即写一份新文件覆盖，不隔离现场、不进降级模式（设置文件损坏属用户侧改动，简单重置优于降级复杂度）。
    /// 立即写回失败也不阻塞启动（后续 update_settings 时自然报错）
    pub fn load(config_dir: &Path) -> Self {
        let path = config_dir.join("settings.json");
        let loaded = std::fs::read_to_string(&path)
            .ok()
            .and_then(|content| serde_json::from_str::<AppSettings>(&content).ok())
            .map(|mut s| {
                // 旧版文件（分区迁移前只有 downloadDir，无 schemaVersion=0 默认填充）结构兼容，直接升级版本号，下次保存时落盘
                if s.schema_version < SCHEMA_VERSION {
                    s.schema_version = SCHEMA_VERSION;
                }
                s
            });
        let needs_reset = loaded.is_none();
        let state = Self {
            settings: Mutex::new(loaded.unwrap_or_default()),
            path,
            revision: std::sync::atomic::AtomicU64::new(1),
        };
        if needs_reset {
            let _ = state.save(&state.snapshot());
        }
        state
    }

    /// 原子写盘：先写 .tmp 再改名替换（Windows 的 fs::rename 带 REPLACE_EXISTING 语义）。固定 tmp 名在这里是安全的：调用方（update_settings 持 settings 锁 / load 构造期单线程）写入天然串行
    fn save(&self, s: &AppSettings) -> Result<(), String> {
        let tmp = self.path.with_extension("json.tmp");
        let content =
            serde_json::to_string_pretty(s).map_err(|e| format!("序列化设置失败: {}", e))?;
        std::fs::write(&tmp, content).map_err(|e| format!("写入设置失败: {}", e))?;
        std::fs::rename(&tmp, &self.path).map_err(|e| format!("替换设置文件失败: {}", e))
    }

    /// 当前设置的克隆（供 Rust 侧内部消费，如 download_song 读下载目录）
    pub fn snapshot(&self) -> AppSettings {
        self.settings.lock().map(|g| g.clone()).unwrap_or_default()
    }

    /// 锁内一致读取设置与提交序号（分开读会拿到互相不匹配的组合）
    fn versioned_snapshot(&self) -> VersionedSettings {
        let guard = self.settings.lock();
        let revision = self.revision.load(std::sync::atomic::Ordering::SeqCst);
        VersionedSettings {
            revision,
            settings: guard.map(|g| g.clone()).unwrap_or_default(),
        }
    }

    // 安装失败标记由 updater 域的独立文件保存（config/update-install-failed.json）：settings 无脑重置吞不掉它，settings 写失败也影响不到它
}

/// 把需要在不可阻塞上下文（事件循环 handler）读取的设置刷进 Atomic 缓存。启动加载后与每次 update_settings 落盘后各调一次
pub fn refresh_runtime_caches(s: &AppSettings) {
    crate::MINIMIZE_TO_TRAY.store(s.minimize_to_tray, std::sync::atomic::Ordering::Relaxed);
    crate::debug_log::set_file_debug(s.debug_file_logging);
}

#[tauri::command]
pub fn get_settings(state: tauri::State<'_, SettingsState>) -> VersionedSettings {
    state.versioned_snapshot()
}

/// 部分更新：patch 只带要改的字段。键名校验（拒绝未知键，防止拼错键静默无效）+ 类型校验（反序列化失败即报错），校验通过才落盘，返回更新后的完整设置（前端以返回值为准回填）
#[tauri::command]
pub fn update_settings(
    app: AppHandle,
    state: tauri::State<'_, SettingsState>,
    updater: tauri::State<'_, UpdateState>,
    patch: Value,
) -> Result<VersionedSettings, String> {
    update_settings_internal(app, &state, &updater, patch)
}

/// Rust 侧内部更新入口（托盘菜单、悬浮窗关闭路径用）：与 command 同一条管道，落盘 + 侧效应 + settings-changed 广播一个不少
pub fn update_settings_internal(
    app: AppHandle,
    state: &SettingsState,
    updater: &UpdateState,
    patch: Value,
) -> Result<VersionedSettings, String> {
    let patch_obj = patch.as_object().ok_or("patch 必须是对象")?;

    let mut guard = state.settings.lock().map_err(|_| "设置状态锁获取失败")?;
    let mut merged = serde_json::to_value(&*guard).map_err(|e| format!("序列化失败: {}", e))?;
    let merged_obj = merged.as_object_mut().ok_or("设置序列化结果不是对象")?;
    for (key, value) in patch_obj {
        if !merged_obj.contains_key(key) {
            return Err(format!("未知设置键: {}", key));
        }
        merged_obj.insert(key.clone(), value.clone());
    }
    let updated: AppSettings =
        serde_json::from_value(merged).map_err(|e| format!("设置值类型错误: {}", e))?;

    let disabled_automatic_updates =
        guard.automatic_updates_enabled && !updated.automatic_updates_enabled;
    let previous = guard.clone();
    state.save(&updated)?;
    refresh_runtime_caches(&updated);
    *guard = updated.clone();
    // 提交序号在锁内分配：落盘顺序即序号顺序，锁外晚到的旧广播被前端按序号丢弃
    let revision = state
        .revision
        .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
        + 1;
    if disabled_automatic_updates {
        // 保持 settings 锁直到 updater pending 已同步丢弃；退出终结器读取设置时不会看到中间态。
        updater.disable_automatic_updates(&app);
    }
    drop(guard);
    let versioned = VersionedSettings {
        revision,
        settings: updated,
    };
    // 悬浮窗侧效应在锁外执行：桌面歌词开关驱动窗口显隐、锁定驱动穿透（见 overlay_windows.rs）
    crate::overlay_windows::apply_settings_change(&app, &previous, &versioned.settings);
    // 跨窗口设置同步：任何窗口发起的修改广播给所有窗口回填；广播失败不影响本次更新
    use tauri::Emitter;
    let _ = app.emit("settings-changed", &versioned);
    Ok(versioned)
}

// ─── session.json：运行痕迹，Rust 只负责原子读写，内容由前端定义 ───

fn session_path(paths: &AppPaths) -> PathBuf {
    paths.session.join("session.json")
}

#[tauri::command]
pub fn get_session(paths: tauri::State<'_, AppPaths>) -> Value {
    read_session_value(&paths)
}

/// 启动早期（setup 里）读 session 的内部入口，窗口尺寸恢复用
pub fn read_session_value(paths: &AppPaths) -> Value {
    std::fs::read_to_string(session_path(paths))
        .ok()
        .and_then(|c| serde_json::from_str(&c).ok())
        .unwrap_or_else(|| serde_json::json!({}))
}

#[tauri::command]
pub fn save_session(paths: tauri::State<'_, AppPaths>, data: Value) -> Result<(), String> {
    let path = session_path(&paths);
    let content = serde_json::to_string(&data).map_err(|e| format!("序列化失败: {}", e))?;
    // 唯一临时名原子写：15s 进度节拍与退出 flush 并发时不互踩 tmp
    crate::paths::atomic_write(&path, &content)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_config(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "hydrogen-settings-test-{}-{}",
            tag,
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn missing_file_yields_defaults() {
        let dir = temp_config("defaults");
        let state = SettingsState::load(&dir);
        let s = state.snapshot();
        assert_eq!(s.schema_version, SCHEMA_VERSION);
        assert!(s.plugin_qualities.is_empty());
        assert_eq!(s.logo_home_path, "/");
        assert!(!s.minimize_to_tray);
        assert!(s.automatic_updates_enabled);
        assert!(!s.cover_blur);
        assert!(s.automatic_updates_enabled);
        assert!(!s.lyric_blur);
        assert!(!s.player_always_on_top);
        assert!(s.playback_fade);
        assert!(!s.playback_preload);
        assert_eq!(s.playback_preload_next, 1);
        assert_eq!(s.playback_preload_prev, 1);
        assert_eq!(s.background_mode, "default");
        assert_eq!(s.background_image, None);
        assert_eq!(s.background_image_blur, 0);
        assert_eq!(s.background_veil, 15);
        assert!(s.player_follows_background);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn legacy_download_dir_only_file_is_compatible() {
        // 分区迁移搬进来的旧文件只有 downloadDir 一个键
        let dir = temp_config("legacy");
        std::fs::write(dir.join("settings.json"), r#"{"downloadDir":"D:\\Music"}"#).unwrap();
        let state = SettingsState::load(&dir);
        let s = state.snapshot();
        assert_eq!(s.download_dir, "D:\\Music");
        // 其余字段填默认值，版本号升到当前
        assert_eq!(s.schema_version, SCHEMA_VERSION);
        assert!(s.plugin_qualities.is_empty());
        assert!(!s.cover_blur);
        assert!(!s.lyric_blur);
        let _ = std::fs::remove_dir_all(&dir);
    }

    // 废弃的全局 cloudQuality：旧文件里还留着这个键时照常加载（其余设置不丢），下次保存就不再写出。旧设置没有修改入口，恒为默认值，所以不需要迁移
    #[test]
    fn removed_cloud_quality_key_is_dropped() {
        let dir = temp_config("cloud-quality");
        std::fs::write(
            dir.join("settings.json"),
            r#"{"cloudQuality":"exhigh","coverBlur":true}"#,
        )
        .unwrap();
        let state = SettingsState::load(&dir);
        assert!(state.snapshot().cover_blur);
        state.save(&state.snapshot()).unwrap();
        let raw = std::fs::read_to_string(dir.join("settings.json")).unwrap();
        assert!(!raw.contains("cloudQuality"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    // 损坏文件直接重置：启动时无脑覆盖为默认新文件，不隔离现场、不降级
    #[test]
    fn corrupt_file_is_reset_to_defaults() {
        let dir = temp_config("corrupt");
        std::fs::write(dir.join("settings.json"), "{not valid json!!").unwrap();
        let state = SettingsState::load(&dir);
        assert!(state.snapshot().plugin_qualities.is_empty());
        assert!(state.snapshot().automatic_updates_enabled); // 默认值原样生效，无 fail-closed 特殊化
                                                             // 原位置已被合法的默认配置文件覆盖，无隔离残留
        let raw = std::fs::read_to_string(dir.join("settings.json")).unwrap();
        assert!(serde_json::from_str::<AppSettings>(&raw).is_ok());
        assert!(!dir.join("settings.json.corrupt").exists());
        // 正常可写
        assert!(state.save(&state.snapshot()).is_ok());
        let _ = std::fs::remove_dir_all(&dir);
    }

    // 首次启动（文件不存在）同样立即创建默认文件
    #[test]
    fn missing_file_creates_default_file() {
        let dir = temp_config("create");
        let state = SettingsState::load(&dir);
        assert!(state.snapshot().plugin_qualities.is_empty());
        let raw = std::fs::read_to_string(dir.join("settings.json")).unwrap();
        assert!(serde_json::from_str::<AppSettings>(&raw).is_ok());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn save_then_reload_roundtrip() {
        let dir = temp_config("roundtrip");
        let state = SettingsState::load(&dir);
        let mut s = state.snapshot();
        s.minimize_to_tray = true;
        s.automatic_updates_enabled = false;
        s.cover_blur = true;
        s.lyric_blur = true;
        s.player_always_on_top = true;
        s.scan_folders = vec!["C:\\Music".to_string()];
        s.plugin_qualities.insert("demo".to_string(), "hq".to_string());
        state.save(&s).unwrap();
        // 重新加载还原一致
        let reloaded = SettingsState::load(&dir).snapshot();
        assert!(reloaded.minimize_to_tray);
        assert!(!reloaded.automatic_updates_enabled);
        assert!(reloaded.cover_blur);
        assert!(reloaded.lyric_blur);
        assert!(reloaded.player_always_on_top);
        assert_eq!(reloaded.scan_folders, vec!["C:\\Music".to_string()]);
        assert_eq!(reloaded.plugin_qualities.get("demo").map(String::as_str), Some("hq"));
        // 原子写不残留临时文件
        assert!(!dir.join("settings.json.tmp").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
