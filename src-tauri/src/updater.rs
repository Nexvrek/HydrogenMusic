// 自动更新由 Rust 侧持有信任边界：检查、下载、Minisign 验签、暂存和安装均不暴露给前端。普通更新验签后暂存，下次启动自动安装；紧急安全补丁验签完成后走统一 flush 退出链立即安装。

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use base64::Engine;
use minisign_verify::{PublicKey, Signature};
use reqwest::header::{CONTENT_TYPE, RANGE};
use semver::Version;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::paths::atomic_write;
use crate::settings::SettingsState;

/// 公告文件（session 分区）：安装前写入，"存在"即语义，被展示过与否由哈希历史决定。不存在 = 首次安装/无更新记录，不弹；删除该文件是写入异常时的手动止血手段
const NOTICE_FILE: &str = "update-notice.json";
/// 已展示公告哈希历史（data 分区，Rust 私有）：追加式多条哈希
const NOTICE_HISTORY_FILE: &str = "update_notice_history.json";
/// 安装失败标记（config 分区，独立于 settings.json：settings 无脑重置吞不掉它，settings 写失败也影响不到它；启动写入自检保证了它大概率写得进）
const INSTALL_FAILURE_FILE: &str = "update-install-failed.json";
/// 待安装标记（session 分区）：拉起安装器之前写，只存"从哪个版本、装哪个版本"。安装器（安装管理器壳）拉起之后本进程就退出了，它那边失败没有任何进程能回来写失败标记；下次启动看这个文件：运行版本 == 目标 → 装成功，删；运行版本 == 来源 → 没装上，按安装失败记；其余（用户手动装了第三个版本）→ 过期，删。三分支全用相等，不比大小（字符串比会判反）
const INSTALL_PENDING_FILE: &str = "update-pending.json";
/// 已验签安装包的暂存文件（session 分区）：下载验签成功后才原子落盘，下次启动先重新验签再交给安装器
const STAGED_UPDATE_EXE_FILE: &str = "update-staged.exe";
const STAGED_UPDATE_META_FILE: &str = "update-staged.json";
const MAX_NOTICE_CHARS: usize = 2_000;
/// 公共 GitHub 文件代理线路，仅作延迟加速；最终安装包字节仍必须通过 Minisign 验签
const UPDATE_MIRROR_ROUTES: &[(&str, &str)] = &[
    ("gh-proxy.com", "https://gh-proxy.com/"),
    ("gh-proxy.org", "https://gh-proxy.org/"),
];
const UPDATE_ROUTE_PROBE_TIMEOUT: Duration = Duration::from_millis(2_500);

#[derive(Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum UpdatePhase {
    Idle,
    Disabled,
    Checking,
    Downloading,
    UpToDate,
    Available,
    Ready,
    Installing,
    Cancelled,
    Failed,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStatus {
    pub phase: UpdatePhase,
    pub current_version: String,
    pub version: Option<String>,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub emergency: bool,
    pub reason: Option<String>,
    pub error: Option<String>,
    /// 本版本安装失败停用中（真源=config 分区独立标记文件，启动时装载）。前端设置页灰化与文案依据；仅在启动装载与标记写入时变化
    pub install_failed: bool,
    /// 状态代次：inner 锁内单调递增。Ready 提交与广播/command 返回之间存在窗口，关闭自动更新可插入其间，前端只接受不小于已见代次的状态，旧任务晚到的 Ready 不得把 UI 从 Disabled 写回"下次启动时自动更新"
    pub seq: u64,
}

impl Default for UpdateStatus {
    fn default() -> Self {
        Self {
            phase: UpdatePhase::Idle,
            current_version: env!("CARGO_PKG_VERSION").to_string(),
            version: None,
            downloaded_bytes: 0,
            total_bytes: None,
            emergency: false,
            reason: None,
            error: None,
            install_failed: false,
            seq: 0,
        }
    }
}

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct InstalledUpdateNotice {
    pub version: String,
    pub emergency: bool,
    pub reason: String,
    pub announcement: String,
}

// 公告文件落盘只存正文四字段（单一真相源）：hash 是纯派生物，任何读取路径现算，不落盘，"正文与 hash 脱节"这一类不一致状态从根上不存在

/// 已展示历史（data 分区，Rust 私有）：纯哈希列表判重（多字段无意义，只留哈希；需要追溯版本时拿已知公告重算哈希反查）。旧对象数组格式解析失败按损坏处理重建空历史
#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
struct NoticeHistory {
    entries: Vec<String>,
}

/// 安装失败标记：failed_at_version=失败时的运行版本（停用判定），target_version=当次尝试安装的目标版本（"未安装"公告展示用，不信任旧公告文件）
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct InstallFailureMarker {
    failed_at_version: String,
    target_version: String,
}

/// 待安装标记：from_version=拉起安装器时的运行版本，target_version=要装的版本
#[derive(Clone, Deserialize, Serialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
struct InstallPending {
    from_version: String,
    target_version: String,
}

/// 暂存更新的元数据：signature 用来在启动时对暂存 exe 做完整 Minisign 复验，notice 保存公告/版本
#[derive(Clone, Deserialize, Serialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StagedUpdateMeta {
    signature: String,
    notice: InstalledUpdateNotice,
}

/// 弹给前端的公告：failed=true 表示上次安装失败（同款强制样式 + 明显"未安装"标识）
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EmergencyNoticeResponse {
    #[serde(flatten)]
    pub notice: InstalledUpdateNotice,
    pub failed: bool,
}

/// 公告内容哈希：version/emergency/reason/announcement 的 MD5（身份标识用途，非安全场景）
fn notice_hash(notice: &InstalledUpdateNotice) -> String {
    use md5::Digest;
    let payload = format!(
        "{}\n{}\n{}\n{}",
        notice.version, notice.emergency, notice.reason, notice.announcement
    );
    format!("{:x}", md5::Md5::digest(payload.as_bytes()))
}

/// 固定四字段协议：缺字段、类型错误、未知字段一律解析失败 → 按"策略未验证"处理，降级普通更新与通用公告（fail-safe，不触发闪断）。serde 默认值机制会把"缺字段"静默变成"有默认值的字段"，在签名协议上属于禁止的歧义
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReleasePolicy {
    emergency: bool,
    reason: String,
    announcement: String,
    signature: String,
}

struct PendingUpdate {
    update: Update,
    bytes: Vec<u8>,
    notice: InstalledUpdateNotice,
    manual: bool,
}

struct UpdateInner {
    status: UpdateStatus,
    pending: Option<PendingUpdate>,
    active_task_manual: Option<bool>,
    status_seq: u64,
    /// 安装失败停用标记的内存镜像（真源=标记文件，启动装载/mark 时同步）。publish/stamp 统一盖到每个出站状态上，保证任何路径的广播都带正确值
    install_failed_flag: bool,
}

impl UpdateInner {
    /// 发布新状态：锁内递增状态代次并盖章。所有 inner.status 写入必须经此或 stamp
    fn publish(&mut self, mut status: UpdateStatus) -> UpdateStatus {
        self.status_seq += 1;
        status.seq = self.status_seq;
        status.install_failed = self.install_failed_flag;
        self.status = status.clone();
        status
    }

    /// 就地修改 status 后盖章（update_active_task_status 的闭包路径）
    fn stamp(&mut self) {
        self.status_seq += 1;
        self.status.seq = self.status_seq;
        self.status.install_failed = self.install_failed_flag;
    }
}

pub struct UpdateState {
    inner: Mutex<UpdateInner>,
    task_generation: AtomicU64,
    /// 用户显式取消代次：任意任务检查/下载阶段看到它变化即中止，与自动更新开关的代次互不影响
    cancel_generation: AtomicU64,
    cancel_notify: tokio::sync::Notify,
    restart_requested: AtomicBool,
    session_dir: PathBuf,
    data_dir: PathBuf,
    config_dir: PathBuf,
    policy_public_key: Option<PublicKey>,
}

impl UpdateState {
    pub fn new(
        session_dir: PathBuf,
        data_dir: PathBuf,
        config_dir: PathBuf,
        updater_public_key: &str,
    ) -> Self {
        // 安装失败标记生命周期：启动时装载；运行版本 ≠ 失败记录版本（用户已安装其他版本）→ 标记过期，删除文件自动解除停用
        let marker_path = config_dir.join(INSTALL_FAILURE_FILE);
        let marker = load_install_failure_marker(&marker_path);
        let mut install_failed = match &marker {
            Some(marker) if marker.failed_at_version != env!("CARGO_PKG_VERSION") => {
                crate::dbg_log!(
                    "[updater] 运行版本已变化（失败记录 {}），解除更新停用",
                    marker.failed_at_version
                );
                let _ = std::fs::remove_file(&marker_path);
                false
            }
            Some(_) => true,
            None => false,
        };
        // 上次拉起的安装器有没有装上：安装器那边的任何失败都没人回来写标记，靠这个文件在下次启动补记
        if reconcile_install_pending(
            &session_dir.join(INSTALL_PENDING_FILE),
            &marker_path,
            env!("CARGO_PKG_VERSION"),
        ) {
            install_failed = true;
        }
        let status = UpdateStatus { install_failed, ..UpdateStatus::default() };
        let state = Self {
            inner: Mutex::new(UpdateInner {
                status,
                pending: None,
                active_task_manual: None,
                status_seq: 0,
                install_failed_flag: install_failed,
            }),
            task_generation: AtomicU64::new(0),
            cancel_generation: AtomicU64::new(0),
            cancel_notify: tokio::sync::Notify::new(),
            restart_requested: AtomicBool::new(false),
            session_dir,
            data_dir,
            config_dir,
            policy_public_key: decode_updater_public_key(updater_public_key),
        };
        state.prune_staged_update_on_startup();
        state
    }

    fn staged_exe_path(&self) -> PathBuf {
        self.session_dir.join(STAGED_UPDATE_EXE_FILE)
    }

    fn staged_meta_path(&self) -> PathBuf {
        self.session_dir.join(STAGED_UPDATE_META_FILE)
    }

    fn clear_staged_update(&self) {
        let _ = std::fs::remove_file(self.staged_exe_path());
        let _ = std::fs::remove_file(self.staged_meta_path());
    }

    /// 启动时清掉已装好、已过时、安装失败停用或元数据损坏的暂存更新；有效暂存留给 start_staged_update_if_ready
    fn prune_staged_update_on_startup(&self) {
        let meta_path = self.staged_meta_path();
        let exe_path = self.staged_exe_path();
        if self.install_failed() {
            self.clear_staged_update();
            return;
        }
        let Ok(raw) = std::fs::read_to_string(&meta_path) else {
            if exe_path.exists() || meta_path.exists() {
                self.clear_staged_update();
            }
            return;
        };
        let Ok(meta) = serde_json::from_str::<StagedUpdateMeta>(&raw) else {
            crate::err_log!("[updater] 暂存更新元数据损坏，已丢弃");
            self.clear_staged_update();
            return;
        };
        if !is_newer_version(&meta.notice.version, env!("CARGO_PKG_VERSION")) {
            crate::dbg_log!(
                "[updater] 暂存更新 {} 不高于当前版本 {}，已清理",
                meta.notice.version,
                env!("CARGO_PKG_VERSION")
            );
            self.clear_staged_update();
        }
    }

    fn verify_staged_bytes(&self, bytes: &[u8], signature: &str) -> bool {
        let Some(public_key) = self.policy_public_key.as_ref() else {
            return false;
        };
        verify_artifact_signature(bytes, signature, public_key)
    }

    /// 下载验签完成后原子落盘并读回复验，保证暂存文件完整且未被篡改
    fn stage_update(
        &self,
        signature: &str,
        bytes: &[u8],
        notice: &InstalledUpdateNotice,
    ) -> Result<(), String> {
        let meta = StagedUpdateMeta {
            signature: signature.to_string(),
            notice: notice.clone(),
        };
        let meta_text = serde_json::to_string_pretty(&meta)
            .map_err(|error| format!("序列化暂存更新元数据失败: {error}"))?;
        crate::paths::atomic_write_bytes(&self.staged_exe_path(), bytes)?;
        if let Err(error) = atomic_write(&self.staged_meta_path(), &meta_text) {
            self.clear_staged_update();
            return Err(error);
        }
        let readback = match std::fs::read(self.staged_exe_path()) {
            Ok(bytes) => bytes,
            Err(error) => {
                self.clear_staged_update();
                return Err(format!("读回暂存更新失败: {error}"));
            }
        };
        if !self.verify_staged_bytes(&readback, &meta.signature) {
            self.clear_staged_update();
            return Err("暂存更新读回验签失败".to_string());
        }
        Ok(())
    }

    fn load_staged_update(&self) -> Option<(StagedUpdateMeta, PathBuf)> {
        let raw = std::fs::read_to_string(self.staged_meta_path()).ok()?;
        let meta: StagedUpdateMeta = match serde_json::from_str(&raw) {
            Ok(meta) => meta,
            Err(_) => {
                crate::err_log!("[updater] 暂存更新元数据损坏，已丢弃");
                self.clear_staged_update();
                return None;
            }
        };
        let exe_path = self.staged_exe_path();
        let bytes = match std::fs::read(&exe_path) {
            Ok(bytes) => bytes,
            Err(_) => {
                crate::err_log!("[updater] 暂存更新文件缺失或不可读，已丢弃");
                self.clear_staged_update();
                return None;
            }
        };
        if !self.verify_staged_bytes(&bytes, &meta.signature) {
            crate::err_log!("[updater] 暂存更新未通过签名复验，已丢弃");
            self.clear_staged_update();
            return None;
        }
        Some((meta, exe_path))
    }

    /// 启动时发现已验签暂存更新则拉起安装器并让调用方退出当前进程；返回是否需要退出
    pub fn start_staged_update_if_ready(&self, app: &AppHandle) -> bool {
        if self.install_failed() {
            self.clear_staged_update();
            return false;
        }
        let Some((meta, exe_path)) = self.load_staged_update() else {
            return false;
        };
        if !is_newer_version(&meta.notice.version, env!("CARGO_PKG_VERSION")) {
            self.clear_staged_update();
            return false;
        }
        if let Err(error) = self.write_notice_file_verified(&meta.notice) {
            crate::err_log!("[updater] 暂存更新公告写入失败，按安装失败处理: {}", error);
            self.mark_install_failed(&meta.notice.version);
            self.clear_staged_update();
            return false;
        }
        let pending_path = self.pending_path();
        let marker = InstallPending {
            from_version: env!("CARGO_PKG_VERSION").to_string(),
            target_version: meta.notice.version.clone(),
        };
        if let Err(error) = write_install_pending_verified(&pending_path, &marker) {
            crate::err_log!("[updater] 暂存更新待安装标记写入失败，按安装失败处理: {}", error);
            self.mark_install_failed(&meta.notice.version);
            self.clear_staged_update();
            return false;
        }
        crate::dbg_log!(
            "[updater] starting staged update on next launch version={}",
            meta.notice.version
        );
        match std::process::Command::new(&exe_path)
            .args(["/P", "/R", "/UPDATE", "/ARGS"])
            .spawn()
        {
            Ok(_) => {
                let _ = app.emit("update-status-changed", self.snapshot());
                true
            }
            Err(error) => {
                crate::err_log!("[updater] staged installer launch failed: {}", error);
                let _ = std::fs::remove_file(&pending_path);
                self.mark_install_failed(&meta.notice.version);
                self.clear_staged_update();
                false
            }
        }
    }

    /// 本版本是否处于安装失败停用（读内存镜像，真源在标记文件）
    fn install_failed(&self) -> bool {
        self.inner
            .lock()
            .map(|inner| inner.install_failed_flag)
            .unwrap_or(false)
    }

    /// 当前有效的失败标记（供"未安装"公告取目标版本）
    fn load_active_failure_marker(&self) -> Option<InstallFailureMarker> {
        if !self.install_failed() {
            return None;
        }
        load_install_failure_marker(&self.config_dir.join(INSTALL_FAILURE_FILE))
    }

    /// 记录安装失败（安装规范）：写独立标记文件（原子写+读回验证）并同步内存镜像。写入失败只能 err_log 留痕，环境已坏到写不进 config 分区，下次启动会被写入自检拦在门口，失败循环由自检斩断
    fn mark_install_failed(&self, target_version: &str) {
        let marker = InstallFailureMarker {
            failed_at_version: env!("CARGO_PKG_VERSION").to_string(),
            target_version: target_version.to_string(),
        };
        let path = self.config_dir.join(INSTALL_FAILURE_FILE);
        if let Err(error) = write_install_failure_marker(&path, &marker) {
            // 无脑清障再试一次：路径被什么目录/坏文件占了就删掉重写。还失败就只能留个日志了，连这都写不进去属于物理极限，不硬撑着承诺停用
            let _ = std::fs::remove_dir_all(&path);
            let _ = std::fs::remove_file(&path);
            if let Err(retry_error) = write_install_failure_marker(&path, &marker) {
                crate::err_log!(
                    "[updater] 安装失败标记写入失败（清障重试仍失败）: {} / {}",
                    error,
                    retry_error
                );
            }
        }
        if let Ok(mut inner) = self.inner.lock() {
            inner.install_failed_flag = true;
            inner.stamp();
        }
    }

    fn snapshot(&self) -> UpdateStatus {
        self.inner
            .lock()
            .map(|inner| inner.status.clone())
            .unwrap_or_default()
    }

    fn fail(
        &self,
        app: &AppHandle,
        task_generation: u64,
        manual: bool,
        message: &str,
    ) -> UpdateStatus {
        let mut status = self.snapshot();
        status.phase = UpdatePhase::Failed;
        status.error = Some(message.to_string());
        self.finish_task(app, task_generation, manual, status)
    }

    /// 任务终态提交：锁内确认任务身份后才发布。关闭自动更新已裁决 Disabled 后，旧任务的 UpToDate/Failed 不得以更大的 seq 覆盖它，过期任务只释放自己的 active 槽并返回当前真源，不生成新状态
    fn finish_task(
        &self,
        app: &AppHandle,
        task_generation: u64,
        manual: bool,
        status: UpdateStatus,
    ) -> UpdateStatus {
        let (status, published) = if let Ok(mut inner) = self.inner.lock() {
            let (owns_slot, publish) = task_finish_disposition(
                inner.active_task_manual,
                manual,
                self.task_generation.load(Ordering::Acquire),
                task_generation,
            );
            if owns_slot {
                inner.active_task_manual = None;
            }
            if publish {
                (inner.publish(status), true)
            } else {
                (inner.status.clone(), false)
            }
        } else {
            (status, false)
        };
        if published {
            let _ = app.emit("update-status-changed", status.clone());
        }
        status
    }

    fn task_cancelled(
        &self,
        task_generation: u64,
        cancel_generation: u64,
        manual: bool,
    ) -> Option<CancelKind> {
        if !manual && self.task_generation.load(Ordering::Acquire) != task_generation {
            return Some(CancelKind::AutoDisabled);
        }
        if self.cancel_generation.load(Ordering::Acquire) != cancel_generation {
            return Some(CancelKind::Explicit);
        }
        None
    }

    async fn wait_task_cancelled(
        &self,
        task_generation: u64,
        cancel_generation: u64,
        manual: bool,
    ) -> CancelKind {
        loop {
            let notified = self.cancel_notify.notified();
            tokio::pin!(notified);
            let _ = notified.as_mut().enable();
            if let Some(kind) = self.task_cancelled(task_generation, cancel_generation, manual) {
                return kind;
            }
            notified.await;
        }
    }

    fn finish_cancelled(
        &self,
        app: &AppHandle,
        task_generation: u64,
        manual: bool,
        kind: CancelKind,
    ) -> UpdateStatus {
        if kind == CancelKind::AutoDisabled
            || (!manual && self.task_generation.load(Ordering::Acquire) != task_generation)
        {
            return self.finish_task(
                app,
                task_generation,
                manual,
                UpdateStatus {
                    phase: UpdatePhase::Disabled,
                    ..UpdateStatus::default()
                },
            );
        }
        let (status, published) = if let Ok(mut inner) = self.inner.lock() {
            if inner.active_task_manual == Some(manual) {
                inner.active_task_manual = None;
                (
                    inner.publish(UpdateStatus {
                        phase: UpdatePhase::Cancelled,
                        ..UpdateStatus::default()
                    }),
                    true,
                )
            } else {
                (inner.status.clone(), false)
            }
        } else {
            (
                UpdateStatus {
                    phase: UpdatePhase::Cancelled,
                    ..UpdateStatus::default()
                },
                false,
            )
        };
        if published {
            let _ = app.emit("update-status-changed", status.clone());
        }
        status
    }

    /// 用户点击取消：作废当前检查/下载任务，唤醒等待中的任务自行收尾并发布 Cancelled；无活动任务时幂等返回
    pub fn cancel_active_task(&self) -> Result<(), String> {
        let inner = self
            .inner
            .lock()
            .map_err(|_| "更新状态锁不可用".to_string())?;
        if inner.active_task_manual.is_some() {
            self.cancel_generation.fetch_add(1, Ordering::AcqRel);
            self.cancel_notify.notify_waiters();
        }
        Ok(())
    }

    pub fn request_restart_for_update(&self, app: &AppHandle) -> Result<(), String> {
        let ready = {
            let inner = self
                .inner
                .lock()
                .map_err(|_| "更新状态锁不可用".to_string())?;
            inner.pending.is_some() && matches!(inner.status.phase, UpdatePhase::Ready)
        };
        if !ready {
            return Err("当前没有待安装的更新".to_string());
        }
        self.restart_requested.store(true, Ordering::Release);
        crate::request_flush_exit(app.clone());
        Ok(())
    }

    pub fn take_restart_requested(&self) -> bool {
        self.restart_requested.swap(false, Ordering::AcqRel)
    }

    pub fn has_emergency_pending(&self) -> bool {
        self.inner
            .lock()
            .map(|inner| {
                inner
                    .pending
                    .as_ref()
                    .is_some_and(|pending| pending.notice.emergency)
            })
            .unwrap_or(false)
    }

    fn update_active_task_status(
        &self,
        app: &AppHandle,
        task_generation: u64,
        cancel_generation: u64,
        manual: bool,
        update: impl FnOnce(&mut UpdateStatus),
    ) -> Option<UpdateStatus> {
        let status = {
            let mut inner = self.inner.lock().ok()?;
            if inner.active_task_manual != Some(manual)
                || self.task_cancelled(task_generation, cancel_generation, manual).is_some()
            {
                return None;
            }
            update(&mut inner.status);
            inner.stamp();
            inner.status.clone()
        };
        let _ = app.emit("update-status-changed", status.clone());
        Some(status)
    }

    pub fn install_pending(
        &self,
        app: &AppHandle,
        automatic_updates_enabled: bool,
        relaunch: bool,
    ) -> Result<bool, String> {
        let pending = {
            let mut inner = self.inner.lock().map_err(|_| "更新状态锁不可用")?;
            let pending = inner.pending.take();
            if pending.is_some() {
                inner.status.phase = UpdatePhase::Installing;
                inner.stamp();
            }
            pending
        };

        let Some(pending) = pending else {
            return Ok(false);
        };

        // 设置落盘和退出可能相邻发生。自动来源的 pending 在安装前再核对一次持久化真源；手动检查不受自动更新开关影响；已双重验签并触发闪断的紧急补丁同样不被开关否决。
        if !pending_install_allowed(
            pending.manual,
            pending.notice.emergency,
            automatic_updates_enabled,
        ) {
            return Ok(false);
        }

        if !self.verify_staged_bytes(&pending.bytes, &pending.update.signature) {
            crate::err_log!(
                "[updater] installer package failed signature check before launch target={}",
                pending.notice.version
            );
            self.mark_install_failed(&pending.notice.version);
            self.clear_staged_update();
            return Err("更新包签名校验失败".to_string());
        }

        // 安装规范：先写公告文件并读回验证，写不进则本次不安装并记安装失败（独立标记文件使本版本更新功能整体停用，安装其他版本解除）
        if let Err(error) = self.write_notice_file_verified(&pending.notice) {
            crate::err_log!("[updater] 公告文件写入失败，按安装失败处理: {}", error);
            self.mark_install_failed(&pending.notice.version);
            return Err("更新公告写入失败，本次不安装".to_string());
        }

        // 待安装标记：安装器拉起之后本进程就没了，装没装上只能靠下次启动读它判断。写不进同样按安装失败处理
        let pending_path = self.pending_path();
        let pending_marker = InstallPending {
            from_version: env!("CARGO_PKG_VERSION").to_string(),
            target_version: pending.notice.version.clone(),
        };
        if let Err(error) = write_install_pending_verified(&pending_path, &pending_marker) {
            crate::err_log!("[updater] 待安装标记写入失败，按安装失败处理: {}", error);
            self.mark_install_failed(&pending.notice.version);
            return Err("更新标记写入失败，本次不安装".to_string());
        }

        crate::dbg_log!(
            "[updater] installing verified update version={} emergency={} relaunch={}",
            pending.notice.version,
            pending.notice.emergency,
            relaunch
        );

        // 立即重启路径用环境变量通知安装管理器壳：安装成功后自动拉起新版；下次启动自动安装不带该变量，完成后停在完成页让用户选择启动
        self.clear_staged_update();
        if relaunch {
            std::env::set_var("HM_UPDATE_RELAUNCH", "1");
        }

        // Windows 安装器成功启动后会终止当前进程；若返回则说明启动安装失败。安装规范：记安装失败（保持原版本，公告文件保留供"未安装"公告展示），本版本更新功能停用不再重试；NSIS 解包临时文件由其 TempPath 机制自动清理
        if let Err(error) = pending.update.install(&pending.bytes) {
            crate::err_log!(
                "[updater] installer launch failed target={} error={}",
                pending.notice.version,
                error
            );
            if relaunch {
                std::env::remove_var("HM_UPDATE_RELAUNCH");
            }
            // 这里当场记了失败，待安装标记就用不着了（留着下次启动也只是再记一次，幂等）
            let _ = std::fs::remove_file(&pending_path);
            self.mark_install_failed(&pending.notice.version);
            return Err("启动更新安装器失败".to_string());
        }

        app.exit(0);
        Ok(true)
    }

    fn notice_path(&self) -> PathBuf {
        self.session_dir.join(NOTICE_FILE)
    }

    fn pending_path(&self) -> PathBuf {
        self.session_dir.join(INSTALL_PENDING_FILE)
    }

    fn history_path(&self) -> PathBuf {
        self.data_dir.join(NOTICE_HISTORY_FILE)
    }

    /// 写公告文件并读回验证，安装规范要求写入必须可证实。文件只存正文四字段；验证=读回后现算哈希与写入前一致（哈希覆盖全部四字段，等价逐字段比对）
    fn write_notice_file_verified(&self, notice: &InstalledUpdateNotice) -> Result<(), String> {
        let content = serde_json::to_string_pretty(notice)
            .map_err(|error| format!("序列化更新公告失败: {error}"))?;
        let path = self.notice_path();
        atomic_write(&path, &content)?;
        let readback = std::fs::read_to_string(&path)
            .ok()
            .and_then(|raw| serde_json::from_str::<InstalledUpdateNotice>(&raw).ok());
        match readback {
            Some(persisted) if notice_hash(&persisted) == notice_hash(notice) => Ok(()),
            _ => Err("公告文件读回验证失败".to_string()),
        }
    }

    pub fn disable_automatic_updates(&self, app: &AppHandle) -> UpdateStatus {
        let mut discarded_pending = false;
        let status = {
            let mut inner = match self.inner.lock() {
                Ok(inner) => inner,
                Err(_) => return UpdateStatus::default(),
            };
            // settings 锁在调用期间仍由写入 command 持有；先清 pending，再发布取消代次。Ready 提交是线性化点：本方法先拿 inner 锁则任务在 Ready 块因代次不匹配作废；紧急 Ready 先拿锁则已触发闪断退出，普通自动开关不得撤销它，否则退出终结器拿到空 pending，双重验签的紧急补丁被静默跳过
            if inner
                .pending
                .as_ref()
                .is_some_and(|pending| should_discard_pending_on_disable(
                    pending.manual,
                    pending.notice.emergency,
                ))
            {
                inner.pending = None;
                discarded_pending = true;
                self.restart_requested.store(false, Ordering::Release);
            }
            if inner.pending.is_none() && inner.active_task_manual != Some(true) {
                inner.status.phase = UpdatePhase::Disabled;
                inner.status.version = None;
                inner.status.downloaded_bytes = 0;
                inner.status.total_bytes = None;
                inner.status.emergency = false;
                inner.status.reason = None;
                inner.status.error = None;
            }
            // 无论是否改了 phase 都盖章：本方法的裁决必须晚于并压过在途任务的旧状态
            inner.stamp();
            self.task_generation.fetch_add(1, Ordering::AcqRel);
            self.cancel_notify.notify_waiters();
            inner.status.clone()
        };
        if discarded_pending {
            self.clear_staged_update();
        }
        let _ = app.emit("update-status-changed", status.clone());
        status
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum CancelKind {
    Explicit,
    AutoDisabled,
}

/// 任务终态裁决（可测纯函数）：
/// - owns_slot：active 槽仍属于本任务（同一时刻只有一个任务，来源匹配即所有权），
///   任务结束时释放槽，即使已被取消也要释放，否则后续检查永远被"进行中"挡住
/// - publish：只有拥有槽且（手动任务 或 自动代次未被作废）才允许发布终态
fn task_finish_disposition(
    active_task_manual: Option<bool>,
    manual: bool,
    current_generation: u64,
    task_generation: u64,
) -> (bool, bool) {
    let owns_slot = active_task_manual == Some(manual);
    let cancelled = !manual && current_generation != task_generation;
    (owns_slot, owns_slot && !cancelled)
}

/// 关闭自动更新时哪些 pending 该丢弃：只丢普通自动来源。手动来源是用户显式意图；紧急补丁已双重验签并触发闪断，不被普通开关撤销
fn should_discard_pending_on_disable(manual: bool, emergency: bool) -> bool {
    !manual && !emergency
}

fn pending_install_allowed(manual: bool, emergency: bool, automatic_updates_enabled: bool) -> bool {
    manual || emergency || automatic_updates_enabled
}

fn is_newer_version(candidate: &str, current: &str) -> bool {
    match (Version::parse(candidate), Version::parse(current)) {
        (Ok(candidate), Ok(current)) => candidate > current,
        _ => false,
    }
}

fn verify_artifact_signature(bytes: &[u8], encoded_signature: &str, public_key: &PublicKey) -> bool {
    let decoded = match base64::engine::general_purpose::STANDARD.decode(encoded_signature.trim()) {
        Ok(decoded) => decoded,
        Err(_) => return false,
    };
    let text = match String::from_utf8(decoded) {
        Ok(text) => text,
        Err(_) => return false,
    };
    let signature = match Signature::decode(&text) {
        Ok(signature) => signature,
        Err(_) => return false,
    };
    public_key.verify(bytes, &signature, true).is_ok()
}

fn trim_policy_text(value: &str) -> &str {
    // 与 ECMAScript String.trim 对齐：保留 Unicode White_Space 中 JS 不认的 U+0085，同时去掉 JS 额外认作空白的 U+FEFF。
    value.trim_matches(|ch: char| (ch.is_whitespace() && ch != '\u{0085}') || ch == '\u{feff}')
}

fn bounded_text(value: &str) -> String {
    trim_policy_text(value)
        .chars()
        .take(MAX_NOTICE_CHARS)
        .collect()
}

fn canonical_policy_text(value: &str) -> String {
    bounded_text(value)
        .replace('\\', "\\\\")
        .replace('\r', "\\r")
        .replace('\n', "\\n")
}

/// 插件验签复用同一把 updater 公钥，所以对 crate 内可见。禁止在别处再复制一份公钥常量，真源永远是 tauri.conf.json 的 plugins.updater.pubkey
pub(crate) fn decode_updater_public_key(encoded: &str) -> Option<PublicKey> {
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(encoded.trim())
        .ok()?;
    let decoded = std::str::from_utf8(&decoded).ok()?;
    PublicKey::decode(decoded).ok()
}

fn verify_release_policy(
    public_key: Option<&PublicKey>,
    version: &str,
    policy: &ReleasePolicy,
) -> bool {
    if policy.signature.trim().is_empty() {
        return false;
    }
    let payload = format!(
        "version={version}\nemergency={}\nreason={}\nannouncement={}",
        policy.emergency,
        canonical_policy_text(&policy.reason),
        canonical_policy_text(&policy.announcement)
    );
    let Some(public_key) = public_key else {
        return false;
    };
    let Ok(signature_bytes) = base64::engine::general_purpose::STANDARD
        .decode(policy.signature.trim())
    else {
        return false;
    };
    let Ok(signature_text) = std::str::from_utf8(&signature_bytes) else {
        return false;
    };
    let Ok(signature) = Signature::decode(signature_text) else {
        return false;
    };
    public_key.verify(payload.as_bytes(), &signature, true).is_ok()
}

fn notice_from_update(
    update: &Update,
    policy_public_key: Option<&PublicKey>,
) -> InstalledUpdateNotice {
    let policy = update
        .raw_json
        .get("hydrogenMusic")
        .cloned()
        .and_then(|value| serde_json::from_value::<ReleasePolicy>(value).ok())
        .unwrap_or_default();

    // 安装包签名不覆盖 latest.json。只有独立签名有效的策略才有权触发紧急闪断或提供公告正文；未签名/被篡改元数据一律退化为普通更新与通用文案。
    let policy_verified = verify_release_policy(policy_public_key, &update.version, &policy);
    let emergency = policy_verified && policy.emergency;
    let reason = if emergency {
        let reason = bounded_text(&policy.reason);
        if reason.is_empty() {
            "修复了需要立即部署的安全风险。".to_string()
        } else {
            reason
        }
    } else {
        String::new()
    };
    let announcement = {
        let custom = if policy_verified {
            bounded_text(&policy.announcement)
        } else {
            String::new()
        };
        if !custom.is_empty() {
            custom
        } else {
            "HydrogenMusic 已完成更新。".to_string()
        }
    };

    InstalledUpdateNotice {
        version: update.version.clone(),
        emergency,
        reason,
        announcement,
    }
}

/// 弹出裁决（可测纯函数）：仅 紧急 且 公告版本==当前运行版本 才弹（版本核对是"更新真的发生了"的事实前提，不参与身份判定，身份只看哈希）。安装失败停用中的"未安装"公告不走此裁决，它一律合成，不信任旧公告文件
fn notice_should_show(notice: &InstalledUpdateNotice) -> bool {
    notice.emergency && notice.version == env!("CARGO_PKG_VERSION")
}

/// "未安装"合成公告：安装失败展示不信任旧公告文件，目标版本取失败标记；文案不要求卸载，覆盖安装其他版本即可恢复，明示数据保留
fn synthesized_failure_notice(target_version: &str) -> InstalledUpdateNotice {
    InstalledUpdateNotice {
        version: target_version.to_string(),
        emergency: true,
        reason: "上一次更新未能安装。".to_string(),
        announcement: "自动更新已停用，不再重试。如需更新，请从官方渠道下载并安装其他版本\
            （你的音乐库与设置数据会保留）。"
            .to_string(),
    }
}

/// 读公告文件（只存正文四字段；旧格式多出的 hash 字段被 serde 忽略，天然兼容）
fn load_notice_file(path: &Path) -> Option<InstalledUpdateNotice> {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|content| serde_json::from_str::<InstalledUpdateNotice>(&content).ok())
}

fn load_history(path: &Path) -> NoticeHistory {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|content| serde_json::from_str::<NoticeHistory>(&content).ok())
        .unwrap_or_default()
}

fn load_install_failure_marker(path: &Path) -> Option<InstallFailureMarker> {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|content| serde_json::from_str::<InstallFailureMarker>(&content).ok())
}

/// 写安装失败标记：原子写 + 读回验证（安装规范：写入必须可证实）
fn write_install_failure_marker(path: &Path, marker: &InstallFailureMarker) -> Result<(), String> {
    let content = serde_json::to_string_pretty(marker)
        .map_err(|error| format!("序列化安装失败标记失败: {error}"))?;
    atomic_write(path, &content)?;
    match load_install_failure_marker(path) {
        Some(persisted)
            if persisted.failed_at_version == marker.failed_at_version
                && persisted.target_version == marker.target_version =>
        {
            Ok(())
        }
        _ => Err("安装失败标记读回验证失败".to_string()),
    }
}

/// 写待安装标记：原子写 + 读回验证，它是"安装器拉起之后失败"的唯一载体
fn write_install_pending_verified(path: &Path, pending: &InstallPending) -> Result<(), String> {
    let content = serde_json::to_string_pretty(pending)
        .map_err(|error| format!("序列化待安装标记失败: {error}"))?;
    atomic_write(path, &content)?;
    match load_install_pending(path) {
        Ok(Some(persisted)) if &persisted == pending => Ok(()),
        _ => Err("待安装标记读回验证失败".to_string()),
    }
}

/// Ok(None)=不存在；Err=文件在但读不懂（按"没装上"处理，宁可停用不可静默）
fn load_install_pending(path: &Path) -> Result<Option<InstallPending>, String> {
    let content = match std::fs::read_to_string(path) {
        Ok(content) => content,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("读取待安装标记失败: {error}")),
    };
    serde_json::from_str::<InstallPending>(&content)
        .map(Some)
        .map_err(|error| format!("待安装标记内容损坏: {error}"))
}

/// 启动时对账上一次拉起的安装器。返回 true = 记了安装失败（调用方把停用位置上）。
/// 三分支全用相等：运行版本 == 目标 → 装成功；== 来源 → 没装上；其余 → 用户手动装了第三个版本，过期。
/// 文件坏了按没装上处理，目标版本用运行版本兜底（照标记文件损坏时的先例）。无论哪个分支都删掉文件，只认一次
fn reconcile_install_pending(pending_path: &Path, marker_path: &Path, running_version: &str) -> bool {
    let pending = match load_install_pending(pending_path) {
        Ok(None) => return false,
        Ok(Some(pending)) => Some(pending),
        Err(error) => {
            crate::err_log!("[updater] {}，按上次更新未安装处理", error);
            None
        }
    };
    let _ = std::fs::remove_file(pending_path);
    let failed_target = match pending {
        Some(pending) if pending.target_version == running_version => {
            crate::dbg_log!("[updater] 上次更新已装上（{}）", pending.target_version);
            return false;
        }
        Some(pending) if pending.from_version == running_version => {
            crate::err_log!(
                "[updater] 上次更新未安装：仍在 {}，目标 {}",
                pending.from_version,
                pending.target_version
            );
            pending.target_version
        }
        Some(pending) => {
            crate::dbg_log!(
                "[updater] 待安装标记过期（{} → {}，当前 {}），忽略",
                pending.from_version,
                pending.target_version,
                running_version
            );
            return false;
        }
        None => running_version.to_string(),
    };
    let marker = InstallFailureMarker {
        failed_at_version: running_version.to_string(),
        target_version: failed_target,
    };
    if let Err(error) = write_install_failure_marker(marker_path, &marker) {
        crate::err_log!("[updater] 安装失败标记写入失败: {}", error);
    }
    true
}

#[tauri::command]
pub fn get_update_status(state: tauri::State<'_, UpdateState>) -> UpdateStatus {
    state.snapshot()
}

/// 启动时取待展示的公告（一次性语义由哈希历史保证）：公告文件不存在（首次安装）→ None；哈希已在历史 → None；应弹时先写入已展示标记再返回，关闭公告是纯内存操作，无任何 IO 失败路径。标记写入失败仍返回公告（紧急公告宁可将来重复弹也不能错过；止血=删公告文件）
#[tauri::command]
pub fn get_emergency_notice(
    state: tauri::State<'_, UpdateState>,
) -> Option<EmergencyNoticeResponse> {
    resolve_emergency_notice(&state)
}

/// command 的可测内核（tauri::State 无法在单测中构造）。安装失败停用中：公告一律合成（不信任旧公告文件，目标版本取失败标记，旧文件仅留诊断现场）；正常路径：公告文件正文现算哈希判重（单一真相源）
fn resolve_emergency_notice(state: &UpdateState) -> Option<EmergencyNoticeResponse> {
    let (notice, failed) = match state.load_active_failure_marker() {
        Some(marker) => (synthesized_failure_notice(&marker.target_version), true),
        None if state.install_failed() => {
            // 标记文件在停用期间被外部破坏/删除但内存镜像还在：目标版本未知，用当前版本兜底合成（下次启动镜像随文件消失自动解除）
            (synthesized_failure_notice(env!("CARGO_PKG_VERSION")), true)
        }
        None => {
            let notice = load_notice_file(&state.notice_path())?;
            if !notice_should_show(&notice) {
                crate::dbg_log!(
                    "[notice] 不满足弹出条件，静默跳过 version={} emergency={} current={}",
                    notice.version,
                    notice.emergency,
                    env!("CARGO_PKG_VERSION")
                );
                return None;
            }
            (notice, false)
        }
    };

    let hash = notice_hash(&notice);
    let history_path = state.history_path();
    let mut history = load_history(&history_path);
    if history.entries.iter().any(|entry| entry == &hash) {
        crate::dbg_log!("[notice] 已展示过（hash={} version={}），不重复弹", hash, notice.version);
        return None;
    }
    crate::dbg_log!("[notice] 弹出公告 hash={} version={} failed={}", hash, notice.version, failed);

    // 先写已展示标记再弹：意外关闭最多丢这一次展示机会，绝不重复弹
    history.entries.push(hash);
    if let Ok(content) = serde_json::to_string_pretty(&history) {
        if let Err(error) = atomic_write(&history_path, &content) {
            crate::err_log!("[updater] 公告展示标记写入失败（下次可能重复弹）: {}", error);
        }
    }

    Some(EmergencyNoticeResponse { notice, failed })
}

// 下载阶段与验签阶段错误分开归类，界面文案和错误日志各自对应
fn describe_update_failure(error: &tauri_plugin_updater::Error) -> (&'static str, &'static str) {
    match error {
        tauri_plugin_updater::Error::Base64(_)
        | tauri_plugin_updater::Error::SignatureUtf8(_)
        | tauri_plugin_updater::Error::Minisign(_) => {
            ("update package signature verification failed", "更新包签名校验失败")
        }
        tauri_plugin_updater::Error::Network(_) | tauri_plugin_updater::Error::Reqwest(_) => {
            ("update package download failed", "更新包下载失败，请稍后重试")
        }
        _ => (
            "update package download or signature verification failed",
            "更新包下载或校验失败",
        ),
    }
}

#[derive(Clone)]
struct UpdateRoute {
    label: String,
    url: reqwest::Url,
    latency: Duration,
    official: bool,
}

fn is_retryable_download_error(error: &tauri_plugin_updater::Error) -> bool {
    matches!(
        error,
        tauri_plugin_updater::Error::Network(_) | tauri_plugin_updater::Error::Reqwest(_)
    )
}

fn update_probe_client() -> Option<reqwest::Client> {
    reqwest::Client::builder()
        .user_agent(concat!("HydrogenMusic/", env!("CARGO_PKG_VERSION")))
        .timeout(UPDATE_ROUTE_PROBE_TIMEOUT)
        .build()
        .ok()
}

fn configured_update_endpoints(app: &AppHandle) -> Vec<reqwest::Url> {
    app.config()
        .plugins
        .0
        .get("updater")
        .and_then(|config| config.get("endpoints"))
        .and_then(serde_json::Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(serde_json::Value::as_str)
                .filter_map(|raw| reqwest::Url::parse(raw).ok())
                .collect()
        })
        .unwrap_or_default()
}

fn route_candidates(base_urls: &[reqwest::Url]) -> Vec<(String, reqwest::Url, bool)> {
    let mut candidates = Vec::new();
    for base in base_urls {
        let direct = base.as_str().to_string();
        let label = format!("direct({})", base.host_str().unwrap_or("?"));
        candidates.push((label, base.clone(), true));
        if direct.starts_with("https://github.com/") {
            for (label, prefix) in UPDATE_MIRROR_ROUTES {
                if let Ok(url) = reqwest::Url::parse(&format!("{prefix}{direct}")) {
                    candidates.push(((*label).to_string(), url, false));
                }
            }
        }
    }
    candidates
}

fn route_log(routes: &[UpdateRoute]) -> String {
    routes
        .iter()
        .map(|route| format!("{}={}ms", route.label, route.latency.as_millis()))
        .collect::<Vec<_>>()
        .join(", ")
}

async fn probe_update_routes(
    client: &reqwest::Client,
    candidates: Vec<(String, reqwest::Url, bool)>,
) -> Vec<UpdateRoute> {
    let mut tasks = tokio::task::JoinSet::new();
    for (label, url, official) in candidates {
        let client = client.clone();
        tasks.spawn(async move {
            let started = Instant::now();
            let healthy = match tokio::time::timeout(
                UPDATE_ROUTE_PROBE_TIMEOUT,
                client
                    .get(url.clone())
                    .header(RANGE, "bytes=0-0")
                    .send(),
            )
            .await
            {
                Ok(Ok(response)) => {
                    let type_ok = response
                        .headers()
                        .get(CONTENT_TYPE)
                        .and_then(|value| value.to_str().ok())
                        .map(|value| !value.to_ascii_lowercase().starts_with("text/html"))
                        .unwrap_or(true);
                    response.status().is_success() && type_ok
                }
                _ => false,
            };
            healthy.then(|| UpdateRoute {
                label,
                url,
                latency: started.elapsed(),
                official,
            })
        });
    }
    let mut routes = Vec::new();
    while let Some(result) = tasks.join_next().await {
        if let Ok(Some(route)) = result {
            routes.push(route);
        }
    }
    // 官方 GitHub 线路固定优先；镜像只在官方不可用时兜底，镜像之间按实测延迟排序
    routes.sort_by_key(|route| (!route.official, route.latency));
    routes
}

#[tauri::command]
pub async fn cancel_update(state: tauri::State<'_, UpdateState>) -> Result<(), String> {
    state.cancel_active_task()
}

#[tauri::command]
pub fn restart_for_update(
    app: AppHandle,
    state: tauri::State<'_, UpdateState>,
) -> Result<(), String> {
    state.request_restart_for_update(&app)
}

#[tauri::command]
pub async fn check_for_updates(
    app: AppHandle,
    state: tauri::State<'_, UpdateState>,
    settings: tauri::State<'_, SettingsState>,
    manual: bool,
) -> Result<UpdateStatus, String> {
    if crate::exit_requested() {
        return Err("应用正在退出，无法检查更新".to_string());
    }
    // 安装失败规范：本版本安装失败后更新功能整体停用（自动+手动都不再重试），安装其他版本（覆盖安装即可，无需卸载）解除
    if state.install_failed() {
        return Err(
            "上次更新安装失败，更新功能已停用；请从官方渠道下载并安装其他版本".to_string(),
        );
    }
    if !manual && !settings.snapshot().automatic_updates_enabled {
        let disabled = {
            let mut inner = state.inner.lock().map_err(|_| "更新状态锁不可用")?;
            if inner.active_task_manual.is_some()
                || inner.pending.is_some()
                || matches!(inner.status.phase, UpdatePhase::Installing)
            {
                return Ok(inner.status.clone());
            }
            inner.publish(UpdateStatus {
                phase: UpdatePhase::Disabled,
                ..UpdateStatus::default()
            })
        };
        let _ = app.emit("update-status-changed", disabled.clone());
        return Ok(disabled);
    }

    let (checking, task_generation, cancel_generation) = {
        // 守卫与进入 Checking 在同一次锁内完成，避免两个 async command 同时越过快照检查。
        let mut inner = state.inner.lock().map_err(|_| "更新状态锁不可用")?;
        if inner.active_task_manual.is_some()
            || inner.pending.is_some()
            || matches!(inner.status.phase, UpdatePhase::Installing)
        {
            return Ok(inner.status.clone());
        }
        inner.active_task_manual = Some(manual);
        let checking = inner.publish(UpdateStatus {
            phase: UpdatePhase::Checking,
            ..UpdateStatus::default()
        });
        let task_generation = state.task_generation.load(Ordering::Acquire);
        let cancel_generation = state.cancel_generation.load(Ordering::Acquire);
        (checking, task_generation, cancel_generation)
    };
    let _ = app.emit("update-status-changed", checking);
    crate::dbg_log!("[updater] checking for updates");

    let probe_client = update_probe_client();
    let manifest_candidates = route_candidates(&configured_update_endpoints(&app));
    let manifest_routes = if let Some(client) = probe_client.as_ref() {
        if manifest_candidates.is_empty() {
            Vec::new()
        } else {
            let probe_fut = probe_update_routes(client, manifest_candidates);
            tokio::pin!(probe_fut);
            let cancel_fut =
                state.wait_task_cancelled(task_generation, cancel_generation, manual);
            tokio::pin!(cancel_fut);
            tokio::select! {
                biased;
                kind = &mut cancel_fut => {
                    return Ok(state.finish_cancelled(&app, task_generation, manual, kind));
                }
                routes = &mut probe_fut => routes,
            }
        }
    } else {
        Vec::new()
    };
    if !manifest_routes.is_empty() {
        crate::dbg_log!(
            "[updater] manifest routes: {}",
            route_log(&manifest_routes)
        );
    }

    let mut builder = app.updater_builder().timeout(Duration::from_secs(30));
    if !manifest_routes.is_empty() {
        let ordered = manifest_routes
            .iter()
            .map(|route| route.url.clone())
            .collect();
        builder = match builder.endpoints(ordered) {
            Ok(builder) => builder,
            Err(error) => {
                crate::dbg_log!("[updater] updater route setup failed: {}", error);
                return Ok(state.fail(
                    &app,
                    task_generation,
                    manual,
                    "更新服务尚未配置完成",
                ));
            }
        };
    }
    let updater = match builder.build() {
        Ok(updater) => updater,
        Err(error) => {
            crate::dbg_log!("[updater] updater initialization failed: {}", error);
            return Ok(state.fail(&app, task_generation, manual, "更新服务尚未配置完成"));
        }
    };

    let check_fut = updater.check();
    tokio::pin!(check_fut);
    let cancel_fut =
        state.wait_task_cancelled(task_generation, cancel_generation, manual);
    tokio::pin!(cancel_fut);
    let check_result = tokio::select! {
        biased;
        kind = &mut cancel_fut => {
            return Ok(state.finish_cancelled(&app, task_generation, manual, kind));
        }
        result = &mut check_fut => result,
    };

    if let Some(kind) = state.task_cancelled(task_generation, cancel_generation, manual) {
        return Ok(state.finish_cancelled(&app, task_generation, manual, kind));
    }

    let mut update = match check_result {
        Ok(Some(update)) => update,
        Ok(None) => {
            crate::dbg_log!("[updater] already up to date");
            return Ok(state.finish_task(&app, task_generation, manual, UpdateStatus {
                phase: UpdatePhase::UpToDate,
                ..UpdateStatus::default()
            }));
        }
        Err(error) => {
            crate::dbg_log!("[updater] update check failed: {}", error);
            return Ok(state.fail(&app, task_generation, manual, "无法连接更新服务，请稍后重试"));
        }
    };

    if manual && !settings.snapshot().automatic_updates_enabled {
        crate::dbg_log!(
            "[updater] update available {} (manual check, automatic updates disabled, skip download)",
            update.version
        );
        return Ok(state.finish_task(&app, task_generation, manual, UpdateStatus {
            phase: UpdatePhase::Available,
            version: Some(update.version.clone()),
            ..UpdateStatus::default()
        }));
    }

    let notice = notice_from_update(&update, state.policy_public_key.as_ref());
    if state
        .update_active_task_status(
            &app,
            task_generation,
            cancel_generation,
            manual,
            |status| {
                status.phase = UpdatePhase::Downloading;
                status.version = Some(update.version.clone());
                // 策略虽已独立验签，但安装包尚未验签；此阶段不得向 UI 宣称是紧急补丁。
                status.emergency = false;
                status.reason = None;
                status.downloaded_bytes = 0;
                status.total_bytes = None;
                status.error = None;
            },
        )
        .is_none()
    {
        return Ok(match state.task_cancelled(task_generation, cancel_generation, manual) {
            Some(kind) => state.finish_cancelled(&app, task_generation, manual, kind),
            None => state.finish_task(&app, task_generation, manual, UpdateStatus {
                phase: UpdatePhase::Disabled,
                ..UpdateStatus::default()
            }),
        });
    }

    let mut download_routes = if let Some(client) = probe_client.as_ref() {
        let candidates = route_candidates(&[update.download_url.clone()]);
        let probe_fut = probe_update_routes(client, candidates);
        tokio::pin!(probe_fut);
        let cancel_fut =
            state.wait_task_cancelled(task_generation, cancel_generation, manual);
        tokio::pin!(cancel_fut);
        tokio::select! {
            biased;
            kind = &mut cancel_fut => {
                return Ok(state.finish_cancelled(&app, task_generation, manual, kind));
            }
            routes = &mut probe_fut => routes,
        }
    } else {
        Vec::new()
    };
    if download_routes.is_empty() {
        download_routes.push(UpdateRoute {
            label: format!(
                "direct({})",
                update.download_url.host_str().unwrap_or("?")
            ),
            url: update.download_url.clone(),
            latency: Duration::ZERO,
            official: true,
        });
    }
    crate::dbg_log!(
        "[updater] download routes: {}",
        route_log(&download_routes)
    );

    let mut downloaded = 0u64;
    let mut last_emit = Instant::now() - Duration::from_secs(1);
    let app_for_progress = app.clone();
    let mut last_error = None;
    let mut verified_bytes = None;
    for (index, route) in download_routes.into_iter().enumerate() {
        if let Some(kind) = state.task_cancelled(task_generation, cancel_generation, manual) {
            return Ok(state.finish_cancelled(&app, task_generation, manual, kind));
        }
        if index > 0 {
            downloaded = 0;
            last_emit = Instant::now() - Duration::from_secs(1);
            let _ = state.update_active_task_status(
                &app,
                task_generation,
                cancel_generation,
                manual,
                |status| {
                    status.downloaded_bytes = 0;
                    status.total_bytes = None;
                },
            );
        }
        update.download_url = route.url.clone();
        crate::dbg_log!(
            "[updater] download via {} ({}ms)",
            route.label,
            route.latency.as_millis()
        );
        let download_fut = update.download(
            |chunk_length, content_length| {
                if state
                    .task_cancelled(task_generation, cancel_generation, manual)
                    .is_some()
                {
                    return;
                }
                downloaded = downloaded.saturating_add(chunk_length as u64);
                if last_emit.elapsed() >= Duration::from_millis(200) {
                    let _ = state.update_active_task_status(
                        &app_for_progress,
                        task_generation,
                        cancel_generation,
                        manual,
                        |status| {
                            status.downloaded_bytes = downloaded;
                            status.total_bytes = content_length;
                        },
                    );
                    last_emit = Instant::now();
                }
            },
            || {},
        );
        tokio::pin!(download_fut);
        let cancel_fut =
            state.wait_task_cancelled(task_generation, cancel_generation, manual);
        tokio::pin!(cancel_fut);
        let result = tokio::select! {
            biased;
            kind = &mut cancel_fut => {
                return Ok(state.finish_cancelled(&app, task_generation, manual, kind));
            }
            result = &mut download_fut => result,
        };
        match result {
            Ok(bytes) => {
                verified_bytes = Some(bytes);
                break;
            }
            Err(error) => {
                if let Some(kind) =
                    state.task_cancelled(task_generation, cancel_generation, manual)
                {
                    return Ok(state.finish_cancelled(&app, task_generation, manual, kind));
                }
                // 验签失败不在镜像间重试，避免把被篡改字节换线路掩盖掉；网络错误才换下一条线路
                let retryable = is_retryable_download_error(&error);
                crate::dbg_log!(
                    "[updater] download route {} failed (retryable={}): {}",
                    route.label,
                    retryable,
                    error
                );
                last_error = Some(error);
                if !retryable {
                    break;
                }
            }
        }
    }

    if let Some(kind) = state.task_cancelled(task_generation, cancel_generation, manual) {
        return Ok(state.finish_cancelled(&app, task_generation, manual, kind));
    }

    let bytes = match (verified_bytes, last_error) {
        (Some(bytes), _) => bytes,
        (None, Some(error)) => {
            // 验签不过可能是包被篡改，走错误级，不受调试日志开关控制
            let (log_label, user_message) = describe_update_failure(&error);
            crate::err_log!("[updater] {}: {}", log_label, error);
            return Ok(state.fail(&app, task_generation, manual, user_message));
        }
        (None, None) => {
            crate::err_log!("[updater] no usable update download route");
            return Ok(state.fail(&app, task_generation, manual, "更新包下载失败，请稍后重试"));
        }
    };

    if !notice.emergency {
        if let Err(error) = state.stage_update(&update.signature, &bytes, &notice) {
            crate::err_log!("[updater] stage verified update failed: {}", error);
            return Ok(state.fail(&app, task_generation, manual, "更新包保存失败，请稍后重试"));
        }
        if let Some(kind) = state.task_cancelled(task_generation, cancel_generation, manual) {
            state.clear_staged_update();
            return Ok(state.finish_cancelled(&app, task_generation, manual, kind));
        }
    }

    let ready = {
        // 代次比较与 pending 写入必须原子；关闭设置或取消不能插入两者之间复活待安装更新。
        let mut inner = state.inner.lock().map_err(|_| "更新状态锁不可用")?;
        if let Some(kind) = state.task_cancelled(task_generation, cancel_generation, manual) {
            drop(inner);
            state.clear_staged_update();
            return Ok(state.finish_cancelled(&app, task_generation, manual, kind));
        }
        if inner.active_task_manual != Some(manual) {
            inner.active_task_manual = None;
            let disabled = inner.publish(UpdateStatus {
                phase: UpdatePhase::Disabled,
                ..UpdateStatus::default()
            });
            drop(inner);
            state.clear_staged_update();
            let _ = app.emit("update-status-changed", disabled.clone());
            return Ok(disabled);
        }
        let total = bytes.len() as u64;
        inner.pending = Some(PendingUpdate {
            update,
            bytes,
            notice: notice.clone(),
            manual,
        });
        inner.active_task_manual = None;
        inner.publish(UpdateStatus {
            phase: UpdatePhase::Ready,
            version: Some(notice.version.clone()),
            downloaded_bytes: total,
            total_bytes: Some(total),
            emergency: notice.emergency,
            reason: (!notice.reason.is_empty()).then(|| notice.reason.clone()),
            ..UpdateStatus::default()
        })
    };
    let _ = app.emit("update-status-changed", ready.clone());
    crate::dbg_log!(
        "[updater] verified update ready version={} emergency={}",
        notice.version,
        notice.emergency
    );

    if notice.emergency {
        crate::request_flush_exit(app.clone());
    }

    Ok(ready)
}

#[cfg(test)]
mod tests {
    use super::*;

    const TEST_PUBLIC_KEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IEQ0QzlFMzFDQ0UzRDk0NjgKUldSb2xEM09IT1BKMUJBM2JJWkhubEU3RE1ZaFJBdXhpK0JXN000WnN2VzJnSjRGNllNRFI4NjcK";
    const TEST_POLICY_SIGNATURE: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVSb2xEM09IT1BKMVBsMFZTSlphdjdUa3QxMkZaTkN3b01BS1k5ZS9PemRwSkpsWmkvcEk2Rkl5azArVVdRa28vSnRtZndiWURneWdrS0JxOEpzVDYwY0RFS3FxUFZaRHdrPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzg0NTY4OTQ4CWZpbGU6aHlkcm9nZW4tcmV2aWV3LXBvbGljeS1uby1uZXdsaW5lLnR4dApvaThOREw5UXd5Q3NaV3RxUVBEVUJrRUttbnlrVlhFMVkybWtOajUvdUVZMnliY3hrcElCc0F2dkM4QTA3aW0wSDBnbjcwc054blRTVC9vWTZONDlBZz09Cg==";

    #[test]
    fn bounded_notice_text_is_trimmed_and_limited() {
        let text = format!("  {}  ", "x".repeat(MAX_NOTICE_CHARS + 20));
        let bounded = bounded_text(&text);
        assert_eq!(bounded.chars().count(), MAX_NOTICE_CHARS);
        assert!(!bounded.starts_with(' '));
    }

    #[test]
    fn update_failure_text_separates_download_and_signature() {
        assert_eq!(
            describe_update_failure(&tauri_plugin_updater::Error::Network("status 500".into())),
            ("update package download failed", "更新包下载失败，请稍后重试")
        );
        assert_eq!(
            describe_update_failure(&tauri_plugin_updater::Error::SignatureUtf8("bad".into())),
            ("update package signature verification failed", "更新包签名校验失败")
        );
    }

    #[test]
    fn update_route_candidates_include_direct_and_mirrors() {
        let base = reqwest::Url::parse(
            "https://github.com/Nexvrek/HydrogenMusic/releases/latest/download/latest.json",
        )
        .unwrap();
        let routes = route_candidates(&[base]);
        assert_eq!(routes.len(), 1 + UPDATE_MIRROR_ROUTES.len());
        assert!(routes[0].0.starts_with("direct("));
        assert!(routes[0].2);
        assert_eq!(routes[1].0, "gh-proxy.com");
        assert!(!routes[1].2);
        assert!(routes[1].1.as_str().starts_with("https://gh-proxy.com/https://github.com/"));

        let non_github = reqwest::Url::parse("https://example.com/latest.json").unwrap();
        assert_eq!(route_candidates(&[non_github]).len(), 1);
    }

    #[test]
    fn only_network_download_errors_are_retried_on_other_routes() {
        assert!(is_retryable_download_error(&tauri_plugin_updater::Error::Network(
            "timeout".into()
        )));
        assert!(!is_retryable_download_error(
            &tauri_plugin_updater::Error::SignatureUtf8("bad".into())
        ));
    }

    #[test]
    fn policy_text_escapes_backslashes_and_line_breaks() {
        assert_eq!(
            canonical_policy_text("  first\\part\r\nsecond  "),
            "first\\\\part\\r\\nsecond"
        );
    }

    #[test]
    fn policy_text_matches_ecmascript_trim_for_nel() {
        assert_eq!(bounded_text(" \treason\u{0085}\n"), "reason\u{0085}");
        assert_eq!(bounded_text("\u{feff}reason\u{feff}"), "reason");
    }

    #[test]
    fn release_policy_signature_verifies_with_boundary_nel() {
        let policy = ReleasePolicy {
            emergency: true,
            reason: "reason\u{0085}".to_string(),
            announcement: "announcement".to_string(),
            signature: TEST_POLICY_SIGNATURE.to_string(),
        };
        let public_key = decode_updater_public_key(TEST_PUBLIC_KEY).expect("test public key");
        let payload = format!(
            "version=1.2.3\nemergency=true\nreason={}\nannouncement={}",
            canonical_policy_text(&policy.reason),
            canonical_policy_text(&policy.announcement)
        );
        let signature_bytes = base64::engine::general_purpose::STANDARD
            .decode(policy.signature.trim())
            .expect("outer signature base64");
        let signature = Signature::decode(std::str::from_utf8(&signature_bytes).unwrap())
            .expect("test signature");

        public_key
            .verify(payload.as_bytes(), &signature, true)
            .unwrap_or_else(|error| panic!("fixture payload={payload:?}: {error:?}"));
        assert!(verify_release_policy(Some(&public_key), "1.2.3", &policy));
    }

    #[test]
    fn release_policy_signature_rejects_tampering() {
        let policy = ReleasePolicy {
            emergency: true,
            reason: "tampered".to_string(),
            announcement: "announcement".to_string(),
            signature: TEST_POLICY_SIGNATURE.to_string(),
        };
        let public_key = decode_updater_public_key(TEST_PUBLIC_KEY);

        assert!(!verify_release_policy(public_key.as_ref(), "1.2.3", &policy));
    }

    #[test]
    fn release_policy_signature_rejects_bad_format() {
        let policy = ReleasePolicy {
            emergency: true,
            reason: "reason\u{0085}".to_string(),
            announcement: "announcement".to_string(),
            signature: "not-base64".to_string(),
        };
        let public_key = decode_updater_public_key(TEST_PUBLIC_KEY);

        assert!(!verify_release_policy(public_key.as_ref(), "1.2.3", &policy));
    }

    #[test]
    fn manual_pending_ignores_automatic_update_setting() {
        assert!(pending_install_allowed(true, false, false));
        assert!(!pending_install_allowed(false, false, false));
        assert!(pending_install_allowed(false, false, true));
    }

    // 任务终态裁决：被取消的自动任务释放槽但不发布（Disabled 裁决不被 UpToDate/Failed 覆盖）
    #[test]
    fn cancelled_task_releases_slot_without_publishing() {
        // 正常自动任务：拥有槽 + 未取消 → 发布
        assert_eq!(task_finish_disposition(Some(false), false, 5, 5), (true, true));
        // 自动任务被 disable 作废（代次不符）：释放槽但不发布终态
        assert_eq!(task_finish_disposition(Some(false), false, 6, 5), (true, false));
        // 手动任务不受自动代次影响
        assert_eq!(task_finish_disposition(Some(true), true, 6, 5), (true, true));
        // 槽已不属于本任务：不碰槽也不发布
        assert_eq!(task_finish_disposition(None, false, 5, 5), (false, false));
        assert_eq!(task_finish_disposition(Some(true), false, 5, 5), (false, false));
    }

    // 紧急补丁已双重验签并触发闪断：设置竞态中后到的"关闭自动更新"不得否决安装
    #[test]
    fn emergency_pending_survives_automatic_disable() {
        assert!(pending_install_allowed(false, true, false));
        // disable 只丢弃普通自动 pending
        assert!(should_discard_pending_on_disable(false, false));
        assert!(!should_discard_pending_on_disable(false, true), "紧急 pending 不被普通开关撤销");
        assert!(!should_discard_pending_on_disable(true, false), "手动 pending 不被自动开关连坐");
        assert!(!should_discard_pending_on_disable(true, true));
    }

    #[test]
    fn manual_task_is_not_cancelled_by_automatic_generation() {
        let dir = std::env::temp_dir().join("hydrogen-updater-generation-test");
        let state = UpdateState::new(dir.clone(), dir.clone(), dir, "");
        let generation = state.task_generation.load(Ordering::Acquire);
        let cancel_generation = state.cancel_generation.load(Ordering::Acquire);
        state.task_generation.fetch_add(1, Ordering::AcqRel);

        assert_eq!(state.task_cancelled(generation, cancel_generation, true), None);
        assert_eq!(
            state.task_cancelled(generation, cancel_generation, false),
            Some(CancelKind::AutoDisabled)
        );
        state.cancel_generation.fetch_add(1, Ordering::AcqRel);
        assert_eq!(
            state.task_cancelled(generation, cancel_generation, true),
            Some(CancelKind::Explicit)
        );
    }

    #[test]
    fn newer_version_requires_valid_semver() {
        assert!(is_newer_version("1.0.0", "0.1.2"));
        assert!(!is_newer_version("0.1.2", "0.1.2"));
        assert!(!is_newer_version("0.1.1", "0.1.2"));
        assert!(!is_newer_version("bad", "0.1.2"));
    }

    fn signed_test_payload() -> &'static [u8] {
        b"version=1.2.3\nemergency=true\nreason=reason\xc2\x85\nannouncement=announcement"
    }

    fn staged_test_state(tag: &str) -> (UpdateState, PathBuf) {
        let root = std::env::temp_dir().join(format!(
            "hydrogen-updater-staged-{}-{}",
            tag,
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        let session = root.join("session");
        let data = root.join("data");
        let config = root.join("config");
        std::fs::create_dir_all(&session).unwrap();
        std::fs::create_dir_all(&data).unwrap();
        std::fs::create_dir_all(&config).unwrap();
        let state = UpdateState::new(session, data, config, TEST_PUBLIC_KEY);
        (state, root)
    }

    #[test]
    fn staged_update_round_trips_and_rejects_tampering_or_truncation() {
        let (state, root) = staged_test_state("verify");
        let bytes = signed_test_payload();
        let notice = InstalledUpdateNotice {
            version: "9.9.9".to_string(),
            emergency: false,
            reason: String::new(),
            announcement: "test".to_string(),
        };
        state.stage_update(TEST_POLICY_SIGNATURE, bytes, &notice).unwrap();
        let (meta, path) = state.load_staged_update().expect("valid staged update");
        assert_eq!(meta.signature, TEST_POLICY_SIGNATURE);
        assert_eq!(meta.notice, notice);

        // 任意字节篡改都必须验签失败并清掉暂存，不能进入安装
        std::fs::write(&path, b"tampered").unwrap();
        assert!(state.load_staged_update().is_none());
        assert!(!state.staged_exe_path().exists());
        assert!(!state.staged_meta_path().exists());

        // 截断写入模拟下载/落盘中断：签名字节不完整，同样拒绝并清理
        state.stage_update(TEST_POLICY_SIGNATURE, bytes, &notice).unwrap();
        let truncated = &bytes[..bytes.len() / 2];
        std::fs::write(state.staged_exe_path(), truncated).unwrap();
        assert!(state.load_staged_update().is_none());
        assert!(!state.staged_exe_path().exists());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn staged_update_pruned_when_not_newer_on_startup() {
        let (state, root) = staged_test_state("prune");
        let bytes = signed_test_payload();
        let current_notice = InstalledUpdateNotice {
            version: env!("CARGO_PKG_VERSION").to_string(),
            emergency: false,
            reason: String::new(),
            announcement: "same".to_string(),
        };
        state
            .stage_update(TEST_POLICY_SIGNATURE, bytes, &current_notice)
            .unwrap();
        let session = root.join("session");
        let data = root.join("data");
        let config = root.join("config");
        let reloaded = UpdateState::new(session, data, config, TEST_PUBLIC_KEY);
        assert!(!reloaded.staged_exe_path().exists());
        assert!(!reloaded.staged_meta_path().exists());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn cancel_only_bumps_generation_when_task_active() {
        let (state, root) = staged_test_state("cancel");
        let before = state.cancel_generation.load(Ordering::Acquire);
        state.cancel_active_task().unwrap();
        assert_eq!(state.cancel_generation.load(Ordering::Acquire), before);

        state.inner.lock().unwrap().active_task_manual = Some(true);
        state.cancel_active_task().unwrap();
        assert_eq!(state.cancel_generation.load(Ordering::Acquire), before + 1);
        let _ = std::fs::remove_dir_all(root);
    }

    // 四字段协议无默认值：缺字段/未知字段解析失败 → 策略按未验证处理（降级普通更新）
    #[test]
    fn release_policy_rejects_missing_and_unknown_fields() {
        use serde_json::json;
        assert!(serde_json::from_value::<ReleasePolicy>(json!({
            "emergency": true, "reason": "r", "announcement": "a",
        })).is_err(), "缺 signature 字段应解析失败");
        assert!(serde_json::from_value::<ReleasePolicy>(json!({
            "emergency": true, "reason": "r", "announcement": "a",
            "signature": "s", "extraField": 1,
        })).is_err(), "未知字段应解析失败");
        assert!(serde_json::from_value::<ReleasePolicy>(json!({
            "emergency": "true", "reason": "r", "announcement": "a", "signature": "s",
        })).is_err(), "类型错误应解析失败");
        assert!(serde_json::from_value::<ReleasePolicy>(json!({
            "emergency": true, "reason": "r", "announcement": "a", "signature": "s",
        })).is_ok());
    }

    fn notice_of(version: &str, emergency: bool) -> InstalledUpdateNotice {
        InstalledUpdateNotice {
            version: version.to_string(),
            emergency,
            reason: if emergency { "原因".to_string() } else { String::new() },
            announcement: "公告正文".to_string(),
        }
    }

    fn temp_state(tag: &str) -> (UpdateState, std::path::PathBuf) {
        let root = std::env::temp_dir().join(format!(
            "hydrogen-updater-notice-{}-{}",
            tag,
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        let session = root.join("session");
        let data = root.join("data");
        let config = root.join("config");
        std::fs::create_dir_all(&session).unwrap();
        std::fs::create_dir_all(&data).unwrap();
        std::fs::create_dir_all(&config).unwrap();
        let state = UpdateState::new(session, data, config, "");
        (state, root)
    }

    // 公告文件不存在（首次安装/无更新记录）→ 不弹
    #[test]
    fn missing_notice_file_shows_nothing() {
        let (state, root) = temp_state("missing");
        assert!(resolve_emergency_notice(&state).is_none());
        let _ = std::fs::remove_dir_all(root);
    }

    // 紧急公告：版本匹配首次启动弹一次并写入哈希历史；第二次启动不再弹
    #[test]
    fn emergency_notice_shows_once_by_hash() {
        let (state, root) = temp_state("once");
        let notice = notice_of(env!("CARGO_PKG_VERSION"), true);
        state.write_notice_file_verified(&notice).unwrap();

        let first = resolve_emergency_notice(&state).expect("首次应弹");
        assert!(!first.failed);
        assert_eq!(first.notice.version, env!("CARGO_PKG_VERSION"));
        // 已展示标记先于展示写入（纯哈希历史追加一条）
        let history = load_history(&state.history_path());
        assert_eq!(history.entries.len(), 1);
        assert_eq!(history.entries[0], notice_hash(&notice));

        assert!(resolve_emergency_notice(&state).is_none(), "同哈希不重复弹");
        let _ = std::fs::remove_dir_all(root);
    }

    // 公告文件正文被篡改（哈希现算）：身份随正文变化，视为新公告再次弹出
    #[test]
    fn tampered_notice_body_becomes_new_identity() {
        let (state, root) = temp_state("tamper");
        let notice = notice_of(env!("CARGO_PKG_VERSION"), true);
        state.write_notice_file_verified(&notice).unwrap();
        assert!(resolve_emergency_notice(&state).is_some(), "首次弹出");

        // 直接改公告正文（模拟外部手改文件）：现算哈希改变，判为新公告
        let mut tampered = notice.clone();
        tampered.announcement = "被手改过的正文".to_string();
        let content = serde_json::to_string_pretty(&tampered).unwrap();
        std::fs::write(state.notice_path(), content).unwrap();

        let shown = resolve_emergency_notice(&state).expect("正文变化应视为新公告");
        assert_eq!(shown.notice.announcement, "被手改过的正文");
        let _ = std::fs::remove_dir_all(root);
    }

    // 旧格式公告文件（带 hash 字段）仍可读取，多余字段被忽略，身份以现算为准
    #[test]
    fn legacy_notice_file_with_hash_field_is_compatible() {
        let (state, root) = temp_state("legacy");
        let notice = notice_of(env!("CARGO_PKG_VERSION"), true);
        let mut value = serde_json::to_value(&notice).unwrap();
        value["hash"] = serde_json::Value::String("stale-hash-from-old-format".into());
        std::fs::write(state.notice_path(), serde_json::to_string_pretty(&value).unwrap()).unwrap();

        let shown = resolve_emergency_notice(&state).expect("旧格式应兼容读取");
        assert_eq!(shown.notice.version, env!("CARGO_PKG_VERSION"));
        let _ = std::fs::remove_dir_all(root);
    }

    // 版本不匹配（安装未真正发生）且无失败标记 → 静默不弹，文件保留
    #[test]
    fn version_mismatch_without_failure_is_silent() {
        let (state, root) = temp_state("mismatch");
        state.write_notice_file_verified(&notice_of("999.0.0", true)).unwrap();
        assert!(resolve_emergency_notice(&state).is_none());
        assert!(state.notice_path().exists(), "公告文件保留，等真装上该版本再弹");
        let _ = std::fs::remove_dir_all(root);
    }

    // 普通更新公告（emergency=false）不弹，普通公告将来进设置"关于"页
    #[test]
    fn ordinary_update_notice_is_not_shown() {
        let (state, root) = temp_state("ordinary");
        state
            .write_notice_file_verified(&notice_of(env!("CARGO_PKG_VERSION"), false))
            .unwrap();
        assert!(resolve_emergency_notice(&state).is_none());
        let _ = std::fs::remove_dir_all(root);
    }

    // 安装失败停用中：一律合成"未安装"公告（不信任旧公告文件），目标版本取失败标记，只弹一次；旧公告文件不被当作失败公告展示
    #[test]
    fn install_failure_shows_synthesized_notice_once() {
        let (state, root) = temp_state("failed");
        // 预置一份"版本 A"的旧公告文件，模拟更新 B 公告写失败、旧文件 A 残留
        state.write_notice_file_verified(&notice_of("111.0.0", false)).unwrap();
        state.mark_install_failed("999.0.0");

        let shown = resolve_emergency_notice(&state).expect("失败后应弹未安装公告");
        assert!(shown.failed);
        assert_eq!(shown.notice.version, "999.0.0", "目标版本来自失败标记，不来自旧公告文件");
        assert!(shown.notice.announcement.contains("其他版本"));
        assert!(!shown.notice.announcement.contains("卸载"), "#11：不再要求卸载");
        assert!(resolve_emergency_notice(&state).is_none(), "只弹一次，后续靠停用状态");
        let _ = std::fs::remove_dir_all(root);
    }

    // 安装失败标记生命周期：写入读回验证；同版本重启仍停用；版本变化自动解除
    #[test]
    fn install_failure_marker_lifecycle() {
        let (state, root) = temp_state("marker-life");
        assert!(!state.install_failed());

        state.mark_install_failed("999.0.0");
        assert!(state.install_failed());
        assert_eq!(
            state.load_active_failure_marker().unwrap().target_version,
            "999.0.0"
        );

        // 同版本重启（重新构造 State）：标记文件仍在 → 停用保持
        let session = root.join("session");
        let data = root.join("data");
        let config = root.join("config");
        let reloaded = UpdateState::new(session.clone(), data.clone(), config.clone(), "");
        assert!(reloaded.install_failed());
        assert!(reloaded.snapshot().install_failed, "状态快照携带停用标记");

        // 模拟"安装了其他版本"：手工把失败版本改成别的 → 下次启动自动解除并删文件
        let marker_path = config.join(INSTALL_FAILURE_FILE);
        write_install_failure_marker(
            &marker_path,
            &InstallFailureMarker {
                failed_at_version: "0.0.0-other".to_string(),
                target_version: "999.0.0".to_string(),
            },
        )
        .unwrap();
        let cleared = UpdateState::new(session, data, config.clone(), "");
        assert!(!cleared.install_failed());
        assert!(!marker_path.exists(), "过期标记文件被删除");
        let _ = std::fs::remove_dir_all(root);
    }

    fn write_pending(root: &std::path::Path, from: &str, target: &str) {
        write_install_pending_verified(
            &root.join("session").join(INSTALL_PENDING_FILE),
            &InstallPending {
                from_version: from.to_string(),
                target_version: target.to_string(),
            },
        )
        .unwrap();
    }

    fn reload(root: &std::path::Path) -> UpdateState {
        UpdateState::new(root.join("session"), root.join("data"), root.join("config"), "")
    }

    // 待安装标记：目标版本 == 运行版本 = 装成功，静默删掉，不停用
    #[test]
    fn install_pending_target_equals_running_means_success() {
        let (_, root) = temp_state("pending-ok");
        write_pending(&root, "0.0.1-old", env!("CARGO_PKG_VERSION"));
        let state = reload(&root);
        assert!(!state.install_failed());
        assert!(!root.join("session").join(INSTALL_PENDING_FILE).exists());
        assert!(!root.join("config").join(INSTALL_FAILURE_FILE).exists());
        let _ = std::fs::remove_dir_all(root);
    }

    // 来源版本 == 运行版本 = 安装器拉起了却没装上（壳失败/撞车/UI 没起来），按安装失败记，目标取标记
    #[test]
    fn install_pending_from_equals_running_marks_failure() {
        let (_, root) = temp_state("pending-fail");
        write_pending(&root, env!("CARGO_PKG_VERSION"), "999.0.0");
        let state = reload(&root);
        assert!(state.install_failed());
        assert_eq!(state.load_active_failure_marker().unwrap().target_version, "999.0.0");
        assert!(!root.join("session").join(INSTALL_PENDING_FILE).exists(), "只认一次");
        let shown = resolve_emergency_notice(&state).expect("弹未安装公告");
        assert!(shown.failed);
        assert_eq!(shown.notice.version, "999.0.0");
        // 同版本再启动：标记文件仍在 → 停用保持
        assert!(reload(&root).install_failed());
        let _ = std::fs::remove_dir_all(root);
    }

    // 来源、目标都不是运行版本 = 用户手动装了第三个版本，过期删掉，不停用
    #[test]
    fn install_pending_other_version_is_stale() {
        let (_, root) = temp_state("pending-stale");
        write_pending(&root, "0.0.1-old", "999.0.0");
        let state = reload(&root);
        assert!(!state.install_failed());
        assert!(!root.join("session").join(INSTALL_PENDING_FILE).exists());
        let _ = std::fs::remove_dir_all(root);
    }

    // 文件在但内容坏：按没装上处理，目标版本用运行版本兜底，宁可停用不可静默
    #[test]
    fn install_pending_corrupt_marks_failure() {
        let (_, root) = temp_state("pending-corrupt");
        std::fs::write(root.join("session").join(INSTALL_PENDING_FILE), "{not json").unwrap();
        let state = reload(&root);
        assert!(state.install_failed());
        assert_eq!(
            state.load_active_failure_marker().unwrap().target_version,
            env!("CARGO_PKG_VERSION")
        );
        assert!(!root.join("session").join(INSTALL_PENDING_FILE).exists());
        let _ = std::fs::remove_dir_all(root);
    }

    // 与失败标记生命周期的组合：没装上 → 停用；之后手动装了目标版本（模拟：运行版本变成目标）→ 标记因运行版本变化解除，pending 早已删掉不会再记
    #[test]
    fn install_pending_failure_clears_after_installing_other_version() {
        let (_, root) = temp_state("pending-clear");
        write_pending(&root, env!("CARGO_PKG_VERSION"), "999.0.0");
        assert!(reload(&root).install_failed());
        let marker_path = root.join("config").join(INSTALL_FAILURE_FILE);
        // 模拟换了版本：改掉标记里的失败版本
        write_install_failure_marker(
            &marker_path,
            &InstallFailureMarker {
                failed_at_version: "0.0.0-other".to_string(),
                target_version: "999.0.0".to_string(),
            },
        )
        .unwrap();
        assert!(!reload(&root).install_failed());
        assert!(!marker_path.exists());
        let _ = std::fs::remove_dir_all(root);
    }

    // 旧对象数组格式的历史文件：解析失败按损坏重建（空历史），不 panic
    #[test]
    fn legacy_history_format_rebuilds_empty() {
        let (state, root) = temp_state("legacy-history");
        std::fs::write(
            state.history_path(),
            r#"{"entries":[{"hash":"abc","version":"1.0.0","shownAt":123}]}"#,
        )
        .unwrap();
        let history = load_history(&state.history_path());
        assert!(history.entries.is_empty(), "旧格式按损坏处理，重建空历史");
        let _ = std::fs::remove_dir_all(root);
    }
}
