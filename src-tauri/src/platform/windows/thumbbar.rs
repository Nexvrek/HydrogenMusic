// Windows 任务栏缩略图工具栏按钮（上一首/播放暂停/下一首）
//
// 别在这里加"缩略图显示曲绘"：两版方案都实测被否。DWM iconic（FORCE_ICONIC）会把 Aero Peek 的实时内容一并杀掉；ITaskbarList3::SetThumbnailClip 被 Win11 重写版任务栏静默无视（S_OK 但无效果）。
//
// 线程模型（三个角色，职责互不越界）：
// COM owner 线程：唯一持有 ITaskbarList3 的线程。CoInitializeEx(STA) 后创建 COM 对象，所有 ThumbBar 调用、image list、shutdown/CoUninitialize 都只发生在这条线程上，COM Apartment 对象跨线程调用是未定义行为，禁止用 unsafe impl Send/Sync 绕过检查。其他线程只能通过 channel 给它发 ComMsg。
// 事件转发线程：持有 AppHandle，从 channel 收按钮动作后执行 app.emit。WndProc：只做常数时间、不可阻塞的事，解码 wParam + try_send + 立即返回。
//    禁止在 WndProc 里做 I/O/锁/emit，会引发消息泵风暴。
//
// 初始化时序：任务栏按钮还没建出来时调 AddButtons 可能返回成功却被丢掉，之后按钮一直不出现；可靠的创建时机是 explorer 发来的 TaskbarButtonCreated，消息到了说明按钮已经存在。为了接住它，窗口 show 之前（prepare_main_window）就装上 WndProc，事件循环就绪（RunEvent::Ready）再装一次防 tao 覆盖；setup 阶段若消息先于 COM 线程就绪，先记 pending，线程起来后补发。3s 后再装一次窗口过程兜底，若那之前没收到过 TaskbarButtonCreated 就主动 Create 一次。explorer 重启后的重建也走同一条消息。
use windows::Win32::Foundation::*;
use windows::Win32::UI::Shell::*;
use windows::Win32::UI::WindowsAndMessaging::*;
use windows::Win32::UI::Controls::*;
use windows::Win32::Graphics::Gdi::*;
use windows::Win32::System::Com::*;
use windows::Win32::System::Registry::*;
use std::sync::atomic::{AtomicBool, AtomicIsize, AtomicU32, Ordering};
use std::sync::mpsc::{sync_channel, Receiver, SyncSender, TrySendError};
use std::sync::OnceLock;

use crate::{dbg_log, err_log};

static ORIGINAL_WNDPROC: AtomicIsize = AtomicIsize::new(0);
// 主窗口句柄：install_wndproc 时记下，事件循环就绪后按它装 WndProc
static MAIN_HWND: AtomicIsize = AtomicIsize::new(0);
// 是否收到过 TaskbarButtonCreated：收到说明按钮已经建好，3s 兜底那趟不必再主动 Create
static SEEN_TASKBAR_CREATED: AtomicBool = AtomicBool::new(false);
// 窗口 show 到 COM 线程 ready 之间收到的 TaskbarButtonCreated 先记这里，线程起来后补发 Create
static PENDING_CREATE: AtomicBool = AtomicBool::new(false);
// RegisterWindowMessage("TaskbarButtonCreated") 的消息值，WndProc 里比对用
static TASKBAR_CREATED_MSG: AtomicU32 = AtomicU32::new(0);
// 发往 COM owner 线程 / 事件转发线程的通道（WndProc 只允许 try_send）
static COM_TX: OnceLock<SyncSender<ComMsg>> = OnceLock::new();
static EVENT_TX: OnceLock<SyncSender<ThumbbarAction>> = OnceLock::new();

pub const IDPREV: u32 = 0;
pub const IDPLAYPAUSE: u32 = 1;
pub const IDNEXT: u32 = 2;

/// THBN_CLICKED 通知码（WM_COMMAND 的 HIWORD）
const THBN_CLICKED_CODE: u32 = 0x1800;

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum ThumbbarAction {
    Prev,
    PlayPause,
    Next,
}

enum ComMsg {
    /// （重新）创建缩略图按钮：初始 setup 与 explorer 重启后都走这条，from 只用于日志定位触发来源
    Create { from: &'static str },
    UpdatePlayState { playing: bool, can_play: bool },
    /// 携带 ack 发送端：owner 线程完成 COM 释放后回执，shutdown() 以此确认清理真正做完
    Shutdown(SyncSender<()>),
}

/// 解码 WM_COMMAND 的 wParam：HIWORD=通知码，LOWORD=按钮 id。纯函数，供 WndProc 调用与单元测试
pub fn decode_thumbbar_command(wparam: usize) -> Option<ThumbbarAction> {
    let id = (wparam & 0xFFFF) as u32;
    let code = ((wparam >> 16) & 0xFFFF) as u32;
    if code != THBN_CLICKED_CODE {
        return None;
    }
    match id {
        IDPREV => Some(ThumbbarAction::Prev),
        IDPLAYPAUSE => Some(ThumbbarAction::PlayPause),
        IDNEXT => Some(ThumbbarAction::Next),
        _ => None,
    }
}

fn make_tooltip(s: &str) -> [u16; 260] {
    let mut buf = [0u16; 260];
    for (i, c) in s.encode_utf16().enumerate() {
        if i >= 259 { break; }
        buf[i] = c;
    }
    buf
}

fn is_dark_taskbar() -> bool {
    unsafe {
        let key_path = windows::core::w!("SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize");
        let mut hkey = HKEY::default();
        if RegOpenKeyExW(HKEY_CURRENT_USER, key_path, 0, KEY_READ, &mut hkey).is_err() { return true; }
        let value_name = windows::core::w!("SystemUsesLightTheme");
        let mut data: u32 = 0;
        let mut data_size = 4u32;
        let r = RegQueryValueExW(hkey, value_name, None, None, Some(&mut data as *mut u32 as *mut u8), Some(&mut data_size));
        let _ = RegCloseKey(hkey);
        if r.is_err() { return true; }
        data == 0
    }
}

fn icon_color() -> u32 {
    if is_dark_taskbar() { 0xFFFFFFFF } else { 0xFF000000 }
}

// SDF 绘制：每像素算到形状边界的有向距离，1px 过渡带转成 alpha。抗锯齿、圆头线帽、圆角一次拿到。硬像素填充（alpha 只有 0/255 两档）的话，斜边全是锯齿、角是纯尖角。Windows 32bpp 图标按直 alpha 混合，中间 alpha 直接可用

fn dist_to_segment(px: f32, py: f32, ax: f32, ay: f32, bx: f32, by: f32) -> f32 {
    let (abx, aby) = (bx - ax, by - ay);
    let (apx, apy) = (px - ax, py - ay);
    let t = ((apx * abx + apy * aby) / (abx * abx + aby * aby)).clamp(0.0, 1.0);
    let (dx, dy) = (apx - abx * t, apy - aby * t);
    (dx * dx + dy * dy).sqrt()
}

/// 凸三角形有向距离：内负外正，边界为 0。到三边线段的最小距离配合内外测试
fn triangle_sdf(px: f32, py: f32, v: [(f32, f32); 3]) -> f32 {
    let d = dist_to_segment(px, py, v[0].0, v[0].1, v[1].0, v[1].1)
        .min(dist_to_segment(px, py, v[1].0, v[1].1, v[2].0, v[2].1))
        .min(dist_to_segment(px, py, v[2].0, v[2].1, v[0].0, v[0].1));
    let cross = |a: (f32, f32), b: (f32, f32)| (px - a.0) * (b.1 - a.1) - (b.0 - a.0) * (py - a.1);
    let (c0, c1, c2) = (cross(v[0], v[1]), cross(v[1], v[2]), cross(v[2], v[0]));
    let inside = (c0 <= 0.0 && c1 <= 0.0 && c2 <= 0.0) || (c0 >= 0.0 && c1 >= 0.0 && c2 >= 0.0);
    if inside { -d } else { d }
}

/// 圆角矩形有向距离，r 等于半宽时是两端全圆的胶囊
fn round_rect_sdf(px: f32, py: f32, cx: f32, cy: f32, hw: f32, hh: f32, r: f32) -> f32 {
    let dx = (px - cx).abs() - (hw - r);
    let dy = (py - cy).abs() - (hh - r);
    let (ox, oy) = (dx.max(0.0), dy.max(0.0));
    (ox * ox + oy * oy).sqrt() + dx.max(dy).min(0.0) - r
}

/// 按 SDF 逐像素采样填充：像素中心采样，过渡带 1px（中心压在边界上）。多次调用同一缓冲取覆盖率较大者，形状叠加处不会互相削边
fn paint(buf: &mut [u32], color: u32, sdf: impl Fn(f32, f32) -> f32) {
    let rgb = color & 0x00FF_FFFF;
    let base_a = (color >> 24) as f32;
    for y in 0..SIZE {
        for x in 0..SIZE {
            let a = (0.5 - sdf(x as f32 + 0.5, y as f32 + 0.5)).clamp(0.0, 1.0);
            if a <= 0.0 { continue; }
            let alpha = (base_a * a).round() as u32;
            if alpha > (buf[y * SIZE + x] >> 24) {
                buf[y * SIZE + x] = (alpha << 24) | rgb;
            }
        }
    }
}

unsafe fn create_icon_from_pixels(pixels: &[u32], size: i32) -> Option<HICON> {
    let hdc_screen = GetDC(HWND::default());
    if hdc_screen.is_invalid() {
        dbg_log!("[thumbbar] create icon failed: GetDC returned invalid HDC");
        return None;
    }
    let bmi = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: size, biHeight: -size, biPlanes: 1, biBitCount: 32,
            ..Default::default()
        },
        ..Default::default()
    };
    let mut bits: *mut std::ffi::c_void = std::ptr::null_mut();
    let hbm_color = match CreateDIBSection(hdc_screen, &bmi, DIB_RGB_COLORS, &mut bits, None, 0) {
        Ok(bitmap) => {
            if bits.is_null() {
                let _ = DeleteObject(bitmap);
                dbg_log!("[thumbbar] create icon failed: DIB bits is null");
                ReleaseDC(HWND::default(), hdc_screen);
                return None;
            }
            bitmap
        }
        Err(e) => {
            dbg_log!("[thumbbar] create icon failed: CreateDIBSection error: {}", e);
            ReleaseDC(HWND::default(), hdc_screen);
            return None;
        }
    };
    std::ptr::copy_nonoverlapping(pixels.as_ptr() as *const u8, bits as *mut u8, (size * size * 4) as usize);
    let hbm_mask = CreateBitmap(size, size, 1, 1, None);
    if hbm_mask.is_invalid() {
        dbg_log!("[thumbbar] create icon failed: CreateBitmap returned invalid bitmap");
        let _ = DeleteObject(hbm_color);
        ReleaseDC(HWND::default(), hdc_screen);
        return None;
    }
    let ii = ICONINFO { fIcon: TRUE, hbmMask: hbm_mask, hbmColor: hbm_color, ..Default::default() };
    let icon = match CreateIconIndirect(&ii) {
        Ok(icon) => icon,
        Err(e) => {
            dbg_log!("[thumbbar] create icon failed: CreateIconIndirect error: {}", e);
            let _ = DeleteObject(hbm_color);
            let _ = DeleteObject(hbm_mask);
            ReleaseDC(HWND::default(), hdc_screen);
            return None;
        }
    };
    let _ = DeleteObject(hbm_color);
    let _ = DeleteObject(hbm_mask);
    ReleaseDC(HWND::default(), hdc_screen);
    Some(icon)
}

const SIZE: usize = 16;

// chevron <：两段折线笔画，SDF 到线段的距离减半宽，端点与拐角自动圆头
fn make_prev_icon(c: u32) -> Vec<u32> {
    let mut b = vec![0u32; SIZE * SIZE];
    let half = 1.3;
    paint(&mut b, c, |x, y| dist_to_segment(x, y, 10.5, 3.0, 5.5, 8.0) - half);
    paint(&mut b, c, |x, y| dist_to_segment(x, y, 5.5, 8.0, 10.5, 13.0) - half);
    b
}

// 实心三角：顶点内缩后的三角 SDF 外扩 r，得到圆角
fn make_play_icon(c: u32) -> Vec<u32> {
    let mut b = vec![0u32; SIZE * SIZE];
    let r = 1.6;
    paint(&mut b, c, |x, y| triangle_sdf(x, y, [(5.3, 5.0), (11.4, 8.0), (5.3, 11.0)]) - r);
    b
}

// 两根胶囊竖条（r=半宽，两端全圆）
fn make_pause_icon(c: u32) -> Vec<u32> {
    let mut b = vec![0u32; SIZE * SIZE];
    paint(&mut b, c, |x, y| round_rect_sdf(x, y, 5.4, 8.0, 1.2, 5.0, 1.2));
    paint(&mut b, c, |x, y| round_rect_sdf(x, y, 10.6, 8.0, 1.2, 5.0, 1.2));
    b
}

// chevron >：prev 的镜像
fn make_next_icon(c: u32) -> Vec<u32> {
    let mut b = vec![0u32; SIZE * SIZE];
    let half = 1.3;
    paint(&mut b, c, |x, y| dist_to_segment(x, y, 5.5, 3.0, 10.5, 8.0) - half);
    paint(&mut b, c, |x, y| dist_to_segment(x, y, 10.5, 8.0, 5.5, 13.0) - half);
    b
}

// 替换的 WndProc：只解码 + try_send + 返回，任何阻塞操作都禁止
unsafe extern "system" fn custom_wndproc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if msg == WM_COMMAND {
        if let Some(action) = decode_thumbbar_command(wparam.0) {
            // try_send：队列满则丢弃（连点丢一两次事件无感知，绝不阻塞消息泵）
            if let Some(tx) = EVENT_TX.get() {
                let _ = tx.try_send(action);
            }
            return LRESULT(0);
        }
    }

    // explorer 重启后任务栏按钮重建，需要重新挂缩略图按钮；首次创建也等这条消息，按钮存在时 AddButtons 才作数
    let taskbar_created = TASKBAR_CREATED_MSG.load(Ordering::Relaxed);
    if taskbar_created != 0 && msg == taskbar_created {
        SEEN_TASKBAR_CREATED.store(true, Ordering::Release);
        match COM_TX.get() {
            Some(tx) => {
                let _ = tx.try_send(ComMsg::Create { from: "taskbar-created" });
            }
            // 消息比 setup_thumbbar 还早到（show 到事件循环启动之间）：先记下，COM 线程起来后补发
            None => PENDING_CREATE.store(true, Ordering::Release),
        }
        // 不吃掉消息，继续交给原 WndProc
    }

    let original = ORIGINAL_WNDPROC.load(Ordering::Relaxed);
    if original != 0 {
        CallWindowProcW(std::mem::transmute::<isize, WNDPROC>(original), hwnd, msg, wparam, lparam)
    } else {
        DefWindowProcW(hwnd, msg, wparam, lparam)
    }
}

// show 之前调用（prepare_main_window）：解除 UIPI 过滤、登记 TaskbarButtonCreated 消息值并立即装上 WndProc，把 show 到事件循环就绪之间被泵出去的 TaskbarButtonCreated 也接住。3s 线程兜底重装（tao 事件循环启动时会覆盖 setup 阶段装的窗口过程）
pub fn prepare_window(hwnd: isize) {
    MAIN_HWND.store(hwnd, Ordering::Relaxed);
    unsafe {
        let hwnd_w: HWND = std::mem::transmute(hwnd);

        // 解除 UIPI 对 WM_COMMAND 和 TaskbarButtonCreated 的过滤
        let _ = ChangeWindowMessageFilterEx(hwnd_w, WM_COMMAND, MSGFLT_ALLOW, None);
        let taskbar_created = RegisterWindowMessageW(windows::core::w!("TaskbarButtonCreated"));
        if taskbar_created != 0 {
            TASKBAR_CREATED_MSG.store(taskbar_created, Ordering::Relaxed);
            let _ = ChangeWindowMessageFilterEx(hwnd_w, taskbar_created, MSGFLT_ALLOW, None);
        }
    }
    let hwnd_w: HWND = unsafe { std::mem::transmute(hwnd) };
    replace_wndproc(hwnd_w);

    std::thread::spawn(move || {
        // tao 事件循环启动后若又把 WndProc 覆盖回去，这里补装；那之前没收到 TaskbarButtonCreated 就主动建一次按钮
        std::thread::sleep(std::time::Duration::from_millis(3000));
        let hwnd_w: HWND = unsafe { std::mem::transmute(hwnd) };
        replace_wndproc(hwnd_w);
        if !SEEN_TASKBAR_CREATED.load(Ordering::Acquire) {
            if let Some(tx) = COM_TX.get() {
                let _ = tx.try_send(ComMsg::Create { from: "3s-fallback" });
            }
        }
    });
}

/// 事件循环就绪（RunEvent::Ready）：此时 tao 已经初始化完窗口过程，且还没开始派发消息。赶在第一条 TaskbarButtonCreated 之前装上 WndProc，按钮创建就不再依赖 explorer 谁快谁慢
pub fn on_event_loop_ready() {
    let raw = MAIN_HWND.load(Ordering::Relaxed);
    if raw != 0 {
        let hwnd: HWND = unsafe { std::mem::transmute(raw) };
        replace_wndproc(hwnd);
    }
}

// 换成 custom_wndproc 并记录真正的原窗口过程。重复调用安全：已经是我们自己时直接返回，免得把 ORIGINAL_WNDPROC 记成 custom_wndproc 自己，旧窗过程里再回调就无限递归
fn replace_wndproc(hwnd: HWND) {
    unsafe {
        let current = GetWindowLongPtrW(hwnd, GWLP_WNDPROC);
        if current == custom_wndproc as *const () as isize {
            return;
        }
        let original = SetWindowLongPtrW(hwnd, GWLP_WNDPROC, custom_wndproc as *const () as isize);
        if original != 0 && original != custom_wndproc as *const () as isize {
            ORIGINAL_WNDPROC.store(original, Ordering::Relaxed);
        }
    }
}

/// 启动 COM owner 线程与事件转发线程。按钮创建不在这里发起：等 explorer 的 TaskbarButtonCreated 消息到了再建
pub fn setup_thumbbar(hwnd: isize, app_handle: tauri::AppHandle) {
    // 事件转发线程：唯一持有 AppHandle 的地方，收动作发前端事件
    let (event_tx, event_rx) = sync_channel::<ThumbbarAction>(16);
    if EVENT_TX.set(event_tx).is_err() {
        return; // 已初始化过（防御，正常只会调一次）
    }
    std::thread::spawn(move || {
        use tauri::Emitter;
        while let Ok(action) = event_rx.recv() {
            dbg_log!("[thumbbar] action: {:?}", action);
            let event = match action {
                ThumbbarAction::Prev => "thumbbar-prev",
                ThumbbarAction::PlayPause => "thumbbar-playpause",
                ThumbbarAction::Next => "thumbbar-next",
            };
            let _ = app_handle.emit(event, ());
        }
    });

    // COM owner 线程
    let (com_tx, com_rx) = sync_channel::<ComMsg>(16);
    if COM_TX.set(com_tx.clone()).is_err() {
        return;
    }
    // show 之后、线程起来之前如果已经收到过 TaskbarButtonCreated，这里补发创建
    if PENDING_CREATE.swap(false, Ordering::AcqRel) {
        let _ = com_tx.try_send(ComMsg::Create { from: "taskbar-created-pending" });
    }
    std::thread::spawn(move || com_thread_main(hwnd, com_rx));
}

/// 根据播放状态切换播放/暂停图标（任意线程可调，实际操作转发给 COM owner 线程）
pub fn update_play_state(playing: bool, can_play: bool) {
    if let Some(tx) = COM_TX.get() {
        let _ = tx.try_send(ComMsg::UpdatePlayState { playing, can_play });
    }
}

/// 应用退出时调用：让 COM owner 线程释放 COM 对象并 CoUninitialize。等待完成回执（1s 超时兜底），否则进程可能在 CoUninitialize 之前终止，"正规释放"就成了空话。只允许在退出路径（RunEvent::Exit）调用，绝不进 WndProc
pub fn shutdown() {
    if let Some(tx) = COM_TX.get() {
        let (ack_tx, ack_rx) = sync_channel::<()>(1);
        // COM 线程卡死时不无限阻塞退出。发也不能用会阻塞的 send：卡死时队列会被播放状态更新塞满，send 会在开始等回执之前就卡住
        match tx.try_send(ComMsg::Shutdown(ack_tx)) {
            Ok(()) => {
                let _ = ack_rx.recv_timeout(std::time::Duration::from_secs(1));
            }
            Err(TrySendError::Full(_)) => err_log!("[thumbbar] COM 线程卡住了，关停消息发不进去，不等它"),
            Err(TrySendError::Disconnected(_)) => {}
        }
    }
}

/// COM owner 线程主体：STA 初始化 → 消息循环 → 退出清理。ITaskbarList3 与 image list 是线程局部变量，生命周期不出此函数
fn com_thread_main(hwnd_raw: isize, rx: Receiver<ComMsg>) {
    unsafe {
        let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
    }
    let hwnd: HWND = unsafe { std::mem::transmute(hwnd_raw) };
    let mut taskbar: Option<ITaskbarList3> = None;
    let mut himl = HIMAGELIST::default();
    // 记住最近一次播放状态，explorer 重启重建后恢复正确图标
    let mut last_playing = false;
    let mut last_can_play = false;
    // Shutdown 消息携带的回执发送端，清理完成后使用
    let mut shutdown_ack: Option<SyncSender<()>> = None;

    while let Ok(msg) = rx.recv() {
        match msg {
            ComMsg::Create { from } => {
                // 任务栏按钮可能尚未就绪（启动极早期），短间隔重试，不靠 1.5s 固定延时赌时机
                let mut created = false;
                for attempt in 0..20 {
                    if try_create_buttons(hwnd, &mut taskbar, &mut himl) {
                        created = true;
                        dbg_log!("[thumbbar] buttons created (attempt {}, from {})", attempt + 1, from);
                        break;
                    }
                    std::thread::sleep(std::time::Duration::from_millis(250));
                }
                if created {
                    apply_play_state(&taskbar, hwnd, last_playing, last_can_play);
                } else {
                    err_log!("[thumbbar] create failed after retries");
                }
            }
            ComMsg::UpdatePlayState { playing, can_play } => {
                last_playing = playing;
                last_can_play = can_play;
                apply_play_state(&taskbar, hwnd, playing, can_play);
            }
            ComMsg::Shutdown(ack) => {
                shutdown_ack = Some(ack);
                break;
            }
        }
    }

    // 清理必须发生在 CoUninitialize 之前
    drop(taskbar);
    unsafe {
        if himl != HIMAGELIST::default() {
            let _ = ImageList_Destroy(himl);
        }
        CoUninitialize();
    }
    // 全部释放完成后才回执（接收端可能已超时离开，send 失败无妨）
    if let Some(ack) = shutdown_ack {
        let _ = ack.send(());
    }
}

/// （重新）创建 ITaskbarList3 + image list + 三个按钮。成功返回 true。explorer 重启后旧 COM 实例可能失效，每次都重建实例保证鲁棒
fn try_create_buttons(hwnd: HWND, taskbar: &mut Option<ITaskbarList3>, himl: &mut HIMAGELIST) -> bool {
    unsafe {
        let tb: ITaskbarList3 = match CoCreateInstance(&TaskbarList, None, CLSCTX_ALL) {
            Ok(t) => t,
            Err(_) => return false,
        };
        if tb.HrInit().is_err() {
            return false;
        }

        // image list 重建（主题深浅色可能在 explorer 重启前后变化，颜色一并刷新）
        if *himl != HIMAGELIST::default() {
            let _ = ImageList_Destroy(*himl);
            *himl = HIMAGELIST::default();
        }
        let color = icon_color();
        let new_himl = ImageList_Create(SIZE as i32, SIZE as i32, ILC_COLOR32, 4, 0);
        if new_himl == HIMAGELIST::default() {
            return false;
        }
        let mut icons: Vec<HICON> = Vec::with_capacity(4);
        for pixels in [
            make_prev_icon(color),
            make_play_icon(color),
            make_pause_icon(color),
            make_next_icon(color),
        ] {
            let Some(icon) = create_icon_from_pixels(&pixels, SIZE as i32) else {
                for icon in &icons { let _ = DestroyIcon(*icon); }
                let _ = ImageList_Destroy(new_himl);
                return false;
            };
            icons.push(icon);
        }
        for icon in &icons { ImageList_ReplaceIcon(new_himl, -1, *icon); }
        for icon in &icons { let _ = DestroyIcon(*icon); }
        if tb.ThumbBarSetImageList(hwnd, new_himl).is_err() {
            let _ = ImageList_Destroy(new_himl);
            return false;
        }

        let buttons = [
            THUMBBUTTON {
                dwMask: THB_BITMAP | THB_TOOLTIP | THB_FLAGS,
                iId: IDPREV, iBitmap: 0,
                dwFlags: THUMBBUTTONFLAGS(0),
                szTip: make_tooltip("上一首"),
                ..Default::default()
            },
            THUMBBUTTON {
                dwMask: THB_BITMAP | THB_TOOLTIP | THB_FLAGS,
                iId: IDPLAYPAUSE, iBitmap: 1,
                dwFlags: THUMBBUTTONFLAGS(0),
                szTip: make_tooltip("播放"),
                ..Default::default()
            },
            THUMBBUTTON {
                dwMask: THB_BITMAP | THB_TOOLTIP | THB_FLAGS,
                iId: IDNEXT, iBitmap: 3,
                dwFlags: THUMBBUTTONFLAGS(0),
                szTip: make_tooltip("下一首"),
                ..Default::default()
            },
        ];
        if tb.ThumbBarAddButtons(hwnd, &buttons).is_err() {
            return false;
        }

        *himl = new_himl;
        *taskbar = Some(tb);
        true
    }
}

/// 播放/暂停图标切换（只在 COM owner 线程内调用）
fn apply_play_state(taskbar: &Option<ITaskbarList3>, hwnd: HWND, playing: bool, can_play: bool) {
    if let Some(tb) = taskbar {
        unsafe {
            let flags = if can_play { THUMBBUTTONFLAGS(0) } else { THBF_DISABLED };
            let buttons = [
                THUMBBUTTON {
                    dwMask: THB_FLAGS,
                    iId: IDPREV,
                    dwFlags: flags,
                    ..Default::default()
                },
                THUMBBUTTON {
                    dwMask: THB_BITMAP | THB_TOOLTIP | THB_FLAGS,
                    iId: IDPLAYPAUSE,
                    iBitmap: if playing { 2 } else { 1 },
                    dwFlags: flags,
                    szTip: make_tooltip(if playing { "暂停" } else { "播放" }),
                    ..Default::default()
                },
                THUMBBUTTON {
                    dwMask: THB_FLAGS,
                    iId: IDNEXT,
                    dwFlags: flags,
                    ..Default::default()
                },
            ];
            let _ = tb.ThumbBarUpdateButtons(hwnd, &buttons);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // 图标像素不变量：角落背景全透明、笔画有全实像素、边缘有中间 alpha。第三条是抗锯齿的存在性证明，退回硬像素填充（alpha 只剩 0/255）会在这里挂
    #[test]
    fn icons_are_antialiased_on_transparent_background() {
        for make in [make_prev_icon, make_play_icon, make_pause_icon, make_next_icon] {
            let buf = make(0xFFFFFFFF);
            assert_eq!(buf[0], 0);
            assert_eq!(buf[SIZE - 1], 0);
            assert_eq!(buf[SIZE * (SIZE - 1)], 0);
            assert_eq!(buf[SIZE * SIZE - 1], 0);
            assert!(buf.iter().any(|&p| p >> 24 == 0xFF));
            assert!(buf.iter().any(|&p| matches!(p >> 24, a if a > 0 && a < 0xFF)));
        }
    }

    // wParam 布局：HIWORD=通知码(0x1800=THBN_CLICKED)，LOWORD=按钮 id
    #[test]
    fn decodes_thumbbar_clicks() {
        assert_eq!(decode_thumbbar_command(0x1800_0000), Some(ThumbbarAction::Prev));
        assert_eq!(decode_thumbbar_command(0x1800_0001), Some(ThumbbarAction::PlayPause));
        assert_eq!(decode_thumbbar_command(0x1800_0002), Some(ThumbbarAction::Next));
    }

    #[test]
    fn rejects_non_thbn_clicked_and_unknown_ids() {
        // 通知码不对（普通菜单 WM_COMMAND 等）
        assert_eq!(decode_thumbbar_command(0x0000_0001), None);
        assert_eq!(decode_thumbbar_command(0x1000_0001), None);
        // 通知码对但按钮 id 未知
        assert_eq!(decode_thumbbar_command(0x1800_0003), None);
        assert_eq!(decode_thumbbar_command(0x1800_FFFF), None);
    }
}
