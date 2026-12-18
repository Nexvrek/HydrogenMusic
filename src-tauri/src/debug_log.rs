// 调试日志模块。终端输出：编译期 TERMINAL_DEBUG 开关（开发用）；文件输出：运行时用户可控（设置页"开发相关"→"调试日志输出"）。两者共用同一个 dbg_log! 宏入口

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};

const VERSION: &str = env!("CARGO_PKG_VERSION");
const MAX_FRONTEND_MESSAGE_CHARS: usize = 2_000;
const MAX_LOG_BYTES: u64 = 5 * 1024 * 1024;

/// 终端调试开关（编译期常量，开发时手动改 true，提交前改回 false）
pub const TERMINAL_DEBUG: bool = false;

/// 文件调试开关（运行时由用户在设置页控制）
static FILE_DEBUG: AtomicBool = AtomicBool::new(false);

/// 日志文件所在目录
static LOG_DIR: OnceLock<PathBuf> = OnceLock::new();
static LOG_WRITE_LOCK: Mutex<()> = Mutex::new(());

pub fn init(log_dir: &Path) {
    let _ = LOG_DIR.set(log_dir.to_path_buf());
}

pub fn report_status() {
    // 启动时无条件输出所有调试通道状态，方便排查"开了没记录"或"没开想看"
    println!("═══ 调试通道状态 ═══");
    println!("  后端终端输出: {}", if TERMINAL_DEBUG { "开启" } else { "关闭" });
    println!("  后端文件输出: {}", if FILE_DEBUG.load(Ordering::Relaxed) { "开启" } else { "关闭（设置页可开）" });
    println!("  前端控制台:   见 DevTools（由 src/utils/debug.ts DEBUG 常量控制）");
    println!("═══════════════════");
}

pub fn set_file_debug(enabled: bool) {
    FILE_DEBUG.store(enabled, Ordering::Relaxed);
}

pub fn get_file_debug() -> bool {
    FILE_DEBUG.load(Ordering::Relaxed)
}

/// 核心文件写入（拿锁、按大小轮转、时间戳、追加），调用方决定是否写
fn write_file_line(msg: &str) -> Result<(), String> {
    let _guard = LOG_WRITE_LOCK
        .lock()
        .map_err(|_| "日志写入锁不可用".to_string())?;
    let dir = LOG_DIR.get().ok_or("日志目录尚未初始化")?;
    let log_path = dir.join("debug.log");
    if std::fs::metadata(&log_path)
        .is_ok_and(|metadata| metadata.len() >= MAX_LOG_BYTES)
    {
        let rotated = dir.join("debug.log.1");
        match std::fs::remove_file(&rotated) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(format!("删除旧日志备份失败: {}", error)),
        }
        std::fs::rename(&log_path, rotated)
            .map_err(|error| format!("轮转日志失败: {}", error))?;
    }
    let timestamp = chrono::Local::now().format("%Y-%m-%d %H:%M:%S");
    let line = format!("[{}] [{}] {}\n", VERSION, timestamp, msg);
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)
        .map_err(|error| format!("打开日志失败: {}", error))?;
    file.write_all(line.as_bytes())
        .map_err(|error| format!("写入日志失败: {}", error))
}

/// 统一日志输出，根据两个开关分别写终端和/或文件
pub fn log(msg: &str) -> Result<(), String> {
    if TERMINAL_DEBUG {
        println!("{}", msg);
    }
    if FILE_DEBUG.load(Ordering::Relaxed) {
        write_file_line(msg)?;
    }
    Ok(())
}

/// 错误级日志：致命/故障类节点专用，绕过"调试日志输出"开关始终落盘。
/// UI 只负责提醒用户，排查依据必须落 err 日志，两者配对出现。
/// 只用于启动读取失败、持久化失败、安装失败链、凭证故障等故障节点，普通调试详情仍走 dbg_log! 受开关控制。内容同样遵守脱敏纪律。
pub fn log_error(msg: &str) -> Result<(), String> {
    if TERMINAL_DEBUG {
        eprintln!("[ERR] {}", msg);
    }
    write_file_line(&format!("[ERR] {}", msg))
}

fn sanitize_frontend_message(message: &str) -> String {
    message
        .chars()
        .map(|ch| if matches!(ch, '\r' | '\n' | '\t') { ' ' } else { ch })
        .take(MAX_FRONTEND_MESSAGE_CHARS)
        .collect()
}

/// 前端媒体与启动链路的低频诊断入口。是否实际落盘仍由 FILE_DEBUG 决定。
#[tauri::command]
pub async fn frontend_debug_log(message: String) -> Result<(), String> {
    let message = sanitize_frontend_message(&message);
    if message.is_empty() {
        return Ok(());
    }
    log(&format!("[frontend] {}", message))
}

/// 前端错误级日志入口：故障类节点专用，绕过调试开关始终落盘。
#[tauri::command]
pub async fn frontend_error_log(message: String) -> Result<(), String> {
    let message = sanitize_frontend_message(&message);
    if message.is_empty() {
        return Ok(());
    }
    log_error(&format!("[frontend] {}", message))
}

/// 统一调试日志宏
#[macro_export]
macro_rules! dbg_log {
    ($($arg:tt)*) => {{
        // 编译期短路：两个开关都关时完全零开销
        if $crate::debug_log::TERMINAL_DEBUG || $crate::debug_log::get_file_debug() {
            let _ = $crate::debug_log::log(&format!($($arg)*));
        }
    }};
}

/// 错误级日志宏：无条件落盘（绕过调试开关），只用于致命/故障类节点。与用户可见的 UI 错误提示配对使用（UI 提醒 + err 日志排查缺一不可）。
#[macro_export]
macro_rules! err_log {
    ($($arg:tt)*) => {{
        let _ = $crate::debug_log::log_error(&format!($($arg)*));
    }};
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frontend_message_is_single_line_and_bounded() {
        let input = format!("first\r\nsecond\t{}", "x".repeat(MAX_FRONTEND_MESSAGE_CHARS + 10));
        let sanitized = sanitize_frontend_message(&input);

        assert!(!sanitized.contains(['\r', '\n', '\t']));
        assert_eq!(sanitized.chars().count(), MAX_FRONTEND_MESSAGE_CHARS);
        assert!(sanitized.starts_with("first  second "));
    }
}
