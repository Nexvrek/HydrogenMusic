use std::path::Path;
use walkdir::WalkDir;
use super::metadata::{is_audio_file, read_track_meta, TrackReadOutcome};
use super::models::TrackMeta;

/// Windows 路径归一化键：小写 + 正斜杠统一，用于大小写/分隔符不敏感的比较（与前端 utils/fsPath.ts windowsPathKey 同语义）
fn path_key(path: &Path) -> String {
    path.to_string_lossy().to_lowercase().replace('\\', "/")
}

fn normalize(raw: &str) -> String {
    raw.to_lowercase().replace('\\', "/").trim_end_matches('/').to_string()
}

/// key 是否位于 base 之下或等于 base（带边界斜杠，C:/Music 不误伤 C:/Music2）
fn is_within(key: &str, base: &str) -> bool {
    key == base || key.starts_with(&format!("{}/", base))
}

/// 黑白名单裁决：最具体的路径意图优先（更长的前缀赢）。
/// 黑名单祖先 C:\a < 显式根 C:\a\b < 更深的黑名单 C:\a\b\skip，这样父根全量扫描和子根直扫对同一配置给出同一结果。
/// 没命中黑名单直接保留；命中了就比"覆盖此路径的最长黑名单前缀"和"最长白名单前缀"谁更具体；都不沾但它是某个白名单的祖先目录也得放行，不然 walk 都走不到黑名单里面的白名单
fn is_kept(path: &Path, blacklist: &[String], whitelist: &[String]) -> bool {
    let key = path_key(path);
    let deepest_black = blacklist.iter().filter(|b| is_within(&key, b)).map(|b| b.len()).max();
    let Some(black_len) = deepest_black else {
        return true;
    };
    let deepest_white = whitelist.iter().filter(|w| is_within(&key, w)).map(|w| w.len()).max();
    if matches!(deepest_white, Some(white_len) if white_len >= black_len) {
        // 覆盖此路径的白名单比黑名单更深或同深：保留（同深=同一路径两种意图，前端已拦，防御上取白胜）
        return true;
    }
    // 黑名单胜出（或没有白名单覆盖）。但如果此路径是某个更深白名单的祖先，还得放行让 walk 通过：黑白交替嵌套时（黑 a\b > 白 a\b\c > 黑 a\b\c\skip > 白 a\b\c\skip\keep）在 skip 处剪枝就永远走不到 keep
    whitelist.iter().any(|w| is_within(w, &key))
}

/// 扫描结果带完整度：complete=false 表示 walk 途中有条目读不了（子目录没权限、盘中途断开、链接环之类），tracks 只是部分结果。调用方必须区分对待：整表替换（rescanAll）拿部分结果会把临时读不到的歌当成"用户删了"静默清掉，增量合并（scanFolder）用部分结果则无害
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanResult {
    pub tracks: Vec<TrackMeta>,
    pub complete: bool,
    /// 枚举到但解析失败的文件（按永久无效处理）。单独带回来是给前端标灰用的：不带的话前端只知道"完整扫描没扫到"，会把明明还在盘上的损坏文件标成"未找到文件"，弹框原因就是错的
    pub unsupported: Vec<String>,
}

/// 扫描目录内音频文件。
/// excluded：扫描黑名单（文件/文件夹路径）；whitelisted：位于本扫描根之下的其他显式扫描根（用户点选=白名单意图，穿透黑名单祖先）。
/// 目录在 walk 层整棵剪枝省 IO，白名单祖先目录保留通行。
/// 根目录本身不可访问（不存在/无权限）返回 Err，前端据此提示用户，不然故障会变成"成功扫出 0 首"的假象。
/// 完整度的判定：walk 层条目错误和已枚举文件的打开失败（被占用/权限/盘断开）都算 partial；打开成功后的解析失败（坏文件/伪装扩展名，按永久无效处理）不算，算进去会让一个损坏文件永远阻止全量重扫的整表替换
pub fn scan_directory(
    dir: &Path,
    excluded: &[String],
    whitelisted: &[String],
) -> Result<ScanResult, String> {
    std::fs::read_dir(dir).map_err(|e| format!("无法访问扫描目录 {}: {}", dir.display(), e))?;
    let blacklist: Vec<String> = excluded.iter().map(|raw| normalize(raw)).collect();
    let whitelist: Vec<String> = whitelisted.iter().map(|raw| normalize(raw)).collect();
    let mut skipped_errors = 0usize;
    let mut tracks = Vec::new();
    let mut unsupported = Vec::new();
    for entry in WalkDir::new(dir)
        .follow_links(true)
        .into_iter()
        .filter_entry(|entry| is_kept(entry.path(), &blacklist, &whitelist))
    {
        let entry = match entry {
            Ok(entry) => entry,
            Err(_) => {
                skipped_errors += 1;
                continue;
            }
        };
        if !entry.file_type().is_file() || !is_audio_file(entry.path()) {
            continue;
        }
        match read_track_meta(entry.path()) {
            TrackReadOutcome::Read(meta) => tracks.push(*meta),
            TrackReadOutcome::Unsupported => unsupported.push(entry.path().to_string_lossy().to_string()),
            TrackReadOutcome::IoError => skipped_errors += 1,
        }
    }
    if skipped_errors > 0 {
        crate::dbg_log!("[scan] {} 跳过 {} 个不可读条目", dir.display(), skipped_errors);
    }
    Ok(ScanResult { tracks, complete: skipped_errors == 0, unsupported })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn norm(raw: &[&str]) -> Vec<String> {
        raw.iter().map(|s| normalize(s)).collect()
    }

    #[test]
    fn excluded_matches_file_and_folder_with_boundary() {
        let bl = norm(&[r"C:\Music\skip", r"C:\Songs\bad.mp3"]);
        let wl: Vec<String> = Vec::new();
        assert!(!is_kept(&PathBuf::from(r"C:\Music\skip\a.mp3"), &bl, &wl));
        assert!(!is_kept(&PathBuf::from(r"C:\MUSIC\SKIP"), &bl, &wl)); // 大小写不敏感
        assert!(!is_kept(&PathBuf::from(r"C:\Songs\bad.mp3"), &bl, &wl));
        assert!(is_kept(&PathBuf::from(r"C:\Music\skip2\a.mp3"), &bl, &wl)); // 边界不误伤
        assert!(is_kept(&PathBuf::from(r"C:\Songs\good.mp3"), &bl, &wl));
    }

    // C:\a(根)/C:\a\b(黑)/C:\a\b\c(显式子根=白) → c 内照扫，b 下其余跳过
    #[test]
    fn explicit_scan_root_pierces_blacklisted_ancestor() {
        let bl = norm(&[r"C:\a\b"]);
        let wl = norm(&[r"C:\a\b\c"]);
        // b 是白名单祖先：目录保留通行（否则 walk 到不了 c）
        assert!(is_kept(&PathBuf::from(r"C:\a\b"), &bl, &wl));
        // c 及其内容穿透
        assert!(is_kept(&PathBuf::from(r"C:\a\b\c"), &bl, &wl));
        assert!(is_kept(&PathBuf::from(r"C:\a\b\c\song.flac"), &bl, &wl));
        // b 下非 c 的内容仍被黑名单拦下
        assert!(!is_kept(&PathBuf::from(r"C:\a\b\other.mp3"), &bl, &wl));
        assert!(!is_kept(&PathBuf::from(r"C:\a\b\d\song.mp3"), &bl, &wl));
        // 黑名单外一切照常
        assert!(is_kept(&PathBuf::from(r"C:\a\normal.mp3"), &bl, &wl));
    }

    // 黑白交替到第二层：黑 a\b > 白 a\b\c > 黑 a\b\c\skip > 白 a\b\c\skip\keep，skip 处黑名单胜出但它是 keep 的祖先，必须保留通行，keep 内照扫、skip 下其余剪掉
    #[test]
    fn alternating_black_white_reaches_deep_whitelist() {
        let bl = norm(&[r"C:\a\b", r"C:\a\b\c\skip"]);
        let wl = norm(&[r"C:\a\b\c", r"C:\a\b\c\skip\keep"]);
        assert!(is_kept(&PathBuf::from(r"C:\a\b"), &bl, &wl)); // 白名单祖先通行
        assert!(is_kept(&PathBuf::from(r"C:\a\b\c\song.mp3"), &bl, &wl)); // 显式子根内照扫
        assert!(is_kept(&PathBuf::from(r"C:\a\b\c\skip"), &bl, &wl)); // 更深白名单的祖先，通行
        assert!(is_kept(&PathBuf::from(r"C:\a\b\c\skip\keep\x.mp3"), &bl, &wl)); // 最深白名单内照扫
        assert!(!is_kept(&PathBuf::from(r"C:\a\b\c\skip\other.mp3"), &bl, &wl)); // skip 下非 keep 剪掉
        assert!(!is_kept(&PathBuf::from(r"C:\a\b\other.mp3"), &bl, &wl)); // b 下非 c 剪掉
    }

    // 解析失败的文件路径单独带回且不影响 complete：前端要把它标"损坏"而不是"未找到"
    #[test]
    fn broken_file_reported_as_unsupported_and_complete() {
        let dir = std::env::temp_dir().join(format!("hydrogen-scan-broken-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let broken = dir.join("broken.flac");
        std::fs::write(&broken, b"not really flac").unwrap();

        let result = scan_directory(&dir, &[], &[]).unwrap();

        assert!(result.complete);
        assert_eq!(result.unsupported, vec![broken.to_string_lossy().to_string()]);
        assert!(result.tracks.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    // 已枚举文件打开失败（独占锁挡在 open 阶段）必须让结果降为 partial：整表替换不能把"暂时打不开"当"用户删了"
    #[test]
    fn locked_file_makes_scan_partial() {
        let dir = std::env::temp_dir().join(format!("hydrogen-scan-partial-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let locked = dir.join("locked.flac");
        std::fs::write(&locked, b"placeholder").unwrap();
        {
            let Some(_guard) = crate::platform::test_support::hold_exclusive(&locked) else {
                return;
            };
            let result = scan_directory(&dir, &[], &[]).unwrap();
            assert!(!result.complete);
        }
        // 锁释放后同一目录恢复完整（locked.flac 内容是坏的算 Unsupported，不影响完整度）
        let result = scan_directory(&dir, &[], &[]).unwrap();
        assert!(result.complete);
        let _ = std::fs::remove_dir_all(&dir);
    }

    // 根目录不可访问必须报错，不能装成"成功扫出 0 首"（前端拿 Err 才有失败提示可弹）
    #[test]
    fn scan_missing_root_returns_err() {
        let missing = std::env::temp_dir().join(format!("hydrogen-scan-missing-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&missing);
        assert!(scan_directory(&missing, &[], &[]).is_err());
    }

    // 最具体意图优先：显式子根里面还有更深的黑名单时，父根全量扫描也要跳过它，不能因为整个子根是白名单就把里面的黑名单一起放行（那会让扫描入口不同结果不同）
    #[test]
    fn deeper_blacklist_inside_explicit_subroot_still_excludes() {
        let bl = norm(&[r"C:\a\b\skip"]);
        let wl = norm(&[r"C:\a\b"]);
        // 子根内普通内容照扫
        assert!(is_kept(&PathBuf::from(r"C:\a\b\song.flac"), &bl, &wl));
        // 子根内更深的黑名单剪掉（黑名单前缀比白名单更长更具体）
        assert!(!is_kept(&PathBuf::from(r"C:\a\b\skip"), &bl, &wl));
        assert!(!is_kept(&PathBuf::from(r"C:\a\b\skip\x.mp3"), &bl, &wl));
    }
}
