mod audio;
mod commands;
pub mod debug_log;
mod download_credentials;
mod hls;
mod music;
mod overlay_windows;
mod paths;
mod platform;
mod plugins;
mod settings;
mod updater;

use commands::appdata::{backup_app_data, get_app_data, save_app_data, AppDataGuard};
use commands::background::{import_background_image, resolve_background_image};
use commands::bpm::{
    analyze_bpm, analyze_bpm_url, cancel_bpm, clear_bpm_cache, get_bpm_cache_info, get_cache_dir, BpmCache,
};
use commands::files::{
    cancel_download, delete_downloaded_file, delete_managed_lyric, download_song,
    get_downloaded_file, import_managed_lyric, pause_download, read_lyric_files,
    read_managed_lyric_bundle, resume_download, DownloadManager,
};
use commands::external_video::{
    cancel_external_video, clear_sniffer_profile, download_external_video, probe_video_sources,
    sniff_page_for_video, ExternalVideoDownloads, SniffedHeaders,
};
use download_credentials::{
    delete_download_credential, list_download_credentials, set_download_credential,
};
use commands::library::{get_cover_art, get_track_metadata, scan_music_directory};
use commands::media::get_media_extensions;
use commands::mv_verify::{
    mv_video_digest, mv_video_digest_cancel, mv_video_is_verified, mv_video_mark_verified,
    MvDigestTasks, MvVerifyCache,
};
use debug_log::{frontend_debug_log, frontend_error_log};
use overlay_windows::{
    get_player_window_mode, player_window_mode_ready, set_player_window_mode, tray_menu_action,
    AuxWindowState,
};
use plugins::bridge::{
    plugin_call, plugin_commit_install, plugin_icon, plugin_list, plugin_logout,
    plugin_preview_install_from_file, plugin_preview_install_from_url, plugin_set_enabled,
    plugin_take_reset_notices, plugin_uninstall,
};
use settings::{get_session, get_settings, save_session, update_settings, SettingsState};
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{tray::TrayIconBuilder, Manager, WindowEvent};
use updater::{
    cancel_update, check_for_updates, get_emergency_notice, get_update_status,
    restart_for_update, UpdateState,
};

const PRESETS: &[(u32, u32)] = &[(3840, 2160), (2560, 1440), (1920, 1080), (1280, 720)];

const MIN_WIDTH: u32 = 1024;
const MIN_HEIGHT: u32 = 685;

// 高频读缓存：关窗事件 handler 在 tao 事件循环内同步读，不能等锁。持久化真源在 settings.rs 的 AppSettings，update_settings 落盘后同步刷新这里
pub(crate) static MINIMIZE_TO_TRAY: AtomicBool = AtomicBool::new(false);
static EXIT_REQUESTED: AtomicBool = AtomicBool::new(false);
static EXIT_FINALIZED: AtomicBool = AtomicBool::new(false);

pub(crate) fn exit_requested() -> bool {
    EXIT_REQUESTED.load(Ordering::Acquire)
}

/// 日志目录路径（"打开日志目录"按钮用：读取类故障引导用户拿 debug.log 反馈）
#[tauri::command]
fn get_logs_dir(paths: tauri::State<'_, paths::AppPaths>) -> String {
    paths.logs.to_string_lossy().to_string()
}

/// 前端 flush 完成后的退出回执（见 request_flush_exit）
#[tauri::command]
fn exit_app(app: tauri::AppHandle, updater: tauri::State<'_, UpdateState>) {
    exit_or_install(&app, &updater);
}

fn exit_or_install(app: &tauri::AppHandle, updater: &UpdateState) {
    // 前端回执与 10 秒兜底可能同时到达；只有一个线程可以真正退出或启动安装器。
    if EXIT_FINALIZED.swap(true, Ordering::AcqRel) {
        return;
    }
    let automatic_updates_enabled = app
        .state::<SettingsState>()
        .snapshot()
        .automatic_updates_enabled;
    let relaunch = updater.take_restart_requested();
    // 普通已验签更新已暂存到磁盘，正常退出不拉起安装器，等下次启动自动安装；紧急补丁与用户点“立即重启”才当场安装
    if !relaunch && !updater.has_emergency_pending() {
        app.exit(0);
        return;
    }
    match updater.install_pending(app, automatic_updates_enabled, relaunch) {
        Ok(true) => {}
        Ok(false) => app.exit(0),
        Err(_) => app.exit(1),
    }
}

fn spawn_final_exit_watchdog() {
    std::thread::spawn(|| {
        std::thread::sleep(std::time::Duration::from_secs(30));
        // 安装器写盘或 AV 扫描若永久卡住，进程仍必须有最终退出边界。
        std::process::exit(1);
    });
}

/// 统一退出入口：先让前端 flush（防抖中的 session/MV 等数据落盘）再退。
/// 通知前端 → 前端 flushAll() → invoke exit_app；10 秒兜底强退，webview 卡死也不悬挂进程。
/// 关窗（非托盘模式）与托盘"退出"菜单都走这里，用前端 onCloseRequested 的话托盘退出路径走不到窗口事件，会漏一条不 flush 的退出路径
pub(crate) fn request_flush_exit(app: tauri::AppHandle) {
    use tauri::Emitter;
    // 关窗和托盘退出可能被连续触发；只允许第一条请求启动 flush 与兜底计时
    if EXIT_REQUESTED.swap(true, Ordering::AcqRel) {
        return;
    }
    // 先停声：前端 flush 要一会儿，期间歌不该还在响。之后引擎拒绝新的播放
    if let Some(engine) = app.try_state::<audio::commands::AudioEngine>() {
        engine.silence_for_exit();
    }
    // 只向主窗口发送 flush 事件：辅助窗口不注册退出监听、不参与 flush 链、不调 exit_app
    if app.emit_to("main", "app-flush-exit", ()).is_err() {
        // emit 失败 = webview 已死，没有可 flush 的前端；仍安装已验签的待处理更新。
        spawn_final_exit_watchdog();
        let updater = app.state::<UpdateState>();
        exit_or_install(&app, &updater);
        return;
    }
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(10));
        // 正常流程此时进程已由 exit_app 结束；还活着说明前端卡死。无法再等待前端 flush，但紧急补丁已通过双重验签，不能在兜底路径被跳过。
        let updater = app.state::<UpdateState>();
        spawn_final_exit_watchdog();
        exit_or_install(&app, &updater);
    });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // 单实例互斥抢在一切插件初始化和 bootstrap 写操作之前；已有实例在跑时这里直接退出进程
    platform::claim_single_instance();
    // WebView 环境变量要在 Builder 建主窗口之前设好
    platform::configure_webview_env();

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            scan_music_directory,
            get_track_metadata,
            get_cover_art,
            get_media_extensions,
            read_lyric_files,
            read_managed_lyric_bundle,
            import_managed_lyric,
            delete_managed_lyric,
            get_settings,
            update_settings,
            get_session,
            save_session,
            get_app_data,
            backup_app_data,
            save_app_data,
            import_background_image,
            resolve_background_image,
            probe_video_sources,
            sniff_page_for_video,
            download_external_video,
            cancel_external_video,
            clear_sniffer_profile,
            list_download_credentials,
            set_download_credential,
            delete_download_credential,
            mv_video_digest,
            mv_video_digest_cancel,
            mv_video_is_verified,
            mv_video_mark_verified,
            frontend_debug_log,
            frontend_error_log,
            platform::update_thumbbar_playing,
            platform::update_media_controls,
            analyze_bpm,
            analyze_bpm_url,
            cancel_bpm,
            clear_bpm_cache,
            get_bpm_cache_info,
            get_cache_dir,
            download_song,
            pause_download,
            resume_download,
            cancel_download,
            get_downloaded_file,
            delete_downloaded_file,
            get_update_status,
            check_for_updates,
            cancel_update,
            restart_for_update,
            get_emergency_notice,
            get_logs_dir,
            platform::needs_frame_pump,
            exit_app,
            tray_menu_action,
            set_player_window_mode,
            get_player_window_mode,
            player_window_mode_ready,
            plugin_list,
            plugin_take_reset_notices,
            plugin_icon,
            plugin_preview_install_from_file,
            plugin_preview_install_from_url,
            plugin_commit_install,
            plugin_set_enabled,
            plugin_uninstall,
            plugin_logout,
            plugin_call,
            audio::commands::audio_play,
            audio::commands::audio_resume,
            audio::commands::audio_pause,
            audio::commands::audio_seek,
            audio::commands::audio_stop,
            audio::commands::audio_set_volume,
            audio::commands::audio_set_fade,
            audio::commands::audio_arm_next,
            audio::commands::audio_prepare,
            audio::commands::audio_release_prepared,
            audio::commands::audio_drop_prepared,
            audio::commands::audio_release_file,
            audio::commands::audio_snapshot,
        ])
        .setup(|app| {
            let app_data_dir = app
                .path()
                .app_data_dir()
                .expect("failed to get app data dir");

            // 数据目录七分区（config/data/session/credentials/cache/logs/downloads），同时一次性迁移旧顶层文件，详见 paths.rs
            let app_paths = paths::AppPaths::new(app_data_dir);
            let partitions_ready = app_paths.ensure_dirs();

            // 启动写入自检：基础写入不正常就拒绝启动。探针覆盖七分区；失败时原生对话框是唯一可靠通道（日志可能同盘不可写），此时窗口尚未显示，直接退出无害。
            let self_check_result = partitions_ready
                .map_err(|e| format!("创建数据目录失败: {}", e))
                .and_then(|_| app_paths.self_check());
            if let Err(reason) = self_check_result {
                use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
                app.dialog()
                    .message(format!(
                        "应用数据目录不可写：\n{}\n\n请检查磁盘空间或文件夹权限后重新启动。",
                        reason
                    ))
                    .title("HydrogenMusic 无法启动")
                    .kind(MessageDialogKind::Error)
                    .blocking_show();
                std::process::exit(1);
            }

            app_paths.migrate_legacy_files();
            app_paths.clean_orphan_tmp();

            debug_log::init(&app_paths.logs);

            // 加载设置（持久化真源）并刷新 Atomic 高频读缓存；安装失败标记在 updater 域独立文件，生命周期在 UpdateState::new 内管理
            let settings_state = SettingsState::load(&app_paths.config);
            let settings_snapshot = settings_state.snapshot();
            settings::refresh_runtime_caches(&settings_snapshot);
            debug_log::report_status();
            crate::dbg_log!("[app] startup initialized");
            let effective_download_dir = if settings_snapshot.download_dir.is_empty() {
                app_paths.downloads.clone()
            } else {
                std::path::PathBuf::from(&settings_snapshot.download_dir)
            };
            app.manage(settings_state);
            let updater_public_key = app
                .config()
                .plugins
                .0
                .get("updater")
                .and_then(|config| config.get("pubkey"))
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default();
            let update_state = UpdateState::new(
                app_paths.session.clone(),
                app_paths.data.clone(),
                app_paths.config.clone(),
                updater_public_key,
            );
            // 上次验签后暂存的安装包在下次启动进入主界面前自动安装；安装器拉起后当前进程退出，主窗口始终不显示
            if update_state.start_staged_update_if_ready(&app.handle().clone()) {
                app.manage(update_state);
                app.handle().exit(0);
                return Ok(());
            }
            app.manage(update_state);

            // 插件宿主。验签公钥与 updater 共用同一把，从运行时配置读，不另存常量。load() 只读包、解析、现算验签，不起任何线程；actor 等到插件真被调用时才建，所以已装插件数量不会拖慢启动
            let plugin_registry = plugins::registry::PluginRegistry::load(
                &app_paths.data,
                &app_paths.credentials,
                updater::decode_updater_public_key(updater_public_key),
            );
            app.manage(plugin_registry);

            let bpm_cache = BpmCache::new(app_paths.data.clone(), app_paths.cache.clone());
            app.manage(bpm_cache);
            // 离线 MV 导入校验白名单（cache 分区，清缓存即失效，重导入才重新校验）
            app.manage(MvVerifyCache::new(app_paths.cache.clone()));
            // 离线 MV 摘要任务的 per-task 取消旗标表
            app.manage(MvDigestTasks::default());
            app.manage(DownloadManager::new(
                app_paths.data.clone(),
                &effective_download_dir,
            ));
            app.manage(AuxWindowState::default());
            // 外链下载的按域名凭证。值只在 Rust 侧，前端拿得到的只有"哪个域配了哪些头名"
            app.manage(download_credentials::DownloadCredentials::load(
                &app_paths.credentials,
            ));
            // 外链视频下载的闸门与取消旗标表。与歌曲下载各走各的，互不堵塞
            app.manage(ExternalVideoDownloads::new());
            // 嗅探时页面自己带的请求头，下载复用。只在 Rust 侧，不出前端
            app.manage(SniffedHeaders::new());

            // appdata 会话写禁守卫：读取失败的文件本会话拒绝写回（见 appdata.rs）
            app.manage(AppDataGuard::default());

            // 原生播放引擎：这里只起引擎线程，输出设备等第一次真要放歌或预载时才打开
            app.manage(audio::commands::AudioEngine::start(app.handle().clone()));

            // 上次会话的窗口尺寸（session.json 由前端整包维护，Rust 只读这两个键）
            let session = settings::read_session_value(&app_paths);
            let saved_size = session["windowWidth"]
                .as_u64()
                .zip(session["windowHeight"].as_u64());
            app.manage(app_paths);

            let window = app
                .get_webview_window("main")
                .expect("main window not found");

            // 平台层的窗口样式调优，要在 show 之前
            platform::prepare_main_window(&window);

            if let Some(monitor) = window.current_monitor().ok().flatten() {
                let mon_w = monitor.size().width;
                let mon_h = monitor.size().height;

                // 优先恢复上次会话的窗口尺寸（需在显示器范围内），否则按分辨率选预设
                let (win_w, win_h) = saved_size
                    .map(|(w, h)| (w as u32, h as u32))
                    .filter(|&(w, h)| w >= MIN_WIDTH && h >= MIN_HEIGHT && w <= mon_w && h <= mon_h)
                    .unwrap_or_else(|| {
                        PRESETS
                            .iter()
                            .find(|&&(pw, ph)| pw < mon_w && ph < mon_h)
                            .copied()
                            .unwrap_or((MIN_WIDTH, MIN_HEIGHT))
                    });

                let _ = window.set_size(tauri::PhysicalSize::new(
                    win_w.max(MIN_WIDTH),
                    win_h.max(MIN_HEIGHT),
                ));
            }

            let _ = window.center();
            let _ = window.set_always_on_top(settings_snapshot.player_always_on_top);
            let _ = window.show();

            // 系统托盘：不挂原生 Menu，右键弹自绘菜单窗（overlay tray-menu）。左键单击显示主窗口，右键 toggle 菜单；菜单窗建窗含 WebView，必须 spawn 出事件回调
            let Some(icon) = app.default_window_icon().cloned() else {
                crate::err_log!("[tray] 主窗口图标缺失，无法创建托盘");
                return Err("主窗口未配置图标，无法创建托盘".into());
            };
            TrayIconBuilder::new()
                .icon(icon)
                .tooltip("HydrogenMusic")
                .on_tray_icon_event(|tray, event| {
                    if let tauri::tray::TrayIconEvent::Click {
                        button,
                        button_state,
                        position,
                        ..
                    } = event
                    {
                        if button_state != tauri::tray::MouseButtonState::Up {
                            return;
                        }
                        match button {
                            tauri::tray::MouseButton::Left => {
                                overlay_windows::restore_main_player_window(tray.app_handle());
                            }
                            tauri::tray::MouseButton::Right => {
                                let app = tray.app_handle().clone();
                                tauri::async_runtime::spawn(async move {
                                    overlay_windows::toggle_tray_menu(app, position.x, position.y)
                                        .await;
                                });
                            }
                            _ => {}
                        }
                    }
                })
                .build(app)?;

            // 启动恢复悬浮窗（enabled 时延迟建窗）+ 位置持久化 worker
            overlay_windows::init_at_startup(app.handle(), &settings_snapshot);

            // 平台层的系统集成（任务栏缩略图按钮、音量合成器会话标签），要在 show 与托盘之后
            platform::attach_main_window(&window, app.handle());

            Ok(())
        })
        .on_window_event(|window, event| {
            let label = window.label();
            let aux_state = window.app_handle().state::<AuxWindowState>();
            match event {
                WindowEvent::CloseRequested { api, .. } => {
                    if aux_state.is_aux_label(label) {
                        api.prevent_close();
                        overlay_windows::on_aux_close_requested(window.app_handle(), label);
                    } else if label == "main" {
                        if MINIMIZE_TO_TRAY.load(Ordering::Relaxed) {
                            api.prevent_close();
                            let _ = window.hide();
                        } else {
                            api.prevent_close();
                            request_flush_exit(window.app_handle().clone());
                        }
                    }
                    // 未知 label 的窗口放行默认 close，不走退出链
                }
                // 位置持久化：handler 只 send 进 channel，防抖落盘在 worker 线程，别阻塞事件循环
                WindowEvent::Moved(pos) if aux_state.is_aux_label(label) => {
                    overlay_windows::on_aux_moved(window.app_handle(), label, pos.x, pos.y);
                }
                // 托盘菜单弱存在：点菜单外任意处（失焦）自动收起。hide 是窗口操作零文件 IO
                WindowEvent::Focused(false) if label == "tray-menu" => {
                    overlay_windows::on_tray_menu_focus_lost(window.app_handle());
                }
                _ => {}
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            match event {
                // 事件循环就绪：平台层要赶在首条消息派发前装好窗口过程（任务栏缩略图按钮等）
                tauri::RunEvent::Ready => platform::on_event_loop_ready(),
                // 退出时停掉播放引擎（输出流与解码线程），再让平台层正规释放它的系统资源（COM 对象等）
                tauri::RunEvent::Exit => {
                    if let Some(engine) = app_handle.try_state::<audio::commands::AudioEngine>() {
                        engine.shutdown();
                    }
                    platform::shutdown();
                }
                _ => {}
            }
        });
}
