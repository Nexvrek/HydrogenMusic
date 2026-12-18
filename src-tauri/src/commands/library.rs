use std::path::Path;
use crate::music::scanner::{scan_directory, ScanResult};
use crate::music::metadata::{read_cover_art, read_track_meta, TrackReadOutcome};
use crate::music::models::TrackMeta;

#[tauri::command]
pub fn scan_music_directory(
    path: String,
    excluded: Vec<String>,
    whitelisted: Vec<String>,
) -> Result<ScanResult, String> {
    scan_directory(Path::new(&path), &excluded, &whitelisted)
}

/// 逐路径读取的四分结果：tracks=读出来的；missing=确认路径不存在（真丢了，可以清理记录）；unsupported=文件在但按永久无效处理（损坏/被换成非音频/不支持格式，打开成功后的解析失败都算这类，同样可以清理）；三边都不在的=存在性确认不了或打开阶段临时 IO 错误（被占用/权限/盘断开），调用方保留原记录别当丢失处理
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackMetadataResult {
    pub tracks: Vec<TrackMeta>,
    pub missing: Vec<String>,
    pub unsupported: Vec<String>,
}

/// "文件不存在"只有在它的盘根仍可达时才可信：拔盘/断网时 Windows 会把 ERROR_INVALID_DRIVE / ERROR_BAD_NETPATH 这类错误映射成 NotFound，整条路径都报不存在，直接信了会把暂时不可达的盘上的记录当成真丢了永久清掉
fn missing_is_confirmed(path: &Path) -> bool {
    path.ancestors()
        .last()
        .map(|root| root.try_exists().unwrap_or(false))
        .unwrap_or(false)
}

#[tauri::command]
pub fn get_track_metadata(paths: Vec<String>) -> TrackMetadataResult {
    let mut tracks = Vec::new();
    let mut missing = Vec::new();
    let mut unsupported = Vec::new();
    for p in paths {
        let path = Path::new(&p);
        // metadata 而不是 exists/try_exists 一把梭：要同时区分不存在/权限错误/路径变成了目录
        match std::fs::metadata(path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                if missing_is_confirmed(path) {
                    missing.push(p);
                }
                // 盘根都不可达的不归类：整块盘暂时不在，保留原记录
                continue;
            }
            Err(_) => continue, // 权限/IO 探测错误：临时状态，保留原记录
            Ok(meta) if !meta.is_file() => {
                unsupported.push(p); // 路径被换成了目录之类：永久无效，可清理
                continue;
            }
            Ok(_) => {}
        }
        match read_track_meta(path) {
            TrackReadOutcome::Read(meta) => tracks.push(*meta),
            TrackReadOutcome::Unsupported => unsupported.push(p),
            TrackReadOutcome::IoError => {} // 暂时读不出：保留原记录
        }
    }
    TrackMetadataResult { tracks, missing, unsupported }
}

#[tauri::command]
pub fn get_cover_art(file_path: String) -> Option<String> {
    read_cover_art(Path::new(&file_path))
}

#[cfg(test)]
mod tests {
    use super::*;

    // command 层真实产生四分：missing（盘根可达+确认不存在）/unsupported（坏文件、路径变目录）/临时读不出（独占锁，哪个数组都不进）
    #[test]
    fn track_metadata_classifies_four_ways() {
        let dir = std::env::temp_dir().join(format!("hydrogen-meta4-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let gone = dir.join("gone.flac"); // 不创建：确认不存在（temp 在本地盘，盘根可达）
        let broken = dir.join("broken.flac");
        std::fs::write(&broken, b"junk").unwrap();
        let as_dir = dir.join("wasfile.flac"); // 路径被换成目录
        std::fs::create_dir_all(&as_dir).unwrap();
        let locked = dir.join("locked.flac");
        std::fs::write(&locked, b"placeholder").unwrap();
        let Some(_guard) = crate::platform::test_support::hold_exclusive(&locked) else {
            return;
        };

        let result = get_track_metadata(vec![
            gone.to_string_lossy().to_string(),
            broken.to_string_lossy().to_string(),
            as_dir.to_string_lossy().to_string(),
            locked.to_string_lossy().to_string(),
        ]);

        assert_eq!(result.missing, vec![gone.to_string_lossy().to_string()]);
        // 逐项点名，只数总数的话分类互换了也发现不了
        assert!(result.unsupported.contains(&broken.to_string_lossy().to_string()));
        assert!(result.unsupported.contains(&as_dir.to_string_lossy().to_string()));
        assert_eq!(result.unsupported.len(), 2);
        assert!(result.tracks.is_empty());
        // locked 哪个数组都不进：临时打不开，调用方保留原记录
        drop(_guard);
        let _ = std::fs::remove_dir_all(&dir);
    }

    // 盘根不可达时 NotFound 不可信（拔盘被 Windows 压成"文件不存在"）：不归 missing，保留记录
    #[test]
    fn unreachable_drive_root_is_not_missing() {
        let drive = (b'D'..=b'Z')
            .map(|c| format!("{}:\\", c as char))
            .find(|root| !std::path::Path::new(root).try_exists().unwrap_or(true));
        let Some(drive) = drive else { return }; // 26 个盘符全被占的机器上没法测，直接过
        let path = format!("{}hydrogen-test\\ghost.flac", drive);

        let result = get_track_metadata(vec![path]);

        assert!(result.missing.is_empty());
        assert!(result.unsupported.is_empty());
        assert!(result.tracks.is_empty());
    }
}
