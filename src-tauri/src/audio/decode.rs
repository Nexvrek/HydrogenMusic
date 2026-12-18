//! 解码：symphonia 探格式、建解码器，按包解出 f32，转成立体声、重采样到设备混音率，写进这一段的环形缓冲。
//! 每个解码任务一个线程（DecodeJob），写满了就等回调读走，解完置"写完了"标记。
//!
//! 无缝的前提是每首歌首尾都精确：编码器在开头塞的延迟、结尾补的填充都要裁掉。mp3（LAME 头）、vorbis、opus 由 symphonia 与 libopus 适配器按包裁剪（gapless 选项默认开），flac/wav 本身没有这些。m4a 里的 AAC 与 webm 的结尾填充 symphonia 0.6 还不裁，实测如此。

use std::io;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use symphonia::core::codecs::audio::well_known::CODEC_ID_OPUS;
use symphonia::core::codecs::audio::{AudioDecoder, AudioDecoderOptions};
use symphonia::core::codecs::registry::CodecRegistry;
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::probe::Hint;
use symphonia::core::formats::well_known::FORMAT_ID_MP3;
use symphonia::core::formats::{FormatOptions, FormatReader, SeekMode, SeekTo, TrackType};
use symphonia::core::io::{MediaSource, MediaSourceStream};
use symphonia::core::meta::MetadataOptions;
use symphonia::core::units::{Time, TimeBase};
use symphonia_adapter_libopus::OpusDecoder;

use super::convert::{mix_to_stereo, StreamResampler, STEREO};
use super::render::StreamShared;
use super::source::http::{ResourceError, ResourceErrorKind};

/// 连续这么多个包解不出来就判这首歌坏了。偶发的坏包跳过不影响播放，但一直坏下去不能装作在放
const MAX_CONSECUTIVE_DECODE_ERRORS: u32 = 16;

/// 环形缓冲满了之后解码线程歇这么久再看
const BACKPRESSURE_WAIT: Duration = Duration::from_millis(5);

/// 写够这么多秒（或者解完了）就报一次"缓冲好了"：预载就绪、定位落地都以它为准
const BUFFERED_REPORT_SECONDS: f64 = 0.25;

/// 来源是本地文件还是网络流。网络 MP3 的原生流向前 seek 用 Coarse，避免解复用器从头逐帧扫
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Transport {
    File,
    Network,
}

/// 原生 MPEG 流用 Coarse 定位；失败时最多再试两次，第一次按剩余字节的 10%（至少 256 KiB）回退，第二次回退 1 MiB
const COARSE_MAX_RETRIES: u32 = 2;
const COARSE_FIRST_BACKOFF_MIN_BYTES: u64 = 256 * 1024;
const COARSE_SECOND_BACKOFF_BYTES: u64 = 1024 * 1024;
/// Coarse 落点允许晚于目标这么多秒（仍能靠包时间戳丢帧/容差听感无异常），超过则回退重试
const COARSE_LATE_TOLERANCE_SECONDS: f64 = 0.150;
/// 重试耗尽后允许回退 Accurate 顺序扫的最长起点，超过就明确报错而不是悄悄从头扫
const COARSE_ACCURATE_FALLBACK_MAX_START: f64 = 30.0;

/// 引擎用的解码器表：symphonia 自带的全部，加上 libopus
pub(crate) fn codec_registry() -> &'static CodecRegistry {
    static REGISTRY: OnceLock<CodecRegistry> = OnceLock::new();
    REGISTRY.get_or_init(|| {
        let mut registry = CodecRegistry::new();
        symphonia::default::register_enabled_codecs(&mut registry);
        registry.register_audio_decoder::<OpusDecoder>();
        registry
    })
}

/// 解码失败按出错的阶段分类：拿不到数据（打开文件、网络）与数据本身不对（格式不认识、解不出来）是两回事，前者可能下次就好了，后者换几次都一样
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum FailureKind {
    /// 源读不到：文件打不开、网络断了、服务器报错
    Source,
    /// 格式或编码不支持、没有音轨
    Unsupported,
    /// 能认出格式，但数据坏了解不下去
    Corrupt,
    /// 来源不支持随机定位
    Unseekable,
    /// 播放途中签名地址过期（此前已经成功拿到过正文）
    UrlExpired,
    /// 服务器上的内容变了（总长/校验器变化）
    SourceChanged,
    /// 不支持续传的源反复中断且重试超过上限
    SourceInterrupted,
}

impl FailureKind {
    pub(crate) fn code(self) -> &'static str {
        match self {
            FailureKind::Source => "source",
            FailureKind::Unsupported => "unsupported",
            FailureKind::Corrupt => "corrupt",
            FailureKind::Unseekable => "unseekable",
            FailureKind::UrlExpired => "url-expired",
            FailureKind::SourceChanged => "source-changed",
            FailureKind::SourceInterrupted => "source-interrupted",
        }
    }
}

#[derive(Clone, Debug)]
pub(crate) struct DecodeFailure {
    pub kind: FailureKind,
    pub message: String,
}

impl DecodeFailure {
    fn new(kind: FailureKind, message: impl Into<String>) -> Self {
        Self { kind, message: message.into() }
    }

    /// 读源时冒出来的 IO 错误都算源的问题；如果内层带着网络资源的分类错误，保留它的类别
    fn from_io(error: io::Error) -> Self {
        if let Some(resource) = error.get_ref().and_then(|inner| inner.downcast_ref::<ResourceError>()) {
            let kind = match resource.kind {
                ResourceErrorKind::Source => FailureKind::Source,
                ResourceErrorKind::UrlExpired => FailureKind::UrlExpired,
                ResourceErrorKind::SourceChanged => FailureKind::SourceChanged,
                ResourceErrorKind::SourceInterrupted => FailureKind::SourceInterrupted,
            };
            return Self::new(kind, resource.message.clone());
        }
        Self::new(FailureKind::Source, error.to_string())
    }

    /// 读源时冒出来的 IO 错误都算源的问题；解析阶段 symphonia 自己报的才算内容问题
    fn from_symphonia(error: SymphoniaError, while_opening: bool) -> Self {
        match error {
            SymphoniaError::IoError(e) => Self::from_io(e),
            SymphoniaError::Unsupported(what) => Self::new(FailureKind::Unsupported, what),
            SymphoniaError::DecodeError(what) if while_opening => {
                Self::new(FailureKind::Unsupported, format!("无法识别: {what}"))
            }
            other => Self::new(FailureKind::Corrupt, other.to_string()),
        }
    }
}

/// 打开好的一条音轨
pub(crate) struct OpenedTrack {
    pub format: Box<dyn FormatReader>,
    pub decoder: Box<dyn AudioDecoder>,
    pub track_id: u32,
    pub sample_rate: u32,
    pub time_base: Option<TimeBase>,
    /// 去掉编码延迟与填充之后的时长（秒），容器没写就不知道
    pub duration: Option<f64>,
    /// 底层 MediaSource 是否可随机定位与总字节数（打开后仍沿用打开那一刻的判据）
    pub seekable: bool,
    pub byte_len: Option<u64>,
    /// 解复用器是不是原生 MPEG 音频流（不是 MP4/MKV 里装的 MP3）
    pub is_native_mp3: bool,
    /// 包时间戳比实际播放时刻超前多少秒。只有 ogg 里的 opus 不是 0，见 open_track
    ts_lead: f64,
}

/// 探格式、选第一条认识编码的音轨、建解码器。ext 只是给探测的提示，认格式靠文件内容
pub(crate) fn open_track(source: Box<dyn MediaSource>, ext: Option<&str>) -> Result<OpenedTrack, DecodeFailure> {
    let seekable = source.is_seekable();
    let byte_len = source.byte_len();
    let mss = MediaSourceStream::new(source, Default::default());
    let mut hint = Hint::new();
    if let Some(ext) = ext {
        hint.with_extension(ext);
    }
    let format = symphonia::default::get_probe()
        .probe(&hint, mss, FormatOptions::default(), MetadataOptions::default())
        .map_err(|e| DecodeFailure::from_symphonia(e, true))?;
    let is_native_mp3 = format.format_info().format == FORMAT_ID_MP3;
    let track = format
        .default_track(TrackType::Audio)
        .ok_or_else(|| DecodeFailure::new(FailureKind::Unsupported, "没有音轨"))?;
    let params = track
        .codec_params
        .as_ref()
        .and_then(|p| p.audio())
        .ok_or_else(|| DecodeFailure::new(FailureKind::Unsupported, "音轨没有编码参数"))?
        .clone();
    let sample_rate = params
        .sample_rate
        .ok_or_else(|| DecodeFailure::new(FailureKind::Unsupported, "音轨没有采样率"))?;
    // ogg 里的 opus：symphonia 0.6 的解复用器按 ogg 粒度位置给时间戳，里面含着开头的预跳样本（track.delay），帧数也把它算进去了，裁剪则交给 libopus 适配器在第一个包上做。别的格式时间戳就是播放时刻（mkv 已经扣过编码延迟，delay 为空）。这里统一换算回播放时刻，时长与定位才对得上。
    // 实测：chirp-a.opus 的 num_frames 是 50333 = 50021 + 312，定位 0.5123 秒时 required_ts 给 24590，按播放时刻算该是 24902
    let lead_frames = if params.codec == CODEC_ID_OPUS { u64::from(track.delay.unwrap_or(0)) } else { 0 };
    let ts_lead = lead_frames as f64 / f64::from(sample_rate);
    let duration = match (track.num_frames, track.time_base, track.duration) {
        (Some(frames), _, _) => Some(frames.saturating_sub(lead_frames) as f64 / f64::from(sample_rate)),
        (None, Some(tb), Some(d)) => tb.calc_duration(d).map(|t| (t.as_secs_f64() - ts_lead).max(0.0)),
        _ => None,
    };
    let track_id = track.id;
    let time_base = track.time_base;
    let decoder = codec_registry()
        .make_audio_decoder(&params, &AudioDecoderOptions::default())
        .map_err(|e| DecodeFailure::from_symphonia(e, true))?;
    Ok(OpenedTrack { format, decoder, track_id, sample_rate, time_base, duration, seekable, byte_len, is_native_mp3, ts_lead })
}

/// 解码任务对外报的事
#[derive(Clone, Debug)]
pub(crate) enum JobEvent {
    /// 格式认出来了；seekable 是来源是否支持随机定位
    Probed { duration: Option<f64>, sample_rate: u32, seekable: bool },
    /// 不可定位来源上的向前定位被拒，改从头开始（位置回到 0）
    SeekRejected { position: f64, reason: String },
    /// 缓冲里已经有可放的样本（或者整首都解完了）
    Buffered,
    /// 全部写进缓冲了。decode_errors 是跳过的坏包数，frames 是送进缓冲的总帧数（设备采样率）
    Finished { frames: u64, decode_errors: u32 },
    Failed(DecodeFailure),
}

/// 一个解码任务要的全部输入
pub(crate) struct JobSpec {
    /// 打开源。文件每个任务各开一个句柄；网络源各拿一个读游标，共用下载缓存。
    /// 可重入：Coarse 定位失败重试时会重新打开同一来源（网络源复用同一个 job_id 的 leader 身份）
    pub open: Box<dyn FnMut() -> io::Result<Box<dyn MediaSource>> + Send>,
    pub ext: Option<String>,
    pub start_at: f64,
    pub out_rate: u32,
    pub transport: Transport,
}

/// 起一个解码线程。cancel 置位后线程在下一个检查点退出，不再报任何事
pub(crate) fn spawn_job(
    spec: JobSpec,
    producer: rtrb::Producer<f32>,
    shared: Arc<StreamShared>,
    cancel: Arc<AtomicBool>,
    report: Box<dyn FnMut(JobEvent) + Send>,
) -> io::Result<std::thread::JoinHandle<()>> {
    std::thread::Builder::new()
        .name("hm-audio-decode".into())
        .spawn(move || {
            let mut job = Job { producer, shared, cancel, report, written: 0, buffered_reported: false, buffered_target: 0 };
            job.run(spec);
        })
}

struct Job {
    producer: rtrb::Producer<f32>,
    shared: Arc<StreamShared>,
    cancel: Arc<AtomicBool>,
    report: Box<dyn FnMut(JobEvent) + Send>,
    written: u64,
    buffered_reported: bool,
    buffered_target: u64,
}

impl Job {
    fn cancelled(&self) -> bool {
        self.cancel.load(Ordering::Acquire)
    }

    fn emit(&mut self, event: JobEvent) {
        if !self.cancelled() {
            (self.report)(event);
        }
    }

    fn run(&mut self, spec: JobSpec) {
        if let Err(failure) = self.decode(spec) {
            if !self.cancelled() {
                self.emit(JobEvent::Failed(failure));
            }
        }
    }

    fn decode(&mut self, spec: JobSpec) -> Result<(), DecodeFailure> {
        let JobSpec { mut open, ext, start_at, out_rate, transport } = spec;
        let mut track = open_track_via(&mut *open, ext.as_deref())?;
        if self.cancelled() {
            return Ok(());
        }
        let seekable = track.seekable;
        self.emit(JobEvent::Probed { duration: track.duration, sample_rate: track.sample_rate, seekable });
        self.buffered_target = (BUFFERED_REPORT_SECONDS * f64::from(out_rate)) as u64;
        let unseekable_forward = start_at > 0.0 && transport == Transport::Network && !seekable;
        if unseekable_forward {
            self.emit(JobEvent::SeekRejected { position: 0.0, reason: "unseekable".into() });
        }
        // 定位之后头几个包往往在目标位置之前，按包的时间戳把目标之前的帧丢掉才是采样级精确
        let mut seek_target = if start_at > 0.0 && !unseekable_forward {
            Some(seek(&mut track, &mut *open, ext.as_deref(), transport, start_at)?)
        } else {
            None
        };
        let mut resampler = StreamResampler::new(track.sample_rate, out_rate)
            .map_err(|e| DecodeFailure::new(FailureKind::Unsupported, e))?;

        let mut decoded: Vec<f32> = Vec::new();
        let mut stereo: Vec<f32> = Vec::new();
        let mut resampled: Vec<f32> = Vec::new();
        let mut consecutive_errors = 0u32;
        let mut decode_errors = 0u32;
        loop {
            if self.cancelled() {
                return Ok(());
            }
            let packet = match track.format.next_packet() {
                Ok(Some(packet)) => packet,
                Ok(None) => break,
                // 截断的文件读到半截包：按结尾处理，能放的都放了
                Err(SymphoniaError::IoError(e)) if e.kind() == io::ErrorKind::UnexpectedEof => break,
                Err(SymphoniaError::ResetRequired) => {
                    return Err(DecodeFailure::new(FailureKind::Unsupported, "音轨参数中途变化"));
                }
                Err(e) => return Err(DecodeFailure::from_symphonia(e, false)),
            };
            if packet.track_id != track.track_id {
                continue;
            }
            let buffer = match track.decoder.decode(&packet) {
                Ok(buffer) => buffer,
                Err(SymphoniaError::DecodeError(_)) => {
                    consecutive_errors += 1;
                    decode_errors += 1;
                    if consecutive_errors >= MAX_CONSECUTIVE_DECODE_ERRORS {
                        return Err(DecodeFailure::new(
                            FailureKind::Corrupt,
                            format!("连续 {consecutive_errors} 个包解码失败"),
                        ));
                    }
                    continue;
                }
                Err(e) => return Err(DecodeFailure::from_symphonia(e, false)),
            };
            consecutive_errors = 0;
            let channels = buffer.spec().channels().count();
            decoded.resize(buffer.samples_interleaved(), 0.0);
            buffer.copy_to_slice_interleaved(&mut decoded);
            let mut frames = &decoded[..];
            if let (Some(target), true) = (seek_target, channels > 0) {
                let count = frames.len() / channels;
                let skip = frames_before_target(&track, &packet, count, target);
                frames = &frames[skip * channels..];
                if skip < count {
                    seek_target = None;
                }
            }
            stereo.clear();
            mix_to_stereo(frames, channels, &mut stereo);
            resampled.clear();
            resampler
                .process(&stereo, &mut resampled)
                .map_err(|e| DecodeFailure::new(FailureKind::Corrupt, e))?;
            if !self.push(&resampled) {
                return Ok(());
            }
        }
        resampled.clear();
        resampler
            .finish(&mut resampled)
            .map_err(|e| DecodeFailure::new(FailureKind::Corrupt, e))?;
        if !self.push(&resampled) {
            return Ok(());
        }
        self.shared.mark_finished();
        if !self.buffered_reported {
            self.buffered_reported = true;
            self.emit(JobEvent::Buffered);
        }
        let frames = self.written;
        self.emit(JobEvent::Finished { frames, decode_errors });
        Ok(())
    }

    /// 写进环形缓冲，满了就等。被取消时返回 false
    fn push(&mut self, mut data: &[f32]) -> bool {
        while !data.is_empty() {
            if self.cancelled() {
                return false;
            }
            let slots = self.producer.slots().min(data.len());
            let n = slots - slots % STEREO;
            if n == 0 {
                std::thread::sleep(BACKPRESSURE_WAIT);
                continue;
            }
            if let Ok(chunk) = self.producer.write_chunk_uninit(n) {
                chunk.fill_from_iter(data[..n].iter().copied());
            }
            data = &data[n..];
            self.written += (n / STEREO) as u64;
            if !self.buffered_reported && self.written >= self.buffered_target {
                self.buffered_reported = true;
                self.emit(JobEvent::Buffered);
            }
        }
        true
    }
}

fn open_track_via(
    open: &mut dyn FnMut() -> io::Result<Box<dyn MediaSource>>,
    ext: Option<&str>,
) -> Result<OpenedTrack, DecodeFailure> {
    let source = open().map_err(DecodeFailure::from_io)?;
    open_track(source, ext)
}

struct SeekResult {
    required_time: f64,
    actual_time: f64,
}

fn seek_once(track: &mut OpenedTrack, mode: SeekMode, seconds: f64) -> Result<SeekResult, DecodeFailure> {
    let seek_seconds = seconds + track.ts_lead;
    let time = Time::try_from_secs_f64(seek_seconds)
        .ok_or_else(|| DecodeFailure::new(FailureKind::Corrupt, format!("定位时间不合法: {seek_seconds}")))?;
    let seeked = track
        .format
        .seek(mode, SeekTo::Time { time, track_id: Some(track.track_id) })
        .map_err(|e| match e {
            SymphoniaError::IoError(e) => DecodeFailure::from_io(e),
            other => DecodeFailure::new(FailureKind::Corrupt, format!("定位失败: {other}")),
        })?;
    track.decoder.reset();
    let to_secs = |ts| track.time_base.and_then(|tb| tb.calc_time(ts).map(|t| t.as_secs_f64()));
    Ok(SeekResult {
        required_time: to_secs(seeked.required_ts).unwrap_or(seek_seconds),
        actual_time: to_secs(seeked.actual_ts).unwrap_or(seek_seconds),
    })
}

/// 原生 MP3 向前定位的第一次回退量（秒）。按目标到结尾的剩余字节估 10%（至少 256 KiB），第二次固定 1 MiB；字节换算成秒用文件平均码率 `duration / byte_len`，不知道时按 320 kbps 估
fn coarse_backoff_seconds(
    attempt: u32,
    target_seconds: f64,
    duration: Option<f64>,
    byte_len: Option<u64>,
) -> f64 {
    let bytes = if attempt == 0 {
        let remaining = match (duration, byte_len) {
            (Some(dur), Some(len)) if dur > 0.0 && len > 0 => {
                let target_byte = ((target_seconds / dur).clamp(0.0, 1.0) * len as f64) as u64;
                len.saturating_sub(target_byte)
            }
            _ => 0,
        };
        (remaining / 10).max(COARSE_FIRST_BACKOFF_MIN_BYTES)
    } else {
        COARSE_SECOND_BACKOFF_BYTES
    };
    let bytes_per_sec = match (duration, byte_len) {
        (Some(dur), Some(len)) if dur > 0.0 && len > 4 => (len - 4) as f64 / dur,
        _ => 40.0 * 1024.0,
    };
    bytes as f64 / bytes_per_sec
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SeekStrategy {
    Accurate,
    Coarse,
}

fn seek_strategy(transport: Transport, seekable: bool, is_native_mp3: bool) -> Result<SeekStrategy, DecodeFailure> {
    if transport == Transport::Network && !seekable {
        return Err(DecodeFailure::new(FailureKind::Unseekable, "来源不支持定位"));
    }
    if transport == Transport::Network && is_native_mp3 {
        Ok(SeekStrategy::Coarse)
    } else {
        Ok(SeekStrategy::Accurate)
    }
}

/// 定位到播放时刻 seconds，返回包时间戳坐标下的目标时刻（秒，后面逐包比对用）。网络 MP3 原生流用 Coarse（symphonia 的 Accurate 会从字节 0 逐帧扫到目标，等于等顺序下载），失败/落点过晚时有界回退重开；本地文件与其它容器保持 Accurate。
fn seek(
    track: &mut OpenedTrack,
    reopen: &mut dyn FnMut() -> io::Result<Box<dyn MediaSource>>,
    ext: Option<&str>,
    transport: Transport,
    seconds: f64,
) -> Result<f64, DecodeFailure> {
    if seek_strategy(transport, track.seekable, track.is_native_mp3)? == SeekStrategy::Accurate {
        return seek_once(track, SeekMode::Accurate, seconds).map(|r| r.required_time);
    }

    let original_target = seconds + track.ts_lead;
    let mut backoff = 0.0;
    let mut last_error = None;
    for attempt in 0..=COARSE_MAX_RETRIES {
        if attempt > 0 {
            let duration = track.duration;
            let byte_len = track.byte_len;
            *track = open_track_via(reopen, ext)?;
            backoff += coarse_backoff_seconds(attempt - 1, seconds, duration, byte_len);
        }
        let target = (seconds - backoff).max(0.0);
        match seek_once(track, SeekMode::Coarse, target) {
            Ok(result) if result.actual_time <= original_target + COARSE_LATE_TOLERANCE_SECONDS => {
                return Ok(original_target);
            }
            Ok(result) => {
                last_error = Some(DecodeFailure::new(
                    FailureKind::Corrupt,
                    format!("定位落点晚于目标 {:.3} 秒", result.actual_time - original_target),
                ));
            }
            Err(error) => last_error = Some(error),
        }
        if attempt == COARSE_MAX_RETRIES {
            break;
        }
    }

    if seconds <= COARSE_ACCURATE_FALLBACK_MAX_START {
        *track = open_track_via(reopen, ext)?;
        return seek_once(track, SeekMode::Accurate, seconds).map(|r| r.required_time);
    }
    Err(last_error.unwrap_or_else(|| DecodeFailure::new(FailureKind::Corrupt, "定位失败")))
}

/// 这一包解出来的 count 帧里，有多少帧落在定位目标之前要丢掉。
/// 不按"定位点到目标差几帧"一次扣：重置后的解码器头一包可能少出帧（vorbis 头一包要拿来叠窗，什么都不出；libopus 适配器重置后会把预跳样本在头一包上再裁一遍），按帧数硬扣会多丢。解出来的帧算作这一包有效时段的末尾那一截，头一包少出的帧就自然对上了
fn frames_before_target(track: &OpenedTrack, packet: &symphonia::core::packet::Packet, count: usize, target: f64) -> usize {
    let rate = f64::from(track.sample_rate);
    let (pts, dur) = match track.time_base {
        Some(tb) => (
            tb.calc_time(packet.pts).map(|t| t.as_secs_f64()).unwrap_or(0.0),
            tb.calc_duration(packet.dur).map(|t| t.as_secs_f64()).unwrap_or(count as f64 / rate),
        ),
        None => (packet.pts.get() as f64 / rate, packet.dur.get() as f64 / rate),
    };
    let buffer_start = pts + (dur - count as f64 / rate).max(0.0);
    let skip = ((target - buffer_start) * rate).round();
    skip.clamp(0.0, count as f64) as usize
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::mpsc;

    pub(crate) fn fixture(name: &str) -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/audio").join(name)
    }

    /// 夹具的参考信号，生成方式见 tests/fixtures/audio/README.md
    pub(crate) const CHIRP_FRAMES: usize = 96_000;
    pub(crate) const CHIRP_SPLIT: usize = 50_021;

    /// 原始扫频的第 from..to 帧，按 16 位量化，与 ffmpeg 生成时的取值一致（差一个最低位以内）
    pub(crate) fn chirp(from: usize, to: usize) -> Vec<f32> {
        (from..to)
            .map(|n| {
                let t = n as f64 / 48000.0;
                let v = 0.5 * (2.0 * std::f64::consts::PI * (150.0 * t + 60.0 * t * t)).sin();
                ((v * 32768.0).round() / 32768.0) as f32
            })
            .collect()
    }

    fn reference(name: &str) -> Vec<f32> {
        if name.starts_with("chirp-a") {
            chirp(0, CHIRP_SPLIT)
        } else {
            chirp(CHIRP_SPLIT, CHIRP_FRAMES)
        }
    }

    /// 把一个夹具整首解进内存（走真实的解码线程与环形缓冲），返回左声道
    pub(crate) fn decode_all(name: &str, start_at: f64, out_rate: u32) -> (Vec<f32>, Vec<JobEvent>) {
        let path = fixture(name);
        let ext = path.extension().map(|e| e.to_string_lossy().into_owned());
        let open: Box<dyn FnMut() -> io::Result<Box<dyn MediaSource>> + Send> =
            Box::new(move || Ok(Box::new(std::fs::File::open(&path)?) as Box<dyn MediaSource>));
        decode_source(open, ext, start_at, out_rate)
    }

    pub(crate) fn decode_source(
        open: Box<dyn FnMut() -> io::Result<Box<dyn MediaSource>> + Send>,
        ext: Option<String>,
        start_at: f64,
        out_rate: u32,
    ) -> (Vec<f32>, Vec<JobEvent>) {
        decode_source_transport(open, ext, start_at, out_rate, Transport::File)
    }

    pub(crate) fn decode_source_transport(
        open: Box<dyn FnMut() -> io::Result<Box<dyn MediaSource>> + Send>,
        ext: Option<String>,
        start_at: f64,
        out_rate: u32,
        transport: Transport,
    ) -> (Vec<f32>, Vec<JobEvent>) {
        let (producer, mut consumer) = rtrb::RingBuffer::new(8192);
        let shared = Arc::new(StreamShared::default());
        let cancel = Arc::new(AtomicBool::new(false));
        let (tx, rx) = mpsc::channel();
        let spec = JobSpec { open, ext, start_at, out_rate, transport };
        let handle = spawn_job(spec, producer, shared.clone(), cancel, Box::new(move |e| {
            let _ = tx.send(e);
        }))
        .unwrap();
        let mut left = Vec::new();
        loop {
            let finished = shared.is_finished();
            let mut got = false;
            while let Ok(l) = consumer.pop() {
                let _r = consumer.pop().unwrap();
                left.push(l);
                got = true;
            }
            if finished && consumer.is_empty() {
                break;
            }
            if handle.is_finished() && consumer.is_empty() && !finished {
                break;
            }
            if !got {
                std::thread::sleep(Duration::from_millis(1));
            }
        }
        handle.join().unwrap();
        (left, rx.try_iter().collect())
    }

    /// needle 在 hay 里最像的起点（只在 ±range 内找），返回相对 expected 的偏移
    pub(crate) fn offset_of(hay: &[f32], needle: &[f32], expected: usize, range: i64) -> i64 {
        let mut best = (0i64, f64::MAX);
        for off in -range..=range {
            let start = expected as i64 + off;
            if start < 0 || start as usize + needle.len() > hay.len() {
                continue;
            }
            let start = start as usize;
            let err: f64 = needle
                .iter()
                .zip(&hay[start..start + needle.len()])
                .map(|(a, b)| f64::from(a - b).powi(2))
                .sum();
            if err < best.1 {
                best = (off, err);
            }
        }
        best.0
    }

    /// start_tolerance 只给有损编码用：opus 的 a 段用 ffmpeg 自带的 libopus 解码，开头同样对在 -1 帧，那是编码端的误差，不是裁剪错位（裁错的话是几百帧的量级，比如 opus 预跳 312 帧被裁两遍）
    fn assert_exact_cut(file: &str, start_tolerance: i64) {
        let reference = reference(file);
        let (decoded, events) = decode_all(file, 0.0, 48000);
        assert!(matches!(events.last(), Some(JobEvent::Finished { decode_errors: 0, .. })), "{file}: {events:?}");
        assert_eq!(decoded.len(), reference.len(), "{file}: 帧数应与切开的原始片段一致");
        let start = offset_of(&decoded, &reference[3000..9000], 3000, 400);
        assert!(start.abs() <= start_tolerance, "{file}: 开头错位 {start}");
        let tail = reference.len() - 7000;
        assert_eq!(offset_of(&decoded, &reference[tail..tail + 6000], tail, 400), 0, "{file}: 结尾错位");
    }

    #[test]
    fn flac_cut_is_sample_exact() {
        assert_exact_cut("chirp-a.flac", 0);
        assert_exact_cut("chirp-b.flac", 0);
    }

    #[test]
    fn mp3_lame_delay_and_padding_are_trimmed() {
        assert_exact_cut("chirp-a.mp3", 0);
        assert_exact_cut("chirp-b.mp3", 0);
    }

    #[test]
    fn vorbis_cut_is_sample_exact() {
        assert_exact_cut("chirp-a.ogg", 0);
    }

    #[test]
    fn opus_pre_skip_is_trimmed_once() {
        assert_exact_cut("chirp-a.opus", 1);
        assert_exact_cut("chirp-b.opus", 1);
    }

    /// webm 里的 opus：开头对得上；结尾填充 symphonia 0.6 不裁（DiscardPadding 没用上，ffmpeg 会裁），这里钉住现状，修好之后改成严格相等
    #[test]
    fn webm_opus_start_is_exact_and_tail_padding_is_known_gap() {
        let reference = reference("chirp-a.webm");
        let (decoded, _) = decode_all("chirp-a.webm", 0.0, 48000);
        assert!(offset_of(&decoded, &reference[3000..9000], 3000, 400).abs() <= 1);
        let extra = decoded.len() as i64 - reference.len() as i64;
        assert!((0..=960).contains(&extra), "结尾多出 {extra} 帧");
    }

    /// 定位：从 0.5123 秒开始解，第一帧就是原始信号在那一刻的样本
    #[test]
    fn seek_is_sample_exact() {
        let reference = chirp(0, CHIRP_SPLIT);
        let target = 0.5123f64;
        let target_frame = (target * 48000.0).round() as usize;
        for file in ["chirp-a.flac", "chirp-a.mp3", "chirp-a.opus", "chirp-a.ogg"] {
            let (decoded, _) = decode_all(file, target, 48000);
            assert_eq!(decoded.len(), reference.len() - target_frame, "{file}: 定位后剩余帧数");
            let needle = &reference[target_frame + 2000..target_frame + 8000];
            let tolerance = if file.ends_with(".opus") { 1 } else { 0 };
            let offset = offset_of(&decoded, needle, 2000, 400);
            assert!(offset.abs() <= tolerance, "{file}: 定位后错位 {offset}");
        }
    }

    /// 两段拼起来与整段原始信号逐样本一致（flac 无损，可以直接比数值）
    #[test]
    fn concatenated_flac_halves_equal_original() {
        let whole = chirp(0, CHIRP_FRAMES);
        let (a, _) = decode_all("chirp-a.flac", 0.0, 48000);
        let (b, _) = decode_all("chirp-b.flac", 0.0, 48000);
        let joined: Vec<f32> = a.into_iter().chain(b).collect();
        assert_eq!(joined.len(), whole.len());
        let worst = joined.iter().zip(&whole).map(|(x, y)| (x - y).abs()).fold(0.0f32, f32::max);
        assert!(worst <= 1.5 / 32768.0, "最大偏差 {worst}");
    }

    #[test]
    fn resampling_keeps_exact_length() {
        // 48k 的夹具转 44.1k：长度按比例取整
        let (decoded, _) = decode_all("chirp-a.flac", 0.0, 44100);
        let expected = (CHIRP_SPLIT as u64 * 44100 + 24000) / 48000;
        assert_eq!(decoded.len() as u64, expected);
    }

    /// 走本地 HTTP 服务边下边解：结果与读文件一样精确，定位也一样（限速让解码追上下载，真的要等数据）
    #[test]
    fn http_source_decodes_and_seeks_exactly() {
        use crate::audio::source::http::tests::{open, serve, ServerConfig};
        let data = std::fs::read(fixture("chirp-a.mp3")).unwrap();
        let server = serve(data, ServerConfig { ranges: true, throttle: Some(Duration::from_millis(3)), ..Default::default() });
        let reference = chirp(0, CHIRP_SPLIT);
        for start_at in [0.0, 0.5123] {
            let resource = open(&server.url, None);
            let open: Box<dyn FnMut() -> io::Result<Box<dyn MediaSource>> + Send> = Box::new(move || {
                Ok(Box::new(resource.reader(Arc::new(AtomicBool::new(false)))?) as Box<dyn MediaSource>)
            });
            let (decoded, events) =
                decode_source_transport(open, Some("mp3".into()), start_at, 48000, Transport::Network);
            assert!(matches!(events.last(), Some(JobEvent::Finished { .. })), "{events:?}");
            let first = (start_at * 48000.0).round() as usize;
            assert_eq!(decoded.len(), reference.len() - first);
            assert_eq!(offset_of(&decoded, &reference[first + 2000..first + 8000], 2000, 400), 0);
        }
    }

    #[test]
    fn garbage_is_reported_as_unsupported() {
        let (_, events) = decode_all("not-audio.mp3", 0.0, 48000);
        match events.last() {
            Some(JobEvent::Failed(f)) => assert_eq!(f.kind, FailureKind::Unsupported, "{f:?}"),
            other => panic!("应当失败: {other:?}"),
        }
    }

    #[test]
    fn missing_file_is_a_source_failure() {
        let (_, events) = decode_all("does-not-exist.flac", 0.0, 48000);
        match events.last() {
            Some(JobEvent::Failed(f)) => assert_eq!(f.kind, FailureKind::Source, "{f:?}"),
            other => panic!("应当失败: {other:?}"),
        }
    }

    /// ogg 里的 opus 时长不能把预跳样本算进去（解复用器报的帧数含着它）
    #[test]
    fn opus_duration_excludes_pre_skip() {
        let (_, events) = decode_all("chirp-a.opus", 0.0, 48000);
        let Some(JobEvent::Probed { duration: Some(d), .. }) = events.first() else {
            panic!("{events:?}");
        };
        assert!((d - CHIRP_SPLIT as f64 / 48000.0).abs() < 1e-9, "时长 {d}");
    }

    #[test]
    fn events_are_ordered_probed_buffered_finished() {
        let (_, events) = decode_all("chirp-a.flac", 0.0, 48000);
        let frames = CHIRP_SPLIT as u64;
        assert!(matches!(events[0], JobEvent::Probed { sample_rate: 48000, duration: Some(d), .. } if (d - frames as f64 / 48000.0).abs() < 1e-9));
        assert!(matches!(events[1], JobEvent::Buffered));
        assert!(matches!(events[2], JobEvent::Finished { frames: f, decode_errors: 0 } if f == frames));
    }

    #[test]
    fn seek_strategy_matrix() {
        assert_eq!(seek_strategy(Transport::File, true, true).unwrap(), SeekStrategy::Accurate);
        assert_eq!(seek_strategy(Transport::File, false, true).unwrap(), SeekStrategy::Accurate);
        assert_eq!(seek_strategy(Transport::Network, true, true).unwrap(), SeekStrategy::Coarse);
        assert_eq!(seek_strategy(Transport::Network, true, false).unwrap(), SeekStrategy::Accurate);
        assert_eq!(
            seek_strategy(Transport::Network, false, false).unwrap_err().kind,
            FailureKind::Unseekable
        );
    }

    #[test]
    fn coarse_backoff_steps_are_bounded() {
        // 1000 秒、100 MB（100 KB/s）；目标在 50%：剩余 50 MB，第一次回退 5 MB -> 50 秒
        let first = coarse_backoff_seconds(0, 500.0, Some(1000.0), Some(100_000_000));
        assert!((first - 50.0).abs() < 0.01, "first={first}");
        // 剩余不足 2.5 MB 时至少回退 256 KiB（256 KiB / 100 KB/s = 2.62144 秒）
        let small = coarse_backoff_seconds(0, 995.0, Some(1000.0), Some(100_000_000));
        assert!((small - 2.62144).abs() < 0.01, "small={small}");
        // 第二次固定 1 MiB -> 10.48576 秒
        let second = coarse_backoff_seconds(1, 500.0, Some(1000.0), Some(100_000_000));
        assert!((second - 10.48576).abs() < 0.01, "second={second}");
    }

    /// 网络 MP3 向前定位必须是 Coarse：定位请求的 Range 起点落在目标附近，而不是从 0 重来
    #[test]
    fn http_mp3_coarse_seek_jumps_near_target() {
        use crate::audio::source::http::tests::{open, serve, ServerConfig};
        let raw = std::fs::read(fixture("chirp-a.mp3")).unwrap();
        assert_eq!(&raw[..3], b"ID3");
        let tag_len = 10 + ((usize::from(raw[6]) << 21) | (usize::from(raw[7]) << 14) | (usize::from(raw[8]) << 7) | usize::from(raw[9]));
        let mut data = Vec::new();
        for _ in 0..100 {
            data.extend_from_slice(&raw[tag_len..]);
        }
        let total = data.len() as u64;
        let server = serve(data, ServerConfig { ranges: true, ..Default::default() });
        // 主连接只允许下开头 100 KB，之后 seek 目标必须靠搬家请求才能拿到
        let resource = open(&server.url, Some(100_000));
        let cancel = Arc::new(AtomicBool::new(false));
        let mut open = {
            let resource = resource.clone();
            let cancel = cancel.clone();
            move || Ok(Box::new(resource.reader(cancel.clone())?) as Box<dyn MediaSource>)
        };
        let source = open().unwrap();
        let mut track = open_track(source, Some("mp3")).unwrap();
        assert!(track.is_native_mp3);
        assert!(track.seekable);
        assert_eq!(track.byte_len, Some(total));
        let duration = track.duration.expect("fixture has Xing duration");
        let target = 0.5123f64;
        let expected_start = (target / duration).clamp(0.0, 1.0) * total as f64;
        seek(&mut track, &mut open, Some("mp3"), Transport::Network, target).unwrap();
        let log = server.log.lock().unwrap().clone();
        let starts: Vec<u64> = log
            .iter()
            .filter_map(|entry| entry.split_once('-').and_then(|(start, _)| start.parse::<u64>().ok()))
            .collect();
        let jumped = starts.iter().copied().any(|start| start > 1_000_000);
        assert!(jumped, "Coarse 定位应把主连接搬到目标附近，实际请求: {log:?}");
        let closest = starts
            .iter()
            .min_by_key(|&&s| (s as i128 - expected_start as i128).abs())
            .copied()
            .unwrap();
        assert!(
            (closest as f64 - expected_start).abs() < 400_000.0,
            "最近请求 {closest} 应接近估算 {expected_start:.0}: {log:?}"
        );
    }

    #[test]
    fn http_unseekable_mp3_rejects_forward_seek() {
        use crate::audio::source::http::tests::{open, serve, ServerConfig};
        let data = std::fs::read(fixture("chirp-a.mp3")).unwrap();
        let server = serve(data, ServerConfig { ranges: false, ..Default::default() });
        let resource = open(&server.url, None);
        let cancel = Arc::new(AtomicBool::new(false));
        let mut open = {
            let resource = resource.clone();
            let cancel = cancel.clone();
            move || Ok(Box::new(resource.reader(cancel.clone())?) as Box<dyn MediaSource>)
        };
        let source = open().unwrap();
        let mut track = open_track(source, Some("mp3")).unwrap();
        assert!(!track.seekable);
        let err = seek(&mut track, &mut open, Some("mp3"), Transport::Network, 0.3).unwrap_err();
        assert_eq!(err.kind, FailureKind::Unseekable);
    }

    /// 不可定位网络源带 start_at>0 起播：不静默顺序扫到目标，报 SeekRejected(position=0) 并从 0 开始解
    #[test]
    fn http_unseekable_forward_start_plays_from_zero_and_reports_rejection() {
        use crate::audio::source::http::tests::{open, serve, ServerConfig};
        let data = std::fs::read(fixture("chirp-a.mp3")).unwrap();
        let server = serve(data, ServerConfig { ranges: false, ..Default::default() });
        let resource = open(&server.url, None);
        let cancel = Arc::new(AtomicBool::new(false));
        let open: Box<dyn FnMut() -> io::Result<Box<dyn MediaSource>> + Send> = {
            let resource = resource.clone();
            let cancel = cancel.clone();
            Box::new(move || Ok(Box::new(resource.reader(cancel.clone())?) as Box<dyn MediaSource>))
        };
        let (decoded, events) =
            decode_source_transport(open, Some("mp3".into()), 0.3, 48000, Transport::Network);
        assert!(
            matches!(events.first(), Some(JobEvent::Probed { seekable: false, .. })),
            "{events:?}"
        );
        assert!(
            events
                .iter()
                .any(|event| matches!(event, JobEvent::SeekRejected { position, reason } if *position == 0.0 && reason == "unseekable")),
            "{events:?}"
        );
        let reference = chirp(0, CHIRP_SPLIT);
        assert_eq!(decoded.len(), reference.len(), "应从头播完整首而不是从 0.3 秒起");
        assert_eq!(offset_of(&decoded, &reference[3000..9000], 3000, 400), 0);
    }
}
