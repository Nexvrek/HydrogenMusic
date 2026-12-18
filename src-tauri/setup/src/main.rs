//! HydrogenMusic 安装管理器。同一个 exe 三种身份：带 payload 的发布文件（安装 / 更新）、装进安装目录的那份（卸载入口）、以及 NSIS 模板与 updater 直接调用时的透传。
//! NSIS 仍然干全部实事（复制文件、注册表、快捷方式、删除），这里只负责问用户、显示进度、事后核对。
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(not(windows))]
compile_error!("hydrogen-setup 只在 Windows 上有意义：它包装的是 NSIS 安装包");

mod categories;
mod commands;
mod fileinfo;
mod install;
mod log;
mod mode;
mod native;
mod nsis;
mod payload;
mod process;
mod registry;
mod shortcut;
mod single;
mod uninstall;

use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use commands::{SetupState, UiMode};
use mode::Mode;
use tauri::{Emitter, Manager};

const TITLE: &str = "HydrogenMusic 安装管理器";
const UPDATE_MUTEX_WAIT: Duration = Duration::from_secs(60);

fn main() {
    let cmdline = mode::raw_command_line();
    let exe = match std::env::current_exe() {
        Ok(path) => path,
        Err(e) => fatal(&format!("读取自身路径失败: {e}")),
    };
    let image = match std::fs::read(&exe) {
        Ok(bytes) => bytes,
        Err(e) => fatal(&format!("读取自身文件失败: {e}")),
    };
    // 先只定位不校验：verify 模式要把校验结果打到 stdout 而不是弹框；头坏了也先按"带 payload"分派，让 extract 报出真实原因
    let has_payload = !matches!(payload::locate(&image), Ok(None));
    let mode = mode::classify(&cmdline, has_payload);
    log::log(format!("start mode={mode:?} exe={} cmdline={cmdline}", exe.display()));

    if let Mode::VerifyPayload = mode {
        // 构建脚本用：只走 stdout / 退出码，不弹任何框
        match payload::extract(&image) {
            Ok(Some(bytes)) => {
                println!("payload ok: {} bytes", bytes.len());
                std::process::exit(0);
            }
            Ok(None) => {
                eprintln!("no payload");
                std::process::exit(2);
            }
            Err(error) => {
                eprintln!("payload invalid: {error}");
                std::process::exit(2);
            }
        }
    }

    let payload = match payload::extract(&image) {
        Ok(found) => found.map(|bytes| bytes.to_vec()),
        Err(error) => fatal(&format!("内嵌安装包校验失败：{error}。请重新下载安装包。")),
    };

    match mode {
        Mode::VerifyPayload => unreachable!("已在上面处理"),
        Mode::NoPayload => {
            native::message_box(
                TITLE,
                "这是 HydrogenMusic 的安装管理器。要卸载请打开 Windows 设置 → 应用 → HydrogenMusic → 卸载。",
                false,
            );
            std::process::exit(0);
        }
        Mode::Unsupported(tail) => {
            log::log(format!("unsupported args: {tail}"));
            native::message_box(TITLE, &format!("不支持的参数：{tail}"), true);
            std::process::exit(2);
        }
        Mode::UninstallPassthrough { raw_tail } => {
            let uninstaller = exe
                .parent()
                .map(|dir| dir.join(install::UNINSTALLER_EXE))
                .unwrap_or_default();
            if !uninstaller.is_file() {
                // 退出码 2：模板把 1 当"用户取消"静默吞掉，2 才会弹"无法卸载"
                log::log(format!("uninstall passthrough: {} missing", uninstaller.display()));
                std::process::exit(2);
            }
            let command = nsis::passthrough(&uninstaller, &raw_tail);
            log::log(format!("uninstall passthrough: {}", command.display()));
            std::process::exit(command.run().unwrap_or(2));
        }
        Mode::NsisPassthrough { raw_tail } => {
            let Some(bytes) = &payload else {
                fatal("自身没有内嵌安装包");
            };
            std::process::exit(passthrough_installer(bytes, &raw_tail));
        }
        Mode::InstallUi => {
            let code = run_ui(UiMode::Install, image, payload, None, false);
            std::process::exit(code);
        }
        Mode::UpdateUi { raw_tail, app_args } => {
            let code = run_ui(UiMode::Update { app_args }, image, payload, Some(raw_tail), false);
            std::process::exit(code);
        }
        Mode::UninstallUi => {
            // 就在安装目录原地跑；开跑 NSIS 之前 uninstall.rs 会把自身改名挪走
            let code = run_ui(UiMode::Uninstall, image, None, None, true);
            std::process::exit(code);
        }
    }
}

fn fatal(message: &str) -> ! {
    log::log(format!("fatal: {message}"));
    native::message_box(TITLE, message, true);
    std::process::exit(2);
}

/// 释放 payload 后把参数原样交给 NSIS，等它退出，同码退出（无 UI）
fn passthrough_installer(bytes: &[u8], raw_tail: &str) -> i32 {
    let installer = match install::extract_payload(bytes) {
        Ok(path) => path,
        Err(error) => fatal(&error),
    };
    let command = nsis::passthrough(&installer, raw_tail);
    log::log(format!("installer passthrough: {}", command.display()));
    let code = command.run().unwrap_or(2);
    let _ = std::fs::remove_file(&installer);
    code
}

/// 卸载 UI 拿到 Mutex 之后清上一次的残留：除日志之外的都删（释放过的 NSIS、上次挪过来的壳、上次的 WebView 数据目录）
fn clean_temp_residue() {
    let Ok(entries) = std::fs::read_dir(log::temp_root()) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path == log::log_path() {
            continue;
        }
        let result = if path.is_dir() {
            std::fs::remove_dir_all(&path)
        } else {
            std::fs::remove_file(&path)
        };
        if let Err(e) = result {
            log::log(format!("residue {} not removed: {e}", path.display()));
        }
    }
}

/// 画不出窗口时各模式的退路：安装跑原生 NSIS 界面（它自己会拉 WebView2 bootstrapper），更新把 updater 的参数原样透传（灰色 passive 窗照旧），卸载直接开 uninstall.exe 的原生界面
fn fallback_without_ui(mode: &UiMode, payload: Option<&[u8]>, update_raw_tail: Option<&str>) -> i32 {
    match mode {
        UiMode::Install => passthrough_installer(payload.unwrap_or_default(), ""),
        UiMode::Update { .. } => {
            passthrough_installer(payload.unwrap_or_default(), update_raw_tail.unwrap_or_default())
        }
        UiMode::Uninstall => {
            let Some((_, dir)) = commands::valid_installation() else {
                native::message_box(TITLE, "没有找到 HydrogenMusic 的安装记录。", true);
                return 2;
            };
            let command = nsis::passthrough(&dir.join(install::UNINSTALLER_EXE), "");
            log::log(format!("uninstall fallback: {}", command.display()));
            command.run().unwrap_or(2)
        }
    }
}

/// 三种 UI 模式的公共入口。返回进程退出码
fn run_ui(
    mode: UiMode,
    image: Vec<u8>,
    payload: Option<Vec<u8>>,
    update_raw_tail: Option<String>,
    clean_residue: bool,
) -> i32 {
    let is_update = matches!(mode, UiMode::Update { .. });

    if tauri::webview_version().is_err() {
        log::log("webview2 missing, falling back to native NSIS");
        return fallback_without_ui(&mode, payload.as_deref(), update_raw_tail.as_deref());
    }

    let wait = if is_update { Some(UPDATE_MUTEX_WAIT) } else { None };
    match single::acquire(wait) {
        single::Acquire::Acquired => {}
        single::Acquire::Busy => {
            log::log("mutex busy");
            let text = if is_update {
                "另一个安装管理器窗口还开着，这次更新没有安装。关闭它之后重新启动并退出 HydrogenMusic 即可重新安装；否则下次启动会按“更新未安装”停用本版本的自动更新。"
            } else {
                "已有一个安装管理器在运行，请先关闭它。"
            };
            native::message_box(TITLE, text, true);
            return 1;
        }
        single::Acquire::Failed(error) => fatal(&format!("单实例保护初始化失败: {error}")),
    }

    if clean_residue {
        clean_temp_residue();
    }

    // 更新模式：目标目录与旧版本号在跑 NSIS 之前定死，标题与校验都对着快照，不存在"跑完再读注册表自证成功"
    let (update_dir, update_from_version) = if is_update {
        let dir = commands::resolve_update_dir();
        let from = registry::uninstall_record().and_then(|record| record.display_version);
        log::log(format!(
            "update: target dir {} from {}",
            dir.display(),
            from.as_deref().unwrap_or("?")
        ));
        (Some(dir), from)
    } else {
        (None, None)
    };

    // 版本号真源是 tauri.conf.json 指向的 package.json，编译进 context
    let context = tauri::generate_context!();
    let version = context.package_info().version.to_string();
    let relaunch = matches!(mode, UiMode::Update { .. })
        && std::env::var("HM_UPDATE_RELAUNCH").ok().as_deref() == Some("1");
    let state = Arc::new(SetupState::new(
        mode,
        version,
        image,
        payload,
        update_dir,
        update_from_version,
        relaunch,
    ));
    let webview_dir = log::temp_root().join("webview");
    let webview_dir_for_window = webview_dir.clone();
    let build = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(state.clone())
        .invoke_handler(tauri::generate_handler![
            commands::setup_bootstrap,
            commands::setup_pick_dir,
            commands::setup_check_running,
            commands::setup_run_install,
            commands::setup_run_update,
            commands::setup_run_uninstall,
            commands::setup_launch_app,
            commands::setup_open_log,
            commands::setup_open_dir,
            commands::setup_exit,
        ])
        .setup(move |app| {
            let state = commands::state_of(app.handle());
            // 窗口不在 tauri.conf.json 里声明：那样 tauri 会把 WebView2 数据目录强制落到 %LOCALAPPDATA%\<identifier>，壳不该在那里留东西。建窗失败不能用 ? 往外抛，tauri 对 setup 返回 Err 是直接 panic，记个标记让事件循环退出，run_return 之后按模式走退路
            let window = tauri::WebviewWindowBuilder::new(
                app,
                "main",
                tauri::WebviewUrl::App("setup.html".into()),
            )
            .title("HydrogenMusic")
            .inner_size(720.0, 460.0)
            .decorations(false)
            .resizable(false)
            .maximizable(false)
            .center()
            .data_directory(webview_dir_for_window.clone())
            .build();
            if let Err(error) = window {
                log::log(format!("window build failed: {error}"));
                state.window_failed.store(true, Ordering::SeqCst);
                app.handle().exit(0);
                return Ok(());
            }
            if matches!(state.mode, UiMode::Update { .. }) {
                commands::start_update(app.handle(), state);
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                // × 与 Alt+F4 都走同一个收口：进行中不许退，告诉前端一声
                api.prevent_close();
                let state = commands::state_of(window.app_handle());
                if let Err(reason) = commands::request_exit(window.app_handle(), &state) {
                    let _ = window.emit("setup-exit-blocked", reason);
                }
            }
        })
        .build(context);

    let app = match build {
        Ok(app) => app,
        Err(e) => {
            log::log(format!("tauri build failed: {e}"));
            return fallback_without_ui(
                &state.mode,
                state.payload.as_deref(),
                update_raw_tail.as_deref(),
            );
        }
    };
    let code = app.run_return(|_, _| {});

    if state.window_failed.load(Ordering::SeqCst) {
        return fallback_without_ui(
            &state.mode,
            state.payload.as_deref(),
            update_raw_tail.as_deref(),
        );
    }

    // 收尾：WebView2 子进程异步退，目录撞锁就算了，下次卸载 UI 拿到 Mutex 后会清；卸载模式挪到 %TEMP% 的自身也留给下次清，不自删，那是杀软盯的动作
    if let Err(e) = std::fs::remove_dir_all(&webview_dir) {
        log::log(format!("webview dir not removed: {e}"));
    }
    code
}
