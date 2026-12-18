// 离线 MV 导入校验白名单（cache/ 分区，内容寻址）
//
// 导入视频时做一次性全流校验（前端 16 倍速扫描），通过后按文件 sha256 记入白名单：同一文件移出再移进、换路径都免重复校验。白名单是缓存，"清空缓存"会删除它，之后重新导入才重新校验；已配置 MV 的播放不受影响（校验只发生在导入时）。

use std::collections::HashMap;
use std::io::Read;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::dbg_log;

const VERIFIED_FILE: &str = "mv_verified.json";
/// 流式读块大小：1MiB，大视频不整读进内存
const DIGEST_CHUNK_BYTES: usize = 1024 * 1024;

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct VerifiedList {
    entries: Vec<VerifiedEntry>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct VerifiedEntry {
    sha256: String,
    /// Unix epoch 秒
    verified_at: u64,
}

pub struct MvVerifyCache {
    path: PathBuf,
    list: Mutex<VerifiedList>,
}

impl MvVerifyCache {
    pub fn new(cache_dir: PathBuf) -> Self {
        let path = cache_dir.join(VERIFIED_FILE);
        let list = std::fs::read_to_string(&path)
            .ok()
            .and_then(|content| serde_json::from_str(&content).ok())
            .unwrap_or_default();
        Self { path, list: Mutex::new(list) }
    }

    fn contains(&self, sha256: &str) -> bool {
        self.list
            .lock()
            .map(|list| list.entries.iter().any(|entry| entry.sha256 == sha256))
            .unwrap_or(false)
    }

    /// 事务顺序：先写盘成功再算提交。push 候选后序列化写盘，写失败回滚内存条目并上抛，本会话后续查询仍未命中，不假装已持久化
    fn add(&self, sha256: String) -> Result<(), String> {
        let mut list = self.list.lock().map_err(|_| "校验白名单锁获取失败")?;
        if list.entries.iter().any(|entry| entry.sha256 == sha256) {
            return Ok(());
        }
        list.entries.push(VerifiedEntry {
            sha256,
            verified_at: std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|duration| duration.as_secs())
                .unwrap_or_default(),
        });
        let persist = serde_json::to_string_pretty(&*list)
            .map_err(|error| format!("序列化校验白名单失败: {error}"))
            .and_then(|content| crate::paths::atomic_write(&self.path, &content));
        if persist.is_err() {
            list.entries.pop();
        }
        persist
    }

    /// 清空缓存协议（全事务）：磁盘删除与内存清空在同一把锁内完成，与 add() 互斥，堵死"清缓存删文件后 add 拿旧内存重建文件"的复活竞态；删除失败上抛（文件不存在视为成功），不静默假装清理完成
    pub fn clear(&self) -> Result<(), String> {
        let mut list = self.list.lock().map_err(|_| "校验白名单锁获取失败")?;
        match std::fs::remove_file(&self.path) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(format!("删除校验白名单文件失败: {error}")),
        }
        list.entries.clear();
        Ok(())
    }
}

/// 进行中的 digest 任务取消旗标表：key = 前端生成的会话内唯一 taskId。per-task 旗标：多任务并发时取消一个不误杀其他
#[derive(Default)]
pub struct MvDigestTasks(Mutex<HashMap<u64, Arc<AtomicBool>>>);

/// 流式计算文件 sha256，边算边发进度事件（大文件在 HDD 上可达数秒，长任务必须有进度输出）。拒绝符号链接与非普通文件（与下载删除同一路径纪律）。async + spawn_blocking：大文件哈希不阻塞 IPC 线程；task_id 注册 per-task 取消旗标，结束后无条件从表移除（成功/失败/Join 失败三路都移，不泄漏表项）
#[tauri::command]
pub async fn mv_video_digest(
    app: tauri::AppHandle,
    tasks: tauri::State<'_, MvDigestTasks>,
    task_id: u64,
    path: String,
) -> Result<String, String> {
    use tauri::Emitter;

    let cancel = Arc::new(AtomicBool::new(false));
    if let Ok(mut table) = tasks.0.lock() {
        table.insert(task_id, cancel.clone());
    }

    let result = tauri::async_runtime::spawn_blocking(move || {
        let mut last_emit = std::time::Instant::now();
        digest_file(&PathBuf::from(path), &cancel, |done, total| {
            // 100ms 节流：进度可见又不刷爆事件通道；完成帧（done==total）必发
            if done == total || last_emit.elapsed() >= std::time::Duration::from_millis(100) {
                last_emit = std::time::Instant::now();
                let _ = app.emit(
                    "mv-digest-progress",
                    serde_json::json!({ "taskId": task_id, "done": done, "total": total }),
                );
            }
        })
    })
    .await
    .map_err(|error| format!("摘要任务异常终止: {error}"))
    .and_then(|inner| inner);

    if let Ok(mut table) = tasks.0.lock() {
        table.remove(&task_id);
    }
    result
}

/// 协作式取消进行中的摘要任务：未命中（已结束/未注册）为 no-op。已知良性竞态：cancel 先于 digest 注册到达时本次不停。前端已删任务记录，结果由代次丢弃，代价只是白算一次哈希；为此做占位会引入表项泄漏，不值得
#[tauri::command]
pub fn mv_video_digest_cancel(tasks: tauri::State<'_, MvDigestTasks>, task_id: u64) {
    if let Ok(table) = tasks.0.lock() {
        if let Some(flag) = table.get(&task_id) {
            dbg_log!("[mv-verify] digest cancel requested task={}", task_id);
            flag.store(true, Ordering::Relaxed);
        }
    }
}

/// command 的可测内核：流式 sha256 + 进度回调（done, total 字节）+ 协作取消（逐 chunk 检查旗标，1MiB 粒度，取消延迟不超过一个 chunk 的 IO，不白烧磁盘）
fn digest_file(
    path: &std::path::Path,
    cancel: &AtomicBool,
    mut on_progress: impl FnMut(u64, u64),
) -> Result<String, String> {
    let metadata = std::fs::symlink_metadata(path)
        .map_err(|error| format!("读取视频文件失败: {error}"))?;
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Err("视频路径必须是普通文件".to_string());
    }

    let total = metadata.len();
    let mut file = std::fs::File::open(path)
        .map_err(|error| format!("打开视频文件失败: {error}"))?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; DIGEST_CHUNK_BYTES];
    let mut done: u64 = 0;
    loop {
        if cancel.load(Ordering::Relaxed) {
            dbg_log!("[mv-verify] digest cancelled at {}/{} bytes", done, total);
            return Err("已取消".to_string());
        }
        let read = file
            .read(&mut buffer)
            .map_err(|error| format!("读取视频文件失败: {error}"))?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
        done += read as u64;
        on_progress(done, total);
    }
    let digest = format!("{:x}", hasher.finalize());
    dbg_log!("[mv-verify] digest computed bytes={} sha256={}", total, digest);
    Ok(digest)
}

/// 白名单命中即免扫描（内容曾整流校验通过）
#[tauri::command]
pub fn mv_video_is_verified(
    cache: tauri::State<'_, MvVerifyCache>,
    sha256: String,
) -> bool {
    let verified = cache.contains(&sha256);
    dbg_log!("[mv-verify] whitelist check sha256={} verified={}", sha256, verified);
    verified
}

/// 全流扫描通过后记入白名单
#[tauri::command]
pub fn mv_video_mark_verified(
    cache: tauri::State<'_, MvVerifyCache>,
    sha256: String,
) -> Result<(), String> {
    dbg_log!("[mv-verify] whitelist add sha256={}", sha256);
    cache.add(sha256)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("hydrogen-mv-verify-{}-{}", tag, std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    // sha256 正确性（对照已知向量）+ 进度回调最终到达 total
    #[test]
    fn digest_matches_known_vector() {
        let dir = temp_dir("digest");
        let file = dir.join("sample.bin");
        std::fs::write(&file, b"abc").unwrap();
        let mut last = (0u64, 0u64);
        assert_eq!(
            digest_file(&file, &AtomicBool::new(false), |done, total| last = (done, total)).unwrap(),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(last, (3, 3));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn digest_rejects_directories() {
        let dir = temp_dir("reject");
        assert!(digest_file(&dir, &AtomicBool::new(false), |_, _| {}).is_err());
        let _ = std::fs::remove_dir_all(dir);
    }

    // 协作取消：多 chunk 文件在进度回调里置旗标 → 提前终止返回"已取消"
    #[test]
    fn digest_stops_when_cancelled_mid_stream() {
        let dir = temp_dir("cancel");
        let file = dir.join("big.bin");
        // 3 个 chunk 大小，第一次进度回调后置取消
        std::fs::write(&file, vec![7u8; DIGEST_CHUNK_BYTES * 3]).unwrap();
        let cancel = AtomicBool::new(false);
        let mut seen = 0u64;
        let result = digest_file(&file, &cancel, |done, _| {
            seen = done;
            cancel.store(true, Ordering::Relaxed);
        });
        assert_eq!(result.unwrap_err(), "已取消");
        assert!(seen < (DIGEST_CHUNK_BYTES * 3) as u64, "未读完整个文件即停止");
        let _ = std::fs::remove_dir_all(dir);
    }

    // 白名单：添加持久化 + 重载命中 + 幂等 + clear 清空内存
    #[test]
    fn whitelist_roundtrip() {
        let dir = temp_dir("whitelist");
        let cache = MvVerifyCache::new(dir.clone());
        assert!(!cache.contains("deadbeef"));
        cache.add("deadbeef".to_string()).unwrap();
        cache.add("deadbeef".to_string()).unwrap(); // 幂等
        assert!(cache.contains("deadbeef"));

        let reloaded = MvVerifyCache::new(dir.clone());
        assert!(reloaded.contains("deadbeef"));

        // 清缓存协议：clear 后本会话立即未命中，磁盘文件同锁删除
        reloaded.clear().unwrap();
        assert!(!reloaded.contains("deadbeef"));
        assert!(!dir.join(VERIFIED_FILE).exists(), "磁盘文件在同一事务中删除");
        // 幂等：文件已不存在仍成功
        reloaded.clear().unwrap();
        let _ = std::fs::remove_dir_all(dir);
    }

    // 事务顺序：写盘失败时内存不提交，二次查询仍未命中
    #[test]
    fn whitelist_add_rolls_back_on_write_failure() {
        let dir = temp_dir("txn");
        let cache = MvVerifyCache::new(dir.clone());
        // 制造写盘失败：删除缓存目录（atomic_write 的 tmp 创建必然失败）
        std::fs::remove_dir_all(&dir).unwrap();
        assert!(cache.add("cafebabe".to_string()).is_err());
        assert!(!cache.contains("cafebabe"), "写盘失败后内存未提交");
    }
}
