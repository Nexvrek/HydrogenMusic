//! %TEMP%\HydrogenMusic-Setup\setup.log。壳没有别的用户可见反馈渠道，每一步都留一行。
//! 写不进去就静默丢：日志失败不能盖掉正在报告的原始错误。

use std::io::Write;
use std::path::PathBuf;

pub const TEMP_DIR_NAME: &str = "HydrogenMusic-Setup";

/// 壳的工作目录：释放的 NSIS、自拷副本、WebView2 数据目录、日志都在这里
pub fn temp_root() -> PathBuf {
    std::env::temp_dir().join(TEMP_DIR_NAME)
}

pub fn log_path() -> PathBuf {
    temp_root().join("setup.log")
}

pub fn log(line: impl AsRef<str>) {
    let _ = std::fs::create_dir_all(temp_root());
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(log_path())
    {
        let _ = writeln!(
            file,
            "[{}] [{}] {}",
            chrono::Local::now().format("%Y-%m-%d %H:%M:%S"),
            std::process::id(),
            line.as_ref()
        );
    }
}
