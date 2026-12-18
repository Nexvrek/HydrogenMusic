//! 网络音频源：边下边播。
//!
//! 一个地址一个 HttpResource，后台下载任务把字节写进内存缓存（ByteCache），解码线程经 HttpReader 读，读到还没下的位置就等。定位、预载、无缝预排的下一首各开各的解码线程，共用同一份缓存与下载任务。
//!
//! 下载策略：
//! 一条主连接顺序往后下（Range: bytes=起点-），一直下到结尾或预载上限；
//! 读者要的位置在主连接前方不远（LOOKAHEAD_BYTES 以内）就等它自己下到；
//! 远处的位置：靠近文件尾的零散读取（探测尾部标签、mp4 放在末尾的索引）单独发一个小范围请求，不打断主连接；
//! 其余（用户拖进度条）把主连接挪到那里重新开始。
//!
//! 所有下载任务跑在同一个网络线程的 tokio 运行时上（net_runtime），不为每首歌开线程。
//! 几路下载之间的带宽怎么分由 arbiter 管（当前这首先下完，其余按优先级比例），每下一块都先问它。
//! 断线、超时、5xx 这类临时失败不设重试次数上限：这首还有人用就一直试，网一回来从断点接着下；读者那边等数据时照常报缓冲中。
//! 日志只记主机名，地址里的路径与查询参数常带签名，不进日志也不进错误文案。

use std::io::{self, Read, Seek, SeekFrom};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock};
use std::time::Duration;

use reqwest::header::{HeaderMap, ACCEPT_ENCODING, CONTENT_LENGTH, CONTENT_RANGE, ETAG, LAST_MODIFIED, RANGE};
use reqwest::{StatusCode, Url};
use symphonia::core::io::MediaSource;

use super::arbiter::{Admit, Arbiter};
use super::cache::ByteCache;
use crate::dbg_log;

/// 应用内嵌的就是 Chromium，WebView 播放时发的也是这类 UA。不带 UA 或带 reqwest 默认 UA 的请求会被一些 CDN 拒掉
pub(crate) const BROWSER_USER_AGENT: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// 发出请求到收到响应头的上限
const HEADER_TIMEOUT: Duration = Duration::from_secs(15);
/// 正文读着读着停住多久算卡死。暂停着不读的时候不计
const STALL_TIMEOUT: Duration = Duration::from_secs(20);
const MAX_REDIRECTS: usize = 10;
/// 临时性失败（断线、超时、5xx、408、429）的重试间隔，从这里起每次翻倍、封顶 RETRY_MAX_DELAY，成功读到数据就回到起点。
/// 不设次数上限，放不放弃由用户决定（切走这首资源就放掉了）。测试里缩短，免得一个用例等好几秒
const RETRY_BASE_DELAY: Duration = if cfg!(test) { Duration::from_millis(10) } else { Duration::from_millis(500) };
const RETRY_MAX_DELAY: Duration = if cfg!(test) { Duration::from_millis(40) } else { Duration::from_secs(5) };
/// 当前这首还没下完、自己在让路时，多久回来看一眼
const YIELD_RECHECK: Duration = Duration::from_millis(250);
/// 比例上领先别人、在等别人追上时，多久回来看一眼
const TURN_RECHECK: Duration = Duration::from_millis(20);
/// 读者要的位置在主连接前方这么远以内，就等主连接自己下到，不另起请求
const LOOKAHEAD_BYTES: u64 = 1024 * 1024;
/// 文件末尾这么大的范围里的零散读取走单独的小请求
const TAIL_ZONE_BYTES: u64 = 4 * 1024 * 1024;
const SIDE_FETCH_BYTES: u64 = 256 * 1024;
/// 读者等数据时每隔这么久醒一次看看是不是被取消了
const READER_WAIT_SLICE: Duration = Duration::from_millis(50);
/// 下载任务空闲时多久自己醒一次（正常靠通知唤醒，这个只是兜底）
const IDLE_RECHECK: Duration = Duration::from_secs(1);
/// 超过这个大小的文件才启用滑动窗口、内存淘汰和无 Range 重试上限
pub(crate) const LARGE_FILE_THRESHOLD: u64 = 64 * 1024 * 1024;
/// 无 Range 大文件连续这么多次重连没有新字节，或者累计重复传输超过累计有效进度的这么多倍，就停止自动重试
const NO_RANGE_MAX_NO_PROGRESS_RECONNECTS: u32 = 3;
const NO_RANGE_MAX_DUPLICATE_RATIO: u64 = 2;
/// 大文件当前播放的滑动窗口默认参数（时长未知时先用最小值，Probed 后按实际码率重算）
pub(crate) const LARGE_WINDOW_DEFAULT_AHEAD: u64 = 8 * 1024 * 1024;
pub(crate) const LARGE_WINDOW_DEFAULT_HYSTERESIS: u64 = 2 * 1024 * 1024;
pub(crate) const LARGE_WINDOW_MIN_AHEAD: u64 = 8 * 1024 * 1024;
pub(crate) const LARGE_WINDOW_MAX_AHEAD: u64 = 32 * 1024 * 1024;
pub(crate) const LARGE_WINDOW_MIN_HYSTERESIS: u64 = 2 * 1024 * 1024;
pub(crate) const LARGE_WINDOW_MAX_HYSTERESIS: u64 = 8 * 1024 * 1024;
/// 大文件缓存内存软上限与淘汰参数
pub(crate) const CACHE_CAP_BYTES: u64 = 64 * 1024 * 1024;
const EVICT_CHUNK_BYTES: u64 = 4 * 1024 * 1024;
const CACHE_KEEP_BEHIND_BYTES: u64 = 8 * 1024 * 1024;
const PIN_HEAD_BYTES: u64 = 256 * 1024;
const PIN_TAIL_BYTES: u64 = 256 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ResourceErrorKind {
    Source,
    UrlExpired,
    SourceChanged,
    SourceInterrupted,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ResourceError {
    pub kind: ResourceErrorKind,
    pub message: String,
}

fn is_large_range_state(state: &State) -> bool {
    state.headers_known && state.ranges_ok && state.len.is_some_and(|len| len > LARGE_FILE_THRESHOLD)
}

/// 引擎按角色下发的下载策略。资源只管按策略下字节，不知道播放意图
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum DownloadPolicy {
    /// 没有任何角色在用（只剩被动 BPM 或退役 job）：不再发起任何下载或探测
    Stopped,
    /// 顺序下到结尾（小文件 / 长度未知 / 不支持 Range）
    WholeFile,
    /// 只下到绝对字节位置为止（预载上限 / 大文件启动前缀）
    FixedLimit(u64),
    /// 大文件当前播放的滑动窗口
    Window { ahead: u64, hysteresis: u64 },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Want {
    pub(crate) pos: u64,
    pub(crate) gen: u64,
}

impl ResourceError {
    fn new(kind: ResourceErrorKind, message: impl Into<String>) -> Self {
        Self { kind, message: message.into() }
    }

    fn source(message: impl Into<String>) -> Self {
        Self::new(ResourceErrorKind::Source, message)
    }
}

impl std::fmt::Display for ResourceError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for ResourceError {}

/// 网络下载共用的运行时：一个线程，所有下载任务都在上面
fn net_runtime() -> &'static tokio::runtime::Handle {
    static HANDLE: OnceLock<tokio::runtime::Handle> = OnceLock::new();
    HANDLE.get_or_init(|| {
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::Builder::new()
            .name("hm-audio-net".into())
            .spawn(move || {
                let runtime = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .expect("音频网络运行时建不起来");
                let _ = tx.send(runtime.handle().clone());
                runtime.block_on(std::future::pending::<()>());
            })
            .expect("音频网络线程起不来");
        rx.recv().expect("音频网络运行时没有交回句柄")
    })
}

/// 播放用的 HTTP 客户端：不设总超时（一首歌可能下好几分钟），只放行 http/https 跳转
pub(crate) fn playback_client() -> Result<reqwest::Client, String> {
    client_builder().build().map_err(|e| format!("建 HTTP 客户端失败: {e}"))
}

fn client_builder() -> reqwest::ClientBuilder {
    let mut headers = HeaderMap::new();
    headers.insert(ACCEPT_ENCODING, reqwest::header::HeaderValue::from_static("identity"));
    reqwest::Client::builder()
        .user_agent(BROWSER_USER_AGENT)
        .default_headers(headers)
        .connect_timeout(CONNECT_TIMEOUT)
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() >= MAX_REDIRECTS {
                attempt.error("跳转次数过多")
            } else if matches!(attempt.url().scheme(), "http" | "https") {
                attempt.follow()
            } else {
                attempt.error("跳转到了非 http 地址")
            }
        }))
}

/// 只留主机名给日志用
fn log_label(url: &Url) -> String {
    url.host_str().unwrap_or("?").to_string()
}

struct State {
    cache: ByteCache,
    /// 总字节数，服务器没说就不知道（读到结尾才知道）
    len: Option<u64>,
    /// 服务器支持分段请求
    ranges_ok: bool,
    /// 已经收到过第一个响应头（len 与 ranges_ok 才有意义）
    headers_known: bool,
    /// 下载失败到头了，读者一律报这个错
    error: Option<ResourceError>,
    /// 首次成功响应记下的内容校验器，之后任何响应不一致都视为资源变了
    etag: Option<String>,
    last_modified: Option<String>,
    /// 已经成功收到过正文（判断 401/403/410 是签名过期还是首次无权限）
    received_body: bool,
    /// 累计新写入与重复丢弃的正文字节（无 Range 大文件重试上限用）
    body_new: u64,
    body_duplicate: u64,
    /// 当前 leader 角色的解码 job（只有 leader 能写 want）；None 时任何读者都不能写 want
    leader: Option<u64>,
    /// leader / 角色换代时递增；旧 reader 写的 want 和旧 want 触发的新请求据此作废
    demand_gen: u64,
    /// 最近一个 leader 读者在等数据的位置（带代次）
    want: Option<Want>,
    /// 最近一次 leader 读的位置，空闲时从这里往后补
    reader_pos: u64,
    /// 当前 reader_pos 的锚属于哪个 leader job；换 leader 清空，同 leader 的远距离内部定位不挪窗口锚点
    anchor_job: Option<u64>,
    /// 由 policy 派生的绝对预取上限（FixedLimit/Stopped；WholeFile/Window 由策略自己算）
    limit: Option<u64>,
    /// 引擎按角色下发的下载策略
    policy: DownloadPolicy,
    /// 大文件当前窗口已下满：直到连续缓存低于低水位前保持 Idle
    window_satisfied: bool,
    /// 资源已经没人用了，下载任务退出
    closed: bool,
}

struct Shared {
    state: Mutex<State>,
    /// 有新数据、出错、收到响应头时通知读者
    data_ready: Condvar,
    /// 读者有新需求、上限变了、资源关闭时叫醒下载任务
    wake: tokio::sync::Notify,
    arbiter: Arc<Arbiter>,
    /// 在 arbiter 里的号，下载任务退出时注销
    slot: u64,
}

impl Shared {
    fn lock(&self) -> MutexGuard<'_, State> {
        // 锁里只做内存读写，不会在持锁时 panic；万一中毒也照样用里面的数据
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// 一个网络地址。Arc 共享，最后一个持有者放手时下载任务跟着停
pub(crate) struct HttpResource {
    shared: Arc<Shared>,
    label: String,
}

impl HttpResource {
    /// 开始下载。limit 是预取上限（字节），None 表示一直下到结尾；priority 见 arbiter，之后谁在用变了由引擎改（set_priority）
    pub(crate) fn open(url: Url, client: reqwest::Client, limit: Option<u64>, arbiter: Arc<Arbiter>, priority: u32) -> Arc<Self> {
        let slot = arbiter.register(priority);
        let policy = match limit {
            Some(end) => DownloadPolicy::FixedLimit(end),
            None => DownloadPolicy::WholeFile,
        };
        let shared = Arc::new(Shared {
            state: Mutex::new(State {
                cache: ByteCache::default(),
                len: None,
                ranges_ok: false,
                headers_known: false,
                error: None,
                etag: None,
                last_modified: None,
                received_body: false,
                body_new: 0,
                body_duplicate: 0,
                leader: None,
                demand_gen: 0,
                want: None,
                reader_pos: 0,
                anchor_job: None,
                limit,
                policy,
                window_satisfied: false,
                closed: false,
            }),
            data_ready: Condvar::new(),
            wake: tokio::sync::Notify::new(),
            arbiter,
            slot,
        });
        let label = log_label(&url);
        net_runtime().spawn(download(shared.clone(), url, client));
        Arc::new(Self { shared, label })
    }

    pub(crate) fn label(&self) -> &str {
        &self.label
    }

    /// 下载优先级，见 arbiter。数字越小越优先
    pub(crate) fn set_priority(&self, priority: u32) {
        self.shared.arbiter.set_priority(self.shared.slot, priority);
    }

    #[cfg(test)]
    pub(crate) fn priority(&self) -> Option<u32> {
        self.shared.arbiter.priority(self.shared.slot)
    }

    /// 引擎按角色下发策略：leader 是写 want 的唯一解码 job；换 leader 或无主时清 want 并递增代次
    pub(crate) fn set_role(&self, leader: Option<u64>, policy: DownloadPolicy) {
        let leader_changed;
        let wake_reader;
        {
            let mut state = self.shared.lock();
            leader_changed = state.leader != leader;
            let policy_changed = state.policy != policy;
            if leader_changed {
                state.leader = leader;
                state.demand_gen = state.demand_gen.wrapping_add(1);
                state.want = None;
                state.anchor_job = None;
            }
            if policy == DownloadPolicy::Stopped {
                state.want = None;
            }
            if leader_changed || policy_changed {
                state.window_satisfied = false;
            }
            state.policy = policy;
            state.limit = match policy {
                DownloadPolicy::Stopped => Some(0),
                DownloadPolicy::WholeFile | DownloadPolicy::Window { .. } => None,
                DownloadPolicy::FixedLimit(end) => Some(end),
            };
            wake_reader = leader_changed || policy == DownloadPolicy::Stopped;
        }
        self.shared.wake.notify_one();
        if wake_reader {
            self.shared.data_ready.notify_all();
        }
    }

    #[cfg(test)]
    pub(crate) fn role_snapshot(&self) -> (Option<u64>, DownloadPolicy, Option<Want>) {
        let state = self.shared.lock();
        (state.leader, state.policy, state.want)
    }

    pub(crate) fn is_large_range_file(&self) -> bool {
        is_large_range_state(&self.shared.lock())
    }

    /// 等第一个响应头回来，然后给一个从头读的读者。下载失败、被取消都返回错误。
    /// 这个入口给测试用，自动认领 leader；引擎里走 reader_for_job
    #[cfg(test)]
    pub(crate) fn reader(self: &Arc<Self>, cancel: Arc<AtomicBool>) -> io::Result<HttpReader> {
        self.claim_leader_for_reader(0);
        self.open_reader(cancel, false, Some(0))
    }

    /// 引擎的解码线程入口：带自己的 job id 作为 demand 身份，是否为 leader 由引擎角色策略决定
    pub(crate) fn reader_for_job(self: &Arc<Self>, cancel: Arc<AtomicBool>, job_id: u64) -> io::Result<HttpReader> {
        self.open_reader(cancel, false, Some(job_id))
    }

    #[cfg(test)]
    fn claim_leader_for_reader(&self, job_id: u64) {
        let mut state = self.shared.lock();
        if state.leader != Some(job_id) {
            state.leader = Some(job_id);
            state.demand_gen = state.demand_gen.wrapping_add(1);
            state.want = None;
            drop(state);
            self.shared.data_ready.notify_all();
            self.shared.wake.notify_one();
        }
    }

    /// 只读不催的读者：读到还没下的位置就等，但不告诉下载任务它要哪里，也不算进"最近读到哪"。
    /// 给顺带用这份数据的旁路（BPM 分析）用：它要是像播放那样催，下载连接会被它从播放位置拽走
    pub(crate) fn passive_reader(self: &Arc<Self>, cancel: Arc<AtomicBool>) -> io::Result<HttpReader> {
        self.open_reader(cancel, true, None)
    }

    fn open_reader(self: &Arc<Self>, cancel: Arc<AtomicBool>, passive: bool, job_id: Option<u64>) -> io::Result<HttpReader> {
        let mut state = self.shared.lock();
        loop {
            if let Some(error) = &state.error {
                return Err(io::Error::other(error.clone()));
            }
            if state.headers_known {
                break;
            }
            if cancel.load(Ordering::Acquire) {
                return Err(cancelled());
            }
            state = self.shared.data_ready.wait_timeout(state, READER_WAIT_SLICE).map(|(s, _)| s).unwrap_or_else(|e| e.into_inner().0);
        }
        let seekable = state.ranges_ok && state.len.is_some();
        let len = state.len;
        drop(state);
        Ok(HttpReader { resource: self.clone(), pos: 0, cancel, seekable, len, passive, job_id })
    }

    /// 已缓存的字节区间与总长，给前端画缓冲条
    pub(crate) fn buffered(&self) -> (Vec<(u64, u64)>, Option<u64>) {
        let state = self.shared.lock();
        (state.cache.ranges(), state.len)
    }

    pub(crate) fn content_length(&self) -> Option<u64> {
        self.shared.lock().len
    }

    /// 来源当前是否支持随机定位（与 HttpReader::is_seekable 同一判据）
    pub(crate) fn is_seekable(&self) -> bool {
        let state = self.shared.lock();
        state.ranges_ok && state.len.is_some()
    }

    pub(crate) fn failure(&self) -> Option<ResourceError> {
        self.shared.lock().error.clone()
    }
}

impl Drop for HttpResource {
    fn drop(&mut self) {
        self.shared.lock().closed = true;
        self.shared.wake.notify_one();
    }
}

fn cancelled() -> io::Error {
    // 不能用 Interrupted：标准库与 symphonia 的读循环遇到 Interrupted 会原地重试，取消就变成死循环
    io::Error::other("已取消")
}

/// 解码线程手里的读游标
pub(crate) struct HttpReader {
    resource: Arc<HttpResource>,
    pos: u64,
    cancel: Arc<AtomicBool>,
    seekable: bool,
    len: Option<u64>,
    /// 见 HttpResource::passive_reader
    passive: bool,
    /// 所属解码 job 的 demand 身份；只有 current leader 才能写 want
    job_id: Option<u64>,
}

/// leader 的读位置是否允许成为窗口锚点：新 leader 的首次读总是允许；同一 leader 的远距离内部定位（读末尾索引/二分搜索）不挪窗口锚点，只有窗口附近的连续推进/用户 seek 后的新 leader 才更新
fn anchor_may_advance(state: &State, job_id: u64, pos: u64) -> bool {
    if state.anchor_job != Some(job_id) {
        return true;
    }
    match state.policy {
        DownloadPolicy::Window { ahead, .. } => {
            pos >= state.reader_pos.saturating_sub(CACHE_KEEP_BEHIND_BYTES)
                && pos <= state.reader_pos.saturating_add(ahead.max(1))
        }
        _ => true,
    }
}

impl Read for HttpReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        let shared = &self.resource.shared;
        let mut state = shared.lock();
        loop {
            let n = state.cache.read_at(self.pos, buf);
            if n > 0 {
                self.pos += n as u64;
                if !self.passive && self.job_id.is_some() && state.leader == self.job_id {
                    let job_id = self.job_id.unwrap();
                    if anchor_may_advance(&state, job_id, self.pos) {
                        state.reader_pos = self.pos;
                        state.anchor_job = Some(job_id);
                    }
                    if state.want.is_some_and(|want| state.cache.contains(want.pos) || want.pos < self.pos) {
                        state.want = None;
                    }
                    if state.window_satisfied {
                        if let DownloadPolicy::Window { ahead, hysteresis } = state.policy {
                            let ahead = ahead.max(1);
                            let hysteresis = hysteresis.min(ahead);
                            let anchor = state.reader_pos;
                            let low_end = anchor
                                .saturating_add(ahead - hysteresis)
                                .min(state.len.unwrap_or(u64::MAX));
                            if state.cache.next_gap(anchor, low_end).is_some() {
                                shared.wake.notify_one();
                            }
                        }
                    }
                }
                return Ok(n);
            }
            if state.len.is_some_and(|len| self.pos >= len) {
                return Ok(0);
            }
            if let Some(error) = &state.error {
                return Err(io::Error::other(error.clone()));
            }
            if self.cancel.load(Ordering::Acquire) {
                return Err(cancelled());
            }
            if !self.passive && self.job_id.is_some() && state.leader == self.job_id {
                let job_id = self.job_id.unwrap();
                if anchor_may_advance(&state, job_id, self.pos) {
                    state.reader_pos = self.pos;
                    state.anchor_job = Some(job_id);
                }
                let wanted = Want { pos: self.pos, gen: state.demand_gen };
                if state.want != Some(wanted) {
                    state.want = Some(wanted);
                    shared.wake.notify_one();
                }
            }
            state = shared.data_ready.wait_timeout(state, READER_WAIT_SLICE).map(|(s, _)| s).unwrap_or_else(|e| e.into_inner().0);
        }
    }
}

impl Seek for HttpReader {
    fn seek(&mut self, to: SeekFrom) -> io::Result<u64> {
        let target = match to {
            SeekFrom::Start(p) => Some(p),
            SeekFrom::Current(d) => self.pos.checked_add_signed(d),
            SeekFrom::End(d) => match self.len {
                Some(len) => len.checked_add_signed(d),
                None => return Err(io::Error::new(io::ErrorKind::Unsupported, "长度未知，不能从结尾定位")),
            },
        };
        let target = target.ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "定位到了负位置"))?;
        self.pos = target;
        Ok(target)
    }
}

impl MediaSource for HttpReader {
    /// 服务器不支持分段请求时报不可定位：否则 symphonia 一探测就去读文件尾，等于等整个文件下完
    fn is_seekable(&self) -> bool {
        self.seekable
    }

    fn byte_len(&self) -> Option<u64> {
        self.len
    }
}

// ── 下载任务 ──

/// 一次下载失败的性质
#[derive(Debug)]
enum Failure {
    /// 再试也没用：4xx（408、429 除外）、服务器回的范围对不上、资源变更等
    Permanent(ResourceError),
    /// 断线、超时、5xx，以及 408（对面等请求等超时了）、429（对面说太频繁、等会儿再来），可以重试
    Transient(String),
}

fn describe_status(status: StatusCode) -> String {
    format!("HTTP {}", status.as_u16())
}

/// reqwest 的错误 Display 带完整地址，只留错误类别
fn sanitize(error: &reqwest::Error) -> String {
    if error.is_timeout() {
        "请求超时".into()
    } else if error.is_connect() {
        "连接失败".into()
    } else if error.is_redirect() {
        "跳转被拒".into()
    } else if error.is_body() || error.is_decode() {
        "读取响应失败".into()
    } else {
        "网络错误".into()
    }
}

struct MainStream {
    response: reqwest::Response,
    pos: u64,
}

enum Plan {
    Idle,
    ReadMain,
    StartMain(u64),
    SideFetch(u64, u64),
}

fn plan(state: &mut State, main_pos: Option<u64>) -> Plan {
    // 无主策略：哪怕响应头未知也不发任何探测/下载请求（只剩被动 BPM 或退役 job 持有时走这里）
    if state.policy == DownloadPolicy::Stopped {
        return Plan::Idle;
    }
    if !state.headers_known {
        return if main_pos.is_some() { Plan::ReadMain } else { Plan::StartMain(0) };
    }
    let len = state.len;
    let past_end = |p: u64| len.is_some_and(|l| p >= l);
    if let Some(want) = state
        .want
        .filter(|want| want.gen == state.demand_gen && !state.cache.contains(want.pos) && !past_end(want.pos))
        .map(|want| want.pos)
    {
        match main_pos {
            Some(p) if want >= p && want < p + LOOKAHEAD_BYTES => return Plan::ReadMain,
            // 不支持分段的服务器只能顺着下，读者等着就是
            _ if !state.ranges_ok => return if main_pos.is_some() { Plan::ReadMain } else { Plan::StartMain(0) },
            _ if len.is_some_and(|l| want + TAIL_ZONE_BYTES >= l) => {
                let end = len.map_or(want + SIDE_FETCH_BYTES, |l| l.min(want + SIDE_FETCH_BYTES));
                return Plan::SideFetch(want, end);
            }
            _ => return Plan::StartMain(want),
        }
    }
    let window_mode = matches!(state.policy, DownloadPolicy::Window { .. });
    let until = match state.policy {
        DownloadPolicy::Window { ahead, hysteresis } => {
            let ahead = ahead.max(1);
            let hysteresis = hysteresis.min(ahead);
            let len_cap = len.unwrap_or(u64::MAX);
            let anchor = state.reader_pos.min(len_cap);
            let high = anchor.saturating_add(ahead).min(len_cap);
            let low_end = anchor.saturating_add(ahead - hysteresis).min(len_cap);
            if state.window_satisfied {
                if state.cache.next_gap(anchor, low_end).is_none() {
                    return Plan::Idle;
                }
                state.window_satisfied = false;
            }
            high
        }
        _ => state.limit.unwrap_or(u64::MAX).min(len.unwrap_or(u64::MAX)),
    };
    let next = match main_pos {
        Some(p) if p >= until => Plan::Idle,
        Some(p) if state.cache.contains(p) => match state.cache.next_gap(p, until) {
            Some(gap) if state.ranges_ok => Plan::StartMain(gap),
            // 不能跳就顺着读过去，重复的部分写缓存时会跳过
            Some(_) => Plan::ReadMain,
            None => Plan::Idle,
        },
        Some(_) => Plan::ReadMain,
        None => {
            let from = state.reader_pos.min(until);
            let gap = state.cache.next_gap(from, until).or_else(|| {
                if window_mode {
                    None
                } else {
                    state.cache.next_gap(0, until)
                }
            });
            match gap {
                Some(g) if state.ranges_ok || g == 0 => Plan::StartMain(g),
                _ => Plan::Idle,
            }
        }
    };
    if window_mode && matches!(next, Plan::Idle) {
        state.window_satisfied = true;
    }
    next
}

/// 大文件窗口策略下按内存软上限淘汰离播放头最远的数据；保护区（头尾元数据、身后 8 MiB、当前窗口）不淘汰
fn maybe_evict(state: &mut State) {
    let DownloadPolicy::Window { ahead, .. } = state.policy else {
        return;
    };
    let (true, Some(len)) = (state.headers_known, state.len) else {
        return;
    };
    if len <= LARGE_FILE_THRESHOLD || state.cache.total_bytes() <= CACHE_CAP_BYTES {
        return;
    }
    let playhead = state.reader_pos.min(len);
    let protected = [
        (0, PIN_HEAD_BYTES.min(len)),
        (len.saturating_sub(PIN_TAIL_BYTES), len),
        (playhead.saturating_sub(CACHE_KEEP_BEHIND_BYTES), playhead),
        (playhead, playhead.saturating_add(ahead.max(1)).min(len)),
    ];
    let target = CACHE_CAP_BYTES.saturating_sub(EVICT_CHUNK_BYTES);
    state.cache.evict_farthest(playhead, &protected, target);
}

/// 下载任务退出时从 arbiter 注销，不管从哪个分支退出
struct Registration<'a>(&'a Shared);

impl Drop for Registration<'_> {
    fn drop(&mut self) {
        self.0.arbiter.unregister(self.0.slot);
    }
}

async fn download(shared: Arc<Shared>, url: Url, client: reqwest::Client) {
    let _registration = Registration(&shared);
    let label = log_label(&url);
    let mut main: Option<MainStream> = None;
    let mut attempts = 0u32;
    let mut last_new_bytes = 0u64;
    let mut no_progress_failures = 0u32;
    loop {
        let next = {
            let mut state = shared.lock();
            if state.closed {
                return;
            }
            // 永久失败之后什么都不下，只等资源被放掉
            if state.error.is_some() {
                Plan::Idle
            } else {
                plan(&mut state, main.as_ref().map(|m| m.pos))
            }
        };
        shared.arbiter.set_active(shared.slot, !matches!(next, Plan::Idle));
        if !matches!(next, Plan::Idle) {
            match shared.arbiter.admit(shared.slot) {
                Admit::Go => {}
                Admit::Yield => {
                    // 当前这首还没下完：连接放掉，免得占着带宽，轮到了从断点重连
                    main = None;
                    if wait_for_wake(&shared, YIELD_RECHECK).await {
                        return;
                    }
                    continue;
                }
                Admit::Wait => {
                    // 比例上领先了：连接留着先不读，接收窗口满了对面自然放慢
                    tokio::time::sleep(TURN_RECHECK).await;
                    continue;
                }
            }
        }
        let connects_only = matches!(next, Plan::StartMain(_));
        let result = match next {
            Plan::Idle => {
                // 下到上限了：连接放掉，免得服务器那边一直挂着；之后要再下就重连
                main = None;
                if wait_for_wake(&shared, IDLE_RECHECK).await {
                    return;
                }
                continue;
            }
            Plan::ReadMain => read_main(&shared, &mut main).await,
            Plan::StartMain(at) => {
                main = None;
                start_main(&shared, &client, &url, at).await.map(|stream| {
                    main = stream;
                })
            }
            Plan::SideFetch(from, to) => side_fetch(&shared, &client, &url, from, to).await,
        };
        match result {
            // 只是连上（收到响应头）不算恢复：响应头回得好好的、正文一直卡住的服务器会让退避永远停在起点，日志也一轮记一次
            Ok(()) if connects_only => {}
            Ok(()) => {
                if attempts > 0 {
                    dbg_log!("[audio-net] {label} 恢复，之前连着失败 {attempts} 次");
                }
                attempts = 0;
            }
            Err(Failure::Permanent(error)) => {
                dbg_log!("[audio-net] {label} 下载失败，不再重试: {}", error.message);
                fail(&shared, error);
            }
            Err(Failure::Transient(message)) => {
                main = None;
                attempts = attempts.saturating_add(1);
                // 只记第一次，断网时每几秒一次的重试不刷日志；恢复时记一笔总共失败了几次
                if attempts == 1 {
                    dbg_log!("[audio-net] {label} 下载中断，重试中: {message}");
                }
                let (new_bytes, duplicate_bytes, headers_known, ranges_ok, len) = {
                    let state = shared.lock();
                    (state.body_new, state.body_duplicate, state.headers_known, state.ranges_ok, state.len)
                };
                let made_progress = new_bytes > last_new_bytes;
                last_new_bytes = new_bytes;
                if made_progress {
                    no_progress_failures = 0;
                } else {
                    no_progress_failures = no_progress_failures.saturating_add(1);
                }
                let large = len.is_some_and(|len| len > LARGE_FILE_THRESHOLD) || new_bytes > LARGE_FILE_THRESHOLD;
                let no_range_large = headers_known && !ranges_ok && large;
                let too_many_no_progress = no_progress_failures >= NO_RANGE_MAX_NO_PROGRESS_RECONNECTS;
                let duplicate_exceeded =
                    duplicate_bytes > NO_RANGE_MAX_DUPLICATE_RATIO.saturating_mul(new_bytes) && new_bytes > 0;
                if no_range_large && (too_many_no_progress || duplicate_exceeded) {
                    let reason = if too_many_no_progress {
                        "连接反复中断且没有新进度"
                    } else {
                        "重复传输超过累计有效进度的两倍"
                    };
                    dbg_log!("[audio-net] {label} 放弃自动重试: {reason}");
                    fail(
                        &shared,
                        ResourceError::new(
                            ResourceErrorKind::SourceInterrupted,
                            format!("来源不支持续传且反复中断（{reason}）"),
                        ),
                    );
                    continue;
                }
                let delay = RETRY_BASE_DELAY.saturating_mul(2u32.saturating_pow(attempts - 1)).min(RETRY_MAX_DELAY);
                if wait_for_wake(&shared, delay).await {
                    return;
                }
            }
        }
    }
}

/// 等通知或超时。返回 true 表示资源已关闭
async fn wait_for_wake(shared: &Shared, timeout: Duration) -> bool {
    let _ = tokio::time::timeout(timeout, shared.wake.notified()).await;
    shared.lock().closed
}

fn fail(shared: &Shared, error: ResourceError) {
    {
        let mut state = shared.lock();
        if error.kind == ResourceErrorKind::SourceChanged {
            state.cache = ByteCache::default();
        }
        state.error = Some(error);
    }
    shared.data_ready.notify_all();
}

async fn send_range(
    shared: &Shared,
    client: &reqwest::Client,
    url: &Url,
    range: Option<&str>,
) -> Result<reqwest::Response, Failure> {
    let mut builder = client.get(url.clone());
    if let Some(range) = range {
        builder = builder.header(RANGE, range);
    }
    let response = tokio::time::timeout(HEADER_TIMEOUT, builder.send())
        .await
        .map_err(|_| Failure::Transient("等响应超时".into()))?
        .map_err(|e| {
            if e.is_redirect() {
                Failure::Permanent(ResourceError::source(sanitize(&e)))
            } else {
                Failure::Transient(sanitize(&e))
            }
        })?;
    let status = response.status();
    if status.is_server_error() || status == StatusCode::REQUEST_TIMEOUT || status == StatusCode::TOO_MANY_REQUESTS {
        return Err(Failure::Transient(describe_status(status)));
    }
    if status == StatusCode::RANGE_NOT_SATISFIABLE {
        return Ok(response);
    }
    if matches!(status, StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN | StatusCode::GONE) {
        let had_body = shared.lock().received_body;
        let kind = if had_body { ResourceErrorKind::UrlExpired } else { ResourceErrorKind::Source };
        return Err(Failure::Permanent(ResourceError::new(kind, describe_status(status))));
    }
    if !status.is_success() {
        return Err(Failure::Permanent(ResourceError::source(describe_status(status))));
    }
    Ok(response)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ContentRange {
    start: u64,
    end: u64,
    total: Option<u64>,
}

fn header_string(headers: &HeaderMap, name: reqwest::header::HeaderName) -> Option<String> {
    headers.get(name).and_then(|value| value.to_str().ok()).map(str::to_owned)
}

/// "bytes 起-止/总"。总长是 * 时为 None；畸形/起止倒置/越过总长一律 None
fn parse_content_range(value: &str) -> Option<ContentRange> {
    let rest = value.trim().strip_prefix("bytes ")?;
    let (range, total) = rest.split_once('/')?;
    let (start, end) = range.split_once('-')?;
    let start = start.trim().parse::<u64>().ok()?;
    let end = end.trim().parse::<u64>().ok()?;
    if end < start {
        return None;
    }
    let total = match total.trim() {
        "*" => None,
        t => Some(t.parse::<u64>().ok()?),
    };
    if let Some(total) = total {
        if start >= total || end >= total {
            return None;
        }
    }
    Some(ContentRange { start, end, total })
}

/// 416 响应的 `Content-Range: bytes */总长`
fn parse_unsatisfied_total(value: &str) -> Option<u64> {
    let rest = value.trim().strip_prefix("bytes ")?;
    let total = rest.strip_prefix("*/")?.trim();
    total.parse().ok()
}

/// 首次成功响应记下总长与校验器；之后任何响应总长/校验器变了都判资源已变更。
/// 之前没记录到校验器、后来才带上不算变更；之前有记录、后来缺了也不算变更（部分 CDN 不稳定）
fn check_response_metadata(shared: &Shared, headers: &HeaderMap, total: Option<u64>) -> Result<(), ResourceError> {
    let etag = header_string(headers, ETAG);
    let last_modified = header_string(headers, LAST_MODIFIED);
    let mut state = shared.lock();
    if let Some(total) = total {
        if let Some(old) = state.len {
            if old != total {
                return Err(ResourceError::new(
                    ResourceErrorKind::SourceChanged,
                    format!("资源总长从 {old} 变为 {total}"),
                ));
            }
        } else {
            state.len = Some(total);
        }
    }
    let etag_changed = match (state.etag.as_deref(), etag.as_deref()) {
        (Some(old), Some(new)) => old != new,
        _ => false,
    };
    if etag_changed {
        return Err(ResourceError::new(ResourceErrorKind::SourceChanged, "ETag 变化"));
    }
    if state.etag.is_none() {
        state.etag = etag;
    }
    let last_modified_changed = match (state.last_modified.as_deref(), last_modified.as_deref()) {
        (Some(old), Some(new)) => old != new,
        _ => false,
    };
    if last_modified_changed {
        return Err(ResourceError::new(ResourceErrorKind::SourceChanged, "Last-Modified 变化"));
    }
    if state.last_modified.is_none() {
        state.last_modified = last_modified;
    }
    Ok(())
}

fn mark_headers(shared: &Shared, ranges_ok: bool) {
    let mut state = shared.lock();
    if !state.headers_known {
        state.headers_known = true;
        state.ranges_ok = ranges_ok;
    } else if !ranges_ok {
        // 中途改口不支持分段了：之后只能顺着下
        state.ranges_ok = false;
    }
}

/// 分段响应不可信（起点/长度对不上、服务器不认 Range）：不消费错误响应，改成普通 GET 从 0 顺序流重来
async fn degrade_to_plain(
    shared: &Shared,
    client: &reqwest::Client,
    url: &Url,
) -> Result<Option<MainStream>, Failure> {
    {
        let mut state = shared.lock();
        if state.headers_known {
            state.ranges_ok = false;
        }
    }
    let response = send_range(shared, client, url, None).await?;
    let status = response.status();
    if !status.is_success() {
        return Err(Failure::Permanent(ResourceError::source(format!("整份请求失败: {}", describe_status(status)))));
    }
    let headers = response.headers().clone();
    let len = header_string(&headers, CONTENT_LENGTH).and_then(|value| value.parse::<u64>().ok());
    check_response_metadata(shared, &headers, len).map_err(Failure::Permanent)?;
    mark_headers(shared, false);
    shared.data_ready.notify_all();
    Ok(Some(MainStream { response, pos: 0 }))
}

async fn start_main(
    shared: &Shared,
    client: &reqwest::Client,
    url: &Url,
    at: u64,
) -> Result<Option<MainStream>, Failure> {
    // 已确认不支持 Range（或已降级）且从 0 重来时直接发普通 GET，不再给服务器 Range 头
    let use_plain = at == 0 && {
        let state = shared.lock();
        state.headers_known && !state.ranges_ok
    };
    let range = (!use_plain).then(|| format!("bytes={at}-"));
    let response = send_range(shared, client, url, range.as_deref()).await?;
    let status = response.status();
    let headers = response.headers().clone();
    if status == StatusCode::RANGE_NOT_SATISFIABLE {
        drop(response);
        let reported = header_string(&headers, CONTENT_RANGE).and_then(|value| parse_unsatisfied_total(&value));
        let known = shared.lock().len;
        if let (Some(reported), Some(known)) = (reported, known) {
            if reported != known {
                return Err(Failure::Permanent(ResourceError::new(
                    ResourceErrorKind::SourceChanged,
                    format!("资源总长从 {known} 变为 {reported}"),
                )));
            }
        }
        let total = reported.or(known);
        match total {
            Some(total) if at >= total => {
                let mut state = shared.lock();
                if !state.headers_known {
                    state.headers_known = true;
                    state.ranges_ok = at > 0 || reported.is_some();
                }
                if state.len.is_none() {
                    state.len = Some(total);
                }
                drop(state);
                shared.data_ready.notify_all();
                Ok(None)
            }
            _ if at > 0 => degrade_to_plain(shared, client, url).await,
            _ => Err(Failure::Permanent(ResourceError::source("范围请求被拒绝"))),
        }
    } else if status == StatusCode::PARTIAL_CONTENT {
        let content_length = header_string(&headers, CONTENT_LENGTH).and_then(|value| value.parse::<u64>().ok());
        let Some(range) = header_string(&headers, CONTENT_RANGE).as_deref().and_then(parse_content_range) else {
            drop(response);
            return degrade_to_plain(shared, client, url).await;
        };
        let expected = range.end - range.start + 1;
        if content_length.is_some_and(|cl| cl != expected) || range.start != at {
            drop(response);
            return degrade_to_plain(shared, client, url).await;
        }
        check_response_metadata(shared, &headers, range.total).map_err(Failure::Permanent)?;
        mark_headers(shared, true);
        shared.data_ready.notify_all();
        Ok(Some(MainStream { response, pos: at }))
    } else {
        // 200：服务器不认 Range，整份从头给
        let len = header_string(&headers, CONTENT_LENGTH).and_then(|value| value.parse::<u64>().ok());
        check_response_metadata(shared, &headers, len).map_err(Failure::Permanent)?;
        mark_headers(shared, false);
        shared.data_ready.notify_all();
        Ok(Some(MainStream { response, pos: 0 }))
    }
}

async fn read_main(shared: &Shared, main: &mut Option<MainStream>) -> Result<(), Failure> {
    let Some(stream) = main.as_mut() else {
        return Ok(());
    };
    let chunk = tokio::time::timeout(STALL_TIMEOUT, stream.response.chunk())
        .await
        .map_err(|_| Failure::Transient("下载卡住".into()))?
        .map_err(|e| Failure::Transient(sanitize(&e)))?;
    match chunk {
        Some(bytes) => {
            let (allowed, reached_window_cap) = {
                let state = shared.lock();
                let window_mode = matches!(state.policy, DownloadPolicy::Window { .. });
                let budget_cap = match state.policy {
                    DownloadPolicy::Stopped => Some(0),
                    DownloadPolicy::WholeFile => None,
                    DownloadPolicy::FixedLimit(end) => Some(end),
                    DownloadPolicy::Window { ahead, .. } => Some(
                        state
                            .reader_pos
                            .saturating_add(ahead.max(1))
                            .min(state.len.unwrap_or(u64::MAX)),
                    ),
                };
                // 显式 want 只在超出当前预算/窗口时才允许越过上限（索引读取/seek）；窗口内的顺序读仍受窗口截断
                let urgent_want = state.want.is_some_and(|want| {
                    want.gen == state.demand_gen
                        && want.pos >= stream.pos
                        && !state.cache.contains(want.pos)
                        && budget_cap.is_none_or(|until| want.pos >= until)
                });
                let cap = if urgent_want { None } else { budget_cap };
                match cap {
                    Some(until) if stream.pos >= until => (0, window_mode),
                    Some(until) => {
                        let allowed = (until - stream.pos).min(bytes.len() as u64) as usize;
                        (allowed, window_mode && allowed < bytes.len())
                    }
                    None => (bytes.len(), false),
                }
            };
            if allowed == 0 {
                *main = None;
                if reached_window_cap {
                    shared.lock().window_satisfied = true;
                }
                return Ok(());
            }
            let capped = allowed < bytes.len() || reached_window_cap;
            let piece = &bytes[..allowed];
            {
                let mut state = shared.lock();
                let (new_bytes, duplicate_bytes) = state.cache.insert(stream.pos, piece);
                state.body_new += new_bytes;
                state.body_duplicate += duplicate_bytes;
                if !piece.is_empty() {
                    state.received_body = true;
                }
                if reached_window_cap {
                    state.window_satisfied = true;
                }
                maybe_evict(&mut state);
            }
            shared.arbiter.consumed(shared.slot, piece.len());
            stream.pos += allowed as u64;
            if capped {
                *main = None;
            }
            shared.data_ready.notify_all();
            Ok(())
        }
        None => {
            let end = stream.pos;
            *main = None;
            let mut state = shared.lock();
            match state.len {
                // 长度已知却提前断了：算一次临时失败，重连接着下
                Some(len) if end < len => {
                    drop(state);
                    Err(Failure::Transient("连接提前结束".into()))
                }
                Some(_) => Ok(()),
                None => {
                    state.len = Some(end);
                    drop(state);
                    shared.data_ready.notify_all();
                    Ok(())
                }
            }
        }
    }
}

async fn side_fetch(shared: &Shared, client: &reqwest::Client, url: &Url, from: u64, to: u64) -> Result<(), Failure> {
    let mut response = send_range(shared, client, url, Some(&format!("bytes={from}-{}", to - 1))).await?;
    if response.status() != StatusCode::PARTIAL_CONTENT {
        return Err(Failure::Permanent(ResourceError::source("服务器不再支持分段请求")));
    }
    let headers = response.headers().clone();
    // 与主连接同一道核对：起点对不上的话，这段字节会按错的位置进缓存，解码读到的就是错位的数据
    let range = header_string(&headers, CONTENT_RANGE)
        .as_deref()
        .and_then(parse_content_range)
        .ok_or_else(|| Failure::Permanent(ResourceError::source("分段响应缺少 Content-Range")))?;
    let content_length = header_string(&headers, CONTENT_LENGTH).and_then(|value| value.parse::<u64>().ok());
    let available = range.end - range.start + 1;
    if range.start != from || content_length.is_some_and(|cl| cl != available) || available < to - from {
        return Err(Failure::Permanent(ResourceError::source(format!(
            "要的是 {from} 起，服务器给了 {} 起",
            range.start
        ))));
    }
    check_response_metadata(shared, &headers, range.total).map_err(Failure::Permanent)?;
    let mut pos = from;
    // 服务器可能忽略 end 一直发到文件尾，只消费请求的那一段
    let mut remaining = to - from;
    while remaining > 0 {
        let Some(bytes) = tokio::time::timeout(STALL_TIMEOUT, response.chunk())
            .await
            .map_err(|_| Failure::Transient("下载卡住".into()))?
            .map_err(|e| Failure::Transient(sanitize(&e)))?
        else {
            return Err(Failure::Transient("连接提前结束".into()));
        };
        let take = (bytes.len() as u64).min(remaining) as usize;
        let piece = &bytes[..take];
        {
            let mut state = shared.lock();
            let (new_bytes, duplicate_bytes) = state.cache.insert(pos, piece);
            state.body_new += new_bytes;
            state.body_duplicate += duplicate_bytes;
            if !piece.is_empty() {
                state.received_body = true;
            }
            maybe_evict(&mut state);
        }
        shared.arbiter.consumed(shared.slot, take);
        pos += take as u64;
        remaining -= take as u64;
        shared.data_ready.notify_all();
        if take < bytes.len() {
            // 服务器忽略了 end 继续发，读满这一段就丢掉连接
            break;
        }
    }
    Ok(())
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::audio::source::arbiter::PRIORITY_CURRENT;
    use std::io::{BufRead, BufReader, Write};
    use std::net::{TcpListener, TcpStream};
    use std::time::Instant;

    /// 测试用的本地 HTTP 服务：支持 Range，可以关掉 Range、限速、第一次请求中途断线、固定返回某个状态码、跳转
    #[derive(Clone, Default)]
    pub(crate) struct ServerConfig {
        pub ranges: bool,
        /// 每写 16KB 歇这么久
        pub throttle: Option<Duration>,
        /// 第一个请求写到这么多字节就断开
        pub drop_first_after: Option<usize>,
        pub status: Option<u16>,
        /// status 只回给前这么多个请求，之后正常给数据。None 是一直回 status
        pub status_first: Option<usize>,
        /// 收到请求先 302 到这个地址
        pub redirect_to: Option<String>,
        /// 两头都给的分段请求（旁路取数）不认起点，一律从 0 起给同样长的一段，Content-Range 如实写 0 起
        pub bounded_range_from_zero: bool,
        /// 有界 Range 请求无视 end，一直给到文件尾
        pub ignore_range_end: bool,
        /// 非零起点的 Range 请求错给 206 从 0 起的整份（模拟不认起点的服务器）
        pub wrong_range_start: bool,
        /// 这个序号之后的 Range 请求一律回 416（带 */总长）
        pub force_416_after: Option<usize>,
        /// 这个序号之后 ETag 变成第二个值
        pub etag_change_after: Option<usize>,
        /// 这个序号之后 Content-Range 的总长报大 1（模拟资源长度变化）
        pub total_change_after: Option<usize>,
        /// 这个序号之后一律回固定状态码（模拟签名地址过期/中途 403）
        pub status_after: Option<(usize, u16)>,
        /// 200 响应谎报一个很大的 Content-Length 后立刻断连（模拟超大文件不支持续传反复断线）
        pub advertised_content_length: Option<u64>,
    }

    pub(crate) struct TestServer {
        pub url: Url,
        pub log: Arc<Mutex<Vec<String>>>,
        pub accept_encoding: Arc<Mutex<Vec<String>>>,
    }

    pub(crate) fn serve(data: Vec<u8>, config: ServerConfig) -> TestServer {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let log = Arc::new(Mutex::new(Vec::new()));
        let accept_encoding = Arc::new(Mutex::new(Vec::new()));
        let data = Arc::new(data);
        let served = Arc::new(Mutex::new(0usize));
        {
            let log = log.clone();
            let accept_encoding = accept_encoding.clone();
            std::thread::spawn(move || {
                for stream in listener.incoming().flatten() {
                    let (data, config, log, served, accept_encoding) =
                        (data.clone(), config.clone(), log.clone(), served.clone(), accept_encoding.clone());
                    std::thread::spawn(move || handle(stream, &data, &config, &log, &served, &accept_encoding));
                }
            });
        }
        TestServer {
            url: Url::parse(&format!("http://{addr}/song.flac?token=secret")).unwrap(),
            log,
            accept_encoding,
        }
    }

    fn handle(
        stream: TcpStream,
        data: &[u8],
        config: &ServerConfig,
        log: &Mutex<Vec<String>>,
        served: &Mutex<usize>,
        accept_encoding: &Mutex<Vec<String>>,
    ) {
        let mut reader = BufReader::new(stream.try_clone().unwrap());
        let mut stream = stream;
        loop {
            let mut line = String::new();
            if reader.read_line(&mut line).unwrap_or(0) == 0 {
                return;
            }
            let mut range: Option<(u64, Option<u64>)> = None;
            let mut accept_encoding_header = String::new();
            loop {
                let mut h = String::new();
                if reader.read_line(&mut h).unwrap_or(0) == 0 {
                    return;
                }
                let h = h.trim_end();
                if h.is_empty() {
                    break;
                }
                if let Some(v) = h.strip_prefix("range: ").or_else(|| h.strip_prefix("Range: ")) {
                    let v = v.trim_start_matches("bytes=");
                    let (a, b) = v.split_once('-').unwrap();
                    range = Some((a.parse().unwrap(), b.parse().ok()));
                } else if let Some(v) = h.strip_prefix("accept-encoding: ").or_else(|| h.strip_prefix("Accept-Encoding: ")) {
                    accept_encoding_header = v.trim().to_string();
                }
            }
            let index = {
                let mut n = served.lock().unwrap();
                *n += 1;
                *n
            };
            accept_encoding.lock().unwrap().push(accept_encoding_header);
            log.lock().unwrap().push(match range {
                Some((a, Some(b))) => format!("{a}-{b}"),
                Some((a, None)) => format!("{a}-"),
                None => "full".into(),
            });
            if let Some(target) = &config.redirect_to {
                let _ = write!(stream, "HTTP/1.1 302 Found\r\nLocation: {target}\r\nContent-Length: 0\r\n\r\n");
                continue;
            }
            if let Some(code) = config.status.filter(|_| config.status_first.is_none_or(|n| index <= n)) {
                let _ = write!(stream, "HTTP/1.1 {code} X\r\nContent-Length: 0\r\n\r\n");
                continue;
            }
            if let Some((_after, code)) = config.status_after.filter(|(after, _)| index > *after) {
                let _ = write!(stream, "HTTP/1.1 {code} X\r\nContent-Length: 0\r\n\r\n");
                continue;
            }
            let total = data.len() as u64;
            let reported_total = if config.total_change_after.is_some_and(|n| index > n) { total + 1 } else { total };
            let etag = config
                .etag_change_after
                .map(|after| if index <= after { "\"v1\"" } else { "\"v2\"" });
            if config.force_416_after.is_some_and(|n| index > n) && range.is_some() {
                let _ = write!(
                    stream,
                    "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{total}\r\nContent-Length: 0\r\n\r\n"
                );
                continue;
            }
            if config.ranges && range.is_some_and(|(a, _)| a >= total) {
                let _ = write!(
                    stream,
                    "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{total}\r\nContent-Length: 0\r\n\r\n"
                );
                continue;
            }
            let (status, start, end) = match (config.ranges, range) {
                (true, Some((a, Some(b)))) if config.bounded_range_from_zero => (206, 0, (b + 1 - a).min(total)),
                (true, Some((a, _))) if config.wrong_range_start && a > 0 => (206, 0, total),
                (true, Some((a, Some(_)))) if config.ignore_range_end => (206, a, total),
                (true, Some((a, b))) => (206, a, b.map_or(total, |b| (b + 1).min(total))),
                _ => (200, 0, total),
            };
            let advertised = if status == 200 { config.advertised_content_length } else { None };
            let mut head = format!(
                "HTTP/1.1 {status} X\r\nContent-Length: {}\r\n",
                advertised.unwrap_or(end - start)
            );
            if status == 206 {
                head.push_str(&format!(
                    "Content-Range: bytes {start}-{}/{reported_total}\r\nAccept-Ranges: bytes\r\n",
                    end - 1
                ));
            }
            if let Some(etag) = etag {
                head.push_str(&format!("ETag: {etag}\r\n"));
            }
            head.push_str("\r\n");
            if stream.write_all(head.as_bytes()).is_err() {
                return;
            }
            let body = &data[start as usize..end as usize];
            let mut sent = 0usize;
            for piece in body.chunks(16 * 1024) {
                if index == 1 && config.drop_first_after.is_some_and(|limit| sent >= limit) {
                    let _ = stream.shutdown(std::net::Shutdown::Both);
                    return;
                }
                if stream.write_all(piece).is_err() {
                    return;
                }
                sent += piece.len();
                if let Some(t) = config.throttle {
                    std::thread::sleep(t);
                }
            }
            if advertised.is_some() {
                let _ = stream.shutdown(std::net::Shutdown::Both);
                return;
            }
        }
    }

    pub(crate) fn test_client() -> reqwest::Client {
        // 本机测试服务不能被系统代理截走
        client_builder().no_proxy().build().unwrap()
    }

    fn payload(n: usize) -> Vec<u8> {
        (0..n).map(|i| (i * 7 % 253) as u8).collect()
    }

    /// 单独一路下载：自己一个 arbiter，没人跟它抢
    pub(crate) fn open(url: &Url, limit: Option<u64>) -> Arc<HttpResource> {
        HttpResource::open(url.clone(), test_client(), limit, Arc::new(Arbiter::default()), PRIORITY_CURRENT)
    }

    fn reader(url: &Url, limit: Option<u64>) -> (Arc<HttpResource>, HttpReader) {
        let resource = open(url, limit);
        let reader = resource.reader(Arc::new(AtomicBool::new(false))).unwrap();
        (resource, reader)
    }

    /// 旁路取数也核对 Content-Range 的起点：服务器不认起点、从头给的话，这段不能按要的位置写进缓存
    #[test]
    fn side_fetch_rejects_response_starting_elsewhere() {
        let server = serve(payload(300_000), ServerConfig { ranges: true, bounded_range_from_zero: true, ..Default::default() });
        // 主连接只下开头一小段，旁路要的那段缓存里本来没有
        let resource = open(&server.url, Some(10_000));
        let result = net_runtime().block_on(side_fetch(&resource.shared, &test_client(), &server.url, 200_000, 210_000));
        assert!(matches!(result, Err(Failure::Permanent(_))));
        assert!(!resource.shared.lock().cache.contains(200_000), "错位的字节没进缓存");
    }

    #[test]
    fn sequential_read_matches_source() {
        let data = payload(300_000);
        let server = serve(data.clone(), ServerConfig { ranges: true, ..Default::default() });
        let (_res, mut r) = reader(&server.url, None);
        assert!(r.is_seekable());
        assert_eq!(r.byte_len(), Some(300_000));
        let mut got = Vec::new();
        r.read_to_end(&mut got).unwrap();
        assert_eq!(got, data);
        assert_eq!(server.log.lock().unwrap()[0], "0-");
    }

    #[test]
    fn server_without_ranges_is_read_sequentially_and_reported_unseekable() {
        let data = payload(200_000);
        let server = serve(data.clone(), ServerConfig { ranges: false, ..Default::default() });
        let (_res, mut r) = reader(&server.url, None);
        assert!(!r.is_seekable());
        let mut got = Vec::new();
        r.read_to_end(&mut got).unwrap();
        assert_eq!(got, data);
    }

    /// 拖进度条到远处：主连接挪过去，从那里开始下
    #[test]
    fn far_seek_restarts_main_stream_at_target() {
        let data = payload(8_000_000);
        let server = serve(data.clone(), ServerConfig { ranges: true, throttle: Some(Duration::from_millis(2)), ..Default::default() });
        let (_res, mut r) = reader(&server.url, None);
        let mut buf = [0u8; 1000];
        r.read_exact(&mut buf).unwrap();
        r.seek(SeekFrom::Start(3_000_000)).unwrap();
        r.read_exact(&mut buf).unwrap();
        assert_eq!(&buf[..], &data[3_000_000..3_001_000]);
        assert!(server.log.lock().unwrap().contains(&"3000000-".to_string()), "{:?}", server.log.lock().unwrap());
    }

    /// 读文件尾（探测尾部标签那种）：单独发一个小范围请求，主连接不动，之后也不需要从断点重连
    #[test]
    fn tail_read_uses_side_fetch_without_restarting_main() {
        let data = payload(6_000_000);
        let server = serve(data.clone(), ServerConfig { ranges: true, throttle: Some(Duration::from_millis(1)), ..Default::default() });
        let (_res, mut r) = reader(&server.url, None);
        let mut head = [0u8; 4096];
        r.read_exact(&mut head).unwrap();
        r.seek(SeekFrom::End(-128)).unwrap();
        let mut tail = [0u8; 128];
        r.read_exact(&mut tail).unwrap();
        assert_eq!(&tail[..], &data[data.len() - 128..]);
        r.seek(SeekFrom::Start(4096)).unwrap();
        let mut rest = Vec::new();
        r.read_to_end(&mut rest).unwrap();
        assert_eq!(&rest[..], &data[4096..]);
        let log = server.log.lock().unwrap().clone();
        assert_eq!(log[0], "0-");
        assert_eq!(log[1], format!("{}-{}", data.len() - 128, data.len() - 1));
        assert_eq!(log.len(), 2, "主连接不该被打断重连: {log:?}");
    }

    #[test]
    fn dropped_connection_resumes_with_range() {
        let data = payload(400_000);
        let server = serve(data.clone(), ServerConfig { ranges: true, drop_first_after: Some(100_000), ..Default::default() });
        let (_res, mut r) = reader(&server.url, None);
        let mut got = Vec::new();
        r.read_to_end(&mut got).unwrap();
        assert_eq!(got, data);
        let log = server.log.lock().unwrap().clone();
        assert!(log.len() >= 2 && log[1] != "0-", "应当从断点续传: {log:?}");
    }

    #[test]
    fn http_error_status_fails_reader_without_retry() {
        let server = serve(payload(10), ServerConfig { ranges: true, status: Some(404), ..Default::default() });
        let resource = open(&server.url, None);
        let error = resource.reader(Arc::new(AtomicBool::new(false))).err().expect("应当失败");
        assert_eq!(error.to_string(), "HTTP 404");
        assert!(!error.to_string().contains("secret"));
        assert_eq!(server.log.lock().unwrap().len(), 1, "4xx 不重试");
    }

    /// 服务器连着出错好几次之后恢复（断网一阵又通了）：一直重试到它好，读者拿到完整数据，中间不报错
    #[test]
    fn server_error_is_retried_until_it_recovers() {
        let data = payload(100_000);
        let server = serve(data.clone(), ServerConfig { ranges: true, status: Some(503), status_first: Some(8), ..Default::default() });
        let (_res, mut r) = reader(&server.url, None);
        let mut got = Vec::new();
        r.read_to_end(&mut got).unwrap();
        assert_eq!(got, data);
        assert!(server.log.lock().unwrap().len() > 8);
    }

    /// 一直不通也不放弃：读者一直等着（引擎那边报缓冲中），用户切走这首（取消）才结束
    #[test]
    fn transient_failures_never_give_up_while_in_use() {
        let server = serve(payload(10), ServerConfig { ranges: true, status: Some(503), ..Default::default() });
        let resource = open(&server.url, None);
        let cancel = Arc::new(AtomicBool::new(false));
        let waiting = {
            let (resource, cancel) = (resource.clone(), cancel.clone());
            std::thread::spawn(move || resource.reader(cancel).err().map(|e| e.to_string()))
        };
        std::thread::sleep(Duration::from_millis(500));
        assert!(!waiting.is_finished(), "不该放弃");
        assert!(server.log.lock().unwrap().len() > 5, "{:?}", server.log.lock().unwrap());
        assert_eq!(resource.failure(), None);
        cancel.store(true, Ordering::Release);
        assert_eq!(waiting.join().unwrap().as_deref(), Some("已取消"));
    }

    /// 当前这首没下完时别的下载让路；它下完了别的才接着下
    #[test]
    fn other_downloads_wait_until_current_is_complete() {
        let arbiter = Arc::new(Arbiter::default());
        let slow = serve(payload(400_000), ServerConfig { ranges: true, throttle: Some(Duration::from_millis(15)), ..Default::default() });
        let fast = serve(payload(300_000), ServerConfig { ranges: true, ..Default::default() });
        let current = HttpResource::open(slow.url.clone(), test_client(), None, arbiter.clone(), PRIORITY_CURRENT);
        let other = HttpResource::open(fast.url.clone(), test_client(), None, arbiter.clone(), 1);
        std::thread::sleep(Duration::from_millis(150));
        assert_eq!(other.shared.lock().cache.total_bytes(), 0, "当前这首还在下，预载一个字节都不该下");
        assert!(fast.log.lock().unwrap().is_empty(), "连请求都不该发");
        let deadline = Instant::now() + Duration::from_secs(10);
        while other.shared.lock().cache.total_bytes() < 300_000 {
            assert!(Instant::now() < deadline, "当前这首下完之后预载没接着下");
            std::thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(current.shared.lock().cache.total_bytes(), 400_000, "预载下完时当前这首早已下完");
    }

    /// 跳到 file:// 不跟：reqwest 对非 http 目标压根不跟随，原样交回 302，按失败处理；策略里的协议检查是给 http 之外别的协议兜底
    #[test]
    fn redirect_to_non_http_scheme_is_refused() {
        let server = serve(payload(10), ServerConfig { redirect_to: Some("file:///C:/Windows/win.ini".into()), ..Default::default() });
        let resource = open(&server.url, None);
        let error = resource.reader(Arc::new(AtomicBool::new(false))).err().expect("应当失败");
        assert!(matches!(error.to_string().as_str(), "HTTP 302" | "跳转被拒"), "{error}");
        assert_eq!(server.log.lock().unwrap().len(), 1);
    }

    #[test]
    fn redirect_between_http_hosts_is_followed() {
        let data = payload(50_000);
        let target = serve(data.clone(), ServerConfig { ranges: true, ..Default::default() });
        let hop = serve(Vec::new(), ServerConfig { redirect_to: Some(target.url.to_string()), ..Default::default() });
        let (_res, mut r) = reader(&hop.url, None);
        let mut got = Vec::new();
        r.read_to_end(&mut got).unwrap();
        assert_eq!(got, data);
    }

    /// 预载上限：下到上限附近就停，读者真要后面的照样给
    #[test]
    fn prefetch_limit_stops_download_until_needed() {
        let data = payload(3_000_000);
        let server = serve(data.clone(), ServerConfig { ranges: true, ..Default::default() });
        let resource = open(&server.url, Some(200_000));
        let mut r = resource.reader(Arc::new(AtomicBool::new(false))).unwrap();
        let mut buf = [0u8; 100];
        r.read_exact(&mut buf).unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut cached = 0;
        while Instant::now() < deadline {
            cached = resource.shared.lock().cache.total_bytes();
            if cached >= 200_000 {
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        std::thread::sleep(Duration::from_millis(200));
        let after = resource.shared.lock().cache.total_bytes();
        assert!(cached >= 200_000 && after < 1_000_000, "停在上限附近，实际缓存 {after}");
        r.seek(SeekFrom::Start(2_500_000)).unwrap();
        r.read_exact(&mut buf).unwrap();
        assert_eq!(&buf[..], &data[2_500_000..2_500_100]);
    }

    /// 只读不催的读者不会把下载拽到它要的位置：没人要的地方它只等；播放的读者把那里要下来了，它顺带拿到
    #[test]
    fn passive_reader_waits_without_steering_download() {
        let data = payload(3_000_000);
        let server = serve(data.clone(), ServerConfig { ranges: true, ..Default::default() });
        let resource = open(&server.url, Some(200_000));
        let mut passive = resource.passive_reader(Arc::new(AtomicBool::new(false))).unwrap();
        passive.seek(SeekFrom::Start(2_500_000)).unwrap();
        let waiting = std::thread::spawn(move || {
            let mut buf = [0u8; 100];
            passive.read_exact(&mut buf).map(|_| buf.to_vec())
        });
        std::thread::sleep(Duration::from_millis(300));
        assert!(!waiting.is_finished(), "没人要那里，它就一直等");
        assert!(!server.log.lock().unwrap().iter().any(|r| r.starts_with("2500000")), "{:?}", server.log.lock().unwrap());
        let mut active = resource.reader(Arc::new(AtomicBool::new(false))).unwrap();
        active.seek(SeekFrom::Start(2_500_000)).unwrap();
        let mut buf = [0u8; 100];
        active.read_exact(&mut buf).unwrap();
        assert_eq!(waiting.join().unwrap().unwrap(), data[2_500_000..2_500_100].to_vec());
    }

    #[test]
    fn cancel_unblocks_waiting_reader() {
        let data = payload(5_000_000);
        let server = serve(data, ServerConfig { ranges: true, throttle: Some(Duration::from_millis(50)), ..Default::default() });
        let resource = open(&server.url, None);
        let cancel = Arc::new(AtomicBool::new(false));
        let mut r = resource.reader(cancel.clone()).unwrap();
        let started = Instant::now();
        let flag = cancel.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(100));
            flag.store(true, Ordering::Release);
        });
        let mut sink = Vec::new();
        let result = r.read_to_end(&mut sink);
        assert!(result.is_err());
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn dropping_resource_stops_download() {
        let data = payload(20_000_000);
        let server = serve(data, ServerConfig { ranges: true, throttle: Some(Duration::from_millis(5)), ..Default::default() });
        let resource = open(&server.url, None);
        let shared = resource.shared.clone();
        drop(resource.reader(Arc::new(AtomicBool::new(false))).unwrap());
        drop(resource);
        std::thread::sleep(Duration::from_millis(300));
        let a = shared.lock().cache.total_bytes();
        std::thread::sleep(Duration::from_millis(300));
        let b = shared.lock().cache.total_bytes();
        assert_eq!(a, b, "资源放掉之后不该再下");
    }

    #[test]
    fn requests_send_identity_accept_encoding() {
        let server = serve(payload(1_000), ServerConfig { ranges: true, ..Default::default() });
        let (_res, mut r) = reader(&server.url, None);
        let mut got = Vec::new();
        r.read_to_end(&mut got).unwrap();
        let headers = server.accept_encoding.lock().unwrap().clone();
        assert!(!headers.is_empty());
        assert!(headers.iter().all(|value| value == "identity"), "{headers:?}");
    }

    /// 旁路取数只消费请求的那一段：服务器忽略 end 继续发，也不多写一个字节
    #[test]
    fn side_fetch_caps_bytes_when_server_ignores_end() {
        let data = payload(20_000);
        let server = serve(data.clone(), ServerConfig { ranges: true, ignore_range_end: true, ..Default::default() });
        let resource = open(&server.url, Some(0));
        net_runtime()
            .block_on(side_fetch(&resource.shared, &test_client(), &server.url, 10_000, 14_000))
            .unwrap();
        let state = resource.shared.lock();
        assert_eq!(state.cache.total_bytes(), 4_000);
        assert!(state.cache.contains(10_000));
        assert!(!state.cache.contains(14_000), "请求范围之外不能进缓存");
        let mut got = [0u8; 4_000];
        assert_eq!(state.cache.read_at(10_000, &mut got), 4_000);
        assert_eq!(&got[..], &data[10_000..14_000]);
    }

    /// 分段响应起点不对：丢掉错误响应，降级成普通 GET 从头顺序流，但缓存里不能写错位字节
    #[test]
    fn wrong_content_range_start_degrades_to_plain_get() {
        let data = payload(8_000_000);
        let server = serve(data.clone(), ServerConfig { ranges: true, wrong_range_start: true, ..Default::default() });
        let resource = open(&server.url, Some(100_000));
        let mut r = resource.reader(Arc::new(AtomicBool::new(false))).unwrap();
        let mut head = [0u8; 100];
        r.read_exact(&mut head).unwrap();
        r.seek(SeekFrom::Start(3_000_000)).unwrap();
        let mut target = [0u8; 100];
        r.read_exact(&mut target).unwrap();
        assert_eq!(&target[..], &data[3_000_000..3_000_100]);
        let log = server.log.lock().unwrap().clone();
        assert!(log.iter().any(|entry| entry == "full"), "应当降级发普通 GET: {log:?}");
        assert!(!resource.shared.lock().ranges_ok);
    }

    #[test]
    fn changed_etag_clears_cache_and_reports_source_changed() {
        let data = payload(300_000);
        let server = serve(
            data,
            ServerConfig { ranges: true, drop_first_after: Some(100_000), etag_change_after: Some(1), ..Default::default() },
        );
        let resource = open(&server.url, None);
        let mut r = resource.reader(Arc::new(AtomicBool::new(false))).unwrap();
        let mut got = Vec::new();
        let error = r.read_to_end(&mut got).unwrap_err();
        assert!(error.to_string().contains("ETag"), "{error}");
        let failure = resource.failure().expect("应当已失败");
        assert_eq!(failure.kind, ResourceErrorKind::SourceChanged);
        assert_eq!(server.log.lock().unwrap().len(), 2);
        assert_eq!(resource.shared.lock().cache.total_bytes(), 0, "变了的资源缓存要清空");
    }

    #[test]
    fn changed_total_length_clears_cache_and_reports_source_changed() {
        let data = payload(300_000);
        let server = serve(
            data,
            ServerConfig { ranges: true, drop_first_after: Some(100_000), total_change_after: Some(1), ..Default::default() },
        );
        let resource = open(&server.url, None);
        let mut r = resource.reader(Arc::new(AtomicBool::new(false))).unwrap();
        let mut got = Vec::new();
        let error = r.read_to_end(&mut got).unwrap_err();
        assert!(error.to_string().contains("资源总长"), "{error}");
        let failure = resource.failure().expect("应当已失败");
        assert_eq!(failure.kind, ResourceErrorKind::SourceChanged);
        assert_eq!(resource.shared.lock().cache.total_bytes(), 0);
    }

    /// 请求起点已到文件尾时的 416 按 EOF 处理：记录总长，后续读者读到结尾自然结束
    #[test]
    fn range_not_satisfiable_past_end_is_eof() {
        let data = payload(10_000);
        let server = serve(data, ServerConfig { ranges: true, ..Default::default() });
        let resource = open(&server.url, Some(100));
        let mut r = resource.reader(Arc::new(AtomicBool::new(false))).unwrap();
        let mut head = [0u8; 32];
        r.read_exact(&mut head).unwrap();
        let outcome = net_runtime().block_on(start_main(&resource.shared, &test_client(), &server.url, 20_000));
        assert!(matches!(outcome, Ok(None)), "{:?}", outcome.map(|stream| stream.is_some()));
        let state = resource.shared.lock();
        assert_eq!(state.len, Some(10_000));
        assert!(state.headers_known);
    }

    /// 416 在起点小于总长时说明 Range 不可信：降级成普通 GET 从头顺序流，不能把播放判死
    #[test]
    fn range_not_satisfiable_below_total_degrades_to_plain_get() {
        let data = payload(8_000_000);
        let server = serve(data.clone(), ServerConfig { ranges: true, force_416_after: Some(1), ..Default::default() });
        let resource = open(&server.url, Some(50_000));
        let mut r = resource.reader(Arc::new(AtomicBool::new(false))).unwrap();
        let mut head = [0u8; 100];
        r.read_exact(&mut head).unwrap();
        r.seek(SeekFrom::Start(3_000_000)).unwrap();
        let mut target = [0u8; 100];
        r.read_exact(&mut target).unwrap();
        assert_eq!(&target[..], &data[3_000_000..3_000_100]);
        let log = server.log.lock().unwrap().clone();
        assert!(log.iter().any(|entry| entry == "full"), "416 后应降级普通 GET: {log:?}");
        assert!(!resource.shared.lock().ranges_ok);
    }

    /// 不支持 Range 的大文件反复断线：重试有上限，失败时保留已缓存前缀并报 source-interrupted
    #[test]
    fn unsupported_range_large_file_stops_infinite_reconnect() {
        let data = payload(10_000);
        let server = serve(
            data,
            ServerConfig { advertised_content_length: Some(LARGE_FILE_THRESHOLD + 1_000_000), ..Default::default() },
        );
        let resource = open(&server.url, None);
        let mut r = resource.reader(Arc::new(AtomicBool::new(false))).unwrap();
        let mut got = Vec::new();
        let error = r.read_to_end(&mut got).unwrap_err();
        assert!(error.to_string().contains("来源不支持续传"), "{error}");
        let failure = resource.failure().expect("应当已失败");
        assert_eq!(failure.kind, ResourceErrorKind::SourceInterrupted);
        let requests = server.log.lock().unwrap().len();
        assert!(requests <= 5, "无 Range 大文件重试应有上界，实际请求 {requests} 次");
    }

    #[test]
    fn stopped_plan_never_requests_even_before_headers() {
        let mut state = State {
            cache: ByteCache::default(),
            len: None,
            ranges_ok: false,
            headers_known: false,
            error: None,
            etag: None,
            last_modified: None,
            received_body: false,
            body_new: 0,
            body_duplicate: 0,
            leader: None,
            demand_gen: 0,
            want: None,
            reader_pos: 0,
            anchor_job: None,
            limit: Some(0),
            policy: DownloadPolicy::Stopped,
            window_satisfied: false,
            closed: false,
        };
        assert!(matches!(plan(&mut state, None), Plan::Idle));
        assert!(matches!(plan(&mut state, Some(0)), Plan::Idle));
    }

    /// 非 leader 读者不能写 want；换了 leader 立刻清 want 并递增代次，旧读者再醒来也不能把主连接拽走
    #[test]
    fn non_leader_reader_cannot_publish_want_and_leader_change_clears_it() {
        let data = payload(3_000_000);
        let server = serve(data, ServerConfig { ranges: true, ..Default::default() });
        let resource = open(&server.url, Some(100_000));
        resource.set_role(Some(1), DownloadPolicy::FixedLimit(100_000));
        // 先等响应头已知；随后切到 Stopped，让下载任务不消费 want，便于观察谁能写 want
        let warm = resource.reader_for_job(Arc::new(AtomicBool::new(false)), 1).unwrap();
        drop(warm);
        resource.set_role(Some(2), DownloadPolicy::Stopped);
        let before_gen = resource.shared.lock().demand_gen;
        assert!(resource.shared.lock().want.is_none(), "换 leader 要清掉旧 want");

        // job 1 不是 leader：读到未缓存位置也不能写 want
        let cancel_old = Arc::new(AtomicBool::new(false));
        let mut old = resource.reader_for_job(cancel_old.clone(), 1).unwrap();
        old.seek(SeekFrom::Start(2_000_000)).unwrap();
        let old_thread = std::thread::spawn(move || {
            let mut buf = [0u8; 32];
            old.read_exact(&mut buf).is_ok()
        });
        std::thread::sleep(Duration::from_millis(150));
        assert!(resource.shared.lock().want.is_none(), "非 leader 不能写 want");
        assert_eq!(resource.shared.lock().demand_gen, before_gen);
        cancel_old.store(true, Ordering::Release);
        assert!(!old_thread.join().unwrap());

        // job 2 是 leader：同样位置能发布带当前代次的 want；再换 leader 时立刻清掉
        let cancel_leader = Arc::new(AtomicBool::new(false));
        let mut leader = resource.reader_for_job(cancel_leader.clone(), 2).unwrap();
        leader.seek(SeekFrom::Start(2_000_000)).unwrap();
        let leader_thread = std::thread::spawn(move || {
            let mut buf = [0u8; 32];
            leader.read_exact(&mut buf).is_ok()
        });
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            if resource.shared.lock().want.is_some_and(|want| want.pos == 2_000_000) {
                break;
            }
            assert!(Instant::now() < deadline, "leader 读者应该发布 want");
            std::thread::sleep(Duration::from_millis(5));
        }
        let (leader_id, policy, want) = resource.role_snapshot();
        assert_eq!(leader_id, Some(2));
        assert_eq!(policy, DownloadPolicy::Stopped);
        assert_eq!(want.unwrap().gen, before_gen);
        resource.set_role(Some(3), DownloadPolicy::Stopped);
        assert!(resource.shared.lock().want.is_none(), "换 leader 立刻清 want");
        assert!(resource.shared.lock().demand_gen > before_gen);
        std::thread::sleep(Duration::from_millis(150));
        assert!(resource.shared.lock().want.is_none(), "旧 leader 不能重新写 want");
        cancel_leader.store(true, Ordering::Release);
        assert!(!leader_thread.join().unwrap());
    }

    /// 无主（只剩被动读者/退役 Arc）时停止下载：不再写缓存、不再发请求
    #[test]
    fn stopped_policy_stops_download_without_new_requests() {
        let data = payload(5_000_000);
        let server = serve(data, ServerConfig { ranges: true, throttle: Some(Duration::from_millis(4)), ..Default::default() });
        let resource = open(&server.url, None);
        resource.set_role(Some(1), DownloadPolicy::WholeFile);
        let mut reader = resource.reader_for_job(Arc::new(AtomicBool::new(false)), 1).unwrap();
        let mut first = [0u8; 64];
        reader.read_exact(&mut first).unwrap();
        resource.set_role(None, DownloadPolicy::Stopped);
        std::thread::sleep(Duration::from_millis(150));
        let settled = resource.shared.lock().cache.total_bytes();
        let requests = server.log.lock().unwrap().len();
        std::thread::sleep(Duration::from_millis(300));
        assert!(settled > 0);
        assert_eq!(resource.shared.lock().cache.total_bytes(), settled, "Stopped 后不应再写缓存");
        assert_eq!(server.log.lock().unwrap().len(), requests, "Stopped 后不应再发请求");
    }

    /// 窗口策略：下载到头水位停流并让出；读者推进跨过低水位才续下；尾部小请求不挪窗口
    #[test]
    fn window_policy_stops_at_high_water_and_resumes_after_low_water() {
        let data = payload(3_000);
        let server = serve(data.clone(), ServerConfig { ranges: true, ..Default::default() });
        // 初始 limit 0 让主连接只拿到响应头、不消费正文
        let resource = open(&server.url, Some(0));
        let deadline = Instant::now() + Duration::from_secs(2);
        while !resource.shared.lock().headers_known {
            assert!(Instant::now() < deadline, "响应头应已到达");
            std::thread::sleep(Duration::from_millis(5));
        }
        resource.set_role(Some(1), DownloadPolicy::Window { ahead: 1_000, hysteresis: 400 });
        let mut reader = resource.reader_for_job(Arc::new(AtomicBool::new(false)), 1).unwrap();
        let deadline = Instant::now() + Duration::from_secs(2);
        while resource.shared.lock().cache.total_bytes() < 1_000 {
            assert!(Instant::now() < deadline, "窗口应补到高水位");
            std::thread::sleep(Duration::from_millis(5));
        }
        std::thread::sleep(Duration::from_millis(100));
        assert_eq!(resource.shared.lock().cache.total_bytes(), 1_000, "不能越过窗口高水位");
        let requests_at_high = server.log.lock().unwrap().len();

        // 只推进 100 字节：仍在低水位之上，不应重新唤醒下载
        let mut first = [0u8; 100];
        reader.read_exact(&mut first).unwrap();
        assert_eq!(&first[..], &data[..100]);
        std::thread::sleep(Duration::from_millis(120));
        assert_eq!(resource.shared.lock().cache.total_bytes(), 1_000);
        assert_eq!(server.log.lock().unwrap().len(), requests_at_high);

        // 再读 400 字节（游标到 500）：越过低水位，从 1000 续下到新窗口 1500
        let mut more = [0u8; 400];
        reader.read_exact(&mut more).unwrap();
        assert_eq!(&more[..], &data[100..500]);
        let deadline = Instant::now() + Duration::from_secs(2);
        while resource.shared.lock().cache.total_bytes() < 1_500 {
            assert!(Instant::now() < deadline, "越过低水位后应续下");
            std::thread::sleep(Duration::from_millis(5));
        }
        std::thread::sleep(Duration::from_millis(100));
        assert_eq!(resource.shared.lock().cache.total_bytes(), 1_500, "续下后停在新高水位");
        let log = server.log.lock().unwrap().clone();
        assert!(log.contains(&"1000-".to_string()), "应从 1000 处续下: {log:?}");

        // 同一 leader 读文件尾元数据：只走尾部 SideFetch，不挪窗口锚点、也不触发主连接搬家
        reader.seek(SeekFrom::Start(2_900)).unwrap();
        let mut tail = [0u8; 10];
        reader.read_exact(&mut tail).unwrap();
        assert_eq!(&tail[..], &data[2_900..2_910]);
        std::thread::sleep(Duration::from_millis(120));
        {
            let state = resource.shared.lock();
            assert_eq!(state.reader_pos, 500, "尾部元数据读取不应挪窗口锚点");
            assert_eq!(state.cache.total_bytes(), 1_600, "只多了尾部那 100 字节");
        }
        let log = server.log.lock().unwrap().clone();
        assert!(log.contains(&"2900-2999".to_string()), "尾读应走有界 SideFetch: {log:?}");
        assert!(!log.contains(&"2900-".to_string()), "尾读不能把主连接拽到 2900: {log:?}");
    }

    #[test]
    fn large_range_classification_threshold() {
        let make = |headers_known, ranges_ok, len| State {
            cache: ByteCache::default(),
            len,
            ranges_ok,
            headers_known,
            error: None,
            etag: None,
            last_modified: None,
            received_body: false,
            body_new: 0,
            body_duplicate: 0,
            leader: None,
            demand_gen: 0,
            want: None,
            reader_pos: 0,
            anchor_job: None,
            limit: None,
            policy: DownloadPolicy::WholeFile,
            window_satisfied: false,
            closed: false,
        };
        let is_large = |state: State| is_large_range_state(&state);
        assert!(!is_large(make(false, true, Some(LARGE_FILE_THRESHOLD + 1))), "头未知不算");
        assert!(!is_large(make(true, false, Some(LARGE_FILE_THRESHOLD + 1))), "无 Range 不算");
        assert!(!is_large(make(true, true, None)), "长度未知不算");
        assert!(!is_large(make(true, true, Some(LARGE_FILE_THRESHOLD))), "恰好 64 MiB 不算");
        assert!(is_large(make(true, true, Some(LARGE_FILE_THRESHOLD + 1))), "大于 64 MiB 且支持 Range 才算");
    }

    /// 大文件窗口下缓存超过 64 MiB 才淘汰，且只从离游标最远的远端切到 cap-4MiB，不动安全头
    #[test]
    fn maybe_evict_trims_farthest_chunk_on_large_window() {
        const MIB: u64 = 1024 * 1024;
        let len = 200 * MIB;
        let playhead = 100 * MIB;
        let mut cache = ByteCache::default();
        let chunk = vec![7u8; (65 * MIB) as usize];
        cache.insert(0, &chunk);
        let mut state = State {
            cache,
            len: Some(len),
            ranges_ok: true,
            headers_known: true,
            error: None,
            etag: None,
            last_modified: None,
            received_body: true,
            body_new: 65 * MIB,
            body_duplicate: 0,
            leader: Some(1),
            demand_gen: 1,
            want: None,
            reader_pos: playhead,
            anchor_job: Some(1),
            limit: None,
            policy: DownloadPolicy::Window { ahead: 8 * MIB, hysteresis: 2 * MIB },
            window_satisfied: false,
            closed: false,
        };
        maybe_evict(&mut state);
        let total = state.cache.total_bytes();
        assert_eq!(total, CACHE_CAP_BYTES - EVICT_CHUNK_BYTES, "一次腾到 cap-4MiB");
        assert!(state.cache.contains(0), "头部元数据钉住");
        assert!(state.cache.contains(PIN_HEAD_BYTES - 1));
        assert!(!state.cache.contains(PIN_HEAD_BYTES), "最远的那一端被切掉");
        assert!(state.cache.contains(65 * MIB - 1), "靠近游标的一端保留");
        // 低于阈值或非窗口策略时完全不动
        state.cache = ByteCache::default();
        state.cache.insert(0, &vec![1u8; 100]);
        state.policy = DownloadPolicy::WholeFile;
        maybe_evict(&mut state);
        assert_eq!(state.cache.total_bytes(), 100);
    }

    /// 首次请求就 401/403/410：普通 source 失败，不是 URL 过期
    #[test]
    fn initial_auth_failure_is_plain_source_error() {
        for code in [401u16, 403, 410] {
            let server = serve(payload(1_000), ServerConfig { ranges: true, status: Some(code), ..Default::default() });
            let resource = open(&server.url, None);
            let error = resource.reader(Arc::new(AtomicBool::new(false))).err().expect("应当失败");
            assert!(error.to_string().contains(&format!("HTTP {code}")), "{error}");
            assert_eq!(resource.failure().unwrap().kind, ResourceErrorKind::Source);
        }
    }

    /// 已经成功拿到过正文之后突然 401/403/410：判为签名地址过期（url-expired），不是普通源失败
    #[test]
    fn auth_failure_after_body_is_url_expired() {
        for code in [401u16, 403, 410] {
            let data = payload(300_000);
            let server = serve(
                data,
                ServerConfig { ranges: true, drop_first_after: Some(100_000), status_after: Some((1, code)), ..Default::default() },
            );
            let resource = open(&server.url, None);
            let mut reader = resource.reader(Arc::new(AtomicBool::new(false))).unwrap();
            let mut got = Vec::new();
            let error = reader.read_to_end(&mut got).unwrap_err();
            assert!(error.to_string().contains(&format!("HTTP {code}")), "{error}");
            let failure = resource.failure().expect("应当已失败");
            assert_eq!(failure.kind, ResourceErrorKind::UrlExpired, "{failure:?}");
        }
    }

    #[test]
    fn content_range_parsing() {
        assert_eq!(
            parse_content_range("bytes 0-99/1000"),
            Some(ContentRange { start: 0, end: 99, total: Some(1000) })
        );
        assert_eq!(parse_content_range("bytes 5-9/*"), Some(ContentRange { start: 5, end: 9, total: None }));
        assert_eq!(parse_content_range("items 0-1/2"), None);
        // 畸形：倒置、越过总长、缺字段
        assert_eq!(parse_content_range("bytes 9-5/1000"), None);
        assert_eq!(parse_content_range("bytes 0-1000/1000"), None);
        assert_eq!(parse_content_range("bytes 1000-1000/1000"), None);
        assert_eq!(parse_unsatisfied_total("bytes */1234"), Some(1234));
        assert_eq!(parse_unsatisfied_total("bytes 0-1/1234"), None);
    }
}
