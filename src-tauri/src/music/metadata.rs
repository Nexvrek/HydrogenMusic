use std::path::Path;
use lofty::prelude::*;
use lofty::probe::Probe;
use super::models::TrackMeta;

pub(crate) const AUDIO_EXTENSIONS: &[&str] = &[
    "mp3", "flac", "wav", "m4a", "ogg", "opus",
    "aac", "aiff", "wma", "ape", "webm",
];

pub fn is_audio_file(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| AUDIO_EXTENSIONS.contains(&e.to_lowercase().as_str()))
        .unwrap_or(false)
}

/// 读取结果三分。Option 表达不了"为什么失败"，而失败原因决定了调用方的行为：
/// Unsupported=打开成功后的解析失败，一律按永久无效处理（坏文件/伪装扩展名/不支持格式），跳过或清理记录都行；
/// IoError=打开阶段的 IO 错误（被占用/权限/盘断开），是临时故障，扫描要据此把结果降为 partial、单文件恢复要据此保留原记录，绝不能当成文件没了。
/// 临时/永久按阶段分不按错误码分，理由见 read_track_meta 内注释
pub enum TrackReadOutcome {
    Read(Box<TrackMeta>),
    Unsupported,
    IoError,
}

pub fn read_track_meta(path: &Path) -> TrackReadOutcome {
    // 临时还是永久按"阶段"分，不按 lofty 错误枚举分：打开失败=文件级 IO（占用/权限/盘断开），临时故障；打开成功后的解析失败一律算永久损坏。
    // 不能按错误 kind 分的原因：截断文件在 lofty 里报的是被包成 Io 的 seek 越界（Windows 上 kind=Uncategorized），而真实设备错误也映射 Uncategorized，白名单根本列不全。
    // 解析阶段的错误几乎全是内容问题，读取中途盘刚好断开的窗口只有毫秒级（那种情况下下一个文件的 open 也会失败照样进 partial），为它把损坏文件判成临时会换来永久 partial，不划算
    let probed = match Probe::open(path) {
        Ok(probed) => probed,
        Err(_) => return TrackReadOutcome::IoError,
    };
    let tagged_file = match probed.read() {
        Ok(tagged) => tagged,
        Err(_) => return TrackReadOutcome::Unsupported,
    };

    let properties = tagged_file.properties();
    let duration = properties.duration().as_secs_f64();
    let sample_rate = properties.sample_rate();
    let bit_depth = properties.bit_depth();
    let bitrate = properties.overall_bitrate();

    let tag = tagged_file.primary_tag()
        .or_else(|| tagged_file.first_tag());

    let title = tag
        .and_then(|t| t.title().map(|s| s.to_string()))
        .unwrap_or_else(|| {
            path.file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("Unknown")
                .to_string()
        });

    let artist = tag
        .and_then(|t| t.artist().map(|s| s.to_string()))
        .unwrap_or_else(|| "未知歌手".to_string());

    let album = tag
        .and_then(|t| t.album().map(|s| s.to_string()))
        .unwrap_or_else(|| "未知专辑".to_string());

    let track_number = tag.and_then(|t| t.track());
    let year = tag.and_then(|t| t.year());

    // 读取 BPM（ID3: TBPM, Vorbis: BPM/TEMPO）
    let bpm = tag.and_then(|t| {
        use lofty::prelude::ItemKey;
        t.get_string(&ItemKey::Bpm)
            .and_then(|s| s.trim().parse::<f32>().ok())
            .map(|v| v.round() as u32)
            .filter(|&v| v > 0 && v < 500)
    });

    let format = path.extension()
        .and_then(|e| e.to_str())
        .unwrap_or("unknown")
        .to_uppercase();

    let file_path = path.to_string_lossy().to_string();
    let id = format!("{:x}", md5_hash(&canonical_path_key(&file_path)));

    TrackReadOutcome::Read(Box::new(TrackMeta {
        id,
        title,
        artist,
        album,
        duration,
        file_path,
        track_number,
        year,
        sample_rate,
        bit_depth,
        bitrate,
        bpm,
        format,
    }))
}

/// 曲目 ID 用的路径规范化：小写、按两种分隔符拆组件、丢空组件后用 / 拼回，跟前端 fsPath.ts 的 windowsPathKey 同构（大小写/斜杠方向/连续斜杠/尾斜杠都归一）。
/// 不然 Windows 下 C:\Music\a.flac 和 c:/music/A.FLAC 是同一个文件却拿到两个 ID，去重、长期排除（excludedKeys）、离线 MV 的 trackKey 关联全会被拼写差异绕过。
/// 边界说明：这是词法身份，不解析 . / .. / UNC 变体 / \\?\ 前缀 / junction，输入只来自系统文件选择器和 WalkDir 给出的规范绝对路径；symlink 别名按设计视为不同曲目
fn canonical_path_key(raw: &str) -> String {
    raw.to_lowercase()
        .split(['\\', '/'])
        .filter(|component| !component.is_empty())
        .collect::<Vec<_>>()
        .join("/")
}

fn md5_hash(input: &str) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in input.bytes() {
        hash ^= byte as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

pub fn read_cover_art(path: &Path) -> Option<String> {
    let tagged_file = Probe::open(path).ok()?.read().ok()?;

    let tag = tagged_file.primary_tag()
        .or_else(|| tagged_file.first_tag())?;

    let picture = tag.pictures().first()?;
    let mime = picture.mime_type()
        .map(|m| m.as_str().to_string())
        .unwrap_or_else(|| "image/jpeg".to_string());
    let b64 = base64::Engine::encode(
        &base64::engine::general_purpose::STANDARD,
        picture.data(),
    );
    Some(format!("data:{};base64,{}", mime, b64))
}

#[cfg(test)]
mod tests {
    use super::*;

    // 读取结果分类：坏内容=Unsupported（持久，不该触发 partial）；被独占锁住=IoError（临时，必须触发 partial）
    #[test]
    fn read_outcome_classifies_broken_vs_locked() {
        let dir = std::env::temp_dir().join(format!("hydrogen-meta-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let broken = dir.join("broken.flac");
        std::fs::write(&broken, b"this is not audio").unwrap();
        assert!(matches!(read_track_meta(&broken), TrackReadOutcome::Unsupported));

        // 合法格式头但内容截断：lofty 的 read_exact 报 UnexpectedEof 并包成顶层 Io，必须归 Unsupported（永久损坏），判成临时会让扫描永久 partial
        let truncated = dir.join("truncated.flac");
        std::fs::write(&truncated, b"fLaC").unwrap();
        assert!(matches!(read_track_meta(&truncated), TrackReadOutcome::Unsupported));

        let locked = dir.join("locked.flac");
        std::fs::write(&locked, b"placeholder").unwrap();
        {
            // 独占：其他句柄打开会得到共享冲突的 IO 错误
            let Some(_guard) = crate::platform::test_support::hold_exclusive(&locked) else {
                return;
            };
            assert!(matches!(read_track_meta(&locked), TrackReadOutcome::IoError));
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    // 跨端同向量：tests/fsPath.test.ts 用同一组用例断言 windowsPathKey，两端必须给出同一个键
    #[test]
    fn canonical_path_key_matches_frontend_vectors() {
        assert_eq!(canonical_path_key(r"C:\Music\a.flac"), "c:/music/a.flac");
        assert_eq!(canonical_path_key("c:/music/A.FLAC"), "c:/music/a.flac");
        assert_eq!(canonical_path_key(r"C:\Music\\a.flac"), "c:/music/a.flac"); // 连续斜杠=空组件被丢
        assert_eq!(canonical_path_key(r"C:\Music\sub\"), "c:/music/sub"); // 尾斜杠归一
        assert_eq!(canonical_path_key(r"C:\Music/mixed\slash.mp3"), "c:/music/mixed/slash.mp3");
    }

    // 跨端同向量：曲目 ID 哈希与前端 fsPath.ts 的 localTrackIdFromPath 必须给出同一个值（前端在曲目对象不在手边时按路径构造排除键）。前两个是 FNV-1a 64 公开标准向量，挂了说明实现偏离标准而不只是两端不一致
    #[test]
    fn track_id_hash_matches_frontend_vectors() {
        assert_eq!(format!("{:x}", md5_hash("")), "cbf29ce484222325");
        assert_eq!(format!("{:x}", md5_hash("a")), "af63dc4c8601ec8c");
        assert_eq!(format!("{:x}", md5_hash(&canonical_path_key(r"C:\Music\a.flac"))), "9af134c3fe795338");
        assert_eq!(
            format!("{:x}", md5_hash(&canonical_path_key(r"C:\Music\深海少女\a b.flac"))),
            "aef0dd519f0b2c78",
        );
    }
}
