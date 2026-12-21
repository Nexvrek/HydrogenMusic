//! 平台兼容层。宿主（lib.rs）只调这里列出的函数，业务代码不认识任何具体平台。
//!
//! 任何 cfg(windows) / target_os / windows:: / std::os::windows / hwnd 都不得出现在本目录之外，文件末尾的 #[test] 扫源码树机械验收。唯一例外是 main.rs 的 windows_subsystem 构建属性，那是 crate 级 attribute，进不了模块。
//!
//! 接新平台：新建 platform/<os>/ 提供下面 `pub use` 的这组函数与常量，在 cfg 选择处接上；缺哪个，编译器在 `pub use` 行报错，那就是待实现清单。没有兼容层的平台直接 compile_error，不给空实现：空实现会让"单实例保护没了"这类静默降级混进构建。
#[cfg(windows)]
mod windows;
#[cfg(windows)]
use self::windows as sys;
#[cfg(not(windows))]
compile_error!(
    "HydrogenMusic 还没有这个平台的兼容层：在 src-tauri/src/platform/ 下新建平台模块，提供 mod.rs 列出的函数"
);

pub use sys::{
    attach_main_window, attach_resource_sniffer, claim_single_instance, configure_webview_env,
    on_event_loop_ready, prepare_main_window, shutdown, CookieInjection, SniffSink,
};
use sys::update_media_controls as sys_update_media_controls;
#[cfg(test)]
pub(crate) use sys::test_support;

/// 这个平台要不要前端常驻一个空的帧回调循环。
///
/// Windows 上 WebView 的渲染进程没有自己的窗口，对系统来说永远算不可见，Windows 11 起这类进程拿不到高精度定时器保证，主线程醒不准，非合成属性的动画就掉帧。挂个 rAF 循环把唤醒改成帧驱动即可绕开，前端侧见 src/platform/useFramePump.ts。判据写成"需不需要"而不是"是不是 Windows"，平台差异收口在这里，前端不认识平台。
#[tauri::command]
pub(crate) fn needs_frame_pump() -> bool {
    sys::NEEDS_FRAME_PUMP
}

/// 任务栏缩略图按钮的播放状态与可用性，前端在播放意图或当前曲目变化时调
#[tauri::command]
pub(crate) fn update_thumbbar_playing(playing: bool, can_play: bool) {
    sys::update_thumbbar_play_state(playing, can_play)
}

/// 系统媒体控件（媒体浮层、键盘媒体键、锁屏）上要显示的状态。前端在当前曲、播放意图、进度变化时推过来，平台层自己决定多久真正刷一次系统那边（进度不必每次都刷）
#[derive(serde::Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MediaControlsState {
    pub status: MediaStatus,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub cover: Option<MediaCover>,
    /// 秒，不知道就不给
    pub duration: Option<f64>,
    pub position: Option<f64>,
}

/// 显示面跟播放意图走：没有当前曲是 none（系统控件里不出现）
#[derive(serde::Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum MediaStatus {
    None,
    Playing,
    Paused,
}

/// 封面的来处：网络地址交给系统自己去取；内嵌封面是 data URL；用户自定义曲绘是本地文件路径
#[derive(serde::Deserialize, Clone, Debug, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub(crate) enum MediaCover {
    Url { url: String },
    DataUrl { data_url: String },
    File { path: String },
}

/// 系统媒体控件上的按钮与拖进度，平台层经这个事件发给主窗口，前端走 playerStore 的统一入口
pub(crate) const MEDIA_CONTROLS_EVENT: &str = "media-controls";

#[derive(serde::Serialize, Clone, Debug, PartialEq)]
#[serde(tag = "action", rename_all = "camelCase")]
pub(crate) enum MediaControlsAction {
    Play,
    Pause,
    Next,
    Previous,
    Seek { position: f64 },
}

#[tauri::command]
pub(crate) fn update_media_controls(state: MediaControlsState) {
    sys_update_media_controls(state)
}

/// 层间禁令的机械验收：platform/ 之外的源码不得出现平台代码，windows crate 不得漂回普通依赖。只查"当前形态"，等价改写（拼接字符串、宏生成）不在覆盖内，这是 grep 级验收的已知边界
#[cfg(test)]
mod boundary {
    use regex::Regex;
    use std::path::{Path, PathBuf};

    const RULES: &[(&str, &str)] = &[
        ("target_os", r#"target_os\s*=\s*""#),
        ("cfg(windows)", r"cfg\(\s*(not\(\s*)?windows\s*\)"),
        ("windows:: 路径", r"\bwindows(_core)?\s*::"),
        ("use windows", r"use\s+(::)?windows(_core)?\b"),
        ("std::os::windows", r"std::os::windows"),
        ("#[implement]", r"#\[\s*implement"),
        (".hwnd()", r"\.hwnd\(\)"),
        ("HWND", r"\bHWND\b"),
    ];

    fn compile_rules() -> Vec<(&'static str, Regex)> {
        RULES
            .iter()
            .map(|(name, re)| (*name, Regex::new(re).expect("boundary rule regex")))
            .collect()
    }

    /// 返回 (1-based 行号, 规则名)
    fn find_violations(text: &str, rules: &[(&'static str, Regex)]) -> Vec<(usize, &'static str)> {
        let mut hits = Vec::new();
        for (idx, line) in text.lines().enumerate() {
            for (name, re) in rules {
                if re.is_match(line) {
                    hits.push((idx + 1, *name));
                }
            }
        }
        hits
    }

    fn manifest_dir() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
    }

    // 规则本身要有检出能力，且兄弟模块名里带 windows 不能误报（\b 卡在下划线前）
    #[test]
    fn rules_detect_fixtures() {
        let rules = compile_rules();
        assert!(!find_violations("#[cfg(windows)]\nfn x() {}", &rules).is_empty());
        assert!(!find_violations(
            r#"#[cfg(any(target_os = "windows", target_os = "linux"))]"#,
            &rules
        )
        .is_empty());
        assert!(!find_violations("use std::os::windows::fs::OpenOptionsExt;", &rules).is_empty());
        assert!(find_violations(
            "crate::overlay_windows::restore_main_player_window(app);",
            &rules
        )
        .is_empty());
    }

    #[test]
    fn no_platform_code_outside_platform_dir() {
        let rules = compile_rules();
        let src = manifest_dir().join("src");
        let mut report = Vec::new();
        for entry in walkdir::WalkDir::new(&src).into_iter().filter_map(Result::ok) {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("rs") {
                continue;
            }
            let rel = path.strip_prefix(&src).expect("under src");
            if rel.starts_with("platform") || rel == Path::new("main.rs") {
                continue;
            }
            let text = std::fs::read_to_string(path).expect("read source");
            for (line, rule) in find_violations(&text, &rules) {
                report.push(format!("{}:{} {}", rel.display(), line, rule));
            }
        }
        assert!(
            report.is_empty(),
            "平台代码出现在 platform/ 之外：\n{}",
            report.join("\n")
        );
    }

    #[test]
    fn windows_crates_are_target_gated() {
        let manifest =
            std::fs::read_to_string(manifest_dir().join("Cargo.toml")).expect("read Cargo.toml");
        let mut in_plain_deps = false;
        let mut offenders = Vec::new();
        for (idx, line) in manifest.lines().enumerate() {
            let trimmed = line.trim();
            if trimmed.starts_with('[') {
                in_plain_deps = trimmed == "[dependencies]";
                continue;
            }
            if in_plain_deps && trimmed.starts_with("windows") {
                offenders.push(format!("{}: {}", idx + 1, trimmed));
            }
        }
        assert!(
            offenders.is_empty(),
            "windows crate 必须在 [target.'cfg(windows)'.dependencies] 下：\n{}",
            offenders.join("\n")
        );
    }
}
