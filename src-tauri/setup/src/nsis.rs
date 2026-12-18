//! NSIS 安装器 / 卸载器的命令行构造与执行。
//!
//! `/D=<目录>` 与 `_?=<目录>` 是 NSIS 自己的约定：必须是最后一个参数，而且不能带引号，哪怕目录含空格。
//! Rust 的 Command 会给含空格的参数加引号，所以这两段走 raw_arg。struct 里把 raw_tail 单独放，执行处先 args 再 raw_arg，结构上就不可能在 raw 之后再追加东西。

use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NsisCommand {
    pub program: PathBuf,
    pub args: Vec<String>,
    /// 逐字追加在最后的一段，不加引号
    pub raw_tail: Option<String>,
}

/// 目录参数：去掉末尾的分隔符（`C:\a\` → `C:\a`），盘根 `D:\` 保留
pub fn dir_arg(dir: &Path) -> String {
    let text = dir.to_string_lossy();
    let trimmed = text.trim_end_matches(['\\', '/']);
    if trimmed.len() == 2 && trimmed.ends_with(':') {
        format!("{trimmed}\\")
    } else {
        trimmed.to_string()
    }
}

/// 静默安装到指定目录
pub fn install(installer: &Path, dir: &Path) -> NsisCommand {
    NsisCommand {
        program: installer.to_path_buf(),
        args: vec!["/S".to_string()],
        raw_tail: Some(format!("/D={}", dir_arg(dir))),
    }
}

/// 静默更新：/UPDATE 让模板跳过快捷方式重建与旧卸载器；/R、/ARGS 刻意不转交，拉不拉起应用由完成页决定
pub fn update(installer: &Path, dir: &Path) -> NsisCommand {
    NsisCommand {
        program: installer.to_path_buf(),
        args: vec!["/S".to_string(), "/UPDATE".to_string()],
        raw_tail: Some(format!("/D={}", dir_arg(dir))),
    }
}

/// 把调用方给的尾巴原样交过去（WebView2 缺失兜底、NSIS GUI 覆盖安装时的卸载透传）
pub fn passthrough(program: &Path, raw_tail: &str) -> NsisCommand {
    let tail = raw_tail.trim();
    NsisCommand {
        program: program.to_path_buf(),
        args: Vec::new(),
        raw_tail: if tail.is_empty() {
            None
        } else {
            Some(tail.to_string())
        },
    }
}

/// 静默卸载：五类参数严格 `=1`（hook 只认这个值），`_?=` 让卸载器在原地跑、能等到真实退出码
pub fn uninstall(uninstaller: &Path, dir: &Path, flags: &[&str]) -> NsisCommand {
    let mut args = vec!["/S".to_string()];
    args.extend(flags.iter().map(|flag| format!("/{flag}=1")));
    NsisCommand {
        program: uninstaller.to_path_buf(),
        args,
        raw_tail: Some(format!("_?={}", dir_arg(dir))),
    }
}

/// 卸载的第二趟：不带 `_?=`，让 NSIS 走它自己的标准路径（自拷到 %TEMP% 再跑），壳退出之后由它删掉壳自身、uninstall.exe 与空目录。不带任何 /DEL 参数，hook 一条数据都不碰
pub fn uninstall_final_pass(uninstaller: &Path) -> NsisCommand {
    NsisCommand {
        program: uninstaller.to_path_buf(),
        args: vec!["/S".to_string()],
        raw_tail: None,
    }
}

impl NsisCommand {
    /// 日志用的一行展示
    pub fn display(&self) -> String {
        let mut parts = vec![format!("\"{}\"", self.program.display())];
        parts.extend(self.args.iter().cloned());
        if let Some(tail) = &self.raw_tail {
            parts.push(tail.clone());
        }
        parts.join(" ")
    }

    #[cfg(windows)]
    fn command(&self, cwd: &Path) -> std::process::Command {
        use std::os::windows::process::CommandExt;
        let mut command = std::process::Command::new(&self.program);
        command.args(&self.args);
        if let Some(tail) = &self.raw_tail {
            command.raw_arg(tail);
        }
        command.current_dir(cwd);
        command
    }

    /// 同步执行到退出，返回退出码（被信号杀掉之类拿不到码的按 -1）
    #[cfg(windows)]
    pub fn run(&self) -> std::io::Result<i32> {
        let cwd = self.program.parent().map(Path::to_path_buf).unwrap_or_default();
        let status = self.command(&cwd).status()?;
        Ok(status.code().unwrap_or(-1))
    }

    /// 只拉起不等。cwd 不能是安装目录：子进程把它当工作目录的话目录就删不掉
    #[cfg(windows)]
    pub fn spawn_detached(&self, cwd: &Path) -> std::io::Result<()> {
        self.command(cwd).spawn().map(|_| ())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dir_arg_strips_trailing_separators_but_keeps_drive_root() {
        assert_eq!(dir_arg(Path::new(r"C:\a b\HydrogenMusic\")), r"C:\a b\HydrogenMusic");
        assert_eq!(dir_arg(Path::new(r"C:\a b\HydrogenMusic")), r"C:\a b\HydrogenMusic");
        assert_eq!(dir_arg(Path::new(r"D:\")), r"D:\");
        assert_eq!(dir_arg(Path::new(r"D:")), r"D:\");
        assert_eq!(dir_arg(Path::new(r"E:\音乐\HydrogenMusic\\")), r"E:\音乐\HydrogenMusic");
    }

    #[test]
    fn install_puts_silent_first_and_dir_last_unquoted() {
        let cmd = install(Path::new(r"C:\t\setup.exe"), Path::new(r"C:\a b\HydrogenMusic\"));
        assert_eq!(cmd.args, vec!["/S"]);
        assert_eq!(cmd.raw_tail.as_deref(), Some(r"/D=C:\a b\HydrogenMusic"));
        assert!(!cmd.raw_tail.unwrap().contains('"'));
    }

    #[test]
    fn update_adds_update_flag_only() {
        let cmd = update(Path::new(r"C:\t\setup.exe"), Path::new(r"C:\x\HydrogenMusic"));
        assert_eq!(cmd.args, vec!["/S", "/UPDATE"]);
        assert_eq!(cmd.raw_tail.as_deref(), Some(r"/D=C:\x\HydrogenMusic"));
        assert!(!cmd.args.iter().any(|a| a == "/R" || a == "/ARGS"));
    }

    #[test]
    fn uninstall_maps_selected_flags_only() {
        let cmd = uninstall(
            Path::new(r"C:\a\HydrogenMusic\uninstall.exe"),
            Path::new(r"C:\a\HydrogenMusic"),
            &["DELCONFIG", "DELCACHE"],
        );
        assert_eq!(cmd.args, vec!["/S", "/DELCONFIG=1", "/DELCACHE=1"]);
        assert_eq!(cmd.raw_tail.as_deref(), Some(r"_?=C:\a\HydrogenMusic"));
        let none = uninstall(Path::new(r"C:\u.exe"), Path::new(r"C:\a"), &[]);
        assert_eq!(none.args, vec!["/S"]);
    }

    #[test]
    fn final_pass_is_silent_without_flags_or_tail() {
        let cmd = uninstall_final_pass(Path::new(r"C:\a\HydrogenMusic\uninstall.exe"));
        assert_eq!(cmd.args, vec!["/S"]);
        assert_eq!(cmd.raw_tail, None);
        assert_eq!(cmd.display(), r#""C:\a\HydrogenMusic\uninstall.exe" /S"#);
    }

    #[test]
    fn passthrough_keeps_tail_verbatim() {
        let cmd = passthrough(Path::new(r"C:\u.exe"), r" /P _?=C:\Program Files\HydrogenMusic ");
        assert!(cmd.args.is_empty());
        assert_eq!(cmd.raw_tail.as_deref(), Some(r"/P _?=C:\Program Files\HydrogenMusic"));
        assert_eq!(passthrough(Path::new(r"C:\u.exe"), "   ").raw_tail, None);
    }

    #[test]
    fn display_is_a_single_line() {
        let cmd = install(Path::new(r"C:\t\setup.exe"), Path::new(r"C:\a"));
        assert_eq!(cmd.display(), r#""C:\t\setup.exe" /S /D=C:\a"#);
    }
}
