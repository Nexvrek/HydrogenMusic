// WebView2 环境与主窗口扩展样式：两处都是 Windows 专属的渲染调优，与业务无关，宿主只在启动时序的固定锚点各调一次
use tauri::WebviewWindow;

/// WebView2 Chromium flags：强制 GPU 加速 + 禁用拖拽时渲染节流 + 不接系统媒体键。环境变量在 WebView2 环境创建时被读取，所以必须早于 tauri::Builder 建主窗口
///
/// 歌曲由原生引擎播放，系统媒体控件与媒体键只归歌曲；WebView 里还会出声的只有在线 MV，关掉 HardwareMediaKeyHandling 它就不再建系统媒体会话、不抢媒体键。这个环境变量的值会接在 wry 自己传的参数后面，wry 默认带 `--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection`，而同名开关出现两次时 Chromium 只认后一个，所以这里的列表必须把 wry 那三项一起带上，不然它们会被这一份顶掉
pub fn configure_webview_env() {
    std::env::set_var(
        "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
        "--enable-gpu-rasterization --enable-zero-copy --force-high-performance-gpu --disable-renderer-backgrounding --disable-backgrounding-occluded-windows --disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,HardwareMediaKeyHandling",
    );
}

/// WS_EX_NOREDIRECTIONBITMAP：跳过 DWM 重定向表面，减少窗口拖拽时的一次内存拷贝。宿主在拿到主窗口之后、调尺寸与 show 之前调
pub fn prepare_main_window(window: &WebviewWindow) {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::*;
    let raw_hwnd = window.hwnd().expect("failed to get hwnd");
    let hwnd = HWND(raw_hwnd.0);
    // 任务栏缩略图按钮的窗口过程要在 show 之前装上，才能接住最早那条 TaskbarButtonCreated
    super::thumbbar::prepare_window(raw_hwnd.0 as isize);
    unsafe {
        let ex_style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        SetWindowLongPtrW(
            hwnd,
            GWL_EXSTYLE,
            ex_style | WS_EX_NOREDIRECTIONBITMAP.0 as isize,
        );
    }
}
