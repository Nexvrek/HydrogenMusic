// 辅助窗口管理：桌面歌词、迷你播放器等透明置顶窗口的统一生命周期。
//
// 每个角色一个固定 label 的窗口实例。创建后 hide/show 切换可见性，不频繁销毁重建。进程内不主动销毁，用户关闭功能也只 hide，避免同 label 重建撞上异步销毁中的旧句柄。
//
// 生命周期由设置驱动：desktop_lyric_enabled 经 update_settings 侧效应（apply_settings_change）显隐窗口，desktop_lyric_locked 切换 OS 级整窗点击穿透。建窗必须在异步上下文，同步 command 或事件 handler 里建 WebView 在 Windows 上会死锁事件循环（实测主窗口连关闭都失效）。
//
// 窗口不参与退出 flush 链，不注册 app-flush-exit，不调用 exit_app。CloseRequested 在 lib.rs 按 label 分流：辅助窗口只 prevent + hide 并把开关同步回 settings

use std::collections::HashMap;
use std::sync::mpsc::{channel, Sender};
use std::sync::Mutex;

use tauri::{
    AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, WebviewUrl, WebviewWindowBuilder,
};

use crate::dbg_log;
use crate::paths::AppPaths;
use crate::settings::{AppSettings, SettingsState};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AuxRole {
    DesktopLyric,
    MiniPlayer,
    // 托盘右键菜单：瞬态弹出窗，点托盘弹出/失焦收起，无持久开关设置，不走 apply_settings_change
    TrayMenu,
}

impl AuxRole {
    pub fn label(&self) -> &'static str {
        match self {
            AuxRole::DesktopLyric => "desktop-lyric",
            AuxRole::MiniPlayer => "mini-player",
            AuxRole::TrayMenu => "tray-menu",
        }
    }

    /// at：歌词窗的目标物理位置（保存的恢复位置）。尺寸按目标位置所在显示器算，按主窗口屏算会在"主窗口 4K、歌词窗恢复到 1080p 副屏"时超出副屏工作区
    fn default_size(&self, app: &AppHandle, at: Option<(i32, i32)>) -> (f64, f64) {
        match self {
            AuxRole::DesktopLyric => {
                // 用户调过宽度用设置值（夹在工作区内防小屏超宽），没调过按工作区 75%；高度随字号联动，双行交替布局的两行不能重叠
                let settings = app.state::<SettingsState>().snapshot();
                let width = desktop_lyric_work_width(app, at)
                    .map(|logical| {
                        desktop_lyric_logical_width_from(logical, settings.desktop_lyric_width)
                    })
                    .unwrap_or_else(|| {
                        settings
                            .desktop_lyric_width
                            .map(|w| w as f64)
                            .unwrap_or(DESKTOP_LYRIC_MIN_WIDTH)
                    });
                (
                    width,
                    desktop_lyric_height(settings.desktop_lyric_font_size),
                )
            }
            AuxRole::MiniPlayer => (MINI_PLAYER_DEFAULT_WIDTH, MINI_PLAYER_HEIGHT),
            AuxRole::TrayMenu => TRAY_MENU_LOGICAL_SIZE,
        }
    }
}

// 托盘菜单固定逻辑尺寸，与 TrayMenu.vue 的布局（宽 192、高 234，外加 6 阴影余量）配套
const TRAY_MENU_LOGICAL_SIZE: (f64, f64) = (198.0, 240.0);
// 失焦隐藏后短窗口内的托盘右键视为 toggle 关闭：点托盘图标时菜单先失焦 hide、随后 tray click 事件才到，不挡这个窗口会变成关了立刻重开的闪烁
const TRAY_MENU_REOPEN_SUPPRESS_MS: u128 = 300;
const MINI_PLAYER_DEFAULT_WIDTH: f64 = 680.0;
// 左区压到 100px 曲目信息后仍保留与右区 18px 间隔，右侧控制组固定不受挤压。
const MINI_PLAYER_MIN_WIDTH: f64 = 568.0;
const MINI_PLAYER_HEIGHT: f64 = 65.0;
const MINI_PLAYER_REALM_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(8);
const PLAYER_WINDOW_PREPARE_EVENT: &str = "player-window-mode-prepare";
const PLAYER_WINDOW_RESTORE_EVENT: &str = "player-window-mode-restore";
const PLAYER_WINDOW_MODE_STATE_EVENT: &str = "player-window-mode-state";

/// 歌词窗最小逻辑宽，OS resize 的 min 约束与设置值 clamp 共用这一个数
const DESKTOP_LYRIC_MIN_WIDTH: f64 = 640.0;

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PlayerWindowMode {
    #[default]
    Main,
    Mini,
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct PlayerWindowModeRequest {
    request_id: u64,
    mode: PlayerWindowMode,
}

#[derive(Debug)]
struct PlayerWindowModeReady {
    success: bool,
    error: Option<String>,
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerWindowModeSnapshot {
    revision: u64,
    mode: PlayerWindowMode,
    player_always_on_top: bool,
}

#[derive(Default)]
struct PlayerWindowModeCompletion {
    revision: u64,
    error: Option<String>,
}

/// 歌词窗目标显示器的工作区逻辑宽：给了目标位置按位置找屏（恢复到副屏时约束跟副屏走），否则退回主窗口所在屏，再退主屏
fn desktop_lyric_work_width(app: &AppHandle, at: Option<(i32, i32)>) -> Option<f64> {
    let monitor = at
        .and_then(|(x, y)| app.monitor_from_point(x as f64, y as f64).ok().flatten())
        .or_else(|| {
            app.get_webview_window("main")
                .and_then(|window| window.current_monitor().ok().flatten())
        })
        .or_else(|| app.primary_monitor().ok().flatten())?;
    Some(monitor.work_area().size.width as f64 / monitor.scale_factor())
}

/// 窗口高度随字号联动：双行（fontSize * 1.28 行高）+ 上下 padding 与控制条余量。高度不联动的话字号调大后交替布局上下两行会重叠
fn desktop_lyric_height(font_size: u32) -> f64 {
    (font_size as f64 * 1.28 * 2.0 + 70.0).ceil()
}

fn desktop_lyric_logical_width_from(logical: f64, configured: Option<u32>) -> f64 {
    // 边界与 OS resize 的 min/max 一致：最小 DESKTOP_LYRIC_MIN_WIDTH、最大整个工作区宽（换小显示器时旧设置夹回来）
    match configured {
        Some(w) => (w as f64).clamp(DESKTOP_LYRIC_MIN_WIDTH.min(logical), logical),
        None => logical * 0.75,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WindowPhase {
    Absent,
    // 建窗进行中：并发的第二次创建/toggle 读到直接放弃，防同 label 双 build（一个必失败）
    Creating,
    Ready,
    Hidden,
}

#[derive(Default)]
pub struct AuxWindowState {
    phases: Mutex<HashMap<&'static str, WindowPhase>>,
    // 位置持久化 worker 的发送端：Moved 事件 handler 只 send（无界 channel，不等接收端），文件 IO 在 worker 线程。锁内只取用或设置发送端、发送位置消息，不做文件 IO，也不嵌套拿其他锁
    move_tx: Mutex<Option<Sender<(String, i32, i32)>>>,
    // 托盘菜单最近一次失焦隐藏的时刻，托盘右键按 TRAY_MENU_REOPEN_SUPPRESS_MS 判定 toggle 关闭
    menu_hidden_at: Mutex<Option<std::time::Instant>>,
    // 歌词窗开关代次：每次翻转递增，对账任务在锁内首查，落后即弃（后面必排着更新的任务）
    lyric_gen: std::sync::atomic::AtomicU64,
    // 歌词窗显隐操作串行锁：所有 build/show/hide 一律在锁内执行。只做门控/复核仍有交错窗口（Creating 相位撞车、show 与 hide 互相覆盖、假 Ready），串行化让"最后一次翻转的任务按最新设置定终态"结构性成立，不再依赖时序论证
    lyric_op_lock: tokio::sync::Mutex<()>,
    // 播放器窗口模式是瞬态运行态，重启默认 Main；提交代次与完成 revision 分开，旧 command 必须等最新事务落地后才能返回快照。
    player_mode: Mutex<PlayerWindowMode>,
    player_mode_gen: std::sync::atomic::AtomicU64,
    player_mode_revision: std::sync::atomic::AtomicU64,
    player_mode_completed_gen: std::sync::atomic::AtomicU64,
    player_mode_op_lock: tokio::sync::Mutex<()>,
    player_mode_completion: Mutex<PlayerWindowModeCompletion>,
    player_mode_completed: tokio::sync::Notify,
    player_request_seq: std::sync::atomic::AtomicU64,
    player_mode_replies: Mutex<HashMap<u64, tokio::sync::oneshot::Sender<PlayerWindowModeReady>>>,
}

impl AuxWindowState {
    fn phase(&self, label: &str) -> WindowPhase {
        self.phases
            .lock()
            .ok()
            .and_then(|g| g.get(label).copied())
            .unwrap_or(WindowPhase::Absent)
    }

    fn set_phase(&self, label: &'static str, phase: WindowPhase) {
        if let Ok(mut g) = self.phases.lock() {
            if phase == WindowPhase::Absent {
                g.remove(label);
            } else {
                g.insert(label, phase);
            }
        }
    }

    pub fn is_aux_label(&self, label: &str) -> bool {
        label == AuxRole::DesktopLyric.label()
            || label == AuxRole::MiniPlayer.label()
            || label == AuxRole::TrayMenu.label()
    }

    fn player_mode(&self) -> PlayerWindowMode {
        self.player_mode.lock().map(|g| *g).unwrap_or_default()
    }

    fn set_player_mode(&self, mode: PlayerWindowMode) {
        if let Ok(mut guard) = self.player_mode.lock() {
            *guard = mode;
        }
    }

    fn player_mode_gen(&self) -> u64 {
        self.player_mode_gen
            .load(std::sync::atomic::Ordering::SeqCst)
    }

    fn bump_player_mode_gen(&self) -> u64 {
        self.player_mode_gen
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            + 1
    }

    fn player_mode_revision(&self) -> u64 {
        self.player_mode_revision
            .load(std::sync::atomic::Ordering::SeqCst)
    }

    fn complete_player_mode_revision(&self, gen: u64, error: Option<String>) {
        let revision = self
            .player_mode_revision
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            + 1;
        if let Ok(mut completion) = self.player_mode_completion.lock() {
            completion.revision = revision;
            completion.error = error;
        }
        self.player_mode_completed_gen
            .store(gen, std::sync::atomic::Ordering::SeqCst);
        self.player_mode_completed.notify_waiters();
    }

    fn player_mode_completed_gen(&self) -> u64 {
        self.player_mode_completed_gen
            .load(std::sync::atomic::Ordering::SeqCst)
    }

    fn player_mode_error(&self, revision: u64) -> Option<String> {
        self.player_mode_completion
            .lock()
            .ok()
            .filter(|completion| completion.revision == revision)
            .and_then(|completion| completion.error.clone())
    }

    fn next_player_request_id(&self) -> u64 {
        self.player_request_seq
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            + 1
    }

    fn lyric_gen(&self) -> u64 {
        self.lyric_gen.load(std::sync::atomic::Ordering::SeqCst)
    }

    // 返回递增后的新值：调用方要拿"自己这次翻转"的代次给任务捕获，分开 bump 和 load 会让并发的下一次翻转插在中间，任务拿到别人的代次躲过作废
    fn bump_lyric_gen(&self) -> u64 {
        self.lyric_gen
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            + 1
    }

    // Absent → Creating 的锁内原子转换：并发的两个建窗请求（右键双击/连点开关）只有一个能进，先 phase() 后 set_phase 的两步读写会双双读到 Absent 触发同 label 双 build
    fn try_begin_creating(&self, label: &'static str) -> bool {
        let Ok(mut guard) = self.phases.lock() else {
            return false;
        };
        match guard.get(label) {
            None | Some(WindowPhase::Absent) => {
                guard.insert(label, WindowPhase::Creating);
                true
            }
            _ => false,
        }
    }
}

fn player_monitor(app: &AppHandle) -> Option<tauri::Monitor> {
    app.get_webview_window("main")
        .and_then(|window| window.current_monitor().ok().flatten())
        .or_else(|| app.primary_monitor().ok().flatten())
}

fn mini_player_max_width(work_width: Option<f64>) -> f64 {
    work_width
        .unwrap_or(MINI_PLAYER_DEFAULT_WIDTH)
        .max(MINI_PLAYER_MIN_WIDTH)
}

fn apply_mini_player_width_constraint(app: &AppHandle, window: &tauri::WebviewWindow) {
    let work_width = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| player_monitor(app))
        .map(|monitor| monitor.work_area().size.width as f64 / monitor.scale_factor());
    let _ = window.set_max_size(Some(LogicalSize::new(
        mini_player_max_width(work_width),
        MINI_PLAYER_HEIGHT,
    )));
}

fn position_mini_player(app: &AppHandle, window: &tauri::WebviewWindow) -> Result<(), String> {
    let monitor = player_monitor(app).ok_or("找不到迷你播放器目标显示器")?;
    let area = monitor.work_area();
    let scale = monitor.scale_factor();
    let width = window
        .inner_size()
        .map(|size| size.width as f64)
        .unwrap_or(MINI_PLAYER_DEFAULT_WIDTH * scale);
    let height = MINI_PLAYER_HEIGHT * scale;
    let x = area.position.x as f64 + (area.size.width as f64 - width) / 2.0;
    let y = area.position.y as f64 + area.size.height as f64 - height;
    window
        .set_position(PhysicalPosition::new(x, y))
        .map_err(|e| format!("定位迷你播放器失败: {}", e))
}

fn build_aux_window(app: &AppHandle, state: &AuxWindowState, role: AuxRole) -> Result<(), String> {
    let label = role.label();
    // 恢复位置先于尺寸计算：宽度约束按窗口将出现的显示器算，恢复到与主窗口不同缩放/宽度的副屏时不越界也不被无谓限制
    let restored = if role == AuxRole::DesktopLyric {
        let paths = app.state::<AppPaths>();
        read_saved_position(&paths, label).filter(|&(x, y)| position_visible(app, x, y))
    } else {
        None
    };
    let (width, height) = role.default_size(app, restored);
    let builder = WebviewWindowBuilder::new(app, label, WebviewUrl::App("overlay.html".into()))
        .inner_size(width, height)
        .transparent(true)
        .decorations(false)
        .shadow(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .maximizable(false)
        .minimizable(false)
        .visible(false)
        .focused(false);
    let builder = match role {
        // resizable(true) 只为 startResizeDragging 显式调用服务：无边框+无阴影窗口没有 OS 边缘 hit-test，用户不能从边上抓，宽度调整只经前端左右边缘热区。min/max 锁高度只放宽度，max 宽 = 目标显示器工作区宽（防拖到屏幕外）
        AuxRole::DesktopLyric => {
            let max_width = desktop_lyric_work_width(app, restored)
                .unwrap_or(16384.0)
                .max(DESKTOP_LYRIC_MIN_WIDTH);
            builder
                .resizable(true)
                .min_inner_size(DESKTOP_LYRIC_MIN_WIDTH.min(max_width), height)
                .max_inner_size(max_width, height)
        }
        AuxRole::MiniPlayer => {
            let work_width = player_monitor(app)
                .map(|monitor| monitor.work_area().size.width as f64 / monitor.scale_factor());
            builder
                .always_on_top(app.state::<SettingsState>().snapshot().player_always_on_top)
                .resizable(true)
                .min_inner_size(MINI_PLAYER_MIN_WIDTH, MINI_PLAYER_HEIGHT)
                .max_inner_size(mini_player_max_width(work_width), MINI_PLAYER_HEIGHT)
        }
        AuxRole::TrayMenu => builder.resizable(false),
    };
    let window = builder
        .build()
        .map_err(|e| format!("创建辅助窗口 {} 失败: {}", label, e))?;

    // 托盘菜单不在这里显示：弹出方先按光标定位再 show + set_focus，默认位置闪现一下很难看
    if role == AuxRole::TrayMenu {
        state.set_phase(label, WindowPhase::Hidden);
        dbg_log!("[aux] {} created hidden", label);
        return Ok(());
    }

    if role == AuxRole::MiniPlayer {
        position_mini_player(app, &window)?;
    } else {
        match restored {
            Some((x, y)) => {
                let _ = window.set_position(PhysicalPosition::new(x, y));
            }
            None => {
                let _ = window.center();
            }
        }
    }
    apply_lyric_runtime_state(app, &window, role);

    // build/show 都是投递语义（原生创建在事件循环异步执行，show 排在创建之后 FIFO 生效）；投递失败不写 Ready，真实创建失败的恢复靠 ensure_aux_visible 的句柄归一
    if window.show().is_err() {
        state.set_phase(label, WindowPhase::Hidden);
        return Err(format!("显示辅助窗口 {} 失败", label));
    }

    state.set_phase(label, WindowPhase::Ready);
    dbg_log!("[aux] {} created and shown", label);
    Ok(())
}

/// 显示前应用运行态：锁定穿透跟 settings 走（建窗时和隐藏恢复时都要套用）
fn apply_lyric_runtime_state(app: &AppHandle, window: &tauri::WebviewWindow, role: AuxRole) {
    let settings = app.state::<SettingsState>().snapshot();
    if role == AuxRole::DesktopLyric {
        let _ = window.set_ignore_cursor_events(settings.desktop_lyric_locked);
    } else if role == AuxRole::MiniPlayer {
        let _ = window.set_always_on_top(settings.player_always_on_top);
    }
}

/// 歌词窗全量对账（锁内调用）：按最新设置把穿透、min/max 与尺寸推到目标态（幂等写）。约束按窗口当前所在显示器算（跨屏拖动后跟着新屏）；尺寸只在偏差时才写，边缘拖拽落库的场景窗口已是目标宽度，重复 set_size 会造成抖动
fn apply_lyric_window_state(app: &AppHandle, window: &tauri::WebviewWindow) {
    let settings = app.state::<SettingsState>().snapshot();
    let _ = window.set_ignore_cursor_events(settings.desktop_lyric_locked);

    let height = desktop_lyric_height(settings.desktop_lyric_font_size);
    let work_width = window
        .current_monitor()
        .ok()
        .flatten()
        .map(|m| m.work_area().size.width as f64 / m.scale_factor());
    let max_width = work_width.unwrap_or(16384.0).max(DESKTOP_LYRIC_MIN_WIDTH);
    let _ = window.set_min_size(Some(LogicalSize::new(
        DESKTOP_LYRIC_MIN_WIDTH.min(max_width),
        height,
    )));
    let _ = window.set_max_size(Some(LogicalSize::new(max_width, height)));

    let scale = window.scale_factor().unwrap_or(1.0);
    let current = window
        .inner_size()
        .ok()
        .map(|s| (s.width as f64 / scale, s.height as f64 / scale));
    let target_width = settings
        .desktop_lyric_width
        .map(|w| (w as f64).clamp(DESKTOP_LYRIC_MIN_WIDTH.min(max_width), max_width))
        .or_else(|| current.map(|(w, _)| w))
        .unwrap_or(DESKTOP_LYRIC_MIN_WIDTH);
    let needs_resize = current
        .map(|(w, h)| (w - target_width).abs() > 0.5 || (h - height).abs() > 0.5)
        .unwrap_or(true);
    if needs_resize {
        let _ = window.set_size(LogicalSize::new(target_width, height));
    }
}

fn aux_windows_path(paths: &AppPaths) -> std::path::PathBuf {
    paths.session.join("aux-windows.json")
}

fn read_saved_position(paths: &AppPaths, label: &str) -> Option<(i32, i32)> {
    let content = std::fs::read_to_string(aux_windows_path(paths)).ok()?;
    let value: serde_json::Value = serde_json::from_str(&content).ok()?;
    let x = value[label]["x"].as_i64()? as i32;
    let y = value[label]["y"].as_i64()? as i32;
    Some((x, y))
}

/// 保存的位置要求仍落在某个当前显示器内，显示器拔了/分辨率变了就放弃恢复
fn position_visible(app: &AppHandle, x: i32, y: i32) -> bool {
    let probe_x = x + 40;
    let probe_y = y + 20;
    let Ok(monitors) = app.available_monitors() else {
        return false;
    };
    monitors.iter().any(|m| {
        let pos = m.position();
        let size = m.size();
        probe_x >= pos.x
            && probe_y >= pos.y
            && probe_x < pos.x + size.width as i32
            && probe_y < pos.y + size.height as i32
    })
}

// 不提供 create/show/hide_aux_window 三个裸窗口 command：哪怕无调用者，任何 renderer 仍能 invoke，绕过设置真源和显隐串行锁制造分裂态。窗口生命周期只经设置管道与托盘路径驱动，未来迷你播放器需要 command 时按同样的"只提交目标设置"原则重建

/// CloseRequested（Alt+F4 等）：把开关同步回 settings，托盘勾选/工具栏按钮状态跟上。
/// 歌词窗不在这里手动隐藏：hide 由设置落盘成功后的 apply_settings_change 统一执行，落盘失败时窗口保持可见与设置一致，不产生"窗口隐了、设置和 UI 还显示开启"的分裂态。
/// settings 更新含文件落盘，spawn 出事件线程执行
pub fn on_aux_close_requested(app: &AppHandle, label: &str) {
    let state = app.state::<AuxWindowState>();
    if label == AuxRole::DesktopLyric.label() {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            // 失败已在 setter 内写 err 日志；关闭手势没有可回执的 UI，窗口保持可见即状态一致
            let _ = set_desktop_lyric_enabled(&app, false);
        });
    } else if label == AuxRole::TrayMenu.label() {
        if let Some(w) = app.get_webview_window(label) {
            let _ = w.hide();
        }
        state.set_phase(AuxRole::TrayMenu.label(), WindowPhase::Hidden);
    } else if label == AuxRole::MiniPlayer.label() {
        if crate::MINIMIZE_TO_TRAY.load(std::sync::atomic::Ordering::Relaxed) {
            if let Some(w) = app.get_webview_window(label) {
                let _ = w.hide();
            }
            state.set_phase(AuxRole::MiniPlayer.label(), WindowPhase::Hidden);
        } else {
            crate::request_flush_exit(app.clone());
        }
    }
}

async fn request_main_realm(
    app: &AppHandle,
    event: &'static str,
    mode: PlayerWindowMode,
) -> Result<(), String> {
    let state = app.state::<AuxWindowState>();
    let request_id = state.next_player_request_id();
    let (sender, receiver) = tokio::sync::oneshot::channel();
    state
        .player_mode_replies
        .lock()
        .map_err(|_| "播放器窗口回执表锁获取失败")?
        .insert(request_id, sender);
    let request = PlayerWindowModeRequest { request_id, mode };
    if let Err(error) = app.emit_to("main", event, request) {
        if let Ok(mut replies) = state.player_mode_replies.lock() {
            replies.remove(&request_id);
        }
        return Err(format!("发送播放器窗口准备请求失败: {}", error));
    }
    match tokio::time::timeout(MINI_PLAYER_REALM_TIMEOUT, receiver).await {
        Ok(Ok(reply)) if reply.success => Ok(()),
        Ok(Ok(reply)) => Err(reply
            .error
            .unwrap_or_else(|| "主窗口未说明播放器窗口准备失败原因".to_string())),
        Ok(Err(_)) => Err("播放器窗口准备回执通道提前关闭".to_string()),
        Err(_) => {
            if let Ok(mut replies) = state.player_mode_replies.lock() {
                replies.remove(&request_id);
            }
            Err(format!(
                "等待播放器窗口准备回执超时: requestId={}",
                request_id
            ))
        }
    }
}

fn player_window_snapshot(app: &AppHandle) -> PlayerWindowModeSnapshot {
    let state = app.state::<AuxWindowState>();
    PlayerWindowModeSnapshot {
        revision: state.player_mode_revision(),
        mode: state.player_mode(),
        player_always_on_top: app.state::<SettingsState>().snapshot().player_always_on_top,
    }
}

fn emit_player_window_snapshot(app: &AppHandle) -> PlayerWindowModeSnapshot {
    let snapshot = player_window_snapshot(app);
    if let Err(error) = app.emit_to(
        AuxRole::TrayMenu.label(),
        PLAYER_WINDOW_MODE_STATE_EVENT,
        snapshot.clone(),
    ) {
        dbg_log!("[aux] tray player-window snapshot emit failed: {}", error);
    }
    snapshot
}

async fn enter_mini_mode(app: &AppHandle, gen: u64) -> Result<bool, String> {
    request_main_realm(app, PLAYER_WINDOW_PREPARE_EVENT, PlayerWindowMode::Mini).await?;
    let state = app.state::<AuxWindowState>();
    if state.player_mode_gen() != gen {
        return Ok(false);
    }
    // 悬浮窗离开任务栏后找回成本更高，进入时自动开启持久置顶；后续步骤失败则恢复用户原值，不留下半次切换的设置副作用。
    let previous_top = app.state::<SettingsState>().snapshot().player_always_on_top;
    set_player_always_on_top(app, true)?;
    let result = (|| {
        ensure_aux_visible(app, &state, AuxRole::MiniPlayer)?;
        let mini = app
            .get_webview_window(AuxRole::MiniPlayer.label())
            .ok_or("迷你播放器窗口句柄不存在")?;
        apply_mini_player_width_constraint(app, &mini);
        mini.show()
            .map_err(|e| format!("显示迷你播放器失败: {}", e))?;
        let main = app.get_webview_window("main").ok_or("主窗口句柄不存在")?;
        main.hide().map_err(|e| format!("隐藏主窗口失败: {}", e))?;
        Ok(true)
    })();
    if result.is_err() && !previous_top {
        if let Err(error) = set_player_always_on_top(app, previous_top) {
            crate::err_log!("[aux] rollback always-on-top after mini failure failed: {}", error);
        }
    }
    result
}

async fn restore_main_mode(app: &AppHandle, gen: u64) -> Result<bool, String> {
    let main = app.get_webview_window("main").ok_or("主窗口句柄不存在")?;
    main.show().map_err(|e| format!("显示主窗口失败: {}", e))?;
    request_main_realm(app, PLAYER_WINDOW_RESTORE_EVENT, PlayerWindowMode::Main).await?;
    let state = app.state::<AuxWindowState>();
    if state.player_mode_gen() != gen {
        return Ok(false);
    }
    if main.is_maximized().unwrap_or(false) {
        main.unmaximize()
            .map_err(|e| format!("还原主窗口最大化状态失败: {}", e))?;
    }
    // 还原代表回到普通窗口形态，默认解除悬浮阶段的置顶；先成功落设置再藏 mini，失败时至少保留原悬浮窗可操作。
    set_player_always_on_top(app, false)?;
    if let Some(mini) = app.get_webview_window(AuxRole::MiniPlayer.label()) {
        mini.hide()
            .map_err(|e| format!("隐藏迷你播放器失败: {}", e))?;
        app.state::<AuxWindowState>()
            .set_phase(AuxRole::MiniPlayer.label(), WindowPhase::Hidden);
    }
    main.set_focus()
        .map_err(|e| format!("聚焦主窗口失败: {}", e))?;
    Ok(true)
}

async fn run_player_window_mode(app: &AppHandle, mode: PlayerWindowMode, gen: u64) {
    let state = app.state::<AuxWindowState>();
    let _guard = state.player_mode_op_lock.lock().await;
    if state.player_mode_gen() != gen {
        return;
    }
    let result = if state.player_mode() == mode {
        if mode == PlayerWindowMode::Main {
            if let Some(main) = app.get_webview_window("main") {
                let _ = main.show();
                let _ = main.set_focus();
            }
        }
        Ok(true)
    } else {
        match mode {
            PlayerWindowMode::Main => restore_main_mode(app, gen).await,
            PlayerWindowMode::Mini => enter_mini_mode(app, gen).await,
        }
    };
    // await 期间可能提交了更新目标，旧事务即使做过部分窗口操作也不能发布成功；后一个串行事务负责收敛并唤醒所有等待者。
    if state.player_mode_gen() != gen {
        return;
    }
    match result {
        Ok(true) => {
            state.set_player_mode(mode);
            state.complete_player_mode_revision(gen, None);
            emit_player_window_snapshot(app);
            dbg_log!(
                "[aux] player window mode changed to {:?}, request generation={}",
                mode,
                gen
            );
        }
        Ok(false) => {}
        Err(error) => {
            crate::err_log!("[aux] player window mode {:?} failed: {}", mode, error);
            state.complete_player_mode_revision(gen, Some(error));
            emit_player_window_snapshot(app);
        }
    }
}

async fn await_player_window_mode(
    app: &AppHandle,
    requested_revision: u64,
) -> Result<PlayerWindowModeSnapshot, String> {
    let state = app.state::<AuxWindowState>();
    loop {
        let notified = state.player_mode_completed.notified();
        if state.player_mode_completed_gen() >= requested_revision {
            let snapshot = player_window_snapshot(app);
            if let Some(error) = state.player_mode_error(snapshot.revision) {
                return Err(error);
            }
            return Ok(snapshot);
        }
        notified.await;
    }
}

fn schedule_player_window_mode(app: &AppHandle, mode: PlayerWindowMode) {
    let gen = app.state::<AuxWindowState>().bump_player_mode_gen();
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        run_player_window_mode(&app, mode, gen).await;
    });
}

#[tauri::command]
pub fn player_window_mode_ready(
    state: tauri::State<'_, AuxWindowState>,
    request_id: u64,
    success: bool,
    error: Option<String>,
) -> Result<(), String> {
    let sender = state
        .player_mode_replies
        .lock()
        .map_err(|_| "播放器窗口回执表锁获取失败")?
        .remove(&request_id)
        .ok_or_else(|| format!("播放器窗口请求已过期: requestId={}", request_id))?;
    sender
        .send(PlayerWindowModeReady { success, error })
        .map_err(|_| format!("播放器窗口请求接收端已关闭: requestId={}", request_id))
}

#[tauri::command]
pub fn get_player_window_mode(app: AppHandle) -> PlayerWindowModeSnapshot {
    player_window_snapshot(&app)
}

async fn submit_player_window_mode(
    app: &AppHandle,
    mode: PlayerWindowMode,
) -> Result<PlayerWindowModeSnapshot, String> {
    let gen = app.state::<AuxWindowState>().bump_player_mode_gen();
    run_player_window_mode(app, mode, gen).await;
    await_player_window_mode(app, gen).await
}

#[tauri::command]
pub async fn set_player_window_mode(
    app: AppHandle,
    mode: PlayerWindowMode,
) -> Result<PlayerWindowModeSnapshot, String> {
    if crate::exit_requested() {
        return Err("应用正在退出，不能切换播放器窗口模式".to_string());
    }
    submit_player_window_mode(&app, mode).await
}

pub fn show_current_player_window(app: &AppHandle) {
    let state = app.state::<AuxWindowState>();
    match state.player_mode() {
        PlayerWindowMode::Main => {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.set_focus();
            }
        }
        PlayerWindowMode::Mini => {
            if let Some(window) = app.get_webview_window(AuxRole::MiniPlayer.label()) {
                apply_mini_player_width_constraint(app, &window);
                let _ = window.show();
                let _ = window.set_focus();
            } else {
                schedule_player_window_mode(app, PlayerWindowMode::Mini);
            }
        }
    }
}

pub fn restore_main_player_window(app: &AppHandle) {
    schedule_player_window_mode(app, PlayerWindowMode::Main);
}

fn apply_player_always_on_top(app: &AppHandle, enabled: bool) -> Result<(), String> {
    if let Some(main) = app.get_webview_window("main") {
        main.set_always_on_top(enabled)
            .map_err(|error| format!("主窗口置顶切换失败: {}", error))?;
    }
    if let Some(mini) = app.get_webview_window(AuxRole::MiniPlayer.label()) {
        mini.set_always_on_top(enabled)
            .map_err(|error| format!("迷你播放器置顶切换失败: {}", error))?;
    }
    Ok(())
}

pub fn set_player_always_on_top(app: &AppHandle, enabled: bool) -> Result<(), String> {
    let previous = app.state::<SettingsState>().snapshot().player_always_on_top;
    if let Err(error) = apply_player_always_on_top(app, enabled) {
        let _ = apply_player_always_on_top(app, previous);
        crate::err_log!("[aux] player always-on-top side effect failed: {}", error);
        return Err(error);
    }

    let state = app.state::<SettingsState>();
    let updater = app.state::<crate::updater::UpdateState>();
    let patch = serde_json::json!({ "playerAlwaysOnTop": enabled });
    if let Err(error) =
        crate::settings::update_settings_internal(app.clone(), &state, &updater, patch)
    {
        if let Err(rollback_error) = apply_player_always_on_top(app, previous) {
            crate::err_log!(
                "[aux] player always-on-top rollback failed after settings error: {}",
                rollback_error
            );
        }
        crate::err_log!("[aux] player always-on-top update failed: {}", error);
        return Err(error);
    }
    Ok(())
}

/// update_settings 的悬浮窗侧效应：对比新旧设置把窗口推到目标状态（幂等）。enabled 开启走 async spawn 建窗（同步上下文建 WebView 死锁）；locked 切穿透；width 变化时窗口在场则同步尺寸（拖拽手柄场景窗口已自行 setSize，这里兜异源修改）
pub fn apply_settings_change(app: &AppHandle, old: &AppSettings, new: &AppSettings) {
    // old/new 只用于检测"歌词窗字段变没变"，动作值一律由对账任务读执行时刻的最新快照：侧效应在 settings 锁外执行，两次更新的侧效应顺序可能与落盘顺序相反，按参数执行会让先发的旧值晚跑时顶掉后发的新值；穿透/尺寸与显隐一并收进锁内，锁外单独写窗口状态会和锁内的建窗/显隐交错
    let lyric_changed = old.desktop_lyric_enabled != new.desktop_lyric_enabled
        || old.desktop_lyric_locked != new.desktop_lyric_locked
        || old.desktop_lyric_font_size != new.desktop_lyric_font_size
        || old.desktop_lyric_width != new.desktop_lyric_width;
    if lyric_changed {
        reconcile_desktop_lyric(app);
    }
    if old.player_always_on_top != new.player_always_on_top {
        let mut failed = false;
        if let Some(main) = app.get_webview_window("main") {
            if let Err(error) = main.set_always_on_top(new.player_always_on_top) {
                failed = true;
                crate::err_log!("[aux] main always-on-top update failed: {}", error);
            }
        }
        if let Some(mini) = app.get_webview_window(AuxRole::MiniPlayer.label()) {
            if let Err(error) = mini.set_always_on_top(new.player_always_on_top) {
                failed = true;
                crate::err_log!("[aux] mini always-on-top update failed: {}", error);
            }
        }
        if failed {
            use tauri::Emitter;
            let _ = app.emit_to("main", "player-window-error", "置顶状态应用失败，请重试");
        }
        emit_player_window_snapshot(app);
    }
}

/// 歌词窗对账：推进代次并派一个串行任务，锁内首查代次（落后即弃，后面必排着更新的任务）、按执行时刻的最新设置把窗口推到目标态（显隐+穿透+尺寸全量）。全部窗口操作单写者化：最后一次变更的任务必以最新代次执行完整操作，无交错窗口
fn reconcile_desktop_lyric(app: &AppHandle) {
    let state = app.state::<AuxWindowState>();
    let gen = state.bump_lyric_gen();
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let state = app.state::<AuxWindowState>();
        let _guard = state.lyric_op_lock.lock().await;
        if state.lyric_gen() != gen {
            return;
        }
        let label = AuxRole::DesktopLyric.label();
        if app
            .state::<SettingsState>()
            .snapshot()
            .desktop_lyric_enabled
        {
            if let Err(e) = ensure_aux_visible(&app, &state, AuxRole::DesktopLyric) {
                // 建窗失败不能留"设置开着、窗口缺席、无人重试"的静默分裂：经统一管道把开关关回去，全部入口的 UI 同步弹回，用户可见可重试
                crate::err_log!(
                    "[aux] desktop-lyric ensure-visible failed, reverting switch: {}",
                    e
                );
                let _ = set_desktop_lyric_enabled(&app, false);
                return;
            }
            if let Some(w) = app.get_webview_window(label) {
                apply_lyric_window_state(&app, &w);
            }
        } else {
            if let Some(w) = app.get_webview_window(label) {
                if w.hide().is_err() {
                    crate::err_log!("[aux] desktop-lyric hide failed");
                    return;
                }
            }
            if state.phase(label) != WindowPhase::Absent {
                state.set_phase(label, WindowPhase::Hidden);
            }
            dbg_log!("[aux] desktop-lyric hidden by settings");
        }
    });
}

/// 启动恢复：enabled 时延迟建窗错开启动高峰；位置 worker 无条件启动
pub fn init_at_startup(app: &AppHandle, settings: &AppSettings) {
    start_move_worker(app);
    if settings.desktop_lyric_enabled {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
            // 走同一条对账管道：延迟内用户动过开关也没关系，对账按执行时刻的最新设置行动
            reconcile_desktop_lyric(&app);
        });
    }
}

/// 把窗口推到可见态（锁内调用：唯一写者，无并发交错）。Hidden 且窗口在 → show；Absent → build；Ready → 幂等无事
fn ensure_aux_visible(
    app: &AppHandle,
    state: &AuxWindowState,
    role: AuxRole,
) -> Result<(), String> {
    let label = role.label();
    // 相位与实际脱节归一：Ready/Hidden 但句柄已不存在（原生创建失败/异常销毁）时按 Absent 处理重建，否则 try_begin_creating 永远拒绝、本会话无法恢复
    let phase = state.phase(label);
    if matches!(phase, WindowPhase::Ready | WindowPhase::Hidden)
        && app.get_webview_window(label).is_none()
    {
        crate::err_log!(
            "[aux] {} phase {:?} but window handle missing, resetting",
            label,
            phase
        );
        state.set_phase(label, WindowPhase::Absent);
    }
    if state.phase(label) == WindowPhase::Hidden {
        if let Some(w) = app.get_webview_window(label) {
            apply_lyric_runtime_state(app, &w, role);
            if w.show().is_err() {
                return Err(format!("显示辅助窗口 {} 失败", label));
            }
            state.set_phase(label, WindowPhase::Ready);
            // 隐藏期间 WebView 可能暂停过事件/动画，通知窗口自己重新拉一次完整投影
            use tauri::Emitter;
            let _ = app.emit_to(label, "aux:shown", ());
            dbg_log!("[aux] {} shown from hidden", label);
            return Ok(());
        }
    }
    if !state.try_begin_creating(label) {
        return Ok(());
    }
    let result = build_aux_window(app, state, role);
    if result.is_err() {
        state.set_phase(label, WindowPhase::Absent);
    }
    result
}

const POSITION_SAVE_DEBOUNCE_MS: u64 = 500;

fn start_move_worker(app: &AppHandle) {
    let (tx, rx) = channel::<(String, i32, i32)>();
    if let Ok(mut guard) = app.state::<AuxWindowState>().move_tx.lock() {
        *guard = Some(tx);
    }
    let app = app.clone();
    std::thread::spawn(move || {
        // 防抖窗口内按 label 各留最新值，两个悬浮窗同时移动时不能互相吞事件。
        while let Ok((first_label, first_x, first_y)) = rx.recv() {
            let mut latest = HashMap::from([(first_label, (first_x, first_y))]);
            let deadline = std::time::Instant::now()
                + std::time::Duration::from_millis(POSITION_SAVE_DEBOUNCE_MS);
            while let Some(remain) = deadline.checked_duration_since(std::time::Instant::now()) {
                match rx.recv_timeout(remain) {
                    Ok((label, x, y)) => {
                        latest.insert(label, (x, y));
                    }
                    Err(_) => break,
                }
            }
            for (label, (x, y)) in latest {
                let is_lyric = label == AuxRole::DesktopLyric.label();
                let is_mini = label == AuxRole::MiniPlayer.label();
                if !is_mini {
                    let paths = app.state::<AppPaths>();
                    let path = aux_windows_path(&paths);
                    let mut root: serde_json::Value = std::fs::read_to_string(&path)
                        .ok()
                        .and_then(|c| serde_json::from_str(&c).ok())
                        .unwrap_or_else(|| serde_json::json!({}));
                    root[label] = serde_json::json!({ "x": x, "y": y });
                    if let Err(e) = crate::paths::atomic_write(&path, &root.to_string()) {
                        dbg_log!("[aux] save-position-failed {}", e);
                    }
                }
                // 跨屏拖动后按新屏刷新宽度约束，迷你播放器的位置与宽度都只保留在当前进程内。
                if is_lyric {
                    let app = app.clone();
                    tauri::async_runtime::spawn(async move {
                        let state = app.state::<AuxWindowState>();
                        let _guard = state.lyric_op_lock.lock().await;
                        if let Some(w) = app.get_webview_window(AuxRole::DesktopLyric.label()) {
                            apply_lyric_window_state(&app, &w);
                        }
                    });
                } else if is_mini {
                    if let Some(w) = app.get_webview_window(AuxRole::MiniPlayer.label()) {
                        apply_mini_player_width_constraint(&app, &w);
                    }
                }
            }
        }
    });
}

/// Moved 事件入口（主线程事件循环内）：只 send 进 channel，零 IO。托盘菜单是瞬态窗每次按光标定位，不进 worker；迷你播放器进 worker 只刷新跨屏 max 宽，不落盘
pub fn on_aux_moved(app: &AppHandle, label: &str, x: i32, y: i32) {
    if label == AuxRole::TrayMenu.label() {
        return;
    }
    let state = app.state::<AuxWindowState>();
    if let Ok(guard) = state.move_tx.lock() {
        if let Some(tx) = guard.as_ref() {
            let _ = tx.send((label.to_string(), x, y));
        }
    };
}

/// 托盘菜单和关闭路径的开关收口：走 update_settings 同一管道（落盘 + 侧效应 + settings-changed 广播一个不少）。落盘失败向上返回：command 路径要把失败传回前端，不能吞成静默成功
pub fn set_desktop_lyric_enabled(app: &AppHandle, enabled: bool) -> Result<(), String> {
    let state = app.state::<SettingsState>();
    let updater = app.state::<crate::updater::UpdateState>();
    let patch = serde_json::json!({ "desktopLyricEnabled": enabled });
    crate::settings::update_settings_internal(app.clone(), &state, &updater, patch)
        .map(|_| ())
        .inspect_err(|e| crate::err_log!("[aux] toggle-enabled-failed {}", e))
}

/// 菜单左下角贴光标（向右上展开，任务栏通常在底部），越界按轴翻转/夹紧。全部物理像素，work_pos/work_size 是光标所在显示器的工作区
fn tray_menu_position(
    cursor: (f64, f64),
    work_pos: (f64, f64),
    work_size: (f64, f64),
    menu_size: (f64, f64),
) -> (f64, f64) {
    let mut x = cursor.0;
    let mut y = cursor.1 - menu_size.1;
    if x + menu_size.0 > work_pos.0 + work_size.0 {
        x = cursor.0 - menu_size.0;
    }
    if x < work_pos.0 {
        x = work_pos.0;
    }
    // 上方放不下（任务栏在顶部）翻到光标下方，再放不下夹回工作区底边
    if y < work_pos.1 {
        y = cursor.1;
    }
    if y + menu_size.1 > work_pos.1 + work_size.1 {
        y = work_pos.1 + work_size.1 - menu_size.1;
    }
    (x, y)
}

fn hide_tray_menu(app: &AppHandle, state: &AuxWindowState) {
    let label = AuxRole::TrayMenu.label();
    if let Some(w) = app.get_webview_window(label) {
        let _ = w.hide();
    }
    if state.phase(label) == WindowPhase::Ready {
        state.set_phase(label, WindowPhase::Hidden);
    }
}

/// 托盘右键：toggle 菜单窗。首次建窗（不显示）后按光标定位再 show + set_focus，失焦关闭依赖焦点，这是唯一主动抢焦点的辅助窗口。async：同步上下文建 WebView 死锁，caller（托盘事件回调）须 spawn
pub async fn toggle_tray_menu(app: AppHandle, cursor_x: f64, cursor_y: f64) {
    let state = app.state::<AuxWindowState>();
    // 失焦刚隐藏（点托盘图标先触发失焦 hide，click 事件随后才到）视为 toggle 关闭，不重开
    if let Ok(guard) = state.menu_hidden_at.lock() {
        if let Some(hidden_at) = *guard {
            if hidden_at.elapsed().as_millis() < TRAY_MENU_REOPEN_SUPPRESS_MS {
                return;
            }
        }
    }
    let label = AuxRole::TrayMenu.label();
    match state.phase(label) {
        WindowPhase::Ready => {
            hide_tray_menu(&app, &state);
            return;
        }
        // 首次建窗进行中：快速连点的第二次点击忽略（同 label 双 build 必有一个失败）
        WindowPhase::Creating => return,
        WindowPhase::Absent => {
            // 锁内原子转换防双 build；抢不到说明并发的另一次点击已进入建窗，本次忽略
            if !state.try_begin_creating(label) {
                return;
            }
            if let Err(e) = build_aux_window(&app, &state, AuxRole::TrayMenu) {
                state.set_phase(label, WindowPhase::Absent);
                crate::err_log!("[aux] tray-menu build failed: {}", e);
                return;
            }
        }
        WindowPhase::Hidden => {}
    }
    emit_player_window_snapshot(&app);
    let Some(window) = app.get_webview_window(label) else {
        // 相位说有窗口但句柄没了（异常销毁）：归一 Absent，下次右键重建
        crate::err_log!("[aux] tray-menu handle missing, resetting phase");
        state.set_phase(label, WindowPhase::Absent);
        return;
    };
    // 尺寸和工作区都按光标所在显示器算：窗口句柄的 scale 是它当前所在屏的，混合 DPI 多显示器时会跟光标目标屏不一致，菜单物理尺寸算错导致贴边定位越界
    let monitor = app
        .monitor_from_point(cursor_x, cursor_y)
        .ok()
        .flatten()
        .or_else(|| app.primary_monitor().ok().flatten());
    if let Some(monitor) = monitor {
        let scale = monitor.scale_factor();
        let menu_size = (
            TRAY_MENU_LOGICAL_SIZE.0 * scale,
            TRAY_MENU_LOGICAL_SIZE.1 * scale,
        );
        let area = monitor.work_area();
        let (x, y) = tray_menu_position(
            (cursor_x, cursor_y),
            (area.position.x as f64, area.position.y as f64),
            (area.size.width as f64, area.size.height as f64),
            menu_size,
        );
        let _ = window.set_position(PhysicalPosition::new(x, y));
    }
    if window.show().is_err() {
        crate::err_log!("[aux] tray-menu show failed");
        return;
    }
    if window.set_focus().is_err() {
        // 失焦收起机制依赖焦点：抢不到焦点的菜单永远不会自动关闭，立即藏回去
        crate::err_log!("[aux] tray-menu set-focus failed, hiding");
        let _ = window.hide();
        state.set_phase(label, WindowPhase::Hidden);
        return;
    }
    state.set_phase(label, WindowPhase::Ready);
    // hide 不销毁组件，前端靠这个事件重放入场动画
    use tauri::Emitter;
    let _ = app.emit_to(label, "aux:shown", ());
    dbg_log!(
        "[aux] tray-menu shown at cursor ({}, {})",
        cursor_x,
        cursor_y
    );
}

/// 失焦收起（lib.rs Focused(false) 分流入口）。记录时刻供托盘右键 toggle 判定；一次性按钮走 hide_tray_menu 不记，点完按钮马上重开菜单不该被抑制
pub fn on_tray_menu_focus_lost(app: &AppHandle) {
    let state = app.state::<AuxWindowState>();
    if state.phase(AuxRole::TrayMenu.label()) != WindowPhase::Ready {
        return;
    }
    hide_tray_menu(app, &state);
    if let Ok(mut guard) = state.menu_hidden_at.lock() {
        *guard = Some(std::time::Instant::now());
    };
}

/// 菜单窗 Rust 域动作收口：这些动作不依赖主窗口 WebView 活性（托盘是逃生通道）。
/// 窗口模式与置顶等真实动作成功后再关菜单，失败时保留；show-main 找回当前播放器窗口后关闭。
/// set-lyric-enabled 是可重复按钮（词），不关，其余一次性按钮顺带关菜单
#[tauri::command]
pub async fn tray_menu_action(
    app: AppHandle,
    state: tauri::State<'_, AuxWindowState>,
    action: String,
    value: Option<bool>,
) -> Result<(), String> {
    match action.as_str() {
        "show-main" => {
            hide_tray_menu(&app, &state);
            show_current_player_window(&app);
        }
        "set-player-window-mode" => {
            let mini = value.ok_or("set-player-window-mode 缺少 value")?;
            submit_player_window_mode(
                &app,
                if mini {
                    PlayerWindowMode::Mini
                } else {
                    PlayerWindowMode::Main
                },
            )
            .await?;
            // 托盘必须等窗口事务完成才关闭，否则失败时菜单先消失，用户只看到动作像是成功了。
            hide_tray_menu(&app, &state);
        }
        "set-player-always-on-top" => {
            let enabled = value.ok_or("set-player-always-on-top 缺少 value")?;
            set_player_always_on_top(&app, enabled)?;
            hide_tray_menu(&app, &state);
        }
        "quit" => {
            hide_tray_menu(&app, &state);
            crate::request_flush_exit(app.clone());
        }
        "set-lyric-enabled" => {
            let enabled = value.ok_or("set-lyric-enabled 缺少 value")?;
            set_desktop_lyric_enabled(&app, enabled)?;
        }
        "set-lyric-locked" => {
            let locked = value.ok_or("set-lyric-locked 缺少 value")?;
            hide_tray_menu(&app, &state);
            set_desktop_lyric_locked(&app, locked)?;
        }
        "hide" => hide_tray_menu(&app, &state),
        other => return Err(format!("未知托盘菜单动作: {}", other)),
    }
    Ok(())
}

pub fn set_desktop_lyric_locked(app: &AppHandle, locked: bool) -> Result<(), String> {
    let state = app.state::<SettingsState>();
    let updater = app.state::<crate::updater::UpdateState>();
    let patch = serde_json::json!({ "desktopLyricLocked": locked });
    crate::settings::update_settings_internal(app.clone(), &state, &updater, patch)
        .map(|_| ())
        .inspect_err(|e| crate::err_log!("[aux] toggle-locked-failed {}", e))
}

#[cfg(test)]
mod tests {
    use super::{
        desktop_lyric_height, desktop_lyric_logical_width_from, tray_menu_position,
        DESKTOP_LYRIC_MIN_WIDTH, TRAY_MENU_LOGICAL_SIZE,
    };

    #[test]
    fn desktop_lyric_width_uses_seventy_five_percent_of_logical_work_area() {
        assert_eq!(desktop_lyric_logical_width_from(1920.0, None), 1440.0);
        assert_eq!(desktop_lyric_logical_width_from(2560.0 / 1.5, None), 1280.0);
    }

    #[test]
    fn desktop_lyric_width_prefers_configured_and_clamps_to_bounds() {
        assert_eq!(desktop_lyric_logical_width_from(1920.0, Some(900)), 900.0);
        // 小显示器上旧设置超宽：夹到工作区整宽
        assert_eq!(desktop_lyric_logical_width_from(1000.0, Some(2000)), 1000.0);
        // 低于最小值兜底到 DESKTOP_LYRIC_MIN_WIDTH
        assert_eq!(
            desktop_lyric_logical_width_from(1920.0, Some(300)),
            DESKTOP_LYRIC_MIN_WIDTH
        );
    }

    #[test]
    fn desktop_lyric_height_scales_with_font_size() {
        // 双行行高 + padding 余量：32px 字号约 152，64px 字号约 234，两行永不重叠
        assert_eq!(desktop_lyric_height(32), 152.0);
        assert_eq!(desktop_lyric_height(64), 234.0);
    }

    #[test]
    fn tray_menu_position_opens_up_right_and_flips_at_edges() {
        let work = ((0.0, 0.0), (1920.0, 1040.0));
        let menu = TRAY_MENU_LOGICAL_SIZE;
        // 常规：任务栏底部右下角托盘，菜单左下角贴光标向右上展开
        assert_eq!(
            tray_menu_position((1700.0, 1030.0), work.0, work.1, menu),
            (1700.0, 790.0)
        );
        // 光标贴右边缘：水平翻到光标左侧
        assert_eq!(
            tray_menu_position((1900.0, 1030.0), work.0, work.1, menu),
            (1702.0, 790.0)
        );
        // 任务栏在顶部（光标 y 小）：上方放不下翻到光标下方
        assert_eq!(
            tray_menu_position((800.0, 10.0), work.0, work.1, menu),
            (800.0, 10.0)
        );
        // 窄工作区右溢出翻转后越过左边：x 夹回工作区左边
        let narrow = ((0.0, 0.0), (250.0, 1040.0));
        assert_eq!(
            tray_menu_position((100.0, 1030.0), narrow.0, narrow.1, menu),
            (0.0, 790.0)
        );
        // 非零原点显示器（副屏在主屏左侧）不越界
        let side = ((-1920.0, 0.0), (1920.0, 1040.0));
        assert_eq!(
            tray_menu_position((-100.0, 1030.0), side.0, side.1, menu),
            (-298.0, 790.0)
        );
    }
}
