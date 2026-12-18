//! 引擎线程（actor）：持有全部播放状态，处理前端命令，把回调与解码线程报上来的事翻译成前端事件。
//!
//! 状态全在这一个线程上，命令严格按到达顺序处理，不需要锁。与外界的接口只有三条：
//! 命令与解码事件从 msg 通道进来；对输出回调的指令走 RendererLink 无锁队列；对前端的事件交给 EventSink。
//!
//! 一次播放（playbackId，由前端分配）在这里是一个 Playback：一个来源、一个正在跑的解码线程、一条交给回调的样本流。
//! 定位就是换一个从新位置开始的解码线程和样本流（epoch 加一），playbackId 不变。
//! armed 是预排好的下一首，回调放完当前这首的最后一个样本就接上它（无缝衔接，只在前端开着播放预载时才会排）。
//! prepared 是预载：解码线程先把开头解进环形缓冲，真正播放时整条样本流直接交给回调，第一帧马上就有。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Weak};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use reqwest::Url;
use serde::{Deserialize, Serialize};
use symphonia::core::io::MediaSource;
use tokio::sync::oneshot;

use super::convert::STEREO;
use super::decode::{spawn_job, JobEvent, JobSpec, Transport};
use super::events::{AudioEvent, EventSink};
use super::output::{DeviceFormat, Output, OutputFactory};
use super::render::{renderer, PlaybackId, RenderCmd, RenderConfig, RenderEvent, RendererLink, StreamShared, Voice, VoiceStream};
use super::source::arbiter::{Arbiter, PRIORITY_CURRENT, PRIORITY_NEXT, PRIORITY_UNCLAIMED};
use super::source::http::{
    playback_client, DownloadPolicy, HttpResource, LARGE_WINDOW_DEFAULT_AHEAD, LARGE_WINDOW_DEFAULT_HYSTERESIS,
    LARGE_WINDOW_MAX_AHEAD, LARGE_WINDOW_MAX_HYSTERESIS, LARGE_WINDOW_MIN_AHEAD, LARGE_WINDOW_MIN_HYSTERESIS,
};
use crate::{dbg_log, err_log};

/// 淡入淡出时长，前端 useAudioPlayer 的 FADE_MS 与它一致
pub(crate) const FADE_MS: u32 = 300;
/// 每条样本流的环形缓冲能装多少秒
const STREAM_BUFFER_SECONDS: u32 = 2;
/// 在响时进度事件的间隔
const POSITION_INTERVAL: Duration = Duration::from_millis(100);
/// 网络源缓冲区间的推送间隔
const BUFFERED_INTERVAL: Duration = Duration::from_millis(500);
/// 没有声音这么久就把输出流停掉
const IDLE_SUSPEND_AFTER: Duration = Duration::from_secs(3);
/// 输出流建不起来（比如没有输出设备）时隔多久再试
const OUTPUT_RETRY_INTERVAL: Duration = Duration::from_secs(2);
/// 停在结尾这么近的地方按播放，从头开始放
const END_REPLAY_WINDOW: f64 = 0.1;
/// 预载按"秒数 × 码率"估算要下多少字节，另加这么多给文件头（封面、标签、索引）
const PREFETCH_HEADER_BYTES: u64 = 512 * 1024;
/// 不知道码率时按 320kbps 估
const DEFAULT_BITRATE: u64 = 320_000;
/// 大文件的预排下一首只预取下这么多秒的前缀（不低于前端默认预载秒数 20），防止在后台把整首预排拷下来
const ARMED_STARTUP_PREFETCH_SECONDS: f64 = 20.0;
/// 删文件前等解码线程放掉句柄的上限
const RELEASE_JOIN_TIMEOUT: Duration = Duration::from_secs(2);
/// 引擎有活干（输出流在跑）时的轮询间隔，决定事件的延迟
const ACTIVE_TICK: Duration = Duration::from_millis(5);
const IDLE_TICK: Duration = Duration::from_millis(250);

/// 大文件当前播放的窗口参数：按平均码率折 60 秒×1.5 的安全系数，夹在 8–32 MiB；迟滞取 ahead/4 夹在 2–8 MiB
fn large_window_policy(content_length: Option<u64>, duration: Option<f64>) -> DownloadPolicy {
    let (ahead, hysteresis) = match (content_length, duration) {
        (Some(len), Some(duration)) if len > 0 && duration > 0.0 => {
            let bytes_per_sec = len as f64 / duration;
            let ahead = ((60.0 * bytes_per_sec * 1.5) as u64).clamp(LARGE_WINDOW_MIN_AHEAD, LARGE_WINDOW_MAX_AHEAD);
            let hysteresis = (ahead / 4).clamp(LARGE_WINDOW_MIN_HYSTERESIS, LARGE_WINDOW_MAX_HYSTERESIS);
            (ahead, hysteresis.min(ahead))
        }
        _ => (LARGE_WINDOW_DEFAULT_AHEAD, LARGE_WINDOW_DEFAULT_HYSTERESIS),
    };
    DownloadPolicy::Window { ahead, hysteresis }
}

/// 播放来源。前端传本地路径或网络地址
#[derive(Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum SourceSpec {
    File { path: String },
    Url { url: String },
}

impl SourceSpec {
    /// 预载按它认领：同一个路径或同一个地址就是同一份
    fn key(&self) -> &str {
        match self {
            SourceSpec::File { path } => path,
            SourceSpec::Url { url } => url,
        }
    }

    /// 给格式探测的扩展名提示，网络地址去掉查询参数再取
    pub(crate) fn ext(&self) -> Option<String> {
        let name = match self {
            SourceSpec::File { path } => Path::new(path).file_name()?.to_string_lossy().into_owned(),
            SourceSpec::Url { url } => Url::parse(url).ok()?.path_segments()?.next_back()?.to_string(),
        };
        let (_, ext) = name.rsplit_once('.')?;
        (!ext.is_empty() && ext.len() <= 5).then(|| ext.to_ascii_lowercase())
    }
}

/// 预载带里要留的一项：来源键（路径或地址）与它在带里的位置。位置 0 是下一首、1 是上一首，往后按距离两边交替，网络歌的下载优先级按它排（下一首最先），见 source/arbiter.rs
#[derive(Deserialize, Clone, Debug)]
pub(crate) struct KeptPreload {
    pub key: String,
    pub order: u32,
}

pub(crate) enum Command {
    Play { id: PlaybackId, source: SourceSpec, start_at: f64, auto_start: bool },
    Resume { id: PlaybackId },
    Pause { id: PlaybackId, user: bool },
    Seek { id: PlaybackId, time: f64, resume: bool },
    Stop { fade: bool },
    SetVolume(f32),
    SetFade(bool),
    ArmNext(Option<(PlaybackId, SourceSpec)>),
    /// order 是这首在预载带里的位置，定下载优先级，见 KeptPreload
    Prepare { source: SourceSpec, seconds: f64, bitrate: Option<u64>, order: u32, reply: oneshot::Sender<bool> },
    ReleasePrepared { keep: Vec<KeptPreload> },
    DropPrepared { key: String },
    ReleaseFile { path: String, reply: oneshot::Sender<Result<(), String>> },
    /// 当前在放的这首要是这个地址，交出它的下载缓存（BPM 分析顺带读，不另下一份）；不是就给 None
    CurrentResource { url: String, reply: oneshot::Sender<Option<Arc<HttpResource>>> },
    Snapshot { reply: oneshot::Sender<Snapshot> },
    Shutdown { reply: oneshot::Sender<()> },
}

pub(crate) enum Msg {
    Command(Command),
    Job { job: u64, event: JobEvent },
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Snapshot {
    pub current: Option<PlaybackSnapshot>,
    pub armed: Option<PlaybackId>,
    pub prepared: Vec<PreparedSnapshot>,
    pub device: Option<DeviceSnapshot>,
    pub output_running: bool,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PlaybackSnapshot {
    pub playback_id: PlaybackId,
    pub position: f64,
    pub duration: Option<f64>,
    pub playing: bool,
    pub ended: bool,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PreparedSnapshot {
    pub source: String,
    pub status: &'static str,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DeviceSnapshot {
    pub rate: u32,
    pub channels: u16,
}

#[derive(Clone)]
enum Source {
    File(PathBuf),
    Http(Arc<HttpResource>),
}

impl Source {
    fn path(&self) -> Option<&Path> {
        match self {
            Source::File(path) => Some(path),
            Source::Http(_) => None,
        }
    }

    /// 日志里的来源：本地只说是本地，网络只给主机名
    fn label(&self) -> String {
        match self {
            Source::File(_) => "file".into(),
            Source::Http(resource) => format!("http:{}", resource.label()),
        }
    }

    /// 是否支持随机定位：本地文件恒可定位；网络源看是否支持分段且长度已知
    fn seekable(&self) -> bool {
        match self {
            Source::File(_) => true,
            Source::Http(resource) => resource.is_seekable(),
        }
    }
}

/// 一个解码线程
struct Job {
    id: u64,
    epoch: u32,
    cancel: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
    /// 打开的本地文件（删文件前要等持有它的线程退出）
    path: Option<PathBuf>,
}

impl Job {
    fn cancel(&self) {
        self.cancel.store(true, Ordering::Release);
    }

    fn finished(&self) -> bool {
        self.thread.as_ref().is_none_or(|t| t.is_finished())
    }

    fn join(&mut self) {
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

struct Playback {
    id: PlaybackId,
    key: String,
    source: Source,
    ext: Option<String>,
    duration: Option<f64>,
    job: Job,
    /// 当前样本流的编号与起点（秒），回调报的帧数从这里算
    epoch: u32,
    base: f64,
    position: f64,
    /// 回调报的此刻在不在响
    playing: bool,
    /// 命令给的意图：该不该出声。开头还没出声、中途卡在缓冲上时 playing 为假而这个为真，重建输出时按它决定接着放不放
    wants_play: bool,
    started: bool,
    ended: bool,
    failed: bool,
    /// 格式已经探出来了（loaded 只在这之后发）
    probed: bool,
    loaded_sent: bool,
    last_ranges: Vec<[f64; 2]>,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum PrepStatus {
    Pending,
    Ready,
    Failed,
}

impl PrepStatus {
    fn name(self) -> &'static str {
        match self {
            PrepStatus::Pending => "pending",
            PrepStatus::Ready => "ready",
            PrepStatus::Failed => "failed",
        }
    }
}

struct Prepared {
    source: Source,
    ext: Option<String>,
    /// 还没交给回调的样本流，接管时整个拿走
    voice: Option<Box<Voice>>,
    job: Job,
    duration: Option<f64>,
    probed: bool,
    status: PrepStatus,
    waiters: Vec<oneshot::Sender<bool>>,
    seconds: f64,
    /// 预取上限的绝对字节位置（知道码率后按 "秒数" 校准），由 reprioritize 按角色下发
    limit: u64,
    /// 在预载带里的位置，见 KeptPreload
    order: u32,
}

pub(crate) struct EngineCore {
    sink: Box<dyn EventSink>,
    factory: Box<dyn OutputFactory>,
    output: Option<Box<dyn Output>>,
    link: Option<RendererLink>,
    format: Option<DeviceFormat>,
    msg_tx: Sender<Msg>,
    client: Option<reqwest::Client>,
    next_job: u64,
    current: Option<Playback>,
    armed: Option<Playback>,
    prepared: HashMap<String, Prepared>,
    /// 已作废、还没退出的解码线程
    retired: Vec<Job>,
    /// 还活着的网络资源，同一地址复用下载缓存
    resources: HashMap<String, Weak<HttpResource>>,
    /// 这些网络资源之间怎么分带宽，优先级由 reprioritize 按谁在用来定
    arbiter: Arc<Arbiter>,
    volume: f32,
    fade_enabled: bool,
    clock: Instant,
    last_activity: Instant,
    last_position_emit: Instant,
    last_buffered_emit: Instant,
    output_retry_at: Option<Instant>,
    shut_down: bool,
}

impl EngineCore {
    /// client 为 None 时第一次用到网络才建正式的播放客户端；测试注入不走代理的客户端
    pub(crate) fn new(
        sink: Box<dyn EventSink>,
        factory: Box<dyn OutputFactory>,
        msg_tx: Sender<Msg>,
        client: Option<reqwest::Client>,
    ) -> Self {
        let now = Instant::now();
        Self {
            sink,
            factory,
            output: None,
            link: None,
            format: None,
            msg_tx,
            client,
            next_job: 0,
            current: None,
            armed: None,
            prepared: HashMap::new(),
            retired: Vec::new(),
            resources: HashMap::new(),
            arbiter: Arc::new(Arbiter::default()),
            volume: 1.0,
            fade_enabled: false,
            clock: now,
            last_activity: now,
            last_position_emit: now,
            last_buffered_emit: now,
            output_retry_at: None,
            shut_down: false,
        }
    }

    /// 引擎线程的主循环
    pub(crate) fn run(&mut self, rx: Receiver<Msg>) {
        loop {
            let running = self.output.is_some() && self.output_running();
            let tick = if running || self.output_retry_at.is_some() { ACTIVE_TICK } else { IDLE_TICK };
            match rx.recv_timeout(tick) {
                Ok(msg) => {
                    self.handle(msg);
                    while let Ok(msg) = rx.try_recv() {
                        self.handle(msg);
                    }
                }
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => break,
            }
            if self.shut_down {
                break;
            }
            self.tick();
        }
    }

    fn output_running(&self) -> bool {
        self.last_activity.elapsed() < IDLE_SUSPEND_AFTER
    }

    pub(crate) fn handle(&mut self, msg: Msg) {
        match msg {
            Msg::Command(command) => self.command(command),
            Msg::Job { job, event } => self.job_event(job, event),
        }
        // 当前、预排、预载随时可能换人（切歌、预载带变了、预排的那首坏了），每处理一件事都按最新的重排一次，没变的不动
        self.reprioritize();
    }

    /// 按谁在用给每个网络资源定下载优先级与下载策略：当前这首最先，预排的下一首其次，预载按在带里的位置往后排。
    /// 同一个地址被几处用着时取角色最靠前的那个；没人用（只剩被动 BPM 或退役 job 持 Arc）就 Stopped，不再下载也不探测
    fn reprioritize(&self) {
        #[derive(Clone, Copy)]
        struct RoleChoice {
            rank: u8,
            priority: u32,
            job_id: u64,
            policy: DownloadPolicy,
        }
        fn claim<'a>(roles: &mut HashMap<&'a str, RoleChoice>, key: &'a str, candidate: RoleChoice) {
            let replace = roles
                .get(key)
                .is_none_or(|old| (candidate.rank, candidate.priority) < (old.rank, old.priority));
            if replace {
                roles.insert(key, candidate);
            }
        }
        let mut roles: HashMap<&str, RoleChoice> = HashMap::new();
        if let Some(current) = &self.current {
            let policy = match &current.source {
                Source::Http(resource) if resource.is_large_range_file() => {
                    large_window_policy(resource.content_length(), current.duration)
                }
                _ => DownloadPolicy::WholeFile,
            };
            claim(
                &mut roles,
                &current.key,
                RoleChoice {
                    rank: 0,
                    priority: PRIORITY_CURRENT,
                    job_id: current.job.id,
                    policy,
                },
            );
        }
        if let Some(armed) = &self.armed {
            let policy = match &armed.source {
                Source::Http(resource) if resource.is_large_range_file() => {
                    let budget = match (resource.content_length(), armed.duration) {
                        (Some(len), Some(duration)) if duration > 0.0 => {
                            (len as f64 * (ARMED_STARTUP_PREFETCH_SECONDS / duration)).ceil() as u64
                        }
                        _ => (ARMED_STARTUP_PREFETCH_SECONDS * DEFAULT_BITRATE as f64 / 8.0) as u64,
                    };
                    DownloadPolicy::FixedLimit(PREFETCH_HEADER_BYTES + budget)
                }
                _ => DownloadPolicy::WholeFile,
            };
            claim(
                &mut roles,
                &armed.key,
                RoleChoice {
                    rank: 1,
                    priority: PRIORITY_NEXT,
                    job_id: armed.job.id,
                    policy,
                },
            );
        }
        for (key, prep) in &self.prepared {
            claim(
                &mut roles,
                key,
                RoleChoice {
                    rank: 2,
                    priority: prep.order.saturating_add(1),
                    job_id: prep.job.id,
                    policy: DownloadPolicy::FixedLimit(prep.limit),
                },
            );
        }
        for (url, resource) in &self.resources {
            if let Some(resource) = resource.upgrade() {
                match roles.get(url.as_str()) {
                    Some(role) => {
                        resource.set_priority(role.priority);
                        resource.set_role(Some(role.job_id), role.policy);
                    }
                    None => {
                        resource.set_priority(PRIORITY_UNCLAIMED);
                        resource.set_role(None, DownloadPolicy::Stopped);
                    }
                }
            }
        }
    }

    /// 每轮循环的例行事：收回调的事件、释放用完的段、推进度、空闲停流、回收线程、输出坏了就重建
    pub(crate) fn tick(&mut self) {
        self.drain_render_events();
        if let Some(link) = self.link.as_mut() {
            while link.garbage.pop().is_ok() {}
        }
        self.emit_progress();
        self.retired.retain_mut(|job| {
            if job.finished() {
                job.join();
                false
            } else {
                true
            }
        });
        self.resources.retain(|_, weak| weak.strong_count() > 0);
        self.check_output();
    }

    // ── 命令 ──

    fn command(&mut self, command: Command) {
        match command {
            Command::Play { id, source, start_at, auto_start } => self.play(id, source, start_at, auto_start),
            Command::Resume { id } => self.resume(id),
            Command::Pause { id, user } => self.pause(id, user),
            Command::Seek { id, time, resume } => self.seek(id, time, resume),
            Command::Stop { fade } => self.stop(fade),
            Command::SetVolume(volume) => {
                self.volume = volume.clamp(0.0, 1.0);
                self.send(RenderCmd::SetVolume(self.volume));
            }
            Command::SetFade(enabled) => {
                self.fade_enabled = enabled;
                self.send(RenderCmd::SetFade(enabled));
            }
            Command::ArmNext(next) => self.arm(next),
            Command::Prepare { source, seconds, bitrate, order, reply } => self.prepare(source, seconds, bitrate, order, reply),
            Command::ReleasePrepared { keep } => {
                let drop_keys: Vec<String> =
                    self.prepared.keys().filter(|k| !keep.iter().any(|kept| &kept.key == *k)).cloned().collect();
                for key in drop_keys {
                    self.drop_prepared(&key);
                }
                // 留下的按新的位置排：换了歌，原来的上一首可能成了下二首
                for kept in keep {
                    if let Some(prep) = self.prepared.get_mut(&kept.key) {
                        prep.order = kept.order;
                    }
                }
            }
            Command::DropPrepared { key } => self.drop_prepared(&key),
            Command::ReleaseFile { path, reply } => {
                let result = self.release_file(Path::new(&path));
                let _ = reply.send(result);
            }
            Command::CurrentResource { url, reply } => {
                let resource = self.current.as_ref().filter(|c| c.key == url).and_then(|c| match &c.source {
                    Source::Http(resource) => Some(resource.clone()),
                    Source::File(_) => None,
                });
                let _ = reply.send(resource);
            }
            Command::Snapshot { reply } => {
                let _ = reply.send(self.snapshot());
            }
            Command::Shutdown { reply } => {
                self.shutdown();
                let _ = reply.send(());
            }
        }
    }

    fn play(&mut self, id: PlaybackId, spec: SourceSpec, start_at: f64, auto_start: bool) {
        if let Some(old) = self.current.take() {
            self.retire(old.job);
        }
        if let Some(old) = self.armed.take() {
            self.retire(old.job);
        }
        if let Err(message) = self.ensure_output() {
            err_log!("[audio] play {id}: 输出设备不可用: {message}");
            self.sink.emit(AudioEvent::Error { playback_id: id, code: "output".into(), message });
            return;
        }
        let start_at = start_at.max(0.0);
        let key = spec.key().to_string();
        let prepared = self.prepared.remove(&key);
        let adopted = start_at == 0.0 && prepared.as_ref().is_some_and(|p| p.voice.is_some() && p.status != PrepStatus::Failed);
        let (mut playback, voice) = match self.prepared_or_new(id, &spec, start_at, prepared, PRIORITY_CURRENT) {
            Ok(pair) => pair,
            Err(message) => {
                err_log!("[audio] play {id}: 打开失败: {message}");
                self.sink.emit(AudioEvent::Error { playback_id: id, code: "source".into(), message });
                return;
            }
        };
        dbg_log!(
            "[audio] play {id} {} start_at={start_at:.2} auto_start={auto_start} adopted={adopted}",
            playback.source.label()
        );
        // 从无声到出声一律淡入（开着淡入淡出时），自然播完走结束事件再加载的这首也一样
        self.send(RenderCmd::Play { voice, auto_start, fade_in: self.fade_enabled });
        playback.wants_play = auto_start;
        self.current = Some(playback);
        // 接管的预载已经探过格式就当场补一次 loaded
        self.announce_loaded();
    }

    /// 有可接管的预载（从头播、状态没坏）就直接拿走它的样本流；否则新开解码线程（网络地址复用还活着的下载缓存）。
    /// priority 是新开网络资源时的下载优先级：当前这首或预排的下一首
    fn prepared_or_new(
        &mut self,
        id: PlaybackId,
        spec: &SourceSpec,
        start_at: f64,
        prepared: Option<Prepared>,
        priority: u32,
    ) -> Result<(Playback, Box<Voice>), String> {
        let key = spec.key().to_string();
        if let Some(mut prep) = prepared {
            if start_at == 0.0 && prep.status != PrepStatus::Failed {
                if let Some(mut voice) = prep.voice.take() {
                    voice.set_id(id);
                    for waiter in prep.waiters.drain(..) {
                        let _ = waiter.send(prep.status == PrepStatus::Ready);
                    }
                    let mut playback = self.new_playback(id, key, prep.source.clone(), prep.ext.clone(), prep.duration, prep.job, 0.0);
                    playback.probed = prep.probed;
                    return Ok((playback, voice));
                }
            }
            // 接管不了的预载：样本作废，网络缓存留着下面复用
            for waiter in prep.waiters.drain(..) {
                let _ = waiter.send(false);
            }
            self.retire(prep.job);
        }
        let source = self.open_source(spec, None, priority)?;
        let ext = spec.ext();
        let (stream, job) = self.spawn_stream(&source, ext.clone(), start_at, 0)?;
        let voice = Voice::new(id, 0, stream);
        let playback = self.new_playback(id, key, source, ext, None, job, start_at);
        Ok((playback, voice))
    }

    #[allow(clippy::too_many_arguments)]
    fn new_playback(
        &self,
        id: PlaybackId,
        key: String,
        source: Source,
        ext: Option<String>,
        duration: Option<f64>,
        job: Job,
        base: f64,
    ) -> Playback {
        Playback {
            id,
            key,
            source,
            ext,
            duration,
            epoch: job.epoch,
            job,
            base,
            position: base,
            playing: false,
            wants_play: false,
            started: false,
            ended: false,
            failed: false,
            probed: false,
            loaded_sent: false,
            last_ranges: Vec::new(),
        }
    }

    fn resume(&mut self, id: PlaybackId) {
        let Some(current) = self.current.as_ref().filter(|p| p.id == id && !p.failed) else {
            return;
        };
        let at_end = !current.playing
            && (current.ended || current.duration.is_some_and(|d| current.position >= d - END_REPLAY_WINDOW));
        if at_end {
            self.seek(id, 0.0, false);
        }
        self.send(RenderCmd::Resume { id, fade: self.fade_enabled });
        if let Some(current) = self.current.as_mut() {
            current.wants_play = true;
        }
    }

    fn pause(&mut self, id: PlaybackId, user: bool) {
        let Some(current) = self.current.as_ref().filter(|p| p.id == id) else {
            return;
        };
        // 离结尾不到一次淡出就直接停：不然淡出途中歌放完，结束事件会在用户已经暂停之后才到
        let room = current.duration.is_none_or(|d| d - current.position > f64::from(FADE_MS) / 1000.0);
        let fade = user && self.fade_enabled && room;
        self.send(RenderCmd::Pause { id, fade });
        if let Some(current) = self.current.as_mut() {
            current.wants_play = false;
        }
    }

    fn seek(&mut self, id: PlaybackId, time: f64, resume: bool) {
        let Some(current) = self.current.as_ref().filter(|p| p.id == id && !p.failed) else {
            return;
        };
        let time = match current.duration {
            Some(d) => time.clamp(0.0, d),
            None => time.max(0.0),
        };
        // 已探明来源不可定位时直接拒绝：不能新建一个从头顺序扫帧/直接失败的解码 job
        if time > 0.0 && current.probed && !current.source.seekable() {
            let position = current.position;
            self.sink.emit(AudioEvent::SeekRejected { playback_id: id, position, reason: "unseekable".into() });
            return;
        }
        let epoch = current.epoch + 1;
        let source = current.source.clone();
        let ext = current.ext.clone();
        let (stream, job) = match self.spawn_stream(&source, ext, time, epoch) {
            Ok(pair) => pair,
            Err(message) => {
                self.fail_current(id, "source", message);
                return;
            }
        };
        let Some(current) = self.current.as_mut() else {
            return;
        };
        let old = std::mem::replace(&mut current.job, job);
        current.epoch = epoch;
        current.base = time;
        current.position = time;
        current.ended = false;
        if resume {
            current.wants_play = true;
        }
        self.retire(old);
        self.send(RenderCmd::ReplaceStream { id, epoch, stream });
        // 当场就报：前端靠它分界，之前发出的进度是旧位置的、之后的都是新位置的。等新位置解好再报的话，网络慢或解码失败时前端的进度会一直停着
        self.sink.emit(AudioEvent::Seeked { playback_id: id, position: time });
        if resume {
            self.send(RenderCmd::Resume { id, fade: self.fade_enabled });
        }
    }

    fn stop(&mut self, fade: bool) {
        self.send(RenderCmd::Stop { fade: fade && self.fade_enabled });
        if let Some(old) = self.current.take() {
            self.retire(old.job);
        }
        if let Some(old) = self.armed.take() {
            self.retire(old.job);
        }
    }

    fn arm(&mut self, next: Option<(PlaybackId, SourceSpec)>) {
        if let Some(old) = self.armed.take() {
            self.retire(old.job);
        }
        let Some((id, spec)) = next else {
            self.send(RenderCmd::ArmNext(None));
            return;
        };
        if self.current.is_none() || self.ensure_output().is_err() {
            return;
        }
        // 预载的那份留在原处不拿：用户按下一首正好切到预排的这首时，切歌会先把预排的停掉，还得靠预载当场出声。
        // 这里另开一路解码，网络歌与预载共用同一份下载缓存（resources 按地址复用），不会多下一遍
        match self.prepared_or_new(id, &spec, 0.0, None, PRIORITY_NEXT) {
            Ok((playback, voice)) => {
                dbg_log!("[audio] arm {id} {}", playback.source.label());
                self.send(RenderCmd::ArmNext(Some(voice)));
                self.armed = Some(playback);
            }
            Err(message) => {
                // 排不上就不排：当前这首放完走正常的结束与加载流程，那边会把原因报出来
                dbg_log!("[audio] arm {id} 失败: {message}");
                self.send(RenderCmd::ArmNext(None));
            }
        }
    }

    fn prepare(&mut self, spec: SourceSpec, seconds: f64, bitrate: Option<u64>, order: u32, reply: oneshot::Sender<bool>) {
        let key = spec.key().to_string();
        if let Some(prep) = self.prepared.get_mut(&key) {
            prep.order = order;
            match prep.status {
                PrepStatus::Ready => {
                    let _ = reply.send(true);
                }
                PrepStatus::Pending => prep.waiters.push(reply),
                PrepStatus::Failed => {
                    let _ = reply.send(false);
                }
            }
            return;
        }
        if self.ensure_output().is_err() {
            let _ = reply.send(false);
            return;
        }
        let limit = PREFETCH_HEADER_BYTES + (seconds.max(0.0) * bitrate.unwrap_or(DEFAULT_BITRATE) as f64 / 8.0) as u64;
        let result = self.open_source(&spec, Some(limit), order.saturating_add(1)).and_then(|source| {
            let ext = spec.ext();
            let (stream, job) = self.spawn_stream(&source, ext.clone(), 0.0, 0)?;
            Ok((source, ext, stream, job))
        });
        match result {
            Ok((source, ext, stream, job)) => {
                dbg_log!("[audio] prepare {} seconds={seconds}", source.label());
                // 预载的样本流先挂一个占位 id，接管时换成那次播放的 id
                let voice = Voice::new(0, 0, stream);
                self.prepared.insert(
                    key,
                    Prepared {
                        source,
                        ext,
                        voice: Some(voice),
                        job,
                        duration: None,
                        probed: false,
                        status: PrepStatus::Pending,
                        waiters: vec![reply],
                        seconds,
                        limit,
                        order,
                    },
                );
            }
            Err(message) => {
                dbg_log!("[audio] prepare 失败: {message}");
                let _ = reply.send(false);
            }
        }
    }

    fn drop_prepared(&mut self, key: &str) {
        if let Some(mut prep) = self.prepared.remove(key) {
            for waiter in prep.waiters.drain(..) {
                let _ = waiter.send(false);
            }
            self.retire(prep.job);
        }
    }

    /// 让持有这个文件的解码线程全部退出、放掉句柄后才返回。删除本地文件的事务要等它
    fn release_file(&mut self, path: &Path) -> Result<(), String> {
        let holds = |source: &Source| source.path() == Some(path);
        let prepared_keys: Vec<String> =
            self.prepared.iter().filter(|(_, p)| holds(&p.source)).map(|(k, _)| k.clone()).collect();
        for key in prepared_keys {
            self.drop_prepared(&key);
        }
        if self.armed.as_ref().is_some_and(|p| holds(&p.source)) {
            if let Some(old) = self.armed.take() {
                self.send(RenderCmd::Remove { id: old.id });
                self.retire(old.job);
            }
        }
        if self.current.as_ref().is_some_and(|p| holds(&p.source)) {
            if let Some(old) = self.current.take() {
                self.send(RenderCmd::Remove { id: old.id });
                self.retire(old.job);
            }
        }
        let deadline = Instant::now() + RELEASE_JOIN_TIMEOUT;
        loop {
            let busy = self.retired.iter().any(|job| job.path.as_deref() == Some(path) && !job.finished());
            if !busy {
                break;
            }
            if Instant::now() >= deadline {
                err_log!("[audio] release-file: 解码线程 {} 秒内没退出", RELEASE_JOIN_TIMEOUT.as_secs());
                return Err("文件仍被播放引擎占用".into());
            }
            std::thread::sleep(Duration::from_millis(2));
        }
        self.retired.retain_mut(|job| {
            if job.path.as_deref() == Some(path) {
                job.join();
                false
            } else {
                true
            }
        });
        dbg_log!("[audio] release-file done");
        Ok(())
    }

    fn snapshot(&self) -> Snapshot {
        Snapshot {
            current: self.current.as_ref().map(|p| PlaybackSnapshot {
                playback_id: p.id,
                position: p.position,
                duration: p.duration,
                playing: p.playing,
                ended: p.ended,
            }),
            armed: self.armed.as_ref().map(|p| p.id),
            prepared: self
                .prepared
                .values()
                .map(|p| PreparedSnapshot { source: p.source.label(), status: p.status.name() })
                .collect(),
            device: self.format.map(|f| DeviceSnapshot { rate: f.rate, channels: f.channels }),
            output_running: self.output.is_some() && self.output_running(),
        }
    }

    fn shutdown(&mut self) {
        self.send(RenderCmd::Stop { fade: false });
        if let Some(output) = self.output.as_mut() {
            output.stop();
        }
        self.output = None;
        self.link = None;
        let mut jobs: Vec<Job> = Vec::new();
        if let Some(p) = self.current.take() {
            jobs.push(p.job);
        }
        if let Some(p) = self.armed.take() {
            jobs.push(p.job);
        }
        for (_, mut prep) in self.prepared.drain() {
            for waiter in prep.waiters.drain(..) {
                let _ = waiter.send(false);
            }
            jobs.push(prep.job);
        }
        jobs.append(&mut self.retired);
        for job in &jobs {
            job.cancel();
        }
        for mut job in jobs {
            job.join();
        }
        self.shut_down = true;
        dbg_log!("[audio] shutdown");
    }

    // ── 解码线程的事 ──

    fn job_event(&mut self, job: u64, event: JobEvent) {
        if self.current.as_ref().is_some_and(|p| p.job.id == job) {
            self.current_job_event(event);
        } else if self.armed.as_ref().is_some_and(|p| p.job.id == job) {
            self.armed_job_event(event);
        } else if let Some(key) = self.prepared.iter().find(|(_, p)| p.job.id == job).map(|(k, _)| k.clone()) {
            self.prepared_job_event(&key, event);
        }
        // 已作废线程迟到的事不处理
    }

    fn current_job_event(&mut self, event: JobEvent) {
        let rate = self.format.map_or(48_000, |f| f.rate);
        let Some(current) = self.current.as_mut() else {
            return;
        };
        let id = current.id;
        match event {
            JobEvent::Probed { duration, sample_rate, seekable } => {
                if current.duration.is_none() {
                    current.duration = duration.map(|d| d.max(0.0));
                }
                current.probed = true;
                dbg_log!(
                    "[audio] loaded {id} {sample_rate} Hz duration={:?} seekable={seekable}",
                    current.duration
                );
                self.announce_loaded();
            }
            JobEvent::SeekRejected { position, reason } => {
                current.base = position;
                current.position = position;
                current.ended = false;
                self.sink.emit(AudioEvent::SeekRejected { playback_id: id, position, reason });
            }
            JobEvent::Buffered => {}
            JobEvent::Finished { frames, decode_errors } => {
                if decode_errors > 0 {
                    dbg_log!("[audio] {id} 跳过了 {decode_errors} 个坏包");
                }
                if current.duration.is_none() {
                    // 容器没写时长的，解完才知道
                    current.duration = Some(current.base + frames as f64 / f64::from(rate));
                    current.loaded_sent = false;
                    self.announce_loaded();
                }
            }
            JobEvent::Failed(failure) => {
                let message = failure.message.clone();
                self.fail_current(id, failure.kind.code(), message);
            }
        }
    }

    fn armed_job_event(&mut self, event: JobEvent) {
        let Some(armed) = self.armed.as_mut() else {
            return;
        };
        match event {
            JobEvent::Probed { duration, .. } => {
                if armed.duration.is_none() {
                    armed.duration = duration;
                }
                // 衔接过去时据此判断时长是不是已经随 advanced 带给前端了，见 render_event 的 Advanced
                armed.probed = true;
            }
            JobEvent::Failed(failure) => {
                // 预排的下一首坏了：撤掉，当前这首放完走正常的结束流程，那边会自己去加载并报原因
                dbg_log!("[audio] armed {} failed: {} {}", armed.id, failure.kind.code(), failure.message);
                let id = armed.id;
                if let Some(old) = self.armed.take() {
                    self.retire(old.job);
                }
                self.send(RenderCmd::Remove { id });
            }
            JobEvent::Buffered | JobEvent::SeekRejected { .. } | JobEvent::Finished { .. } => {}
        }
    }

    fn prepared_job_event(&mut self, key: &str, event: JobEvent) {
        let Some(prep) = self.prepared.get_mut(key) else {
            return;
        };
        match event {
            JobEvent::Probed { duration, .. } => {
                prep.duration = duration;
                prep.probed = true;
                // 知道总长和时长之后，按实际平均码率把预取量校准成"多少秒"；由 reprioritize 统一下发给资源
                if let (Source::Http(resource), Some(d)) = (&prep.source, duration) {
                    if let (Some(len), true) = (resource.content_length(), d > 0.0) {
                        let bytes = (len as f64 * (prep.seconds / d)).ceil() as u64;
                        prep.limit = PREFETCH_HEADER_BYTES + bytes;
                    }
                }
            }
            JobEvent::Buffered => {
                if prep.status == PrepStatus::Pending {
                    prep.status = PrepStatus::Ready;
                    for waiter in prep.waiters.drain(..) {
                        let _ = waiter.send(true);
                    }
                }
            }
            JobEvent::Finished { .. } | JobEvent::SeekRejected { .. } => {}
            JobEvent::Failed(failure) => {
                dbg_log!("[audio] prepare failed {}: {} {}", prep.source.label(), failure.kind.code(), failure.message);
                prep.status = PrepStatus::Failed;
                prep.voice = None;
                for waiter in prep.waiters.drain(..) {
                    let _ = waiter.send(false);
                }
            }
        }
    }

    fn fail_current(&mut self, id: PlaybackId, code: &str, message: String) {
        let Some(current) = self.current.as_mut().filter(|p| p.id == id) else {
            return;
        };
        current.failed = true;
        current.playing = false;
        err_log!("[audio] {id} {} 失败: {code} {message}", current.source.label());
        self.send(RenderCmd::Remove { id });
        if let Some(old) = self.armed.take() {
            self.retire(old.job);
        }
        self.sink.emit(AudioEvent::Error { playback_id: id, code: code.into(), message });
    }

    /// 当前这首探出格式就发一次 loaded（容器没写时长的，解完补发一次带时长的）；本地文件顺带报整段都已缓冲
    fn announce_loaded(&mut self) {
        let Some(current) = self.current.as_mut() else {
            return;
        };
        if !current.probed || current.loaded_sent {
            return;
        }
        current.loaded_sent = true;
        let (id, duration) = (current.id, current.duration);
        let file = matches!(current.source, Source::File(_));
        let seekable = current.source.seekable();
        self.sink.emit(AudioEvent::Loaded { playback_id: id, duration, seekable });
        if let (true, Some(d)) = (file, duration) {
            self.sink.emit(AudioEvent::BufferedRanges { playback_id: id, ranges: vec![[0.0, d]] });
        }
    }

    // ── 回调的事 ──

    fn drain_render_events(&mut self) {
        loop {
            let Some(event) = self.link.as_mut().and_then(|l| l.events.pop().ok()) else {
                return;
            };
            self.render_event(event);
        }
    }

    fn render_event(&mut self, event: RenderEvent) {
        let rate = f64::from(self.format.map_or(48_000, |f| f.rate));
        match event {
            RenderEvent::Started { id, .. } => {
                if let Some(current) = self.current.as_mut().filter(|p| p.id == id) {
                    if !current.started {
                        current.started = true;
                        current.playing = true;
                        let position = current.base;
                        dbg_log!("[audio] started {id} at {position:.2}");
                        self.sink.emit(AudioEvent::Started { playback_id: id, position });
                    }
                }
            }
            RenderEvent::Underrun { id } => {
                if self.current.as_ref().is_some_and(|p| p.id == id) {
                    dbg_log!("[audio] buffering {id}");
                    self.sink.emit(AudioEvent::Buffering { playback_id: id });
                }
            }
            RenderEvent::Recovered { id } => {
                if self.current.as_ref().is_some_and(|p| p.id == id) {
                    self.sink.emit(AudioEvent::BufferingRecovered { playback_id: id });
                }
            }
            RenderEvent::Paused { id, epoch, frames } => {
                if let Some(current) = self.current.as_mut().filter(|p| p.id == id) {
                    if current.epoch == epoch {
                        current.position = current.base + frames as f64 / rate;
                    }
                    current.playing = false;
                    let position = current.position;
                    self.sink.emit(AudioEvent::Paused { playback_id: id, position });
                }
            }
            RenderEvent::Ended { id, epoch, frames } => {
                // 只认当前这条样本流的结束：回调放完旧流、事件还在队列里时用户拖了进度，那次结束已经不算数，报上去前端会自动切歌
                if let Some(current) = self.current.as_mut().filter(|p| p.id == id && p.epoch == epoch) {
                    current.position = current.base + frames as f64 / rate;
                    current.playing = false;
                    // 放完就停在结尾了，之后重建输出不能把它再起播一遍（会又报一次结束，前端就多切一首）
                    current.wants_play = false;
                    current.ended = true;
                    dbg_log!("[audio] ended {id}");
                    self.sink.emit(AudioEvent::Ended { playback_id: id });
                }
            }
            RenderEvent::Advanced { from, to } => {
                if self.armed.as_ref().is_some_and(|p| p.id == to) {
                    if let Some(old) = self.current.take() {
                        self.retire(old.job);
                    }
                    let mut next = self.armed.take().expect("刚判过存在");
                    next.started = true;
                    next.playing = true;
                    next.wants_play = true;
                    // 格式已经探出来的，时长随 advanced 一起带过去；还没探出来的等解码线程报上来再补 loaded
                    next.loaded_sent = next.probed;
                    let duration = next.duration;
                    let seekable = next.source.seekable();
                    self.current = Some(next);
                    dbg_log!("[audio] advanced {from} -> {to}");
                    self.sink.emit(AudioEvent::Advanced { from, to, duration, seekable });
                    self.emit_position();
                    // 预排的那首成了当前这首，下载优先级跟着提到最前
                    self.reprioritize();
                }
            }
            RenderEvent::Position { id, epoch, frames, audible, active } => {
                if active {
                    self.last_activity = Instant::now();
                }
                if let Some(current) = self.current.as_mut().filter(|p| p.id == id && p.epoch == epoch) {
                    current.position = current.base + frames as f64 / rate;
                    if let Some(d) = current.duration {
                        current.position = current.position.min(d);
                    }
                    let changed = current.playing != audible;
                    current.playing = audible;
                    if changed {
                        self.emit_position();
                    }
                }
            }
        }
    }

    fn emit_progress(&mut self) {
        let playing = self.current.as_ref().is_some_and(|p| p.playing);
        if playing && self.last_position_emit.elapsed() >= POSITION_INTERVAL {
            self.emit_position();
        }
        if self.last_buffered_emit.elapsed() >= BUFFERED_INTERVAL {
            self.last_buffered_emit = Instant::now();
            self.emit_buffered();
        }
    }

    fn emit_position(&mut self) {
        let Some(current) = self.current.as_ref() else {
            return;
        };
        self.last_position_emit = Instant::now();
        let mono_ms = self.clock.elapsed().as_millis() as u64;
        let event = AudioEvent::Position { playback_id: current.id, position: current.position, playing: current.playing, mono_ms };
        self.sink.emit(event);
    }

    fn emit_buffered(&mut self) {
        let Some(current) = self.current.as_mut() else {
            return;
        };
        let (Source::Http(resource), Some(duration)) = (&current.source, current.duration) else {
            return;
        };
        let (spans, len) = resource.buffered();
        let Some(len) = len.filter(|&l| l > 0) else {
            return;
        };
        let scale = duration / len as f64;
        let ranges: Vec<[f64; 2]> = spans.iter().map(|&(a, b)| [a as f64 * scale, b as f64 * scale]).collect();
        if ranges != current.last_ranges {
            current.last_ranges = ranges.clone();
            let id = current.id;
            self.sink.emit(AudioEvent::BufferedRanges { playback_id: id, ranges });
        }
    }

    // ── 输出 ──

    fn ensure_output(&mut self) -> Result<DeviceFormat, String> {
        if let Some(format) = self.format.filter(|_| self.output.is_some()) {
            return Ok(format);
        }
        let format = self.factory.probe()?;
        let (renderer, mut link) = renderer(RenderConfig::for_rate(format.rate, FADE_MS));
        let _ = link.cmds.push(RenderCmd::SetVolume(self.volume));
        let _ = link.cmds.push(RenderCmd::SetFade(self.fade_enabled));
        let output = self.factory.build(format, renderer)?;
        dbg_log!("[audio] output opened: {} Hz, {} ch", format.rate, format.channels);
        self.output = Some(output);
        self.link = Some(link);
        self.format = Some(format);
        self.output_retry_at = None;
        Ok(format)
    }

    /// 要出声了：确保输出流在跑
    fn activate(&mut self) {
        self.last_activity = Instant::now();
        if let Some(output) = self.output.as_mut() {
            if let Err(message) = output.start() {
                err_log!("[audio] {message}");
            }
        }
    }

    fn check_output(&mut self) {
        let Some(output) = self.output.as_mut() else {
            if self.output_retry_at.is_some_and(|t| Instant::now() >= t) {
                self.rebuild_output();
            }
            return;
        };
        if output.broken() {
            self.rebuild_output();
            return;
        }
        if self.last_activity.elapsed() >= IDLE_SUSPEND_AFTER {
            output.stop();
        }
    }

    /// 输出设备换了或者流坏了：重建流，把当前这首从停下的位置接上，预排与预载按新采样率重解
    fn rebuild_output(&mut self) {
        dbg_log!("[audio] rebuilding output");
        if let Some(mut output) = self.output.take() {
            output.stop();
        }
        self.link = None;
        self.format = None;
        if let Err(message) = self.ensure_output() {
            err_log!("[audio] 重建输出失败: {message}");
            self.output_retry_at = Some(Instant::now() + OUTPUT_RETRY_INTERVAL);
            return;
        }
        if let Some(current) = self.current.as_ref() {
            // 接着放不放看意图不看此刻在不在响：开头还没出声、卡在缓冲上时 playing 是假的，按它的话换个设备这首就再也不自己出声了。
            // 还没出过声的不标已开始，第一帧出去时照常报 started，前端靠它落地
            let (id, position, wants_play, started, failed) = (current.id, current.position, current.wants_play, current.started, current.failed);
            if !failed {
                let epoch = current.epoch + 1;
                let (source, ext) = (current.source.clone(), current.ext.clone());
                match self.spawn_stream(&source, ext, position, epoch) {
                    Ok((stream, job)) => {
                        if let Some(current) = self.current.as_mut() {
                            let old = std::mem::replace(&mut current.job, job);
                            current.epoch = epoch;
                            current.base = position;
                            self.retire(old);
                        }
                        let mut voice = Voice::new(id, epoch, stream);
                        if started {
                            voice.mark_started();
                        }
                        self.send(RenderCmd::Play { voice, auto_start: wants_play, fade_in: wants_play && self.fade_enabled });
                    }
                    Err(message) => self.fail_current(id, "source", message),
                }
            }
        }
        if let Some(armed) = self.armed.take() {
            let spec = match &armed.source {
                Source::File(path) => SourceSpec::File { path: path.to_string_lossy().into_owned() },
                Source::Http(_) => SourceSpec::Url { url: armed.key.clone() },
            };
            let id = armed.id;
            self.retire(armed.job);
            self.arm(Some((id, spec)));
        }
        let keys: Vec<String> = self.prepared.keys().cloned().collect();
        for key in keys {
            if let Some(prep) = self.prepared.remove(&key) {
                self.retire(prep.job);
                let restarted = self.spawn_stream(&prep.source, prep.ext.clone(), 0.0, 0);
                // 还在等这份预载回执的照样等着，新开的解码线程解好开头时一并回；重开失败就当场回失败
                match restarted {
                    Ok((stream, job)) => {
                        self.prepared.insert(key, Prepared { voice: Some(Voice::new(0, 0, stream)), job, status: PrepStatus::Pending, ..prep });
                    }
                    Err(message) => {
                        dbg_log!("[audio] 重建输出后预载重开失败 {}: {message}", prep.source.label());
                        for waiter in prep.waiters {
                            let _ = waiter.send(false);
                        }
                    }
                }
            }
        }
        self.sink.emit(AudioEvent::DeviceChanged);
    }

    /// 发给回调的指令只有回调跑起来才会被取走：输出流因为空闲停着的话先把它开起来，否则停着期间的指令（比如暂停时拖音量条）会把队列堆满，后面的指令就丢了
    fn send(&mut self, cmd: RenderCmd) {
        if self.link.is_none() {
            return;
        }
        self.activate();
        let Some(link) = self.link.as_mut() else {
            return;
        };
        if link.cmds.push(cmd).is_err() {
            err_log!("[audio] 指令队列满了，回调可能卡住了");
        }
    }

    // ── 来源与解码线程 ──

    /// priority 只在新开网络资源时用得上；复用的资源由 reprioritize 随后按谁在用重排
    fn open_source(&mut self, spec: &SourceSpec, limit: Option<u64>, priority: u32) -> Result<Source, String> {
        match spec {
            SourceSpec::File { path } => Ok(Source::File(PathBuf::from(path))),
            SourceSpec::Url { url } => {
                let parsed = Url::parse(url).map_err(|_| "地址不合法".to_string())?;
                if !matches!(parsed.scheme(), "http" | "https") {
                    return Err("只支持 http 与 https 地址".into());
                }
                if let Some(resource) = self.resources.get(url).and_then(Weak::upgrade) {
                    if resource.failure().is_none() {
                        return Ok(Source::Http(resource));
                    }
                }
                if self.client.is_none() {
                    self.client = Some(playback_client()?);
                }
                let client = self.client.clone().expect("刚建好");
                let resource = HttpResource::open(parsed, client, limit, self.arbiter.clone(), priority);
                self.resources.insert(url.clone(), Arc::downgrade(&resource));
                Ok(Source::Http(resource))
            }
        }
    }

    fn spawn_stream(&mut self, source: &Source, ext: Option<String>, start_at: f64, epoch: u32) -> Result<(Box<VoiceStream>, Job), String> {
        let rate = self.format.ok_or("输出未就绪")?.rate;
        let capacity = (rate * STREAM_BUFFER_SECONDS) as usize * STEREO;
        let (producer, consumer) = rtrb::RingBuffer::new(capacity);
        let shared = Arc::new(StreamShared::default());
        let cancel = Arc::new(AtomicBool::new(false));
        self.next_job += 1;
        let job_id = self.next_job;
        let (open, transport): (Box<dyn FnMut() -> std::io::Result<Box<dyn MediaSource>> + Send>, Transport) = match source {
            Source::File(path) => {
                let path = path.clone();
                (
                    Box::new(move || Ok(Box::new(std::fs::File::open(&path)?) as Box<dyn MediaSource>)),
                    Transport::File,
                )
            }
            Source::Http(resource) => {
                let resource = resource.clone();
                let cancel = cancel.clone();
                (
                    Box::new(move || Ok(Box::new(resource.reader_for_job(cancel.clone(), job_id)?) as Box<dyn MediaSource>)),
                    Transport::Network,
                )
            }
        };
        let tx = self.msg_tx.clone();
        let report = Box::new(move |event| {
            let _ = tx.send(Msg::Job { job: job_id, event });
        });
        let spec = JobSpec { open, ext, start_at, out_rate: rate, transport };
        let thread = spawn_job(spec, producer, shared.clone(), cancel.clone(), report)
            .map_err(|e| format!("解码线程起不来: {e}"))?;
        let job = Job { id: job_id, epoch, cancel, thread: Some(thread), path: source.path().map(Path::to_path_buf) };
        Ok((VoiceStream::new(consumer, shared), job))
    }

    fn retire(&mut self, job: Job) {
        job.cancel();
        self.retired.push(job);
    }
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod device_probe;
