//! 卸载的执行线程：快照分区存在性 → 跑 uninstall.exe → 校验。
//! 校验分必须项（不符就是失败）与尽力项（只在完成页提示）：被刚退出的 WebView2 子进程握着的目录、根目录下分区外的文件，这些 hook 删不掉也不该算卸载失败。
//!
//! 壳就在安装目录里原地运行，运行中的 exe 删不掉，所以卸载分两趟：这里跑第一趟（`_?=` 原地、拿退出码、校验），完成页退出时 commands.rs 再拉一次不带 `_?=` 的 `uninstall.exe /S` 后立刻退出，那一趟 NSIS 走它自己的标准路径（自拷到 %TEMP% 再跑）删掉壳自身、uninstall.exe 与空目录。壳自己不自拷重启也不自删：那两个动作正是杀软"自删除型木马"启发式盯的形态。所以第一趟之后目录里合法地剩着这两个文件，校验只要求"除此之外为空"。

use std::path::{Path, PathBuf};
use std::sync::Arc;

use crate::categories::{Category, APP_DATA_DIR_NAME};
use crate::commands::{Reporter, SetupState};
use crate::install::{APP_EXE, SHELL_EXE, UNINSTALLER_EXE};
use crate::{log, native, nsis, registry, shortcut};

pub struct UninstallJob {
    pub dir: PathBuf,
    pub categories: Vec<&'static Category>,
}

pub fn app_data_root() -> Option<PathBuf> {
    std::env::var_os("APPDATA").map(|p| PathBuf::from(p).join(APP_DATA_DIR_NAME))
}

pub fn local_app_data_root() -> Option<PathBuf> {
    std::env::var_os("LOCALAPPDATA").map(|p| PathBuf::from(p).join(APP_DATA_DIR_NAME))
}

/// 第一趟之后安装目录里允许剩下的东西：壳自身（运行中）与 uninstall.exe（第二趟要用）
fn leftover_is_only_ours(dir: &Path) -> bool {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return false;
    };
    entries.flatten().all(|entry| {
        let name = entry.file_name().to_string_lossy().to_lowercase();
        name == SHELL_EXE || name == UNINSTALLER_EXE
    })
}

/// 校验输入，纯数据，方便单测
pub struct VerifyInput<'a> {
    pub dir: &'a Path,
    pub uninstall_key_exists: bool,
    pub app_data_root: Option<PathBuf>,
    pub local_app_data_root: Option<PathBuf>,
    pub selected: &'a [&'static Category],
    pub all_categories: &'a [Category],
    /// 跑 NSIS 之前每个分区目录存在与否
    pub snapshot: &'a [(String, bool)],
    /// (lnk 路径, 目标是否还指向我们的 exe)
    pub shortcuts: &'a [(PathBuf, bool)],
}

pub struct VerifyOutcome {
    pub failures: Vec<String>,
    pub notes: Vec<String>,
}

pub fn verify_uninstall(input: &VerifyInput<'_>) -> VerifyOutcome {
    let mut failures = Vec::new();
    let mut notes = Vec::new();
    if input.dir.exists() && !leftover_is_only_ours(input.dir) {
        failures.push(format!("安装目录里还有程序文件没删掉: {}", input.dir.display()));
    }
    if input.uninstall_key_exists {
        failures.push("注册表卸载项还在".to_string());
    }
    if let Some(root) = &input.app_data_root {
        for category in input.all_categories {
            let selected = input.selected.iter().any(|c| c.id == category.id);
            for dir_name in category.dirs {
                let path = root.join(dir_name);
                let existed_before = input
                    .snapshot
                    .iter()
                    .any(|(name, existed)| name == dir_name && *existed);
                if selected && path.exists() {
                    failures.push(format!("{}（{}）没删掉", category.label, path.display()));
                } else if !selected && existed_before && !path.exists() {
                    failures.push(format!("{}（{}）没勾选却被删了", category.label, path.display()));
                }
            }
        }
        let all_selected = input.selected.len() == input.all_categories.len();
        if all_selected && root.exists() {
            notes.push(format!("数据根目录下有分区之外的文件，保留了: {}", root.display()));
        }
    }
    if input.selected.iter().any(|c| c.id == "cache") {
        if let Some(local) = &input.local_app_data_root {
            if local.exists() {
                notes.push(format!("WebView 缓存目录还被占用，没删干净，可稍后手动删除: {}", local.display()));
            }
        }
    }
    for (lnk, ours) in input.shortcuts {
        if *ours {
            failures.push(format!("快捷方式还指向已卸载的程序: {}", lnk.display()));
        }
    }
    VerifyOutcome { failures, notes }
}

pub fn run(job: UninstallJob, state: Arc<SetupState>, reporter: Reporter) {
    let app_root = app_data_root();
    let snapshot: Vec<(String, bool)> = crate::categories::CATEGORIES
        .iter()
        .flat_map(|c| c.dirs.iter())
        .map(|dir_name| {
            let exists = app_root
                .as_ref()
                .map(|root| root.join(dir_name).exists())
                .unwrap_or(false);
            (dir_name.to_string(), exists)
        })
        .collect();

    reporter.begin("remove");
    let flags: Vec<&str> = job.categories.iter().map(|c| c.flag).collect();
    let command = nsis::uninstall(&job.dir.join(UNINSTALLER_EXE), &job.dir, &flags);
    log::log(format!("[uninstall] run {}", command.display()));
    match command.run() {
        Ok(0) => reporter.done("remove"),
        Ok(code) => {
            let error = format!("卸载器退出码 {code}");
            log::log(format!("[uninstall] {error}"));
            reporter.fail("remove", &error);
            reporter.finish(false, Some(error), Vec::new());
            return;
        }
        Err(e) => {
            let error = format!("卸载器没能启动: {e}");
            log::log(format!("[uninstall] {error}"));
            reporter.fail("remove", &error);
            reporter.finish(false, Some(error), Vec::new());
            return;
        }
    }

    reporter.begin("verify");
    let app_exe = job.dir.join(APP_EXE);
    let mut shortcuts = Vec::new();
    if let Some(programs) = native::start_menu_programs_dir() {
        let lnk = programs.join("HydrogenMusic.lnk");
        shortcuts.push((lnk.clone(), shortcut::points_to(&lnk, &app_exe)));
    }
    if let Some(desktop) = native::desktop_dir() {
        let lnk = desktop.join("HydrogenMusic.lnk");
        shortcuts.push((lnk.clone(), shortcut::points_to(&lnk, &app_exe)));
    }
    let outcome = verify_uninstall(&VerifyInput {
        dir: &job.dir,
        uninstall_key_exists: registry::uninstall_key_exists(),
        app_data_root: app_root,
        local_app_data_root: local_app_data_root(),
        selected: &job.categories,
        all_categories: crate::categories::CATEGORIES,
        snapshot: &snapshot,
        shortcuts: &shortcuts,
    });
    for failure in &outcome.failures {
        log::log(format!("[uninstall] verify: {failure}"));
    }
    for note in &outcome.notes {
        log::log(format!("[uninstall] note: {note}"));
    }
    if outcome.failures.is_empty() {
        // 第二趟要用的东西记下来：退出时拉起 uninstall.exe /S 收尾
        if let Ok(mut pending) = state.final_pass_dir.lock() {
            *pending = Some(job.dir.clone());
        }
        reporter.done("verify");
        reporter.finish(true, None, outcome.notes);
    } else {
        let error = outcome.failures.join("；");
        reporter.fail("verify", &error);
        reporter.finish(false, Some(error), outcome.notes);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::categories::CATEGORIES;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("hm-setup-test-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn clean_uninstall_passes() {
        let root = temp_dir("clean");
        let install_dir = root.join("gone");
        let outcome = verify_uninstall(&VerifyInput {
            dir: &install_dir,
            uninstall_key_exists: false,
            app_data_root: Some(root.join("appdata")),
            local_app_data_root: Some(root.join("local")),
            selected: &CATEGORIES.iter().collect::<Vec<_>>(),
            all_categories: CATEGORIES,
            snapshot: &[],
            shortcuts: &[(root.join("x.lnk"), false)],
        });
        assert!(outcome.failures.is_empty(), "{:?}", outcome.failures);
        assert!(outcome.notes.is_empty(), "{:?}", outcome.notes);
        let _ = std::fs::remove_dir_all(&root);
    }

    // 第一趟之后目录里合法地剩着壳与 uninstall.exe；多一个别的文件就是没删干净
    #[test]
    fn shell_and_uninstaller_may_remain_after_first_pass() {
        let root = temp_dir("leftover");
        let install_dir = root.join("HydrogenMusic");
        std::fs::create_dir_all(&install_dir).unwrap();
        std::fs::write(install_dir.join(SHELL_EXE), b"MZ").unwrap();
        std::fs::write(install_dir.join(UNINSTALLER_EXE), b"MZ").unwrap();
        let input = || VerifyInput {
            dir: &install_dir,
            uninstall_key_exists: false,
            app_data_root: None,
            local_app_data_root: None,
            selected: &[],
            all_categories: CATEGORIES,
            snapshot: &[],
            shortcuts: &[],
        };
        assert!(verify_uninstall(&input()).failures.is_empty());
        std::fs::write(install_dir.join("hydrogen-music.exe"), b"MZ").unwrap();
        let outcome = verify_uninstall(&input());
        assert_eq!(outcome.failures.len(), 1, "{:?}", outcome.failures);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn selected_partition_left_behind_is_a_failure() {
        let root = temp_dir("left");
        let appdata = root.join("appdata");
        std::fs::create_dir_all(appdata.join("cache")).unwrap();
        let selected: Vec<_> = CATEGORIES.iter().filter(|c| c.id == "cache").collect();
        let outcome = verify_uninstall(&VerifyInput {
            dir: &root.join("gone"),
            uninstall_key_exists: false,
            app_data_root: Some(appdata),
            local_app_data_root: None,
            selected: &selected,
            all_categories: CATEGORIES,
            snapshot: &[("cache".to_string(), true)],
            shortcuts: &[],
        });
        assert_eq!(outcome.failures.len(), 1, "{:?}", outcome.failures);
        assert!(outcome.failures[0].contains("缓存与日志"));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn unselected_partition_only_counts_if_it_existed_before() {
        let root = temp_dir("unsel");
        let appdata = root.join("appdata");
        std::fs::create_dir_all(&appdata).unwrap();
        let selected: Vec<_> = CATEGORIES.iter().filter(|c| c.id == "cache").collect();
        // config 之前不存在（装完没启动过）→ 现在不存在不算被误删
        let outcome = verify_uninstall(&VerifyInput {
            dir: &root.join("gone"),
            uninstall_key_exists: false,
            app_data_root: Some(appdata.clone()),
            local_app_data_root: None,
            selected: &selected,
            all_categories: CATEGORIES,
            snapshot: &[("config".to_string(), false)],
            shortcuts: &[],
        });
        assert!(outcome.failures.is_empty(), "{:?}", outcome.failures);
        // config 之前存在、没勾选、现在没了 → 失败
        let outcome = verify_uninstall(&VerifyInput {
            dir: &root.join("gone"),
            uninstall_key_exists: false,
            app_data_root: Some(appdata),
            local_app_data_root: None,
            selected: &selected,
            all_categories: CATEGORIES,
            snapshot: &[("config".to_string(), true)],
            shortcuts: &[],
        });
        assert!(outcome.failures.iter().any(|f| f.contains("没勾选却被删了")));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn leftovers_are_notes_not_failures() {
        let root = temp_dir("notes");
        let appdata = root.join("appdata");
        std::fs::create_dir_all(&appdata).unwrap();
        std::fs::write(appdata.join("legacy_credentials.json"), "x").unwrap();
        let local = root.join("local");
        std::fs::create_dir_all(&local).unwrap();
        let outcome = verify_uninstall(&VerifyInput {
            dir: &root.join("gone"),
            uninstall_key_exists: false,
            app_data_root: Some(appdata),
            local_app_data_root: Some(local),
            selected: &CATEGORIES.iter().collect::<Vec<_>>(),
            all_categories: CATEGORIES,
            snapshot: &[],
            shortcuts: &[],
        });
        assert!(outcome.failures.is_empty(), "{:?}", outcome.failures);
        assert_eq!(outcome.notes.len(), 2, "{:?}", outcome.notes);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn install_dir_key_and_our_shortcut_are_failures() {
        let root = temp_dir("must");
        std::fs::write(root.join("hydrogen-music.exe"), b"MZ").unwrap();
        let outcome = verify_uninstall(&VerifyInput {
            dir: &root,
            uninstall_key_exists: true,
            app_data_root: None,
            local_app_data_root: None,
            selected: &[],
            all_categories: CATEGORIES,
            snapshot: &[],
            shortcuts: &[(root.join("HydrogenMusic.lnk"), true)],
        });
        assert_eq!(outcome.failures.len(), 3, "{:?}", outcome.failures);
        let _ = std::fs::remove_dir_all(&root);
    }
}
