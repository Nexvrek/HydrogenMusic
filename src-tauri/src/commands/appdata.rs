// data/ 分区通用 JSON 读写
//
// 前端的用户数据（library.json / mv.json / customizations.json / lyric_blacklist.json）统一走这两个 command 持久化：内容对 Rust 不透明（前端定义 schema），Rust 只负责文件名校验 + 原子写入。新增一类用户数据不需要新增 command。

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::Serialize;
use serde_json::Value;

use crate::paths::AppPaths;

/// 会话级写禁名单 + 读取字节缓存（Tauri State 托管）。读取遇到临时 IO 错误或损坏文件隔离失败时，该文件本会话禁止写回，否则前端会把"读失败折叠成的空数据"在退出 flush 时写回，永久覆盖用户原文件。禁令在 Rust 信任边界强制执行，前端逻辑漏改也绕不过。loaded_raw 缓存最近一次成功读取的原始字节：前端结构判定与备份是两个 IPC，备份必须落判定时的那份字节，不能重读原文件（判定与备份之间文件被写过的话，备份弃置的就不是被判定的内容，见 backup_app_data）
#[derive(Default)]
pub struct AppDataGuard {
    write_banned: Mutex<HashSet<String>>,
    loaded_raw: Mutex<HashMap<String, String>>,
}

/// get_app_data 的状态化结果：调用方必须区分"没有数据"和"数据在但读不了"。
/// - missing：正常首次启动，可用空初始值，允许保存
/// - loaded：正常返回数据
/// - corrupt：JSON 损坏，原文件已隔离为 .corrupt 保留现场，可用空初始值继续
/// - unavailable：临时 IO 错误或隔离失败，本会话禁止写回该文件
#[derive(Serialize)]
#[serde(tag = "status", rename_all = "lowercase")]
pub enum AppDataLoad {
    Missing,
    Loaded { data: Value },
    Corrupt { backup: String },
    Unavailable { error: String },
}

/// 前端可经通用 command 读写的数据文件白名单。data/ 分区同时存放 Rust 私有信任文件（download_manifest.json 是删除授权真源、bpm_data.json 由 BPM 模块独占），通用写入口若允许任意合法名，渲染进程就能伪造删除授权清单（写 taskId→任意路径后经 delete_downloaded_file 删任意文件）。因此不做"除保留名外全部允许"的黑名单，用可机械审计的显式白名单；新增一类前端用户数据 = 此处加一行。
const FRONTEND_DATA_FILES: &[&str] = &[
    "library",
    "mv",
    "customizations",
    "lyric_blacklist",
    "download_tasks",
    "like",
    "playlists",
];

/// 前端会做结构校验并在不认识时调 backup_app_data 弃置的文件。只有这些才需要读取字节缓存：给全部白名单文件缓存的话，几十 MB 的 library.json 也会整份常驻到进程退出，而它根本没有备份调用点
const STRUCTURED_BACKUP_FILES: &[&str] = &["like", "playlists"];

/// 名称必须在前端白名单内，同时防路径注入与 Rust 私有文件覆盖
fn data_file(paths: &AppPaths, name: &str) -> Result<PathBuf, String> {
    if !FRONTEND_DATA_FILES.contains(&name) {
        return Err(format!("非法数据文件名: {}", name));
    }
    Ok(paths.data.join(format!("{}.json", name)))
}

/// 读 data/<name>.json，返回状态化结果；unavailable 时同步更新会话写禁名单
#[tauri::command]
pub fn get_app_data(
    paths: tauri::State<'_, AppPaths>,
    guard: tauri::State<'_, AppDataGuard>,
    name: String,
) -> Result<AppDataLoad, String> {
    let path = data_file(&paths, &name)?;
    load_and_update_guard(&guard, &path, &name)
}

/// 读取 + 按结果维护写禁名单与读取字节缓存（可测内核）
fn load_and_update_guard(
    guard: &AppDataGuard,
    path: &Path,
    name: &str,
) -> Result<AppDataLoad, String> {
    let (result, raw) = read_app_data(path);
    let mut banned = guard.write_banned.lock().map_err(|_| "appdata 守卫锁获取失败")?;
    if matches!(result, AppDataLoad::Unavailable { .. }) {
        banned.insert(name.to_string());
    } else {
        // 重读成功即解禁：临时占用解除后允许恢复正常保存
        banned.remove(name);
    }
    drop(banned);
    // 成功读取的原始字节进缓存供备份用；非 Loaded 清掉旧缓存防陈旧字节被备份。只缓存有结构备份路径的文件，别的文件缓存了也没有消费者
    let mut cache = guard.loaded_raw.lock().map_err(|_| "appdata 缓存锁获取失败")?;
    match raw {
        Some(content) if STRUCTURED_BACKUP_FILES.contains(&name) => {
            cache.insert(name.to_string(), content);
        }
        _ => {
            cache.remove(name);
        }
    }
    Ok(result)
}

fn unix_seconds() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or_default()
}

/// 把 src 改名到目录下第一个空闲的备份位。slot_name 按序号产出候选文件名。已有备份可能是用户仅存的历史数据，绝不覆盖：先用 create_new 原子占位再改名，堵住"exists 探测与 rename 之间目标出现"的窗口（Windows 的 rename 会替换已存在目标）
fn rename_to_free_slot(
    src: &Path,
    dir: &Path,
    slot_name: impl Fn(u32) -> String,
) -> Result<String, String> {
    for i in 0..10u32 {
        let file_name = slot_name(i);
        let target = dir.join(&file_name);
        match std::fs::OpenOptions::new().write(true).create_new(true).open(&target) {
            Ok(_) => {
                return match std::fs::rename(src, &target) {
                    Ok(()) => Ok(file_name),
                    Err(e) => {
                        // 改名失败时清掉自己刚建的占位空壳，别污染备份位
                        let _ = std::fs::remove_file(&target);
                        Err(format!("备份改名失败: {}", e))
                    }
                };
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("备份占位失败: {}", e)),
        }
    }
    Err("备份位已满，请清理数据目录下的备份文件".into())
}

/// command 的可测内核：读取 + 损坏隔离。Loaded 时同时带出原始字节（进 guard 缓存供备份用），其余状态为 None
fn read_app_data(path: &Path) -> (AppDataLoad, Option<String>) {
    match std::fs::read_to_string(path) {
        Ok(content) => match serde_json::from_str::<Value>(&content) {
            Ok(data) => (AppDataLoad::Loaded { data }, Some(content)),
            Err(parse_error) => {
                // 损坏文件隔离保留现场（用户数据走隔离协议，区别于 settings 的无脑重置）。编号找空位：反复损坏时上一份隔离现场也是恢复素材，不许覆盖。故障级：绕过调试开关落盘，"无法读取"错误页引导打开日志目录时必须有内容可看
                crate::err_log!("[appdata] {:?} JSON 损坏: {}", path.file_name(), parse_error);
                let file_name = path.file_name().map(|n| n.to_string_lossy().to_string());
                let (Some(dir), Some(file_name)) = (path.parent(), file_name) else {
                    return (AppDataLoad::Unavailable { error: "损坏文件路径异常".into() }, None);
                };
                // 备份名带 Unix 秒时间戳：一眼看出哪次坏的，反复损坏天然不撞名（同秒撞名再补序号）
                let ts = unix_seconds();
                let result = match rename_to_free_slot(path, dir, |i| {
                    if i == 0 {
                        format!("{}-{}.corrupt", file_name, ts)
                    } else {
                        format!("{}-{}-{}.corrupt", file_name, ts, i + 1)
                    }
                }) {
                    Ok(backup) => AppDataLoad::Corrupt { backup },
                    Err(e) => {
                        crate::err_log!("[appdata] {:?} 隔离失败: {}", path.file_name(), e);
                        AppDataLoad::Unavailable {
                            error: format!("损坏文件隔离失败: {}", e),
                        }
                    }
                };
                (result, None)
            }
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (AppDataLoad::Missing, None),
        Err(e) => {
            // 用户可反馈的关键日志：库/MV 等"无法读取"的 UI 状态引导打开日志目录看这里
            crate::err_log!("[appdata] {:?} 读取失败（本会话只读）: {}", path.file_name(), e);
            (AppDataLoad::Unavailable { error: format!("读取失败: {}", e) }, None)
        }
    }
}

/// 原子写 data/<name>.json（唯一临时名 + 改名替换，见 paths::atomic_write）。本会话内曾读取失败（unavailable）的文件拒绝写入，保护用户原文件不被空数据覆盖
#[tauri::command]
pub fn save_app_data(
    paths: tauri::State<'_, AppPaths>,
    guard: tauri::State<'_, AppDataGuard>,
    name: String,
    data: Value,
) -> Result<(), String> {
    check_writable(&guard, &name)?;
    write_app_data(&paths, &name, &data)?;
    // 正常保存成功=前端走的是常规持久化路径，这份读取字节不会再被备份消费，释放
    if let Ok(mut cache) = guard.loaded_raw.lock() {
        cache.remove(&name);
    }
    Ok(())
}

/// 写入前的会话写禁检查（可测内核）
fn check_writable(guard: &AppDataGuard, name: &str) -> Result<(), String> {
    let banned = guard.write_banned.lock().map_err(|_| "appdata 守卫锁获取失败")?;
    if banned.contains(name) {
        return Err(format!(
            "数据文件 {} 本次会话不可写：启动读取失败，拒绝覆盖原文件",
            name
        ));
    }
    Ok(())
}

/// command 的可测内核（tauri::State 无法在单测中构造）
fn write_app_data(paths: &AppPaths, name: &str, data: &Value) -> Result<(), String> {
    let path = data_file(paths, name)?;
    let content = serde_json::to_string(data).map_err(|e| format!("序列化失败: {}", e))?;
    crate::paths::atomic_write(&path, &content)
}

/// 前端结构校验不过（合法 JSON 但形状或版本读不懂）时备份弃置原文件，之后前端以空数据重置重写。与 read_app_data 的 .corrupt 隔离互补：那层管"不是合法 JSON"，这层管"是 JSON 但前端认不出"。备份写入的是本会话读取时缓存的那份字节，不重读原文件：结构判定在前端、备份在这里，两个 IPC 之间原文件若被写过（外部程序或自身代码路径），重读会让备份弃置的不是被判定的内容。判定只做一次，备份即它的字节级留档。返回实际备份文件名供 UI 通知引用。label 形如 v2 / invalid，进文件名所以字符集收死
#[tauri::command]
pub fn backup_app_data(
    paths: tauri::State<'_, AppPaths>,
    guard: tauri::State<'_, AppDataGuard>,
    name: String,
    label: String,
) -> Result<String, String> {
    backup_app_data_inner(&paths, &guard, &name, &label)
}

/// command 的可测内核
fn backup_app_data_inner(
    paths: &AppPaths,
    guard: &AppDataGuard,
    name: &str,
    label: &str,
) -> Result<String, String> {
    let path = data_file(paths, name)?;
    if label.is_empty()
        || label.len() > 32
        || !label
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
    {
        return Err(format!("非法备份标签: {}", label));
    }
    // 消费读取缓存。缓存不在=本会话没有成功读取过它，不知道该备份哪份字节，拒绝而不是退回重读原文件（fail-closed：时序异常要暴露，不要静默换语义）
    let raw = guard
        .loaded_raw
        .lock()
        .map_err(|_| "appdata 缓存锁获取失败")?
        .remove(name)
        .ok_or_else(|| format!("{} 本会话无读取记录，拒绝备份", name))?;
    let ts = unix_seconds();
    let backup = write_to_free_slot(&paths.data, raw.as_bytes(), |i| {
        if i == 0 {
            format!("{}.{}-{}.bak", name, label, ts)
        } else {
            format!("{}.{}-{}-{}.bak", name, label, ts, i + 1)
        }
    })?;
    // 备份已落，原文件弃置。删失败不回滚备份：原文件留在原位的话下次启动会重新判定重新备份，方向幂等安全
    if let Err(e) = std::fs::remove_file(&path) {
        if e.kind() != std::io::ErrorKind::NotFound {
            crate::err_log!("[appdata] {}.json 弃置失败（备份已写为 {}）: {}", name, backup, e);
        }
    }
    // 故障级：与前端的重置警告通知配对，日志目录里要能看到备份去向
    crate::err_log!("[appdata] {}.json 结构不可用，已备份为 {}", name, backup);
    Ok(backup)
}

/// 把 content 写到目录下第一个空闲的备份位（create_new 原子占位后写入）。与 rename_to_free_slot 同一套占位规则，差别只在落盘方式是写字节不是改名
fn write_to_free_slot(
    dir: &Path,
    content: &[u8],
    slot_name: impl Fn(u32) -> String,
) -> Result<String, String> {
    use std::io::Write;
    for i in 0..10u32 {
        let file_name = slot_name(i);
        let target = dir.join(&file_name);
        match std::fs::OpenOptions::new().write(true).create_new(true).open(&target) {
            Ok(mut file) => {
                return match file.write_all(content).and_then(|_| file.sync_all()) {
                    Ok(()) => Ok(file_name),
                    Err(e) => {
                        // 写失败时清掉残缺备份，避免 0 字节或半截文件占着备份位
                        drop(file);
                        let _ = std::fs::remove_file(&target);
                        Err(format!("备份写入失败: {}", e))
                    }
                };
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("备份占位失败: {}", e)),
        }
    }
    Err("备份位已满，请清理数据目录下的备份文件".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::paths::AppPaths;

    #[test]
    fn rejects_illegal_names() {
        let root = std::env::temp_dir().join(format!("hydrogen-appdata-test-{}", std::process::id()));
        let paths = AppPaths::new(root.clone());
        // 路径注入类输入全部拒绝
        for bad in ["../settings", "a/b", "a\\b", "A", "mv.json", "", "über"] {
            assert!(data_file(&paths, bad).is_err(), "应拒绝: {bad}");
        }
        // Rust 私有信任文件禁止经通用通道读写：download_manifest 是删除授权真源，放行等于渲染进程可伪造删除授权
        for reserved in ["download_manifest", "bpm_data", "settings", "anything_else"] {
            assert!(data_file(&paths, reserved).is_err(), "应拒绝非白名单名: {reserved}");
        }
        assert!(data_file(&paths, "lyric_blacklist").is_ok());
        let _ = std::fs::remove_dir_all(&root);
    }

    // 损坏 JSON：隔离保留现场返回 Corrupt；再次损坏编号找空位，上一份现场不被覆盖
    #[test]
    fn corrupt_file_is_quarantined_and_reported() {
        let root = std::env::temp_dir().join(format!("hydrogen-appdata-corrupt-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let paths = AppPaths::new(root.clone());
        paths.ensure_dirs().unwrap();
        let path = paths.data.join("mv.json");
        std::fs::write(&path, "{broken json!!").unwrap();

        let guard = AppDataGuard::default();
        let result = load_and_update_guard(&guard, &path, "mv").unwrap();
        let first_backup = match result {
            AppDataLoad::Corrupt { backup } => backup,
            _ => panic!("应为 Corrupt"),
        };
        // 时间戳命名：mv.json-<unix秒>.corrupt
        assert!(first_backup.starts_with("mv.json-") && first_backup.ends_with(".corrupt"), "命名不符: {first_backup}");
        assert!(paths.data.join(&first_backup).is_file(), "损坏现场应被隔离保留");
        assert!(!path.exists(), "原位置应腾空");
        // 隔离成功后允许写回（原现场已保住）
        assert!(check_writable(&guard, "mv").is_ok());

        // 第二次损坏：旧隔离现场是恢复素材，必须原封不动，新现场另起名字入位
        std::fs::write(&path, "{broken again##").unwrap();
        let second_backup = match load_and_update_guard(&guard, &path, "mv").unwrap() {
            AppDataLoad::Corrupt { backup } => backup,
            _ => panic!("应为 Corrupt"),
        };
        assert_ne!(second_backup, first_backup, "两次隔离不得同名");
        let first = std::fs::read_to_string(paths.data.join(&first_backup)).unwrap();
        assert!(first.contains("broken json"), "第一份隔离现场不得被覆盖");
        let second_content = std::fs::read_to_string(paths.data.join(&second_backup)).unwrap();
        assert!(second_content.contains("broken again"));
        let _ = std::fs::remove_dir_all(&root);
    }

    // 文件不存在 → Missing；正常内容 → Loaded；两者都不进写禁名单
    #[test]
    fn missing_and_loaded_states() {
        let root = std::env::temp_dir().join(format!("hydrogen-appdata-states-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let paths = AppPaths::new(root.clone());
        paths.ensure_dirs().unwrap();
        let path = paths.data.join("library.json");

        let guard = AppDataGuard::default();
        assert!(matches!(
            load_and_update_guard(&guard, &path, "library").unwrap(),
            AppDataLoad::Missing
        ));
        std::fs::write(&path, r#"{"tracks":[]}"#).unwrap();
        let loaded = load_and_update_guard(&guard, &path, "library").unwrap();
        match loaded {
            AppDataLoad::Loaded { data } => assert!(data["tracks"].is_array()),
            _ => panic!("应为 Loaded"),
        }
        assert!(check_writable(&guard, "library").is_ok());
        let _ = std::fs::remove_dir_all(&root);
    }

    // 读取失败（用目录冒充数据文件模拟非 NotFound 的 IO 错误）→ Unavailable + 本会话禁写；之后重读成功 → 解禁
    #[test]
    fn unavailable_read_bans_writes_until_recovered() {
        let root = std::env::temp_dir().join(format!("hydrogen-appdata-unavail-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let paths = AppPaths::new(root.clone());
        paths.ensure_dirs().unwrap();
        let path = paths.data.join("download_tasks.json");
        std::fs::create_dir(&path).unwrap();

        let guard = AppDataGuard::default();
        let result = load_and_update_guard(&guard, &path, "download_tasks").unwrap();
        assert!(matches!(result, AppDataLoad::Unavailable { .. }));
        // 禁写生效：空数据不允许覆盖原文件
        assert!(check_writable(&guard, "download_tasks").is_err());
        // 其他文件不受连坐
        assert!(check_writable(&guard, "mv").is_ok());

        // 故障解除（目录移走换成合法文件）后重读成功 → 解禁
        std::fs::remove_dir(&path).unwrap();
        std::fs::write(&path, r#"{"tasks":[]}"#).unwrap();
        assert!(matches!(
            load_and_update_guard(&guard, &path, "download_tasks").unwrap(),
            AppDataLoad::Loaded { .. }
        ));
        assert!(check_writable(&guard, "download_tasks").is_ok());
        let _ = std::fs::remove_dir_all(&root);
    }

    // 备份弃置：落盘的是读取时缓存的字节（判定与备份之间原文件被写过也不受影响）、首个空位命名、不覆盖已有备份、白名单与标签校验、无读取记录报错
    #[test]
    fn backup_writes_cached_bytes_without_clobbering() {
        let root = std::env::temp_dir().join(format!("hydrogen-appdata-bak-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let paths = AppPaths::new(root.clone());
        paths.ensure_dirs().unwrap();
        let guard = AppDataGuard::default();
        let path = paths.data.join("playlists.json");

        // 本会话没有成功读取过：不知道该备份哪份字节，报错不产生备份文件
        assert!(backup_app_data_inner(&paths, &guard, "playlists", "v2").is_err());

        std::fs::write(&path, r#"{"version":2}"#).unwrap();
        load_and_update_guard(&guard, &path, "playlists").unwrap();
        // 判定与备份是两个调用，中间原文件被换掉：备份必须仍是读取时的字节，弃置的才是被判定的那份内容，重读会把窗口内的写入误当判定对象
        std::fs::write(&path, r#"{"version":2,"swapped":true}"#).unwrap();
        let first = backup_app_data_inner(&paths, &guard, "playlists", "v2").unwrap();
        // 时间戳命名：playlists.v2-<unix秒>.bak
        assert!(first.starts_with("playlists.v2-") && first.ends_with(".bak"), "命名不符: {first}");
        assert!(!path.exists(), "原位置应腾空");
        let backed = std::fs::read_to_string(paths.data.join(&first)).unwrap();
        assert_eq!(backed, r#"{"version":2}"#, "备份应为读取时字节，不是重读结果");

        // 缓存随备份消费：不重新读取就再备份应报错
        std::fs::write(&path, r#"{"version":2,"second":true}"#).unwrap();
        assert!(backup_app_data_inner(&paths, &guard, "playlists", "v2").is_err());
        // 重新读取后可再备份：另起名字（同秒补序号），老备份原封不动
        load_and_update_guard(&guard, &path, "playlists").unwrap();
        let second = backup_app_data_inner(&paths, &guard, "playlists", "v2").unwrap();
        assert_ne!(second, first, "两次备份不得同名");
        let old = std::fs::read_to_string(paths.data.join(&first)).unwrap();
        assert!(!old.contains("second"), "老备份不得被覆盖");

        // 非白名单名与非法标签都拒绝
        std::fs::write(&path, "{}").unwrap();
        load_and_update_guard(&guard, &path, "playlists").unwrap();
        assert!(backup_app_data_inner(&paths, &guard, "download_manifest", "v2").is_err());
        for bad in ["", "V2", "v2.bak", "a/b", "标签", &"x".repeat(33)] {
            assert!(backup_app_data_inner(&paths, &guard, "playlists", bad).is_err(), "应拒绝标签: {bad}");
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    // 白名单外的名字在写入口就被拒绝，不产生任何文件
    #[test]
    fn save_rejects_reserved_manifest_name() {
        let root = std::env::temp_dir().join(format!("hydrogen-appdata-resv-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let paths = AppPaths::new(root.clone());
        paths.ensure_dirs().unwrap();
        let forged = serde_json::json!({ "records": { "task": "C:/anywhere/file.mp3" } });
        assert!(write_app_data(&paths, "download_manifest", &forged).is_err());
        assert!(!paths.data.join("download_manifest.json").exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    // 并发写同名/异名数据文件：不 panic、最终文件是合法 JSON、无 tmp 残留。固定 <name>.json.tmp 临时名会让并发写互踩，导致 rename 失败或错误被吞
    #[test]
    fn concurrent_saves_do_not_clash() {
        let root = std::env::temp_dir().join(format!("hydrogen-appdata-conc-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let paths = std::sync::Arc::new(AppPaths::new(root.clone()));
        paths.ensure_dirs().unwrap();

        let handles: Vec<_> = (0..16)
            .map(|i| {
                let paths = paths.clone();
                std::thread::spawn(move || {
                    // 一半写同名 mv，一半轮换其他白名单文件（名称必须在白名单内）
                    let name = if i % 2 == 0 {
                        "mv".to_string()
                    } else {
                        let others = ["library", "customizations", "lyric_blacklist", "download_tasks"];
                        others[i % others.len()].to_string()
                    };
                    let data = serde_json::json!({ "writer": i, "payload": "x".repeat(2048) });
                    write_app_data(&paths, &name, &data).unwrap();
                })
            })
            .collect();
        for h in handles {
            h.join().unwrap();
        }

        // 全部正式文件合法可解析
        for entry in std::fs::read_dir(&paths.data).unwrap().flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            assert!(!name.contains(".tmp"), "不应残留临时文件: {name}");
            let content = std::fs::read_to_string(entry.path()).unwrap();
            assert!(serde_json::from_str::<Value>(&content).is_ok(), "损坏的 JSON: {name}");
        }
        let _ = std::fs::remove_dir_all(&root);
    }
}
