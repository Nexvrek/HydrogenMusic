use std::collections::BTreeSet;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};
use serde::{Deserialize, Serialize};
use tauri::Emitter;

use crate::dbg_log;
use crate::paths::AppPaths;
use crate::settings::SettingsState;

/// 单文件下载上限。宽松取 1 GiB：防炸盘，不误伤 hires 无损整轨
const MAX_DOWNLOAD_BYTES: u64 = 1024 * 1024 * 1024;
const MAX_LYRIC_BYTES: u64 = 2 * 1024 * 1024;
const MAX_LYRIC_KEY_LEN: usize = 96;
const DOWNLOAD_PROGRESS_INTERVAL: Duration = Duration::from_millis(120);

#[derive(Default)]
struct DownloadControl {
    canceled: AtomicBool,
    paused: AtomicBool,
}

#[derive(Default, Serialize, Deserialize)]
struct DownloadManifest {
    records: std::collections::HashMap<String, String>,
}

pub struct DownloadManager {
    controls: Mutex<std::collections::HashMap<String, Arc<DownloadControl>>>,
    manifest: Mutex<DownloadManifest>,
    manifest_path: PathBuf,
    gate: tokio::sync::Semaphore,
}

impl DownloadManager {
    pub fn new(data_dir: PathBuf, download_dir: &Path) -> Self {
        let manifest_path = data_dir.join("download_manifest.json");
        let (manifest, manifest_trusted) = match std::fs::read_to_string(&manifest_path) {
            Ok(raw) => match serde_json::from_str(&raw) {
                Ok(manifest) => (manifest, true),
                Err(error) => {
                    dbg_log!("[download] 下载安全清单损坏，保留删除暂存文件 error={}", error);
                    (DownloadManifest::default(), false)
                }
            },
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                // 正常首次启动没有暂存文件；若目录里却有删除暂存，缺清单不足以判断事务是否提交
                (DownloadManifest::default(), false)
            }
            Err(error) => {
                dbg_log!("[download] 下载安全清单读取失败，保留删除暂存文件 error={}", error);
                (DownloadManifest::default(), false)
            }
        };
        // 初始化发生在 manager 挂入 Tauri State 前，此时 controls 必为空，因此可安全清理上次崩溃遗留的下载临时文件，不会误删活动任务。
        cleanup_orphan_download_parts(download_dir);
        recover_orphan_delete_stages(download_dir, &manifest, manifest_trusted);
        Self {
            controls: Mutex::new(std::collections::HashMap::new()),
            manifest: Mutex::new(manifest),
            manifest_path,
            gate: tokio::sync::Semaphore::new(1),
        }
    }

    fn save_manifest(&self, manifest: &DownloadManifest) -> Result<(), String> {
        let raw = serde_json::to_string_pretty(manifest)
            .map_err(|e| format!("序列化下载清单失败: {}", e))?;
        crate::paths::atomic_write(&self.manifest_path, &raw)
    }
}

fn download_part_task_id(filename: &str) -> Option<&str> {
    let task_id = filename
        .strip_prefix(".hydrogenmusic-")?
        .strip_suffix(".part")?;
    sanitize_task_id(task_id).ok()
}

fn delete_stage_task_id(filename: &str) -> Option<&str> {
    let remainder = filename.strip_prefix(".hydrogenmusic-delete-")?;
    let (task_id, process_id) = remainder.rsplit_once('-')?;
    if process_id.is_empty() || !process_id.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    sanitize_task_id(task_id).ok()
}

/// 启动时非递归清理当前生效下载目录中的崩溃残留。严格匹配本应用临时名，只删除普通文件；符号链接、目录和其他隐藏文件一律不碰。
fn cleanup_orphan_download_parts(download_dir: &Path) {
    let Ok(entries) = std::fs::read_dir(download_dir) else { return };
    for entry in entries.flatten() {
        let filename = entry.file_name();
        let Some(filename) = filename.to_str() else { continue };
        if download_part_task_id(filename).is_none() {
            continue;
        }
        let path = entry.path();
        let Ok(metadata) = std::fs::symlink_metadata(&path) else { continue };
        if metadata.file_type().is_symlink() || !metadata.is_file() {
            continue;
        }
        if let Err(error) = std::fs::remove_file(&path) {
            dbg_log!("[download] 清理崩溃残留失败 error={}", error);
        }
    }
}

/// 恢复下载删除事务的崩溃窗口：
/// - 清单仍引用 task 且正式路径缺失：删除尚未提交，恢复暂存文件；
/// - 清单已无 task：删除已提交，清理暂存文件；
/// - 清单不可信、正式路径冲突或记录不属于当前目录：保留现场。
fn recover_orphan_delete_stages(
    download_dir: &Path,
    manifest: &DownloadManifest,
    manifest_trusted: bool,
) {
    let Ok(entries) = std::fs::read_dir(download_dir) else { return };
    for entry in entries.flatten() {
        let filename = entry.file_name();
        let Some(filename) = filename.to_str() else { continue };
        let Some(task_id) = delete_stage_task_id(filename) else { continue };
        let stage_path = entry.path();
        let Ok(metadata) = std::fs::symlink_metadata(&stage_path) else { continue };
        if metadata.file_type().is_symlink() || !metadata.is_file() {
            continue;
        }

        if let Some(target) = manifest.records.get(task_id).map(PathBuf::from) {
            if target.parent() != Some(download_dir) || target.exists() {
                dbg_log!(
                    "[download] 删除暂存文件存在路径冲突，保留现场 task_id={}",
                    task_id
                );
                continue;
            }
            if let Err(error) = std::fs::rename(&stage_path, &target) {
                dbg_log!(
                    "[download] 恢复删除暂存文件失败 task_id={} error={}",
                    task_id,
                    error
                );
            }
        } else if manifest_trusted {
            if let Err(error) = std::fs::remove_file(&stage_path) {
                dbg_log!(
                    "[download] 清理已提交删除暂存文件失败 task_id={} error={}",
                    task_id,
                    error
                );
            }
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DownloadProgress {
    task_id: String,
    received_bytes: u64,
    total_bytes: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadResult {
    pub path: String,
    pub filename: String,
    pub size: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadRequest {
    task_id: String,
    url: String,
    filename: String,
    expected_bytes: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadedFileInfo {
    pub path: String,
    pub exists: bool,
    pub size: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteDownloadedFileResult {
    pub path: String,
    pub deleted: bool,
    pub already_missing: bool,
}

/// 下载专用 HTTP client（进程内复用）。read_timeout 保证卡死连接 30s 内报错；total 放宽到 10 分钟给慢网大文件留余量
fn download_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        let mut headers = reqwest::header::HeaderMap::new();
        headers.insert(reqwest::header::ACCEPT_ENCODING, reqwest::header::HeaderValue::from_static("identity"));
        reqwest::Client::builder()
            .default_headers(headers)
            .connect_timeout(Duration::from_secs(10))
            .read_timeout(Duration::from_secs(30))
            .timeout(Duration::from_secs(600))
            .build()
            .expect("构建下载 client 失败")
    })
}

/// 校验下载 URL。安全边界：URL 来自渲染进程，不可信。仅放行 http/https，拒绝 file:/data:/ftp: 等可触达本地资源或绕过网络语义的 scheme
fn validate_download_url(url: &str) -> Result<reqwest::Url, String> {
    let parsed = reqwest::Url::parse(url).map_err(|e| format!("非法 URL: {}", e))?;
    match parsed.scheme() {
        "http" | "https" => Ok(parsed),
        other => Err(format!("不支持的 URL scheme: {}", other)),
    }
}

/// Content-Length 预检（服务端可能不给或谎报，实际写入量另有累计上限兜底）
fn check_content_length(len: Option<u64>, max: u64) -> Result<(), String> {
    match len {
        Some(l) if l > max => Err(format!("文件过大: {} 字节（上限 {}）", l, max)),
        _ => Ok(()),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LyricFiles {
    pub original: Option<String>,
    pub translation: Option<String>,
    pub romanization: Option<String>,
    pub original_unreadable: bool,
    pub translation_unreadable: bool,
    pub romanization_unreadable: bool,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum LyricKind {
    Original,
    Translation,
    Romanization,
}

impl LyricKind {
    fn filename(self) -> &'static str {
        match self {
            Self::Original => "lyrics.lrc",
            Self::Translation => "lyrics.tlyric.lrc",
            Self::Romanization => "lyrics.romalrc.lrc",
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Original => "原文",
            Self::Translation => "翻译",
            Self::Romanization => "罗马音",
        }
    }
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedLyricTrack {
    pub content: Option<String>,
    pub exists: bool,
    pub unreadable: bool,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedLyricBundle {
    pub lyric_key: String,
    pub usable: bool,
    pub original: ManagedLyricTrack,
    pub translation: ManagedLyricTrack,
    pub romanization: ManagedLyricTrack,
}

fn managed_lyric_guard() -> Result<MutexGuard<'static, ()>, String> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
        .lock()
        .map_err(|_| "歌词文件操作锁已损坏".to_string())
}

fn validate_lyric_key(lyric_key: &str) -> Result<&str, String> {
    if lyric_key.is_empty()
        || lyric_key.len() > MAX_LYRIC_KEY_LEN
        || !lyric_key
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return Err("非法歌词键".to_string());
    }
    Ok(lyric_key)
}

fn inspect_plain_dir(path: &Path, label: &str) -> Result<bool, String> {
    match std::fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_symlink() => {
            Err(format!("{}不能是符号链接", label))
        }
        Ok(metadata) if !metadata.is_dir() => Err(format!("{}不是目录", label)),
        Ok(_) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(format!("检查{}失败: {}", label, error)),
    }
}

fn managed_lyric_dir(
    paths: &AppPaths,
    lyric_key: &str,
    create: bool,
) -> Result<Option<PathBuf>, String> {
    let lyric_key = validate_lyric_key(lyric_key)?;
    if !inspect_plain_dir(&paths.data, "应用数据目录")? {
        if !create {
            return Ok(None);
        }
        std::fs::create_dir_all(&paths.data).map_err(|e| format!("创建应用数据目录失败: {}", e))?;
        inspect_plain_dir(&paths.data, "应用数据目录")?;
    }
    let root = paths.lyrics_dir();
    if !inspect_plain_dir(&root, "歌词根目录")? {
        if !create {
            return Ok(None);
        }
        std::fs::create_dir_all(&root).map_err(|e| format!("创建歌词根目录失败: {}", e))?;
        inspect_plain_dir(&root, "歌词根目录")?;
    }

    let dir = root.join(lyric_key);
    if !inspect_plain_dir(&dir, "曲目歌词目录")? {
        if !create {
            return Ok(None);
        }
        std::fs::create_dir(&dir).map_err(|e| format!("创建曲目歌词目录失败: {}", e))?;
        inspect_plain_dir(&dir, "曲目歌词目录")?;
    }
    Ok(Some(dir))
}

fn decode_lyric_bytes(bytes: &[u8]) -> Result<String, String> {
    if let Some(content) = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        return String::from_utf8(content.to_vec()).map_err(|e| format!("UTF-8 解码失败: {}", e));
    }
    if let Some(content) = bytes.strip_prefix(&[0xFF, 0xFE]) {
        return decode_utf16(content, true);
    }
    if let Some(content) = bytes.strip_prefix(&[0xFE, 0xFF]) {
        return decode_utf16(content, false);
    }
    if let Some(little_endian) = likely_utf16_endianness(bytes) {
        return decode_utf16(bytes, little_endian);
    }
    if let Ok(text) = std::str::from_utf8(bytes) {
        return Ok(text.to_string());
    }

    // Windows 上常见的旧歌词文件使用 GBK；严格拒绝替换字符，避免静默显示损坏文本。
    let (text, had_errors) = encoding_rs::GBK.decode_without_bom_handling(bytes);
    if had_errors {
        Err("歌词不是受支持的 UTF-8、UTF-16 或 GBK 编码".to_string())
    } else {
        Ok(text.into_owned())
    }
}

fn likely_utf16_endianness(bytes: &[u8]) -> Option<bool> {
    if bytes.len() < 4 || !bytes.len().is_multiple_of(2) {
        return None;
    }
    let pairs = bytes.len() / 2;
    let even_nuls = bytes.iter().step_by(2).filter(|&&byte| byte == 0).count();
    let odd_nuls = bytes.iter().skip(1).step_by(2).filter(|&&byte| byte == 0).count();
    if odd_nuls * 2 >= pairs && even_nuls * 4 < pairs {
        Some(true)
    } else if even_nuls * 2 >= pairs && odd_nuls * 4 < pairs {
        Some(false)
    } else {
        None
    }
}

fn decode_utf16(bytes: &[u8], little_endian: bool) -> Result<String, String> {
    if !bytes.len().is_multiple_of(2) {
        return Err("UTF-16 歌词字节数不是偶数".to_string());
    }
    let units = bytes.chunks_exact(2).map(|pair| {
        if little_endian {
            u16::from_le_bytes([pair[0], pair[1]])
        } else {
            u16::from_be_bytes([pair[0], pair[1]])
        }
    });
    char::decode_utf16(units)
        .collect::<Result<String, _>>()
        .map_err(|e| format!("UTF-16 解码失败: {}", e))
}

fn read_lyric_text(path: &Path) -> Result<String, String> {
    let metadata = std::fs::symlink_metadata(path).map_err(|e| format!("检查歌词失败: {}", e))?;
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Err("歌词路径不是普通文件".to_string());
    }
    if metadata.len() > MAX_LYRIC_BYTES {
        return Err(format!("歌词文件过大（上限 {} 字节）", MAX_LYRIC_BYTES));
    }
    let bytes = std::fs::read(path).map_err(|e| format!("读取歌词失败: {}", e))?;
    if bytes.len() as u64 > MAX_LYRIC_BYTES {
        return Err(format!("歌词文件过大（上限 {} 字节）", MAX_LYRIC_BYTES));
    }
    decode_lyric_bytes(&bytes)
}

fn parse_lrc_timestamp(tag: &str) -> Option<u64> {
    let bytes = tag.as_bytes();
    if bytes.len() < 8 || bytes[2] != b':' || bytes[5] != b'.' {
        return None;
    }
    let fraction = &bytes[6..];
    if !matches!(fraction.len(), 2 | 3)
        || !bytes[..2].iter().all(u8::is_ascii_digit)
        || !bytes[3..5].iter().all(u8::is_ascii_digit)
        || !fraction.iter().all(u8::is_ascii_digit)
    {
        return None;
    }
    let minutes = u64::from(bytes[0] - b'0') * 10 + u64::from(bytes[1] - b'0');
    let seconds = u64::from(bytes[3] - b'0') * 10 + u64::from(bytes[4] - b'0');
    if seconds >= 60 {
        return None;
    }
    let centiseconds = if fraction.len() == 2 {
        u64::from(fraction[0] - b'0') * 10 + u64::from(fraction[1] - b'0')
    } else {
        let milliseconds = u64::from(fraction[0] - b'0') * 100
            + u64::from(fraction[1] - b'0') * 10
            + u64::from(fraction[2] - b'0');
        (milliseconds + 5) / 10
    };
    Some((minutes * 60 + seconds) * 100 + centiseconds)
}

/// 提取有非空正文的 LRC 时间轴，单位为百分之一秒。同一行的多个前导时间标签都会计入，返回值去重且有序。
pub fn extract_lrc_timeline(raw: &str) -> BTreeSet<u64> {
    let mut timeline = BTreeSet::new();
    for raw_line in raw.lines() {
        let line = raw_line.trim();
        let mut rest = line;
        let mut timestamps = Vec::new();
        while let Some(after_open) = rest.strip_prefix('[') {
            let Some(close) = after_open.find(']') else {
                break;
            };
            let Some(timestamp) = parse_lrc_timestamp(&after_open[..close]) else {
                break;
            };
            timestamps.push(timestamp);
            rest = &after_open[close + 1..];
        }
        if !timestamps.is_empty() && !rest.trim().is_empty() {
            timeline.extend(timestamps);
        }
    }
    timeline
}

fn validate_lrc_content(content: &str, label: &str) -> Result<BTreeSet<u64>, String> {
    let timeline = extract_lrc_timeline(content);
    if timeline.is_empty() {
        Err(format!("{}歌词没有合法非空的 LRC 时间行", label))
    } else {
        Ok(timeline)
    }
}

fn read_managed_track(path: &Path, kind: LyricKind) -> ManagedLyricTrack {
    let metadata = match std::fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return ManagedLyricTrack::default();
        }
        Err(error) => {
            return ManagedLyricTrack {
                exists: true,
                unreadable: true,
                error: Some(format!("检查{}歌词失败: {}", kind.label(), error)),
                ..ManagedLyricTrack::default()
            };
        }
    };
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return ManagedLyricTrack {
            exists: true,
            unreadable: true,
            error: Some(format!("{}歌词路径不是普通文件", kind.label())),
            ..ManagedLyricTrack::default()
        };
    }
    match read_lyric_text(path) {
        Ok(content) => match validate_lrc_content(&content, kind.label()) {
            Ok(_) => ManagedLyricTrack {
                content: Some(content),
                exists: true,
                unreadable: false,
                error: None,
            },
            Err(error) => ManagedLyricTrack {
                content: Some(content),
                exists: true,
                unreadable: true,
                error: Some(error),
            },
        },
        Err(error) => ManagedLyricTrack {
            exists: true,
            unreadable: true,
            error: Some(error),
            ..ManagedLyricTrack::default()
        },
    }
}

fn read_managed_lyric_bundle_at(
    paths: &AppPaths,
    lyric_key: &str,
) -> Result<ManagedLyricBundle, String> {
    validate_lyric_key(lyric_key)?;
    let Some(dir) = managed_lyric_dir(paths, lyric_key, false)? else {
        return Ok(ManagedLyricBundle {
            lyric_key: lyric_key.to_string(),
            usable: false,
            original: ManagedLyricTrack::default(),
            translation: ManagedLyricTrack::default(),
            romanization: ManagedLyricTrack::default(),
        });
    };
    let original = read_managed_track(
        &dir.join(LyricKind::Original.filename()),
        LyricKind::Original,
    );
    let mut translation = read_managed_track(
        &dir.join(LyricKind::Translation.filename()),
        LyricKind::Translation,
    );
    let mut romanization = read_managed_track(
        &dir.join(LyricKind::Romanization.filename()),
        LyricKind::Romanization,
    );
    let usable = original.exists && !original.unreadable && original.content.is_some();
    if usable {
        let original_timeline =
            extract_lrc_timeline(original.content.as_deref().unwrap_or_default());
        for (kind, track) in [
            (LyricKind::Translation, &mut translation),
            (LyricKind::Romanization, &mut romanization),
        ] {
            if track.exists && !track.unreadable {
                let timeline = extract_lrc_timeline(track.content.as_deref().unwrap_or_default());
                if !timeline.is_subset(&original_timeline) {
                    track.unreadable = true;
                    track.error = Some(format!("{}歌词时间轴与原文不匹配", kind.label()));
                }
            }
        }
    }
    Ok(ManagedLyricBundle {
        lyric_key: lyric_key.to_string(),
        usable,
        original,
        translation,
        romanization,
    })
}

fn validate_source_suffix(path: &Path, kind: LyricKind) -> Result<(), String> {
    let name = path
        .file_name()
        .and_then(|value| value.to_str())
        .ok_or_else(|| "歌词源文件名不是有效 UTF-8".to_string())?
        .to_ascii_lowercase();
    let valid = match kind {
        LyricKind::Original => {
            name.ends_with(".lrc")
                && !name.ends_with(".tlyric.lrc")
                && !name.ends_with(".romalrc.lrc")
        }
        LyricKind::Translation => name.ends_with(".tlyric.lrc"),
        LyricKind::Romanization => name.ends_with(".romalrc.lrc"),
    };
    if valid {
        Ok(())
    } else {
        Err(format!("源文件后缀不符合{}歌词类型", kind.label()))
    }
}

fn remove_managed_track(path: &Path) -> Result<(), String> {
    match std::fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_dir() && !metadata.file_type().is_symlink() => {
            Err("歌词目标不是普通文件".to_string())
        }
        Ok(_) => std::fs::remove_file(path).map_err(|e| format!("删除歌词失败: {}", e)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("检查歌词失败: {}", error)),
    }
}

fn import_managed_lyric_at(
    paths: &AppPaths,
    lyric_key: &str,
    kind: LyricKind,
    source_path: &Path,
) -> Result<ManagedLyricBundle, String> {
    validate_source_suffix(source_path, kind)?;
    let content = read_lyric_text(source_path)?;
    let timeline = validate_lrc_content(&content, kind.label())?;
    let dir = managed_lyric_dir(paths, lyric_key, true)?.expect("create=true 必须返回目录");
    let original_path = dir.join(LyricKind::Original.filename());

    if kind != LyricKind::Original {
        let original = read_managed_track(&original_path, LyricKind::Original);
        if !original.exists || original.unreadable || original.content.is_none() {
            return Err("导入附属歌词前必须已有可读原文歌词".to_string());
        }
        let original_timeline =
            extract_lrc_timeline(original.content.as_deref().unwrap_or_default());
        if !timeline.is_subset(&original_timeline) {
            return Err(format!(
                "{}歌词时间轴包含原文中不存在的时间点",
                kind.label()
            ));
        }
    }

    let target = dir.join(kind.filename());
    crate::paths::atomic_write(&target, &content)?;

    // 新原文先原子落盘，再清理失配附属轨；即使清理报错，新原文也不会回滚丢失。
    if kind == LyricKind::Original {
        for auxiliary_kind in [LyricKind::Translation, LyricKind::Romanization] {
            let auxiliary_path = dir.join(auxiliary_kind.filename());
            let track = read_managed_track(&auxiliary_path, auxiliary_kind);
            let matches = track.exists
                && !track.unreadable
                && extract_lrc_timeline(track.content.as_deref().unwrap_or_default())
                    .is_subset(&timeline);
            if track.exists && !matches {
                remove_managed_track(&auxiliary_path)?;
            }
        }
    }
    read_managed_lyric_bundle_at(paths, lyric_key)
}

fn delete_managed_lyric_at(
    paths: &AppPaths,
    lyric_key: &str,
    kind: LyricKind,
) -> Result<ManagedLyricBundle, String> {
    let Some(dir) = managed_lyric_dir(paths, lyric_key, false)? else {
        return read_managed_lyric_bundle_at(paths, lyric_key);
    };
    let target = dir.join(kind.filename());
    remove_managed_track(&target)?;
    read_managed_lyric_bundle_at(paths, lyric_key)
}

#[tauri::command]
pub fn read_managed_lyric_bundle(
    paths: tauri::State<'_, AppPaths>,
    lyric_key: String,
) -> Result<ManagedLyricBundle, String> {
    let _guard = managed_lyric_guard()?;
    read_managed_lyric_bundle_at(&paths, &lyric_key)
}

#[tauri::command]
pub fn import_managed_lyric(
    paths: tauri::State<'_, AppPaths>,
    lyric_key: String,
    kind: LyricKind,
    source_path: String,
) -> Result<ManagedLyricBundle, String> {
    let _guard = managed_lyric_guard()?;
    import_managed_lyric_at(&paths, &lyric_key, kind, Path::new(&source_path))
}

#[tauri::command]
pub fn delete_managed_lyric(
    paths: tauri::State<'_, AppPaths>,
    lyric_key: String,
    kind: LyricKind,
) -> Result<ManagedLyricBundle, String> {
    let _guard = managed_lyric_guard()?;
    delete_managed_lyric_at(&paths, &lyric_key, kind)
}

// 查找歌词文件：同名 .lrc/.txt（原文）+ .tlyric.lrc（翻译）+ .romalrc.lrc（罗马音）
#[tauri::command]
pub fn read_lyric_files(music_path: String) -> LyricFiles {
    let path = Path::new(&music_path);
    let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("");
    let parent = match path.parent() {
        Some(p) => p,
        None => {
            return LyricFiles {
                original: None,
                translation: None,
                romanization: None,
                original_unreadable: false,
                translation_unreadable: false,
                romanization_unreadable: false,
            }
        }
    };

    let mut original = None;
    let mut original_unreadable = false;
    for ext in &["lrc", "txt"] {
        let lrc_path = parent.join(format!("{}.{}", stem, ext));
        if lrc_path.exists() {
            match read_lyric_text(&lrc_path) {
                Ok(text) => {
                    original = Some(text);
                    original_unreadable = false;
                    break;
                }
                Err(_) => original_unreadable = true,
            }
        }
    }

    let mut translation = None;
    let mut translation_unreadable = false;
    let tlyric_path = parent.join(format!("{}.tlyric.lrc", stem));
    if tlyric_path.exists() {
        match read_lyric_text(&tlyric_path) {
            Ok(text) => translation = Some(text),
            Err(_) => translation_unreadable = true,
        }
    }

    let mut romanization = None;
    let mut romanization_unreadable = false;
    let romalrc_path = parent.join(format!("{}.romalrc.lrc", stem));
    if romalrc_path.exists() {
        match read_lyric_text(&romalrc_path) {
            Ok(text) => romanization = Some(text),
            Err(_) => romanization_unreadable = true,
        }
    }

    LyricFiles {
        original,
        translation,
        romanization,
        original_unreadable,
        translation_unreadable,
        romanization_unreadable,
    }
}

/// 读取下载目录：settings.downloadDir 非空用之，否则默认 downloads/ 分区
pub(crate) fn read_download_dir(settings: &SettingsState, paths: &AppPaths) -> String {
    let dir = settings.snapshot().download_dir;
    if dir.is_empty() {
        paths.downloads.to_string_lossy().to_string()
    } else {
        dir
    }
}

/// 校验并净化下载文件名。安全边界：filename 来自渲染进程，不可信。
/// 1. 拒绝路径分隔符（`/`、`\`），确保输入始终是单一文件名组件；曲名中的连续点合法
/// 2. Windows 非法字符（<>:"|?* 与控制字符）替换为下划线，曲名里出现属正常（如 "What?"），净化而非拒绝
/// 3. 去掉尾部空格/点（Windows 不允许）、拒绝设备保留名（CON/PRN/...）
pub(crate) fn sanitize_download_filename(name: &str) -> Result<String, String> {
    if name.trim().is_empty() {
        return Err("文件名为空".to_string());
    }
    if name.contains('/') || name.contains('\\') {
        return Err(format!("非法文件名: {}", name));
    }
    let cleaned: String = name
        .chars()
        .map(|c| {
            if matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*') || (c as u32) < 0x20 {
                '_'
            } else {
                c
            }
        })
        .collect();
    let cleaned = cleaned.trim_end_matches([' ', '.']).trim_start().to_string();
    if cleaned.is_empty() {
        return Err("文件名为空".to_string());
    }
    // Windows 设备保留名按主干（首个 . 前）判断，大小写不敏感
    let stem = cleaned.split('.').next().unwrap_or("").to_ascii_uppercase();
    const RESERVED: [&str; 22] = [
        "CON", "PRN", "AUX", "NUL",
        "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
        "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
    ];
    if RESERVED.contains(&stem.as_str()) {
        return Err(format!("非法文件名: {}", name));
    }
    Ok(cleaned)
}

fn sanitize_task_id(task_id: &str) -> Result<&str, String> {
    if task_id.is_empty()
        || task_id.len() > 80
        || !task_id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    {
        return Err("非法下载任务 ID".to_string());
    }
    Ok(task_id)
}

pub(crate) fn choose_available_path(dir: &Path, filename: &str) -> PathBuf {
    let requested = dir.join(filename);
    if !requested.exists() {
        return requested;
    }
    let path = Path::new(filename);
    let stem = path.file_stem().and_then(|v| v.to_str()).unwrap_or(filename);
    let extension = path.extension().and_then(|v| v.to_str());
    for index in 1..10_000 {
        let candidate = match extension {
            Some(ext) => dir.join(format!("{} ({index}).{}", stem, ext)),
            None => dir.join(format!("{} ({index})", stem)),
        };
        if !candidate.exists() {
            return candidate;
        }
    }
    dir.join(format!("{}-{}", filename, std::process::id()))
}

fn get_control(
    manager: &DownloadManager,
    task_id: &str,
) -> Result<Arc<DownloadControl>, String> {
    manager.controls.lock()
        .map_err(|_| "下载任务状态锁已损坏".to_string())?
        .get(task_id)
        .cloned()
        .ok_or_else(|| "下载任务不存在".to_string())
}

#[tauri::command]
pub fn pause_download(manager: tauri::State<'_, DownloadManager>, task_id: String) -> Result<(), String> {
    get_control(&manager, sanitize_task_id(&task_id)?)?
        .paused.store(true, Ordering::Release);
    Ok(())
}

#[tauri::command]
pub fn resume_download(manager: tauri::State<'_, DownloadManager>, task_id: String) -> Result<(), String> {
    get_control(&manager, sanitize_task_id(&task_id)?)?
        .paused.store(false, Ordering::Release);
    Ok(())
}

#[tauri::command]
pub fn cancel_download(manager: tauri::State<'_, DownloadManager>, task_id: String) -> Result<(), String> {
    get_control(&manager, sanitize_task_id(&task_id)?)?
        .canceled.store(true, Ordering::Release);
    Ok(())
}

#[tauri::command]
pub fn get_downloaded_file(
    manager: tauri::State<'_, DownloadManager>,
    task_id: String,
) -> Result<Option<DownloadedFileInfo>, String> {
    let task_id = sanitize_task_id(&task_id)?;
    let manifest = manager.manifest.lock()
        .map_err(|_| "下载清单锁已损坏".to_string())?;
    let Some(path) = manifest.records.get(task_id) else { return Ok(None) };
    let metadata = std::fs::metadata(path).ok();
    Ok(Some(DownloadedFileInfo {
        path: path.clone(),
        exists: metadata.as_ref().is_some_and(|m| m.is_file()),
        size: metadata.map(|m| m.len()),
    }))
}

#[tauri::command]
pub fn delete_downloaded_file(
    manager: tauri::State<'_, DownloadManager>,
    task_id: String,
) -> Result<DeleteDownloadedFileResult, String> {
    let task_id = sanitize_task_id(&task_id)?;
    let mut manifest = manager.manifest.lock()
        .map_err(|_| "下载清单锁已损坏".to_string())?;
    let path = manifest.records.get(task_id).cloned()
        .ok_or_else(|| "下载记录不存在".to_string())?;
    let target = PathBuf::from(&path);
    let symlink_meta = std::fs::symlink_metadata(&target).ok();
    if symlink_meta.as_ref().is_some_and(|m| m.file_type().is_symlink()) {
        return Err("拒绝删除符号链接下载文件".to_string());
    }
    if symlink_meta.as_ref().is_some_and(|m| !m.is_file()) {
        return Err("下载记录指向的不是普通文件".to_string());
    }
    let already_missing = symlink_meta.is_none();
    let staged_path = target.with_file_name(format!(
        ".hydrogenmusic-delete-{}-{}",
        task_id,
        std::process::id()
    ));
    if !already_missing {
        let _ = std::fs::remove_file(&staged_path);
        // 同目录改名先释放正式路径；清单保存失败时可原子改回，避免“报失败但文件已没了”
        std::fs::rename(&target, &staged_path).map_err(|e| format!("删除下载文件失败: {}", e))?;
    }
    manifest.records.remove(task_id);
    if let Err(error) = manager.save_manifest(&manifest) {
        manifest.records.insert(task_id.to_string(), path.clone());
        if !already_missing {
            std::fs::rename(&staged_path, &target)
                .map_err(|rollback| format!("{}；恢复下载文件失败: {}", error, rollback))?;
        }
        return Err(error);
    }
    if !already_missing {
        // 正式路径和清单均已删除；临时文件清理由系统/后续人工处理兜底，不反报业务失败
        let _ = std::fs::remove_file(&staged_path);
    }
    Ok(DeleteDownloadedFileResult {
        path,
        deleted: !already_missing,
        already_missing,
    })
}

/// 下载文件到下载目录。流式写入 .part 临时文件，完成后原子改名，中断/失败不会留下残缺的正式文件
#[tauri::command]
pub async fn download_song(
    app: tauri::AppHandle,
    paths: tauri::State<'_, AppPaths>,
    settings: tauri::State<'_, SettingsState>,
    manager: tauri::State<'_, DownloadManager>,
    request: DownloadRequest,
) -> Result<DownloadResult, String> {
    let task_id = sanitize_task_id(&request.task_id)?.to_string();
    let _permit = manager.gate.acquire().await
        .map_err(|_| "下载队列已关闭".to_string())?;
    let filename = sanitize_download_filename(&request.filename)?;
    let dir = read_download_dir(&settings, &paths);
    let dir_path = PathBuf::from(&dir);
    std::fs::create_dir_all(&dir_path).map_err(|e| format!("创建目录失败: {}", e))?;

    let file_path = choose_available_path(&dir_path, &filename);
    // 纵深防御：净化后拼出的路径必须仍在下载目录内
    if file_path.parent() != Some(dir_path.as_path()) {
        return Err(format!("非法文件名: {}", filename));
    }
    let actual_filename = file_path.file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| "下载文件名无法转换为 UTF-8".to_string())?
        .to_string();
    let part_path = dir_path.join(format!(".hydrogenmusic-{}.part", task_id));
    let _ = std::fs::remove_file(&part_path);

    let parsed_url = validate_download_url(&request.url)?;

    let control = Arc::new(DownloadControl::default());
    {
        let mut controls = manager.controls.lock()
            .map_err(|_| "下载任务状态锁已损坏".to_string())?;
        if controls.insert(task_id.clone(), control.clone()).is_some() {
            return Err("下载任务已存在".to_string());
        }
    }

    // control 在发请求前注册，等待响应阶段也能接收取消；统一收尾防止错误路径遗留任务状态
    let download_result: Result<DownloadResult, String> = async {
        // HTTP 错误状态（404/403 等）直接报错，不把错误页正文当歌曲写盘
        let response = download_client()
            .get(parsed_url)
            .send()
            .await
            // reqwest 错误的 Display 带完整地址，播放地址里常有签名，进文案前摘掉
            .map_err(|e| format!("下载失败: {}", e.without_url()))?
            .error_for_status()
            .map_err(|e| format!("下载失败: HTTP {}", e.status().map(|s| s.to_string()).unwrap_or_default()))?;
        if control.canceled.load(Ordering::Acquire) {
            return Err("DOWNLOAD_CANCELED".to_string());
        }
        let response_total = response.content_length();
        let total_bytes = response_total.or(request.expected_bytes.filter(|v| *v > 0));
        check_content_length(total_bytes, MAX_DOWNLOAD_BYTES)?;

        // 逐块流式写入，不把整首歌读进内存；累计字节数是 Content-Length 之外的第二道上限
        let mut file = std::fs::File::create(&part_path).map_err(|e| format!("创建文件失败: {}", e))?;
        let mut resp = response;
        let mut written: u64 = 0;
        let mut last_emit = Instant::now() - DOWNLOAD_PROGRESS_INTERVAL;
        while let Some(chunk) = resp.chunk().await.map_err(|e| format!("读取数据失败: {}", e.without_url()))? {
            if control.canceled.load(Ordering::Acquire) {
                return Err("DOWNLOAD_CANCELED".to_string());
            }
            while control.paused.load(Ordering::Acquire) {
                if control.canceled.load(Ordering::Acquire) {
                    return Err("DOWNLOAD_CANCELED".to_string());
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            written += chunk.len() as u64;
            if written > MAX_DOWNLOAD_BYTES {
                return Err(format!("文件过大: 超过 {} 字节上限", MAX_DOWNLOAD_BYTES));
            }
            file.write_all(&chunk).map_err(|e| format!("写入文件失败: {}", e))?;
            if last_emit.elapsed() >= DOWNLOAD_PROGRESS_INTERVAL {
                let _ = app.emit("download-progress", DownloadProgress {
                    task_id: task_id.clone(),
                    received_bytes: written,
                    total_bytes,
                });
                last_emit = Instant::now();
            }
        }
        file.flush().map_err(|e| format!("写入文件失败: {}", e))?;
        let _ = app.emit("download-progress", DownloadProgress {
            task_id: task_id.clone(),
            received_bytes: written,
            total_bytes: total_bytes.or(Some(written)),
        });
        drop(file);
        std::fs::rename(&part_path, &file_path).map_err(|e| format!("写入文件失败: {}", e))?;
        let final_path = file_path.to_string_lossy().to_string();
        let size = std::fs::metadata(&file_path).map(|m| m.len()).unwrap_or(0);
        {
            let mut manifest = manager.manifest.lock()
                .map_err(|_| "下载清单锁已损坏".to_string())?;
            manifest.records.insert(task_id.clone(), final_path.clone());
            if let Err(e) = manager.save_manifest(&manifest) {
                let _ = std::fs::remove_file(&file_path);
                manifest.records.remove(&task_id);
                return Err(e);
            }
        }
        Ok(DownloadResult { path: final_path, filename: actual_filename, size })
    }
    .await;

    manager.controls.lock()
        .map_err(|_| "下载任务状态锁已损坏".to_string())?
        .remove(&task_id);

    if download_result.is_err() {
        let _ = std::fs::remove_file(&part_path);
    }
    download_result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn download_client_sends_identity_accept_encoding() {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 2048];
            let n = stream.read(&mut buf).unwrap();
            let request = String::from_utf8_lossy(&buf[..n]).to_ascii_lowercase();
            stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n").unwrap();
            request
        });
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let response = runtime
            .block_on(async { download_client().get(format!("http://{addr}/song")).send().await })
            .unwrap();
        assert_eq!(response.status(), 200);
        let request = server.join().unwrap();
        assert!(request.contains("accept-encoding: identity"), "{request}");
    }

    fn lyric_test_paths(tag: &str) -> (PathBuf, AppPaths) {
        let root = std::env::temp_dir().join(format!(
            "hydrogen-managed-lyric-test-{}-{}",
            tag,
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let paths = AppPaths::new(root.clone());
        paths.ensure_dirs().unwrap();
        (root, paths)
    }

    #[test]
    fn decodes_common_lyric_encodings() {
        let text = "[00:01.00]纯音乐，请欣赏";
        assert_eq!(decode_lyric_bytes(text.as_bytes()).unwrap(), text);

        let mut utf8_bom = vec![0xEF, 0xBB, 0xBF];
        utf8_bom.extend_from_slice(text.as_bytes());
        assert_eq!(decode_lyric_bytes(&utf8_bom).unwrap(), text);

        let utf16: Vec<u16> = text.encode_utf16().collect();
        let mut utf16_le = vec![0xFF, 0xFE];
        utf16_le.extend(utf16.iter().flat_map(|unit| unit.to_le_bytes()));
        assert_eq!(decode_lyric_bytes(&utf16_le).unwrap(), text);

        let mut utf16_be = vec![0xFE, 0xFF];
        utf16_be.extend(utf16.iter().flat_map(|unit| unit.to_be_bytes()));
        assert_eq!(decode_lyric_bytes(&utf16_be).unwrap(), text);

        let utf16_ascii: Vec<u16> = "[00:01.00]Instrumental".encode_utf16().collect();
        let utf16_le_no_bom: Vec<u8> = utf16_ascii.iter().flat_map(|unit| unit.to_le_bytes()).collect();
        assert_eq!(decode_lyric_bytes(&utf16_le_no_bom).unwrap(), "[00:01.00]Instrumental");

        let utf16_be_no_bom: Vec<u8> = utf16_ascii.iter().flat_map(|unit| unit.to_be_bytes()).collect();
        assert_eq!(decode_lyric_bytes(&utf16_be_no_bom).unwrap(), "[00:01.00]Instrumental");

        let gbk = [
            0x5B, 0x30, 0x30, 0x3A, 0x30, 0x31, 0x2E, 0x30, 0x30, 0x5D, 0xB4, 0xBF, 0xD2,
            0xF4, 0xC0, 0xD6, 0xA3, 0xAC, 0xC7, 0xEB, 0xD0, 0xC0, 0xC9, 0xCD,
        ];
        assert_eq!(decode_lyric_bytes(&gbk).unwrap(), text);
    }

    #[test]
    fn rejects_malformed_lyric_encoding() {
        assert!(decode_lyric_bytes(&[0xFF]).is_err());
        assert!(decode_lyric_bytes(&[0xFF, 0xFE, 0x00]).is_err());
    }

    #[test]
    fn accepts_empty_lyric_file() {
        assert_eq!(decode_lyric_bytes(&[]).unwrap(), "");
    }

    #[test]
    fn extracts_lrc_timeline_with_centisecond_rounding() {
        let timeline = extract_lrc_timeline(
            "[ar:Someone]\n[00:01.004]ignored rounding down\n[00:01.005]rounded up\n[00:02.00][00:03.999]shared\n[00:04.00]   \n[00:60.00]invalid",
        );
        assert_eq!(timeline, BTreeSet::from([100, 101, 200, 400]));
    }

    #[test]
    fn validates_lyric_keys_and_source_suffixes() {
        for good in ["local_ab12", "demo-123", "A_1"] {
            assert_eq!(validate_lyric_key(good).unwrap(), good);
        }
        for bad in ["", "../song", "local:song", "有中文", "a/b", "a\\b"] {
            assert!(validate_lyric_key(bad).is_err(), "应拒绝: {bad}");
        }
        assert!(validate_source_suffix(Path::new("song.lrc"), LyricKind::Original).is_ok());
        assert!(validate_source_suffix(Path::new("song.tlyric.lrc"), LyricKind::Original).is_err());
        assert!(
            validate_source_suffix(Path::new("song.romalrc.lrc"), LyricKind::Original).is_err()
        );
        assert!(
            validate_source_suffix(Path::new("song.tlyric.lrc"), LyricKind::Translation).is_ok()
        );
        assert!(
            validate_source_suffix(Path::new("song.romalrc.lrc"), LyricKind::Romanization).is_ok()
        );
    }

    #[test]
    fn imports_utf16_as_utf8_without_touching_source() {
        let (root, paths) = lyric_test_paths("utf16");
        let source = root.join("source.lrc");
        let text = "[00:01.00]第一行";
        let mut encoded = vec![0xFF, 0xFE];
        encoded.extend(text.encode_utf16().flat_map(u16::to_le_bytes));
        std::fs::write(&source, &encoded).unwrap();

        let bundle =
            import_managed_lyric_at(&paths, "local_ab12", LyricKind::Original, &source).unwrap();
        assert!(bundle.usable);
        assert_eq!(bundle.original.content.as_deref(), Some(text));
        assert_eq!(std::fs::read(&source).unwrap(), encoded);
        assert_eq!(
            std::fs::read(paths.lyrics_dir().join("local_ab12/lyrics.lrc")).unwrap(),
            text.as_bytes()
        );
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn auxiliary_import_requires_matching_original_timeline() {
        let (root, paths) = lyric_test_paths("auxiliary");
        let translation = root.join("song.tlyric.lrc");
        std::fs::write(&translation, "[00:01.00]one").unwrap();
        assert!(
            import_managed_lyric_at(&paths, "local_aux", LyricKind::Translation, &translation,)
                .is_err()
        );

        let original = root.join("song.lrc");
        std::fs::write(&original, "[00:01.00]一\n[00:02.00]二").unwrap();
        import_managed_lyric_at(&paths, "local_aux", LyricKind::Original, &original).unwrap();
        std::fs::write(&translation, "[00:03.00]missing").unwrap();
        assert!(
            import_managed_lyric_at(&paths, "local_aux", LyricKind::Translation, &translation,)
                .is_err()
        );
        std::fs::write(&translation, "[00:02.004]two").unwrap();
        let bundle =
            import_managed_lyric_at(&paths, "local_aux", LyricKind::Translation, &translation)
                .unwrap();
        assert_eq!(
            bundle.translation.content.as_deref(),
            Some("[00:02.004]two")
        );
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn replacing_original_keeps_matching_auxiliary_and_drops_stale_track() {
        let (root, paths) = lyric_test_paths("replace-original");
        let original = root.join("song.lrc");
        let translation = root.join("song.tlyric.lrc");
        let romanization = root.join("song.romalrc.lrc");
        std::fs::write(&original, "[00:01.00]一\n[00:02.00]二").unwrap();
        std::fs::write(&translation, "[00:01.00]one").unwrap();
        std::fs::write(&romanization, "[00:02.00]er").unwrap();
        import_managed_lyric_at(&paths, "local_replace", LyricKind::Original, &original).unwrap();
        import_managed_lyric_at(
            &paths,
            "local_replace",
            LyricKind::Translation,
            &translation,
        )
        .unwrap();
        import_managed_lyric_at(
            &paths,
            "local_replace",
            LyricKind::Romanization,
            &romanization,
        )
        .unwrap();

        std::fs::write(&original, "[00:01.00]新原文").unwrap();
        let bundle =
            import_managed_lyric_at(&paths, "local_replace", LyricKind::Original, &original)
                .unwrap();
        assert_eq!(bundle.original.content.as_deref(), Some("[00:01.00]新原文"));
        assert!(bundle.translation.exists);
        assert!(!bundle.romanization.exists);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn deleting_original_leaves_auxiliary_but_disables_bundle() {
        let (root, paths) = lyric_test_paths("delete-original");
        let dir = managed_lyric_dir(&paths, "local_delete", true)
            .unwrap()
            .unwrap();
        std::fs::write(dir.join("lyrics.lrc"), "[00:01.00]一").unwrap();
        std::fs::write(dir.join("lyrics.tlyric.lrc"), "[00:01.00]one").unwrap();

        let bundle = delete_managed_lyric_at(&paths, "local_delete", LyricKind::Original).unwrap();
        assert!(!bundle.usable);
        assert!(!bundle.original.exists);
        assert!(bundle.translation.exists);
        assert_eq!(bundle.translation.content.as_deref(), Some("[00:01.00]one"));
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn rejects_path_traversal() {
        // 路径穿越与目录分隔符一律拒绝
        for bad in ["..\\evil.mp3", "../evil.mp3", "a/../b.mp3", "sub\\a.mp3", "sub/a.mp3", "..", ""] {
            assert!(sanitize_download_filename(bad).is_err(), "应拒绝: {bad}");
        }
    }

    #[test]
    fn sanitizes_windows_illegal_chars() {
        // 曲名中的非法字符净化为 _，不整体拒绝
        assert_eq!(sanitize_download_filename("What? - Artist.flac").unwrap(), "What_ - Artist.flac");
        assert_eq!(sanitize_download_filename("A<B>C\"D|E*F.mp3").unwrap(), "A_B_C_D_E_F.mp3");
        assert_eq!(sanitize_download_filename("AC:DC.mp3").unwrap(), "AC_DC.mp3");
        // 尾部点/空格去除（Windows 不允许）
        assert_eq!(sanitize_download_filename("song.mp3. ").unwrap(), "song.mp3");
    }

    #[test]
    fn rejects_reserved_device_names() {
        for bad in ["CON.mp3", "con.flac", "NUL", "COM1.wav", "lpt9.mp3"] {
            assert!(sanitize_download_filename(bad).is_err(), "应拒绝: {bad}");
        }
        // 保留名作为子串是允许的
        assert!(sanitize_download_filename("CONCERT.mp3").is_ok());
    }

    #[test]
    fn keeps_normal_names_unchanged() {
        assert_eq!(
            sanitize_download_filename("塞壬唱片 - Operation Pyrite.flac").unwrap(),
            "塞壬唱片 - Operation Pyrite.flac"
        );
        assert_eq!(
            sanitize_download_filename("Artist - Wait..mp3").unwrap(),
            "Artist - Wait..mp3"
        );
    }

    #[test]
    fn rejects_non_http_url_schemes() {
        for bad in [
            "file:///C:/Windows/system.ini",
            "ftp://example.com/a.mp3",
            "data:audio/mp3;base64,AAAA",
            "javascript:alert(1)",
            "not a url",
        ] {
            assert!(validate_download_url(bad).is_err(), "应拒绝: {bad}");
        }
        // 明文 http 也放行：音频 CDN 常见如此，这里只挡 scheme 类注入
        assert!(validate_download_url("http://cdn.example.com/song.mp3").is_ok());
        assert!(validate_download_url("https://example.com/song.flac").is_ok());
    }

    #[test]
    fn content_length_precheck() {
        // 无 Content-Length 或在限内放行，超限拒绝
        assert!(check_content_length(None, 100).is_ok());
        assert!(check_content_length(Some(100), 100).is_ok());
        assert!(check_content_length(Some(101), 100).is_err());
    }

    #[test]
    fn validates_download_task_ids() {
        for good in ["task-1", "demo_123", "A1"] {
            assert!(sanitize_task_id(good).is_ok());
        }
        for bad in ["", "../task", "task id", "a/b", "a\\b"] {
            assert!(sanitize_task_id(bad).is_err());
        }
    }

    #[test]
    fn chooses_non_clobbering_download_path() {
        let dir = std::env::temp_dir().join(format!("hydrogen-download-path-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("song.flac"), b"old").unwrap();
        assert_eq!(choose_available_path(&dir, "song.flac"), dir.join("song (1).flac"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn startup_cleanup_only_removes_strict_top_level_part_files() {
        let dir = std::env::temp_dir().join(format!(
            "hydrogen-download-cleanup-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("nested")).unwrap();

        let removable = dir.join(".hydrogenmusic-task_1.part");
        let invalid_id = dir.join(".hydrogenmusic-task id.part");
        let wrong_suffix = dir.join(".hydrogenmusic-task_2.part.bak");
        let delete_stage = dir.join(".hydrogenmusic-delete-task_3-123");
        let normal_hidden = dir.join(".keep.part");
        let nested_part = dir.join("nested").join(".hydrogenmusic-task_4.part");
        let matching_dir = dir.join(".hydrogenmusic-task_5.part");
        for path in [
            &removable,
            &invalid_id,
            &wrong_suffix,
            &delete_stage,
            &normal_hidden,
            &nested_part,
        ] {
            std::fs::write(path, b"partial").unwrap();
        }
        std::fs::create_dir(&matching_dir).unwrap();

        cleanup_orphan_download_parts(&dir);

        assert!(!removable.exists());
        for kept in [invalid_id, wrong_suffix, delete_stage, normal_hidden, nested_part, matching_dir] {
            assert!(kept.exists(), "不应清理: {}", kept.display());
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
