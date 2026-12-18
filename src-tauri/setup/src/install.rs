//! 安装与更新的执行线程：释放 payload → 跑 NSIS → （桌面快捷方式）→ 校验。
//! 校验是承重的：静默下 NSIS 写文件失败会按默认答 Ignore 并退出 0，旧 exe 会原样留下，只看退出码会把半成功报成成功。

use std::path::{Path, PathBuf};
use std::sync::Arc;

use crate::commands::{Reporter, SetupState};
use crate::{fileinfo, log, native, nsis, payload, registry, shortcut};

pub const APP_EXE: &str = "hydrogen-music.exe";
pub const SHELL_EXE: &str = "hydrogen-setup.exe";
pub const UNINSTALLER_EXE: &str = "uninstall.exe";
pub const PAYLOAD_FILE_NAME: &str = "HydrogenMusic-payload.exe";

pub struct InstallJob {
    pub dir: PathBuf,
    pub desktop_shortcut: bool,
    pub update: bool,
}

/// 把 payload 写到 %TEMP% 下，返回路径
pub fn extract_payload(bytes: &[u8]) -> Result<PathBuf, String> {
    let root = log::temp_root();
    std::fs::create_dir_all(&root).map_err(|e| format!("创建临时目录失败: {e}"))?;
    let path = root.join(PAYLOAD_FILE_NAME);
    std::fs::write(&path, bytes).map_err(|e| format!("释放安装包失败: {e}"))?;
    Ok(path)
}

fn unquote_program(command: &str, suffix: &str) -> Option<String> {
    let body = command.trim().strip_suffix(suffix)?.trim_end();
    Some(registry::strip_quotes(body).to_string())
}

/// 装完之后逐项核对，返回不符项（空 = 通过）
pub fn verify_install(dir: &Path, version: &str, shell_image: &[u8]) -> Vec<String> {
    let mut issues = Vec::new();
    let app_exe = dir.join(APP_EXE);
    match fileinfo::file_version(&app_exe) {
        None => issues.push(format!("主程序不存在或读不到版本: {}", app_exe.display())),
        Some(file) if !fileinfo::matches_package_version(file, version) => issues.push(format!(
            "主程序版本 {}.{}.{} 不是 {version}（旧文件可能被占用没换掉）",
            file.0, file.1, file.2
        )),
        Some(_) => {}
    }
    let shell = dir.join(SHELL_EXE);
    match std::fs::read(&shell) {
        Ok(bytes) if bytes == shell_image => {}
        Ok(_) => issues.push("安装目录里的安装管理器与当前版本不一致".to_string()),
        Err(e) => issues.push(format!("安装管理器没装进去: {e}")),
    }
    if !dir.join(UNINSTALLER_EXE).is_file() {
        issues.push("uninstall.exe 不存在".to_string());
    }
    match registry::uninstall_record() {
        None => issues.push("注册表卸载项不存在".to_string()),
        Some(record) => {
            if !registry::same_path(&record.install_location, &dir.to_string_lossy()) {
                issues.push(format!("注册表 InstallLocation 是 {}", record.install_location));
            }
            if record.display_version.as_deref() != Some(version) {
                issues.push(format!(
                    "注册表 DisplayVersion 是 {}",
                    record.display_version.as_deref().unwrap_or("(空)")
                ));
            }
            let expected_shell = shell.to_string_lossy();
            match unquote_program(&record.uninstall_string, "--uninstall") {
                Some(program) if registry::same_path(&program, &expected_shell) => {}
                _ => issues.push(format!("UninstallString 是 {}", record.uninstall_string)),
            }
            let expected_uninstaller = dir.join(UNINSTALLER_EXE).to_string_lossy().to_string();
            match record
                .quiet_uninstall_string
                .as_deref()
                .and_then(|s| unquote_program(s, "/S"))
            {
                Some(program) if registry::same_path(&program, &expected_uninstaller) => {}
                _ => issues.push(format!(
                    "QuietUninstallString 是 {}",
                    record.quiet_uninstall_string.as_deref().unwrap_or("(空)")
                )),
            }
        }
    }
    match registry::last_install_dir() {
        Some(last) if registry::same_path(&last.to_string_lossy(), &dir.to_string_lossy()) => {}
        Some(last) => issues.push(format!("注册表记录的安装目录是 {}", last.display())),
        None => issues.push("注册表没有记录安装目录".to_string()),
    }
    issues
}

pub fn run(job: InstallJob, state: Arc<SetupState>, reporter: Reporter) {
    let Some(bytes) = state.payload.as_deref() else {
        reporter.fail("extract", "自身没有内嵌安装包");
        reporter.finish(false, Some("自身没有内嵌安装包".to_string()), Vec::new());
        return;
    };
    reporter.begin("extract");
    let installer = match extract_payload(bytes) {
        Ok(path) => path,
        Err(error) => {
            log::log(format!("[install] extract failed: {error}"));
            reporter.fail("extract", &error);
            reporter.finish(false, Some(error), Vec::new());
            return;
        }
    };
    reporter.done("extract");

    reporter.begin("install");
    let command = if job.update {
        nsis::update(&installer, &job.dir)
    } else {
        nsis::install(&installer, &job.dir)
    };
    log::log(format!("[install] run {}", command.display()));
    let exit = command.run();
    let _ = std::fs::remove_file(&installer);
    match exit {
        Ok(0) => reporter.done("install"),
        Ok(code) => {
            let error = format!("安装器退出码 {code}");
            log::log(format!("[install] {error}"));
            reporter.fail("install", &error);
            reporter.finish(false, Some(error), Vec::new());
            return;
        }
        Err(e) => {
            let error = format!("安装器没能启动: {e}");
            log::log(format!("[install] {error}"));
            reporter.fail("install", &error);
            reporter.finish(false, Some(error), Vec::new());
            return;
        }
    }

    let mut notes = Vec::new();
    if !job.update {
        // 静默安装 NSIS 总会建桌面快捷方式，勾了就留着，没勾就删掉（目标是我们的 exe 才删）
        reporter.begin("shortcut");
        if !job.desktop_shortcut {
            match native::desktop_dir() {
                Some(desktop) => {
                    let lnk = desktop.join("HydrogenMusic.lnk");
                    match shortcut::remove_if_points_to(&lnk, &job.dir.join(APP_EXE)) {
                        Ok(removed) => log::log(format!("[install] desktop shortcut removed={removed}")),
                        Err(e) => {
                            log::log(format!("[install] desktop shortcut remove failed: {e}"));
                            notes.push(format!("桌面快捷方式没能删掉: {e}"));
                        }
                    }
                }
                None => notes.push("没找到桌面目录，桌面快捷方式保留".to_string()),
            }
        }
        reporter.done("shortcut");
    }

    reporter.begin("verify");
    let shell_image = match payload::shell_image(&state.image) {
        Ok(image) => image,
        Err(e) => {
            let error = format!("读取自身镜像失败: {e}");
            reporter.fail("verify", &error);
            reporter.finish(false, Some(error), notes);
            return;
        }
    };
    let issues = verify_install(&job.dir, &state.version, shell_image);
    if issues.is_empty() {
        log::log("[install] verify ok");
        reporter.done("verify");
        reporter.finish(true, None, notes);
    } else {
        for issue in &issues {
            log::log(format!("[install] verify: {issue}"));
        }
        let error = issues.join("；");
        reporter.fail("verify", &error);
        reporter.finish(false, Some(error), notes);
    }
}
