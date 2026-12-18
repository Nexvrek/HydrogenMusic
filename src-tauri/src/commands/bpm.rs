//! BPM 离线分析（元数据里没有 BPM 时用）：stratum-dsp 分析解出来的单声道样本。
//!
//! 分两段出结果：先分析开头 45 秒给个初值，播放时再按整首歌分析一次纠正，纠正过的记下来，之后再放这首直接用，不再分析。云端歌不另下载：只读播放引擎里当前这首的下载缓存，而且只读不催（见 HttpResource::passive_reader），当前这首本来就会整首下完，分析不多花一个字节，也不跟播放抢带宽。

use crate::audio::commands::AudioEngine;
use crate::audio::engine::SourceSpec;
use crate::dbg_log;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::File;
use std::io;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use stratum_dsp::{analyze_audio, AnalysisConfig};
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::io::MediaSource;

/// 初值只分析开头这么多秒
const BPM_HEAD_SECONDS: usize = 45;
/// 按整首纠正时最多分析这么长：十分钟的单声道样本已经是一百多兆，再长的（串烧、播客）取前这么多判节拍也够了
const BPM_WHOLE_MAX_SECONDS: usize = 600;
/// 解出来不到这么多秒就不分析，太短的样本节拍判不准
const BPM_MIN_SECONDS: usize = 5;

/// 一首歌的分析结果
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq)]
struct BpmEntry {
    bpm: f64,
    /// 是按整首歌分析的。开头 45 秒的初值不算，播放时会再按整首纠正一次
    whole: bool,
}

/// bpm_data.json 里的一条。早先只存数值（都是开头 45 秒的结果），读入时折成 BpmEntry 并当场写回新格式
#[derive(Deserialize)]
#[serde(untagged)]
enum StoredEntry {
    Entry(BpmEntry),
    Legacy(f64),
}

pub struct BpmCache {
    data: Mutex<HashMap<String, BpmEntry>>,
    // BPM 持久数据文件（data/bpm_data.json）：用户数据，不属于缓存，清缓存不碰
    path: PathBuf,
    // 缓存分区（cache/）："清空缓存"唯一允许操作的目录
    cache_dir: PathBuf,
    // 正在跑的那次分析。业务上同时只有当前曲需要分析：新一次分析开始、或前端切歌叫停时置位取消标记，读网络缓存的那一路在等数据时醒来退出（同时放掉手里拿着的下载缓存），解码循环每包看一眼
    running: Mutex<Running>,
}

/// 前端每次分析带一个递增的编号。叫停与开始是两个独立的调用，到这里的先后不保证：叫停只停编号比它小的，晚到的旧请求也顶不掉已经开始的新请求
struct Running {
    token: u64,
    cancel: Arc<AtomicBool>,
}

impl BpmCache {
    pub fn new(data_dir: PathBuf, cache_dir: PathBuf) -> Self {
        let path = data_dir.join("bpm_data.json");
        let stored: HashMap<String, StoredEntry> =
            std::fs::read_to_string(&path).ok().and_then(|content| serde_json::from_str(&content).ok()).unwrap_or_default();
        let migrate = stored.values().any(|e| matches!(e, StoredEntry::Legacy(_)));
        let data = stored
            .into_iter()
            .map(|(key, entry)| {
                let entry = match entry {
                    StoredEntry::Entry(entry) => entry,
                    StoredEntry::Legacy(bpm) => BpmEntry { bpm, whole: false },
                };
                (key, entry)
            })
            .collect();
        let running = Running { token: 0, cancel: Arc::new(AtomicBool::new(false)) };
        let cache = Self { data: Mutex::new(data), path, cache_dir, running: Mutex::new(running) };
        if migrate {
            if let Ok(data) = cache.data.lock() {
                cache.persist(&data);
            }
        }
        cache
    }

    /// 要整首的结果时只认整首分析过的；要初值时有什么给什么
    fn get(&self, key: &str, whole: bool) -> Option<f64> {
        self.data.lock().ok()?.get(key).filter(|e| e.whole || !whole).map(|e| e.bpm)
    }

    fn set(&self, key: String, entry: BpmEntry) {
        if let Ok(mut data) = self.data.lock() {
            // 整首纠正过的不被开头的初值盖回去：被新请求顶掉的旧请求停不下正在算的那一步，可能在整首的结果之后才回来
            if !entry.whole && data.get(&key).is_some_and(|e| e.whole) {
                return;
            }
            data.insert(key, entry);
            self.persist(&data);
        }
    }

    // 持久数据走统一原子写管道：裸 fs::write 中断会截断文件，序列化失败兜默认值会把整份数据写成空串。任一步失败只留 err 日志，内存数据不受影响，下次写再落盘
    fn persist(&self, data: &HashMap<String, BpmEntry>) {
        let json = match serde_json::to_string(data) {
            Ok(json) => json,
            Err(e) => {
                crate::err_log!("BPM 数据序列化失败: {}", e);
                return;
            }
        };
        if let Err(e) = crate::paths::atomic_write(&self.path, &json) {
            crate::err_log!("BPM 数据写入失败 {}: {}", self.path.display(), e);
        }
    }

    /// 开始一次分析：叫停上一次，换一个新的取消标记。更新的那次已经开始了的话，这次直接作废（给一个已置位的标记）
    fn begin(&self, token: u64) -> Arc<AtomicBool> {
        let mut running = self.running.lock().unwrap_or_else(|e| e.into_inner());
        if token < running.token {
            return Arc::new(AtomicBool::new(true));
        }
        running.cancel.store(true, Ordering::Release);
        *running = Running { token, cancel: Arc::new(AtomicBool::new(false)) };
        running.cancel.clone()
    }

    /// 叫停编号小于 before 的那次
    fn cancel_before(&self, before: u64) {
        let running = self.running.lock().unwrap_or_else(|e| e.into_inner());
        if running.token < before {
            running.cancel.store(true, Ordering::Release);
        }
    }

    pub fn cache_dir(&self) -> String {
        self.cache_dir.to_string_lossy().to_string()
    }

    /// 统计 cache/ 分区占用（递归）。BPM 持久数据在 data/ 分区，天然不被计入
    fn cache_info(&self) -> BpmCacheInfo {
        let mut total_size: u64 = 0;
        let mut count: usize = 0;
        for entry in walkdir::WalkDir::new(&self.cache_dir).into_iter().flatten() {
            if entry.file_type().is_file() {
                if let Ok(meta) = entry.metadata() {
                    total_size += meta.len();
                    count += 1;
                }
            }
        }
        BpmCacheInfo { count, size_bytes: total_size }
    }

    /// 清空 cache/ 分区内的所有内容（含子目录），不删分区目录本身。
    /// 边界约束：只操作 cache_dir，settings/凭证/日志/BPM 数据在其他分区，物理上碰不到。
    /// 失败一律上抛：根目录枚举失败、单项读取失败、删除失败都不能装成功返回，前端那句失败文案就指着这里如实报告呢
    fn clear_cache_files(&self) -> Result<(), String> {
        let entries = std::fs::read_dir(&self.cache_dir)
            .map_err(|error| format!("无法枚举缓存目录: {error}"))?;
        let mut failures: Vec<String> = Vec::new();
        for entry in entries {
            let entry = match entry {
                Ok(entry) => entry,
                Err(error) => {
                    failures.push(format!("目录项读取失败: {error}"));
                    continue;
                }
            };
            let p = entry.path();
            let result = if p.is_dir() {
                std::fs::remove_dir_all(&p)
            } else {
                std::fs::remove_file(&p)
            };
            match result {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => failures.push(format!(
                    "{}: {}",
                    p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(),
                    error
                )),
            }
        }
        if failures.is_empty() {
            Ok(())
        } else {
            Err(format!("部分缓存删除失败（可能被占用）: {}", failures.join("; ")))
        }
    }
}

/// 本地文件。whole 为假时只分析开头 45 秒（初值），为真时按整首分析（纠正）。token 见 Running
#[tauri::command]
pub async fn analyze_bpm(
    cache: tauri::State<'_, BpmCache>,
    file_path: String,
    whole: bool,
    token: u64,
) -> Result<Option<f64>, String> {
    let cancel = cache.begin(token);
    if let Some(bpm) = cache.get(&file_path, whole) {
        return Ok(Some(bpm));
    }
    let key = file_path.clone();
    let result = tokio::task::spawn_blocking(move || {
        let ext = SourceSpec::File { path: file_path.clone() }.ext();
        let file = File::open(&file_path).map_err(|e| format!("打开文件失败: {}", e))?;
        analyze_source(Box::new(file), ext.as_deref(), whole, &cancel)
    })
    .await
    .map_err(|e| format!("BPM 分析任务失败: {}", e))??;
    if let Some(bpm) = result {
        cache.set(key, BpmEntry { bpm, whole });
    }
    Ok(result)
}

/// 云端歌：url 是播放引擎当前在放的那个地址，cache_key 是 trackKey（地址每次取都不一样，按曲目记）。引擎当前放的已经不是这个地址了就不分析，返回 None
#[tauri::command]
pub async fn analyze_bpm_url(
    engine: tauri::State<'_, AudioEngine>,
    cache: tauri::State<'_, BpmCache>,
    cache_key: String,
    url: String,
    whole: bool,
    token: u64,
) -> Result<Option<f64>, String> {
    let cancel = cache.begin(token);
    if let Some(bpm) = cache.get(&cache_key, whole) {
        return Ok(Some(bpm));
    }
    let Some(resource) = engine.current_resource(url.clone()).await? else {
        dbg_log!("[bpm] 引擎当前放的不是这首，跳过");
        return Ok(None);
    };
    let result = tokio::task::spawn_blocking(move || {
        let ext = SourceSpec::Url { url }.ext();
        let reader = resource.passive_reader(cancel.clone()).map_err(|e| format!("读取失败: {}", e))?;
        analyze_source(Box::new(reader), ext.as_deref(), whole, &cancel)
    })
    .await
    .map_err(|e| format!("BPM 分析任务失败: {}", e))??;
    if let Some(bpm) = result {
        cache.set(cache_key, BpmEntry { bpm, whole });
    }
    Ok(result)
}

/// 切歌时叫停正在跑的分析（编号小于 before 的）：网络那一路会放掉手里的下载缓存，不让上一首在后台接着下
#[tauri::command]
pub fn cancel_bpm(cache: tauri::State<'_, BpmCache>, before: u64) {
    cache.cancel_before(before);
}

fn analyze_source(source: Box<dyn MediaSource>, ext: Option<&str>, whole: bool, cancel: &AtomicBool) -> Result<Option<f64>, String> {
    let (samples, sample_rate) = decode_mono(source, ext, whole, cancel)?;
    dbg_log!(
        "[bpm] decoded: {} samples, {:.1}s, {}Hz, whole={whole}",
        samples.len(),
        samples.len() as f64 / f64::from(sample_rate),
        sample_rate
    );
    if samples.len() < sample_rate as usize * BPM_MIN_SECONDS {
        dbg_log!("[bpm] audio too short, skipping");
        return Ok(None);
    }
    match analyze_audio(&samples, sample_rate, AnalysisConfig::default()) {
        Ok(result) => {
            dbg_log!("[bpm] result: bpm={:.1}, confidence={:.3}, whole={whole}", result.bpm, result.bpm_confidence);
            Ok((result.bpm_confidence > 0.001).then_some(result.bpm as f64))
        }
        Err(e) => {
            dbg_log!("[bpm] analysis error: {:?}", e);
            Ok(None)
        }
    }
}

/// 解成单声道。初值只要开头 45 秒，读出错就按已解出的部分算（差几秒照样判得准）；整首的中途读不下去（取包出错）就不算整首，报错不记，下次放再纠正。单个解不开的坏包跳过，与播放那边一致，不影响算整首
fn decode_mono(source: Box<dyn MediaSource>, ext: Option<&str>, whole: bool, cancel: &AtomicBool) -> Result<(Vec<f32>, u32), String> {
    let mut track = crate::audio::decode::open_track(source, ext).map_err(|e| format!("格式探测失败: {}", e.message))?;
    let sample_rate = track.sample_rate;
    let seconds = if whole { BPM_WHOLE_MAX_SECONDS } else { BPM_HEAD_SECONDS };
    let max_samples = sample_rate as usize * seconds;
    let mut samples: Vec<f32> = Vec::new();
    let mut interleaved: Vec<f32> = Vec::new();
    loop {
        if cancel.load(Ordering::Acquire) {
            return Err("已取消".into());
        }
        let packet = match track.format.next_packet() {
            Ok(Some(packet)) => packet,
            Ok(None) => break,
            // 截断的文件读到半截包：按结尾处理，与播放那边一致
            Err(SymphoniaError::IoError(e)) if e.kind() == io::ErrorKind::UnexpectedEof => break,
            Err(e) if !whole => {
                dbg_log!("[bpm] 读取中断，按已解出的部分分析: {e}");
                break;
            }
            Err(e) => return Err(format!("读取中断: {e}")),
        };
        if packet.track_id != track.track_id {
            continue;
        }
        let Ok(decoded) = track.decoder.decode(&packet) else {
            continue;
        };
        let channels = decoded.spec().channels().count().max(1);
        interleaved.resize(decoded.samples_interleaved(), 0.0);
        decoded.copy_to_slice_interleaved(&mut interleaved);
        if channels > 1 {
            samples.extend(interleaved.chunks(channels).map(|frame| frame.iter().sum::<f32>() / channels as f32));
        } else {
            samples.extend_from_slice(&interleaved);
        }
        if samples.len() >= max_samples {
            samples.truncate(max_samples);
            break;
        }
    }
    Ok((samples, sample_rate))
}

#[tauri::command]
pub async fn clear_bpm_cache(app: tauri::AppHandle) -> Result<(), String> {
    use tauri::Manager;
    // 递归删目录是真实文件 IO，缓存大/盘慢/杀软扫描时会拖很久，丢进 blocking 线程池执行，当前异步 worker 不被占用（block_in_place 只是让 runtime 把别的任务挪走，自己这条 worker 还是被 IO 占着）。State 借用不能 move 进 'static 闭包，所以传 AppHandle 进去再取
    tauri::async_runtime::spawn_blocking(move || {
        let cache = app.state::<BpmCache>();
        let mv_verify = app.state::<crate::commands::mv_verify::MvVerifyCache>();
        clear_bpm_cache_blocking(&cache, &mv_verify)
    })
    .await
    .map_err(|e| format!("清理任务异常终止: {e}"))?
}

fn clear_bpm_cache_blocking(
    cache: &BpmCache,
    mv_verify: &crate::commands::mv_verify::MvVerifyCache,
) -> Result<(), String> {
    // 清缓存顺序：先清普通文件，白名单留到最后在它自己的锁里一把删盘+清内存。
    // 反过来的话白名单清完释放锁，这时并发 add() 写进来的新白名单文件会被后面的通用清理误删，变成内存有、盘上没有，重启就丢了。
    // 白名单收尾的话不管 add 排在清理前还是后，盘和内存都同生共死。以后新增 cache-backed 的内存态记得接到这里
    let files = cache.clear_cache_files();
    let whitelist = mv_verify.clear();
    if let Err(error) = &whitelist {
        crate::err_log!("[cache] 白名单清理失败: {}", error);
    }
    if let Err(error) = &files {
        crate::err_log!("[cache] 缓存文件清理失败: {}", error);
    }
    whitelist.and(files)
}

#[tauri::command]
pub fn get_bpm_cache_info(cache: tauri::State<'_, BpmCache>) -> BpmCacheInfo {
    cache.cache_info()
}

#[tauri::command]
pub fn get_cache_dir(cache: tauri::State<'_, BpmCache>) -> String {
    cache.cache_dir()
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BpmCacheInfo {
    pub count: usize,
    pub size_bytes: u64,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio::decode::tests::fixture;

    fn temp_root(name: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!("hydrogen-bpm-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        root
    }

    // 清缓存边界：只允许清空 cache/ 分区，其他分区（config/data/credentials/logs）必须原样存活。把整个 app_data_dir 当缓存目录，清理会删掉设置/凭证/日志
    #[test]
    fn clear_cache_only_touches_cache_partition() {
        let root = temp_root("test");
        let data_dir = root.join("data");
        let cache_dir = root.join("cache");
        let config_dir = root.join("config");
        for d in [&data_dir, &cache_dir, &config_dir, &cache_dir.join("sub")] {
            std::fs::create_dir_all(d).unwrap();
        }
        // 各分区放置哨兵文件
        std::fs::write(data_dir.join("bpm_data.json"), b"{\"a\":120.0}").unwrap();
        std::fs::write(config_dir.join("settings.json"), b"{}").unwrap();
        std::fs::write(cache_dir.join("tmp1.bin"), b"xx").unwrap();
        std::fs::write(cache_dir.join("sub").join("tmp2.bin"), b"yy").unwrap();

        let cache = BpmCache::new(data_dir.clone(), cache_dir.clone());
        // 清理前统计能看到 cache/ 里的 2 个文件（含子目录）
        let info = cache.cache_info();
        assert_eq!(info.count, 2);

        cache.clear_cache_files().unwrap();

        // cache/ 清空（目录本身保留）
        assert!(cache_dir.is_dir());
        assert_eq!(std::fs::read_dir(&cache_dir).unwrap().count(), 0);
        // 其他分区毫发无损
        assert!(data_dir.join("bpm_data.json").is_file());
        assert!(config_dir.join("settings.json").is_file());
        let _ = std::fs::remove_dir_all(&root);
    }

    // cache 根目录枚举不了就得报错：装成功的话前端显示"清理完成"，实际什么都没删，别用 if let Ok 吞掉 read_dir 失败
    #[test]
    fn clear_cache_fails_when_root_unenumerable() {
        let root = temp_root("missing");
        // cache 目录不存在 → read_dir 失败 → 必须 Err，不得 Ok(())
        let cache = BpmCache::new(root.join("data"), root.join("cache"));
        assert!(cache.clear_cache_files().is_err());
    }

    /// 旧文件只存数值：读入时都当开头 45 秒的初值（要整首的结果时不认，播放时会再纠正），并当场写回新格式
    #[test]
    fn legacy_values_load_as_head_results_and_are_migrated() {
        let root = temp_root("legacy");
        let data_dir = root.join("data");
        std::fs::create_dir_all(&data_dir).unwrap();
        std::fs::write(data_dir.join("bpm_data.json"), b"{\"a\":120.0}").unwrap();
        let cache = BpmCache::new(data_dir.clone(), root.join("cache"));
        assert_eq!(cache.get("a", false), Some(120.0));
        assert_eq!(cache.get("a", true), None);
        let written: HashMap<String, BpmEntry> =
            serde_json::from_str(&std::fs::read_to_string(data_dir.join("bpm_data.json")).unwrap()).unwrap();
        assert_eq!(written.get("a"), Some(&BpmEntry { bpm: 120.0, whole: false }));
        cache.set("a".into(), BpmEntry { bpm: 122.0, whole: true });
        assert_eq!(cache.get("a", true), Some(122.0));
        let _ = std::fs::remove_dir_all(&root);
    }

    /// 被顶掉的旧请求停不下正在算的那一步，开头的初值可能在整首的结果之后才回来：不能把纠正过的值盖回去
    #[test]
    fn late_head_result_does_not_overwrite_whole_result() {
        let root = temp_root("late-head");
        let data_dir = root.join("data");
        std::fs::create_dir_all(&data_dir).unwrap();
        let cache = BpmCache::new(data_dir.clone(), root.join("cache"));
        cache.set("a".into(), BpmEntry { bpm: 120.2, whole: true });
        cache.set("a".into(), BpmEntry { bpm: 119.9, whole: false });
        assert_eq!(cache.get("a", true), Some(120.2));
        let written: HashMap<String, BpmEntry> =
            serde_json::from_str(&std::fs::read_to_string(data_dir.join("bpm_data.json")).unwrap()).unwrap();
        assert_eq!(written.get("a"), Some(&BpmEntry { bpm: 120.2, whole: true }));
        let _ = std::fs::remove_dir_all(&root);
    }

    /// 叫停与开始到达的先后不保证：叫停只停更早的那次，晚到的旧请求顶不掉新请求
    #[test]
    fn cancellation_respects_request_order() {
        let root = temp_root("tokens");
        let cache = BpmCache::new(root.join("data"), root.join("cache"));
        let first = cache.begin(1);
        let second = cache.begin(2);
        assert!(first.load(Ordering::Acquire), "新的一次开始，旧的被叫停");
        let stale = cache.begin(1);
        assert!(stale.load(Ordering::Acquire), "晚到的旧请求直接作废");
        assert!(!second.load(Ordering::Acquire), "也不影响已经开始的新请求");
        cache.cancel_before(2);
        assert!(!second.load(Ordering::Acquire), "晚到的叫停不误杀新请求");
        cache.cancel_before(3);
        assert!(second.load(Ordering::Acquire));
    }

    fn fixture_source(name: &str) -> Box<dyn MediaSource> {
        Box::new(File::open(fixture(name)).unwrap())
    }

    /// 叫停了就报已取消，不拿半截结果去分析、更不记下来
    #[test]
    fn decode_stops_on_cancel() {
        let cancel = AtomicBool::new(false);
        let (samples, rate) = decode_mono(fixture_source("chirp-a.flac"), Some("flac"), true, &cancel).unwrap();
        assert!(samples.len() > rate as usize / 2);
        cancel.store(true, Ordering::Release);
        assert_eq!(decode_mono(fixture_source("chirp-a.flac"), Some("flac"), true, &cancel).err().as_deref(), Some("已取消"));
    }

    /// 读到一半出错：初值按已解出的部分算，整首的不算数（不能把半首当整首记下来）
    #[test]
    fn read_error_counts_for_head_but_not_for_whole() {
        struct Failing {
            inner: std::io::Cursor<Vec<u8>>,
            fail_after: u64,
        }
        impl std::io::Read for Failing {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                if self.inner.position() >= self.fail_after {
                    return Err(std::io::Error::other("断了"));
                }
                self.inner.read(buf)
            }
        }
        impl std::io::Seek for Failing {
            fn seek(&mut self, pos: std::io::SeekFrom) -> std::io::Result<u64> {
                self.inner.seek(pos)
            }
        }
        impl MediaSource for Failing {
            fn is_seekable(&self) -> bool {
                false
            }
            fn byte_len(&self) -> Option<u64> {
                None
            }
        }
        let bytes = std::fs::read(fixture("chirp-a.mp3")).unwrap();
        let half = bytes.len() as u64 / 2;
        let failing = || Box::new(Failing { inner: std::io::Cursor::new(bytes.clone()), fail_after: half }) as Box<dyn MediaSource>;
        let cancel = AtomicBool::new(false);
        let (head, _) = decode_mono(failing(), Some("mp3"), false, &cancel).unwrap();
        assert!(!head.is_empty());
        assert!(decode_mono(failing(), Some("mp3"), true, &cancel).is_err());
    }
}
