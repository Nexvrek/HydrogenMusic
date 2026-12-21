// Windows 兼容层：platform/mod.rs 契约的 Windows 实现。这个文件只做胶水，具体逻辑各在子模块。新增 Windows 专属逻辑放这个目录，别写回 lib.rs
use tauri::{AppHandle, WebviewWindow};

mod audio_session;
mod media_identity;
mod process_tree;
mod resource_sniffer;
mod single_instance;
mod smtc;
mod thumbbar;
mod webview;

pub use resource_sniffer::{attach as attach_resource_sniffer, CookieInjection, SniffSink};
pub use single_instance::claim_single_instance;
pub use thumbbar::on_event_loop_ready;
pub use smtc::update as update_media_controls;
/// 现有函数名沿用，契约名在这里对上
pub use thumbbar::update_play_state as update_thumbbar_play_state;
pub use webview::{configure_webview_env, prepare_main_window};

/// Windows 上 WebView 的渲染进程没有自己的窗口，对系统永远算"不可见"，Windows 11 起拿不到高精度定时器保证，主线程动画会掉帧；前端要常驻帧泵补上（platform/mod.rs 的 command doc）
pub const NEEDS_FRAME_PUMP: bool = true;

/// 主窗口已 show、托盘与悬浮窗已就绪之后：任务栏缩略图按钮 + 系统媒体控件 + 音量合成器会话标签 + 媒体浮层身份
pub fn attach_main_window(window: &WebviewWindow, app: &AppHandle) {
    let hwnd = window.hwnd().map(|h| h.0 as isize).unwrap_or(0);
    if hwnd != 0 {
        // 窗口过程在 prepare_main_window 里已提前装好，这里只起缩略图按钮的 COM 线程
        thumbbar::setup_thumbbar(hwnd, app.clone());
        // 只起线程；SMTC 等前端第一次推状态时才建，建之前不在系统里出现
        smtc::setup(hwnd, app.clone(), app.config().identifier.clone());
    }
    // 音量合成器里的会话标签：WebView2 子进程出的声要挂本应用的名字与图标。不依赖 hwnd
    audio_session::setup();
    // 媒体浮层里的应用名与图标：把 bundle identifier 打到 WebView2 浏览器进程的窗口上，与安装器写在开始菜单快捷方式上的是同一个值。必须早于第一次播放
    media_identity::claim(app.config().identifier.clone());
}

/// 退出时让各 COM owner 线程正规释放 COM 对象，顺序与装载相同：先 thumbbar
pub fn shutdown() {
    thumbbar::shutdown();
    smtc::shutdown();
    audio_session::shutdown();
}

#[cfg(test)]
pub(crate) mod test_support {
    use std::fs::{File, OpenOptions};
    use std::os::windows::fs::OpenOptionsExt;
    use std::path::Path;

    /// 让文件在本平台上"被别人独占"：之后任何句柄打开它都得到共享冲突的 IO 错误，测试用它造"暂时打不开"的场景。返回 `None` 只表示这个平台没有等价的故障注入能力（Unix 没有强制共享锁），有等价能力的平台必须返回 `Some`；打开失败不是 `None`，直接 panic，不许让测试静默早退
    pub(crate) fn hold_exclusive(path: &Path) -> Option<File> {
        Some(
            OpenOptions::new()
                .read(true)
                .share_mode(0)
                .open(path)
                .expect("hold_exclusive: open failed"),
        )
    }
}
