//! 输出回调里跑的那部分：把各段（每次播放一段）的样本按时间线拼起来写给声卡。
//!
//! 这是整个引擎唯一的实时代码，跑在系统音频线程上，规矩是：不拿锁、不写日志、不分配也不释放内存、不做任何 IO。
//! 引擎线程发来的指令走 cmds 无锁队列；要通知引擎的事走 events 无锁队列；用完的段塞进 garbage 队列，由引擎线程去释放（释放会走分配器，分配器里有锁）。唯一的例外是 garbage 队列满了（引擎线程卡住了）只能就地释放，见 Renderer::discard。
//!
//! 时间线上同一时刻最多三段：
//! current 是当前这首；next 是预排好的下一首，current 放到最后一个样本时紧接着从它的第一个样本开始，中间不插任何东西，这就是无缝衔接；outgoing 是手动切歌时还在淡出的上一首，它淡完之前 current 不出声（先淡出再淡入，两首不重叠）。
//!
//! 淡入淡出只改增益，不改状态：暂停淡出期间 audible 仍为真，淡到零才真正停下并发 Paused。
//! 开着淡入淡出时自然放完也淡：每段放完前最后一次淡出时长按剩余帧数淡到零，衔接过去的下一首从零淡入，样本照样首尾相接。

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use super::convert::STEREO;

pub(crate) type PlaybackId = u64;

/// 回调一次最多处理的帧数，超过就分块。暂存区按它预分配，回调里不再分配
const SCRATCH_FRAMES: usize = 4096;

/// 事件队列至少留这么多空位给关键事件（开始、结束、衔接），位置事件在空位不够时直接不发
const EVENT_SLOTS_RESERVED: usize = 64;

/// 解码线程写、回调读的那一份：样本环形缓冲加一个"写完了"标记
pub(crate) struct VoiceStream {
    consumer: rtrb::Consumer<f32>,
    shared: Arc<StreamShared>,
}

impl VoiceStream {
    pub(crate) fn new(consumer: rtrb::Consumer<f32>, shared: Arc<StreamShared>) -> Box<Self> {
        Box::new(Self { consumer, shared })
    }
}

/// 解码线程写完最后一个样本之后才置位。回调先读这个标记再看缓冲空不空，两者都成立才算这一段真的放完了，顺序反过来会把"刚好读空、解码线程还在写"误判成放完
#[derive(Default)]
pub(crate) struct StreamShared {
    finished: AtomicBool,
}

impl StreamShared {
    pub(crate) fn mark_finished(&self) {
        self.finished.store(true, Ordering::Release);
    }

    pub(crate) fn is_finished(&self) -> bool {
        self.finished.load(Ordering::Acquire)
    }
}

/// 回调里的一段。字段只有回调线程碰；交给回调之前由引擎线程用 Voice::new 建好
pub(crate) struct Voice {
    id: PlaybackId,
    /// 每次定位换一条样本流就加一，位置事件带着它，引擎据此分清这些帧数是从哪个起点算的
    epoch: u32,
    stream: Box<VoiceStream>,
    /// 当前这条样本流已经送出去的帧数
    frames_out: u64,
    /// 引擎要它出声（暂停淡出期间也为真，淡到零才变假）
    audible: bool,
    gain: f32,
    ramp: Option<Ramp>,
    /// 已经送出过第一帧
    started: bool,
    /// 在等缓冲攒够再出声（开头预充、欠载恢复、定位之后）
    stalled: bool,
    /// 这次等待是换了样本流（定位、重建输出）造成的，按开头预充的量等，不按欠载恢复的量
    refill: bool,
    stalled_frames: u64,
    underrun_reported: bool,
    ended: bool,
    /// 放完前的淡出要走多少帧：第一次看到解码写完时定下（剩余帧数与一次淡出取小），之后每帧增益 = 剩余帧数 / 它。
    /// 写完时剩得比一次淡出还少（网络慢、解码刚跟上）就按剩下的淡完，不从满增益直接跳到半截
    tail_len: Option<u32>,
}

impl Voice {
    pub(crate) fn new(id: PlaybackId, epoch: u32, stream: Box<VoiceStream>) -> Box<Self> {
        Box::new(Self {
            id,
            epoch,
            stream,
            frames_out: 0,
            audible: false,
            gain: 1.0,
            ramp: None,
            started: false,
            stalled: true,
            refill: false,
            stalled_frames: 0,
            underrun_reported: false,
            ended: false,
            tail_len: None,
        })
    }

    /// 预载的样本流建的时候还不知道会被哪次播放接管，接管时换上那次播放的 id。只在交给回调之前调用
    pub(crate) fn set_id(&mut self, id: PlaybackId) {
        self.id = id;
    }

    /// 重建输出后接着放的那一段：已经出过声了，不再报 Started，欠载照常报
    pub(crate) fn mark_started(&mut self) {
        self.started = true;
        self.refill = true;
    }

    fn current_gain(&self) -> f32 {
        match &self.ramp {
            Some(r) => r.value(),
            None => self.gain,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RampDone {
    Nothing,
    /// 淡到头就真正暂停
    Pause,
    /// 淡到头就把这一段丢掉（手动切歌时的上一首、带淡出的停止）
    Retire,
}

#[derive(Clone, Copy, Debug)]
struct Ramp {
    from: f32,
    to: f32,
    len: u32,
    pos: u32,
    done: RampDone,
}

impl Ramp {
    fn value(&self) -> f32 {
        if self.len == 0 {
            return self.to;
        }
        self.from + (self.to - self.from) * (self.pos as f32 / self.len as f32)
    }

    fn remaining(&self) -> usize {
        (self.len - self.pos) as usize
    }
}

/// 引擎线程发给回调的指令。带 id 的指令只作用于 id 对得上的那一段，过时的指令自然落空
pub(crate) enum RenderCmd {
    /// 换上新的当前段。旧的当前段直接丢；还在淡出的上一首不动，新段等它淡完才出声
    Play { voice: Box<Voice>, auto_start: bool, fade_in: bool },
    /// fade 为真且这一段正在出声时淡出后再停；否则当场停。还没出声的段只是记下不出声（就绪即停）
    Pause { id: PlaybackId, fade: bool },
    /// 暂停淡出途中收到就从当前增益淡回去；已停的从静音开始出声，fade 为真时淡入
    Resume { id: PlaybackId, fade: bool },
    /// 定位：换一条从新位置解码的样本流
    ReplaceStream { id: PlaybackId, epoch: u32, stream: Box<VoiceStream> },
    /// fade 为真且当前段正在出声时淡出后丢掉；否则当场丢。预排的下一首一律丢。不带淡出时连还在淡出的上一首也当场掐掉
    Stop { fade: bool },
    /// 预排或撤销无缝衔接的下一首
    ArmNext(Option<Box<Voice>>),
    /// 只作用于 id 对得上的段（当前、预排、淡出中的都查），出错时用
    Remove { id: PlaybackId },
    SetVolume(f32),
    /// 淡入淡出开关。回调自己只在没有指令的地方看它：放完前最后一段淡不淡出、拼接点上下一首淡不淡入；其余淡不淡由指令带过来。关掉时正在走的渐变当场走到头
    SetFade(bool),
}

/// 回调发给引擎线程的事
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RenderEvent {
    /// 这一段送出了第一帧
    Started { id: PlaybackId, epoch: u32 },
    /// 出声途中缓冲见底超过一小段时间
    Underrun { id: PlaybackId },
    Recovered { id: PlaybackId },
    /// 暂停真正生效（淡出的话是淡完那一刻）
    Paused { id: PlaybackId, epoch: u32, frames: u64 },
    /// 放完了，而且没有预排的下一首
    Ended { id: PlaybackId, epoch: u32, frames: u64 },
    /// 越过拼接点：from 的最后一个样本之后紧接着是 to 的第一个样本
    Advanced { from: PlaybackId, to: PlaybackId },
    /// 每次回调结束时报一次当前段的进度。audible 是此刻真的在出声；active 是还有段要出声（在等缓冲的、正在淡出的上一首也算），引擎靠它判断能不能把输出流停掉
    Position { id: PlaybackId, epoch: u32, frames: u64, audible: bool, active: bool },
}

/// 回调交还给引擎线程释放的东西
pub(crate) enum Garbage {
    Voice(#[allow(dead_code)] Box<Voice>),
    Stream(#[allow(dead_code)] Box<VoiceStream>),
}

/// 新段开始出声前至少攒这么多毫秒（解码完了不够也放）。本地文件解这么点只要一两毫秒，预载过的早就攒够了
const START_PREFILL_MS: u32 = 100;
/// 欠载之后至少攒回这么多毫秒再出声，免得网络慢时一卡一卡
const RESUME_PREFILL_MS: u32 = 300;
/// 出声途中缓冲见底超过这么多毫秒才报欠载
const UNDERRUN_REPORT_MS: u32 = 150;

#[derive(Clone, Copy, Debug)]
pub(crate) struct RenderConfig {
    pub fade_frames: u32,
    pub start_frames: usize,
    pub resume_frames: usize,
    pub underrun_report_frames: u64,
}

impl RenderConfig {
    pub(crate) fn for_rate(rate: u32, fade_ms: u32) -> Self {
        let ms = |v: u32| (u64::from(rate) * u64::from(v) / 1000) as usize;
        Self {
            fade_frames: ms(fade_ms) as u32,
            start_frames: ms(START_PREFILL_MS),
            resume_frames: ms(RESUME_PREFILL_MS),
            underrun_report_frames: ms(UNDERRUN_REPORT_MS) as u64,
        }
    }
}

/// 引擎线程那一头
pub(crate) struct RendererLink {
    pub cmds: rtrb::Producer<RenderCmd>,
    pub events: rtrb::Consumer<RenderEvent>,
    pub garbage: rtrb::Consumer<Garbage>,
}

const CMD_QUEUE: usize = 256;
const EVENT_QUEUE: usize = 1024;
const GARBAGE_QUEUE: usize = 256;

pub(crate) fn renderer(config: RenderConfig) -> (Renderer, RendererLink) {
    let (cmd_tx, cmd_rx) = rtrb::RingBuffer::new(CMD_QUEUE);
    let (event_tx, event_rx) = rtrb::RingBuffer::new(EVENT_QUEUE);
    let (garbage_tx, garbage_rx) = rtrb::RingBuffer::new(GARBAGE_QUEUE);
    (
        Renderer {
            cmds: cmd_rx,
            events: event_tx,
            garbage: garbage_tx,
            config,
            current: None,
            outgoing: None,
            next: None,
            volume: 1.0,
            volume_target: 1.0,
            fade_enabled: false,
            scratch: vec![0.0; SCRATCH_FRAMES * STEREO],
        },
        RendererLink { cmds: cmd_tx, events: event_rx, garbage: garbage_rx },
    )
}

/// 一段在本次渲染里停下的原因
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Halt {
    /// 写满了
    Full,
    /// 不出声、在等缓冲：剩下的部分保持静音
    Idle,
    /// 样本流放完了
    Eof,
    /// 暂停淡出淡到头
    Paused,
    /// 退场淡出淡到头
    Retired,
}

pub(crate) struct Renderer {
    cmds: rtrb::Consumer<RenderCmd>,
    events: rtrb::Producer<RenderEvent>,
    garbage: rtrb::Producer<Garbage>,
    config: RenderConfig,
    current: Option<Box<Voice>>,
    outgoing: Option<Box<Voice>>,
    next: Option<Box<Voice>>,
    volume: f32,
    volume_target: f32,
    fade_enabled: bool,
    scratch: Vec<f32>,
}

impl Renderer {
    /// 填满一块设备缓冲。channels 是设备声道数：双声道直写，单声道取平均，更多声道把左右放进前两路、其余静音
    pub(crate) fn render(&mut self, out: &mut [f32], channels: usize) {
        self.drain_cmds();
        let channels = channels.max(1);
        let frames = out.len() / channels;
        let mut done = 0;
        while done < frames {
            let n = (frames - done).min(SCRATCH_FRAMES);
            self.scratch[..n * STEREO].fill(0.0);
            self.render_stereo(n);
            self.write_device_frames(&mut out[done * channels..(done + n) * channels], channels, n);
            done += n;
        }
        self.report_position();
    }

    fn write_device_frames(&mut self, out: &mut [f32], channels: usize, frames: usize) {
        // 音量在这一块里线性过渡到目标值，避免拖音量条时出现台阶声
        let start = self.volume;
        let step = (self.volume_target - start) / frames.max(1) as f32;
        for i in 0..frames {
            let v = start + step * (i + 1) as f32;
            let l = self.scratch[i * STEREO] * v;
            let r = self.scratch[i * STEREO + 1] * v;
            let frame = &mut out[i * channels..(i + 1) * channels];
            match channels {
                1 => frame[0] = (l + r) * 0.5,
                _ => {
                    frame[0] = l;
                    frame[1] = r;
                    for s in &mut frame[2..] {
                        *s = 0.0;
                    }
                }
            }
        }
        self.volume = self.volume_target;
    }

    fn render_stereo(&mut self, frames: usize) {
        let config = self.config;
        let fade = self.fade_enabled && config.fade_frames > 0;
        let mut cursor = 0;
        if let Some(outgoing) = self.outgoing.as_mut() {
            let (written, halt) = render_voice(outgoing, &mut self.scratch[..frames * STEREO], &config, fade, &mut self.events);
            if halt == Halt::Full {
                // 上一首还在淡出，这一块全归它，当前段接着等
                return;
            }
            // 淡完、放完或者缓冲见底：都不值得再等，退场
            cursor = written;
            if let Some(voice) = self.outgoing.take() {
                self.discard(Garbage::Voice(voice));
            }
        }
        while cursor < frames {
            let Some(current) = self.current.as_mut() else {
                break;
            };
            let (written, halt) =
                render_voice(current, &mut self.scratch[cursor * STEREO..frames * STEREO], &config, fade, &mut self.events);
            cursor += written;
            match halt {
                Halt::Full | Halt::Idle => break,
                Halt::Paused => {
                    let event = RenderEvent::Paused { id: current.id, epoch: current.epoch, frames: current.frames_out };
                    self.emit(event);
                    break;
                }
                Halt::Retired => {
                    // 当前段不会挂 Retire 渐变，防御性地当作丢弃
                    if let Some(voice) = self.current.take() {
                        self.discard(Garbage::Voice(voice));
                    }
                    break;
                }
                Halt::Eof => {
                    if let Some(mut next) = self.next.take() {
                        // 拼接点：下一首紧接着开始，有多少放多少，不等预充。开着淡入淡出就从零淡入（上一首放完前已经淡到底了），只动增益，样本照样首尾相接
                        let from = current.id;
                        next.audible = true;
                        next.started = true;
                        next.stalled = false;
                        if fade {
                            next.gain = 0.0;
                            next.ramp = Some(Ramp { from: 0.0, to: 1.0, len: config.fade_frames, pos: 0, done: RampDone::Nothing });
                        } else {
                            next.gain = 1.0;
                            next.ramp = None;
                        }
                        let to = next.id;
                        if let Some(old) = self.current.replace(next) {
                            self.discard(Garbage::Voice(old));
                        }
                        self.emit(RenderEvent::Advanced { from, to });
                        continue;
                    }
                    current.ended = true;
                    current.audible = false;
                    current.ramp = None;
                    let event = RenderEvent::Ended { id: current.id, epoch: current.epoch, frames: current.frames_out };
                    self.emit(event);
                    break;
                }
            }
        }
    }

    fn drain_cmds(&mut self) {
        while let Ok(cmd) = self.cmds.pop() {
            self.apply(cmd);
        }
    }

    fn apply(&mut self, cmd: RenderCmd) {
        let fade_frames = self.config.fade_frames;
        match cmd {
            RenderCmd::Play { mut voice, auto_start, fade_in } => {
                if let Some(next) = self.next.take() {
                    self.discard(Garbage::Voice(next));
                }
                voice.audible = auto_start;
                voice.stalled = true;
                if fade_in && fade_frames > 0 {
                    voice.gain = 0.0;
                    voice.ramp = Some(Ramp { from: 0.0, to: 1.0, len: fade_frames, pos: 0, done: RampDone::Nothing });
                } else {
                    voice.gain = 1.0;
                    voice.ramp = None;
                }
                if let Some(old) = self.current.replace(voice) {
                    self.discard(Garbage::Voice(old));
                }
            }
            RenderCmd::Pause { id, fade } => {
                let Some(voice) = self.current.as_mut().filter(|v| v.id == id) else {
                    return;
                };
                if voice.ended || !voice.audible {
                    return;
                }
                if fade && voice.started && !voice.stalled && fade_frames > 0 {
                    let g = voice.current_gain();
                    let len = (fade_frames as f32 * g).round() as u32;
                    voice.gain = g;
                    voice.ramp = Some(Ramp { from: g, to: 0.0, len, pos: 0, done: RampDone::Pause });
                } else {
                    voice.audible = false;
                    voice.ramp = None;
                    let event = RenderEvent::Paused { id: voice.id, epoch: voice.epoch, frames: voice.frames_out };
                    self.emit(event);
                }
            }
            RenderCmd::Resume { id, fade } => {
                let Some(voice) = self.current.as_mut().filter(|v| v.id == id) else {
                    return;
                };
                if voice.ended {
                    return;
                }
                if voice.ramp.is_some_and(|r| r.done == RampDone::Pause) {
                    // 撤回暂停淡出：从当前增益淡回去，引擎一直在响，不重新起播
                    let g = voice.current_gain();
                    let len = (fade_frames as f32 * (1.0 - g)).round() as u32;
                    voice.gain = g;
                    voice.ramp = Some(Ramp { from: g, to: 1.0, len, pos: 0, done: RampDone::Nothing });
                    return;
                }
                if voice.audible {
                    return;
                }
                voice.audible = true;
                voice.stalled = true;
                if fade && fade_frames > 0 {
                    voice.gain = 0.0;
                    voice.ramp = Some(Ramp { from: 0.0, to: 1.0, len: fade_frames, pos: 0, done: RampDone::Nothing });
                } else {
                    voice.gain = 1.0;
                    voice.ramp = None;
                }
            }
            RenderCmd::ReplaceStream { id, epoch, stream } => {
                let Some(voice) = self.current.as_mut().filter(|v| v.id == id) else {
                    // 这一段已经不在了，新流原样还回去释放
                    self.discard(Garbage::Stream(stream));
                    return;
                };
                let old = std::mem::replace(&mut voice.stream, stream);
                voice.epoch = epoch;
                voice.frames_out = 0;
                voice.stalled = true;
                voice.refill = true;
                voice.stalled_frames = 0;
                voice.ended = false;
                voice.tail_len = None;
                self.discard(Garbage::Stream(old));
            }
            RenderCmd::Stop { fade } => {
                if let Some(next) = self.next.take() {
                    self.discard(Garbage::Voice(next));
                }
                if !fade {
                    if let Some(outgoing) = self.outgoing.take() {
                        self.discard(Garbage::Voice(outgoing));
                    }
                }
                let Some(mut voice) = self.current.take() else {
                    return;
                };
                let audible_now = voice.audible && voice.started && !voice.stalled && !voice.ended;
                if fade && audible_now && fade_frames > 0 {
                    let g = voice.current_gain();
                    let len = (fade_frames as f32 * g).round() as u32;
                    voice.gain = g;
                    voice.ramp = Some(Ramp { from: g, to: 0.0, len, pos: 0, done: RampDone::Retire });
                    if let Some(previous) = self.outgoing.replace(voice) {
                        self.discard(Garbage::Voice(previous));
                    }
                } else {
                    self.discard(Garbage::Voice(voice));
                }
            }
            RenderCmd::ArmNext(voice) => {
                let old = std::mem::replace(&mut self.next, voice);
                if let Some(old) = old {
                    self.discard(Garbage::Voice(old));
                }
            }
            RenderCmd::Remove { id } => {
                let mut removed: [Option<Box<Voice>>; 3] = [None, None, None];
                for (i, slot) in [&mut self.current, &mut self.next, &mut self.outgoing].into_iter().enumerate() {
                    if slot.as_ref().is_some_and(|v| v.id == id) {
                        removed[i] = slot.take();
                    }
                }
                for voice in removed.into_iter().flatten() {
                    self.discard(Garbage::Voice(voice));
                }
            }
            RenderCmd::SetVolume(v) => self.volume_target = v.clamp(0.0, 1.0),
            RenderCmd::SetFade(enabled) => {
                self.fade_enabled = enabled;
                if !enabled {
                    if let Some(outgoing) = self.outgoing.take() {
                        self.discard(Garbage::Voice(outgoing));
                    }
                    if let Some(voice) = self.current.as_mut() {
                        if let Some(ramp) = voice.ramp.take() {
                            voice.gain = ramp.to;
                            if ramp.done == RampDone::Pause {
                                voice.audible = false;
                                let event = RenderEvent::Paused { id: voice.id, epoch: voice.epoch, frames: voice.frames_out };
                                self.emit(event);
                            }
                        }
                    }
                }
            }
        }
    }

    fn report_position(&mut self) {
        let Some(voice) = self.current.as_ref() else {
            return;
        };
        if self.events.slots() <= EVENT_SLOTS_RESERVED {
            return;
        }
        let event = RenderEvent::Position {
            id: voice.id,
            epoch: voice.epoch,
            frames: voice.frames_out,
            audible: voice.audible && voice.started && !voice.stalled,
            active: (voice.audible && !voice.ended) || self.outgoing.is_some(),
        };
        let _ = self.events.push(event);
    }

    fn emit(&mut self, event: RenderEvent) {
        // 队列满只可能是引擎线程卡死，那时这条事件丢了也没人处理
        let _ = self.events.push(event);
    }

    fn discard(&mut self, garbage: Garbage) {
        if let Err(rtrb::PushError::Full(garbage)) = self.garbage.push(garbage) {
            // 回收队列满了只能就地释放；引擎线程正常时每几毫秒清一次，走不到这里
            drop(garbage);
        }
    }
}

/// 让一段往 out（交错立体声）里写，直到写满、停下或放完。返回写了多少帧和停下的原因。
/// tail_fade 为真时放完前最后一次淡出时长淡到零（见 Voice::tail_len）
fn render_voice(
    voice: &mut Voice,
    out: &mut [f32],
    config: &RenderConfig,
    tail_fade: bool,
    events: &mut rtrb::Producer<RenderEvent>,
) -> (usize, Halt) {
    let want = out.len() / STEREO;
    let mut written = 0;
    if !voice.audible || voice.ended {
        return (0, Halt::Idle);
    }
    loop {
        if written == want {
            return (written, Halt::Full);
        }
        // 先读"写完了"再看缓冲，见 StreamShared
        let finished = voice.stream.shared.is_finished();
        let available = voice.stream.consumer.slots() / STEREO;
        if voice.stalled {
            let need = if voice.started && !voice.refill { config.resume_frames } else { config.start_frames };
            if available >= need || (finished && available > 0) {
                voice.stalled = false;
                voice.refill = false;
                voice.stalled_frames = 0;
                if voice.underrun_reported {
                    voice.underrun_reported = false;
                    let _ = events.push(RenderEvent::Recovered { id: voice.id });
                }
            } else if finished && available == 0 {
                voice.stalled = false;
                return (written, Halt::Eof);
            } else {
                voice.stalled_frames += (want - written) as u64;
                if voice.started && !voice.underrun_reported && voice.stalled_frames >= config.underrun_report_frames {
                    voice.underrun_reported = true;
                    let _ = events.push(RenderEvent::Underrun { id: voice.id });
                }
                return (written, Halt::Idle);
            }
        }
        if available == 0 {
            if finished {
                return (written, Halt::Eof);
            }
            voice.stalled = true;
            continue;
        }
        let mut n = available.min(want - written);
        if let Some(ramp) = &voice.ramp {
            n = n.min(ramp.remaining().max(1));
        }
        // 写完了的话缓冲里剩的就是这一段的全部，离结尾还有几帧是确定的
        let tail = if tail_fade && finished {
            let len = *voice.tail_len.get_or_insert(config.fade_frames.min(available as u32));
            Some(Tail { left: available, len })
        } else {
            None
        };
        copy_with_gain(voice, &mut out[written * STEREO..(written + n) * STEREO], n, tail);
        if !voice.started {
            voice.started = true;
            let _ = events.push(RenderEvent::Started { id: voice.id, epoch: voice.epoch });
        }
        voice.frames_out += n as u64;
        written += n;
        if let Some(ramp) = voice.ramp {
            if ramp.pos >= ramp.len {
                voice.ramp = None;
                voice.gain = ramp.to;
                match ramp.done {
                    RampDone::Nothing => {}
                    RampDone::Pause => {
                        voice.audible = false;
                        return (written, Halt::Paused);
                    }
                    RampDone::Retire => return (written, Halt::Retired),
                }
            }
        }
    }
}

/// 放完前那段淡出：这一块的第一帧离结尾还有 left 帧（含它自己），淡出总长 len 帧
#[derive(Clone, Copy)]
struct Tail {
    left: usize,
    len: u32,
}

/// 增益 = 渐变（或静态增益）× 放完前的淡出。两者相乘，所以暂停、淡入撞上结尾时各走各的，不用互相协调
fn copy_with_gain(voice: &mut Voice, out: &mut [f32], frames: usize, tail: Option<Tail>) {
    let Ok(chunk) = voice.stream.consumer.read_chunk(frames * STEREO) else {
        return;
    };
    let (first, second) = chunk.as_slices();
    for (i, (&s, slot)) in first.iter().chain(second.iter()).zip(out.iter_mut()).enumerate() {
        let gain = match voice.ramp.as_mut() {
            Some(ramp) => {
                let g = ramp.value();
                // 每帧推进一次（左右两个样本共用同一个增益）
                if i % STEREO == STEREO - 1 && ramp.pos < ramp.len {
                    ramp.pos += 1;
                }
                g
            }
            None => voice.gain,
        };
        let tail_gain = tail.map_or(1.0, |t| ((t.left - i / STEREO) as f32 / t.len as f32).min(1.0));
        *slot = s * gain * tail_gain;
    }
    chunk.commit_all();
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 测试里用很小的帧数，读起来直观
    fn config() -> RenderConfig {
        RenderConfig { fade_frames: 10, start_frames: 4, resume_frames: 6, underrun_report_frames: 5 }
    }

    struct Feed {
        producer: rtrb::Producer<f32>,
        shared: Arc<StreamShared>,
    }

    impl Feed {
        /// 写入 frames 帧，左右声道都是 value 起每帧加 step
        fn push_ramp(&mut self, start: f32, step: f32, frames: usize) {
            for i in 0..frames {
                let v = start + step * i as f32;
                self.producer.push(v).unwrap();
                self.producer.push(v).unwrap();
            }
        }
        fn push_const(&mut self, value: f32, frames: usize) {
            self.push_ramp(value, 0.0, frames);
        }
        fn finish(&self) {
            self.shared.mark_finished();
        }
    }

    fn voice(id: PlaybackId) -> (Box<Voice>, Feed) {
        let (producer, consumer) = rtrb::RingBuffer::new(4096);
        let shared = Arc::new(StreamShared::default());
        let stream = VoiceStream::new(consumer, shared.clone());
        (Voice::new(id, 0, stream), Feed { producer, shared })
    }

    fn stream() -> (Box<VoiceStream>, Feed) {
        let (producer, consumer) = rtrb::RingBuffer::new(4096);
        let shared = Arc::new(StreamShared::default());
        (VoiceStream::new(consumer, shared.clone()), Feed { producer, shared })
    }

    struct Harness {
        renderer: Renderer,
        link: RendererLink,
    }

    impl Harness {
        fn new() -> Self {
            let (renderer, link) = renderer(config());
            Self { renderer, link }
        }
        fn send(&mut self, cmd: RenderCmd) {
            assert!(self.link.cmds.push(cmd).is_ok());
        }
        /// 渲染 frames 帧，返回左声道
        fn render(&mut self, frames: usize) -> Vec<f32> {
            let mut out = vec![9.0; frames * 2];
            self.renderer.render(&mut out, 2);
            out.iter().step_by(2).copied().collect()
        }
        /// 取出事件，丢掉位置事件
        fn events(&mut self) -> Vec<RenderEvent> {
            let mut list = Vec::new();
            while let Ok(e) = self.link.events.pop() {
                if !matches!(e, RenderEvent::Position { .. }) {
                    list.push(e);
                }
            }
            list
        }
        fn last_position(&mut self) -> Option<RenderEvent> {
            let mut last = None;
            while let Ok(e) = self.link.events.pop() {
                if matches!(e, RenderEvent::Position { .. }) {
                    last = Some(e);
                }
            }
            last
        }
    }

    #[test]
    fn plays_after_prefill_and_reports_started_once() {
        let mut h = Harness::new();
        let (v, mut feed) = voice(1);
        h.send(RenderCmd::Play { voice: v, auto_start: true, fade_in: false });
        feed.push_const(0.5, 3);
        assert_eq!(h.render(4), vec![0.0; 4], "不够预充量时不出声");
        feed.push_const(0.5, 5);
        assert_eq!(h.render(4), vec![0.5; 4]);
        assert_eq!(h.events(), vec![RenderEvent::Started { id: 1, epoch: 0 }]);
        assert_eq!(h.render(4), vec![0.5, 0.5, 0.5, 0.5]);
        assert!(h.events().is_empty(), "Started 只报一次");
    }

    /// 无缝衔接的核心：上一首最后一个样本之后紧跟下一首第一个样本，同一块缓冲里接上，增益恒为 1
    #[test]
    fn armed_next_is_spliced_sample_exact() {
        let mut h = Harness::new();
        let (a, mut fa) = voice(1);
        let (b, mut fb) = voice(2);
        fa.push_ramp(1.0, 1.0, 7); // 1..=7
        fa.finish();
        fb.push_ramp(100.0, 1.0, 20); // 100..
        h.send(RenderCmd::Play { voice: a, auto_start: true, fade_in: false });
        h.send(RenderCmd::ArmNext(Some(b)));
        let out = h.render(10);
        assert_eq!(out, vec![1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 100.0, 101.0, 102.0]);
        assert_eq!(
            h.events(),
            vec![RenderEvent::Started { id: 1, epoch: 0 }, RenderEvent::Advanced { from: 1, to: 2 }]
        );
        assert_eq!(h.render(3), vec![103.0, 104.0, 105.0]);
        assert_eq!(h.last_position(), Some(RenderEvent::Position { id: 2, epoch: 0, frames: 6, audible: true, active: true }));
    }

    fn assert_close(out: &[f32], expected: &[f32]) {
        assert_eq!(out.len(), expected.len(), "{out:?}");
        for (o, e) in out.iter().zip(expected.iter()) {
            assert!((o - e).abs() < 1e-6, "{out:?}");
        }
    }

    /// 开着淡入淡出时自然衔接也淡：上一首最后一次淡出时长淡到底，下一首从零淡入，中间不插空
    #[test]
    fn splice_with_fade_on_fades_tail_out_and_next_in() {
        let mut h = Harness::new();
        let (a, mut fa) = voice(1);
        let (b, mut fb) = voice(2);
        fa.push_const(1.0, 12);
        fa.finish();
        fb.push_const(1.0, 20);
        h.send(RenderCmd::SetFade(true));
        h.send(RenderCmd::Play { voice: a, auto_start: true, fade_in: false });
        h.send(RenderCmd::ArmNext(Some(b)));
        let out = h.render(20);
        let tail = (1..=10).rev().map(|i| i as f32 / 10.0);
        let head = (0..8).map(|i| i as f32 / 10.0);
        let expected: Vec<f32> = [1.0, 1.0].into_iter().chain(tail).chain(head).collect();
        assert_close(&out, &expected);
        assert_eq!(
            h.events(),
            vec![RenderEvent::Started { id: 1, epoch: 0 }, RenderEvent::Advanced { from: 1, to: 2 }]
        );
    }

    /// 没有下一首照样在结尾淡出（顺序到队尾、关着预载放完走加载的那条路）
    #[test]
    fn natural_end_fades_out_when_fade_on() {
        let mut h = Harness::new();
        let (a, mut fa) = voice(1);
        fa.push_const(1.0, 15);
        fa.finish();
        h.send(RenderCmd::SetFade(true));
        h.send(RenderCmd::Play { voice: a, auto_start: true, fade_in: false });
        let out = h.render(17);
        let expected: Vec<f32> = [1.0; 5].into_iter().chain((1..=10).rev().map(|i| i as f32 / 10.0)).chain([0.0, 0.0]).collect();
        assert_close(&out, &expected);
        assert_eq!(
            h.events(),
            vec![RenderEvent::Started { id: 1, epoch: 0 }, RenderEvent::Ended { id: 1, epoch: 0, frames: 15 }]
        );
    }

    /// 解码写完时剩得不够一次淡出：按剩下的帧数从满增益淡完，不跳到半截；换流（定位）后重新按新流的结尾算
    #[test]
    fn late_finish_fades_over_what_is_left_and_seek_resets_it() {
        let mut h = Harness::new();
        let (a, mut fa) = voice(1);
        fa.push_const(1.0, 20);
        h.send(RenderCmd::SetFade(true));
        h.send(RenderCmd::Play { voice: a, auto_start: true, fade_in: false });
        assert_eq!(h.render(15), vec![1.0; 15], "还没写完时不知道结尾在哪，不淡");
        fa.finish();
        assert_close(&h.render(7), &[1.0, 0.8, 0.6, 0.4, 0.2, 0.0, 0.0]);
        let (s, mut fs) = stream();
        fs.push_const(1.0, 15);
        fs.finish();
        h.send(RenderCmd::ReplaceStream { id: 1, epoch: 1, stream: s });
        h.send(RenderCmd::Resume { id: 1, fade: false });
        let expected: Vec<f32> = [1.0; 5].into_iter().chain((1..=10).rev().map(|i| i as f32 / 10.0)).collect();
        assert_close(&h.render(15), &expected);
    }

    #[test]
    fn natural_end_does_not_fade_when_fade_off() {
        let mut h = Harness::new();
        let (a, mut fa) = voice(1);
        let (b, mut fb) = voice(2);
        fa.push_const(1.0, 12);
        fa.finish();
        fb.push_const(1.0, 10);
        h.send(RenderCmd::Play { voice: a, auto_start: true, fade_in: false });
        h.send(RenderCmd::ArmNext(Some(b)));
        assert_eq!(h.render(15), vec![1.0; 15]);
    }

    #[test]
    fn ends_without_next_and_stays_silent() {
        let mut h = Harness::new();
        let (a, mut fa) = voice(1);
        fa.push_const(0.25, 5);
        fa.finish();
        h.send(RenderCmd::Play { voice: a, auto_start: true, fade_in: false });
        assert_eq!(h.render(8), vec![0.25, 0.25, 0.25, 0.25, 0.25, 0.0, 0.0, 0.0]);
        assert_eq!(
            h.events(),
            vec![RenderEvent::Started { id: 1, epoch: 0 }, RenderEvent::Ended { id: 1, epoch: 0, frames: 5 }]
        );
        assert_eq!(h.render(4), vec![0.0; 4]);
        assert!(h.events().is_empty(), "Ended 只报一次");
    }

    #[test]
    fn short_track_shorter_than_prefill_still_plays() {
        let mut h = Harness::new();
        let (a, mut fa) = voice(1);
        fa.push_const(0.5, 2);
        fa.finish();
        h.send(RenderCmd::Play { voice: a, auto_start: true, fade_in: false });
        assert_eq!(h.render(4), vec![0.5, 0.5, 0.0, 0.0]);
    }

    #[test]
    fn not_auto_started_voice_waits_for_resume() {
        let mut h = Harness::new();
        let (a, mut fa) = voice(1);
        fa.push_const(0.5, 10);
        h.send(RenderCmd::Play { voice: a, auto_start: false, fade_in: false });
        assert_eq!(h.render(4), vec![0.0; 4]);
        assert!(h.events().is_empty());
        h.send(RenderCmd::Resume { id: 1, fade: false });
        assert_eq!(h.render(4), vec![0.5; 4]);
    }

    /// 就绪即停：还没出声就收到暂停，之后缓冲到了也不出声
    #[test]
    fn pause_before_start_keeps_it_silent() {
        let mut h = Harness::new();
        let (a, mut fa) = voice(1);
        h.send(RenderCmd::Play { voice: a, auto_start: true, fade_in: false });
        h.send(RenderCmd::Pause { id: 1, fade: true });
        fa.push_const(0.5, 10);
        assert_eq!(h.render(6), vec![0.0; 6]);
        assert_eq!(h.events(), vec![RenderEvent::Paused { id: 1, epoch: 0, frames: 0 }]);
    }

    #[test]
    fn fade_in_ramps_from_silence() {
        let mut h = Harness::new();
        let (a, mut fa) = voice(1);
        fa.push_const(1.0, 20);
        h.send(RenderCmd::Play { voice: a, auto_start: true, fade_in: true });
        let out = h.render(12);
        let expected: Vec<f32> = (0..10).map(|i| i as f32 / 10.0).chain([1.0, 1.0]).collect();
        for (o, e) in out.iter().zip(expected.iter()) {
            assert!((o - e).abs() < 1e-6, "{out:?}");
        }
    }

    #[test]
    fn user_pause_fades_out_then_reports_paused() {
        let mut h = Harness::new();
        let (a, mut fa) = voice(1);
        fa.push_const(1.0, 40);
        h.send(RenderCmd::Play { voice: a, auto_start: true, fade_in: false });
        h.render(5);
        h.events();
        h.send(RenderCmd::Pause { id: 1, fade: true });
        let out = h.render(14);
        let expected: Vec<f32> = (0..10).map(|i| 1.0 - i as f32 / 10.0).chain([0.0; 4]).collect();
        for (o, e) in out.iter().zip(expected.iter()) {
            assert!((o - e).abs() < 1e-6, "{out:?}");
        }
        assert_eq!(h.events(), vec![RenderEvent::Paused { id: 1, epoch: 0, frames: 15 }]);
        // 暂停期间不消耗缓冲，恢复后从停下的地方接着放（这里不淡入，直接满增益）
        h.send(RenderCmd::Resume { id: 1, fade: false });
        assert_eq!(h.render(3), vec![1.0; 3]);
        assert_eq!(h.last_position(), Some(RenderEvent::Position { id: 1, epoch: 0, frames: 18, audible: true, active: true }));
    }

    /// 暂停淡出途中按播放：从当前增益淡回去，不出 Paused，也不重新预充
    #[test]
    fn resume_during_pause_fade_ramps_back_up() {
        let mut h = Harness::new();
        let (a, mut fa) = voice(1);
        fa.push_const(1.0, 60);
        h.send(RenderCmd::Play { voice: a, auto_start: true, fade_in: false });
        h.render(5);
        h.events();
        h.send(RenderCmd::Pause { id: 1, fade: true });
        let down = h.render(4);
        assert!((down[3] - 0.7).abs() < 1e-6, "{down:?}");
        h.send(RenderCmd::Resume { id: 1, fade: true });
        let up = h.render(6);
        // 从 0.6 起回升，len = 10 × 0.4 = 4 帧
        assert!((up[0] - 0.6).abs() < 1e-6, "{up:?}");
        assert!((up[4] - 1.0).abs() < 1e-6, "{up:?}");
        assert!(h.events().is_empty());
    }

    /// 程序化暂停（不带淡出）在淡出途中收到：当场停
    #[test]
    fn immediate_pause_cuts_running_fade() {
        let mut h = Harness::new();
        let (a, mut fa) = voice(1);
        fa.push_const(1.0, 60);
        h.send(RenderCmd::Play { voice: a, auto_start: true, fade_in: false });
        h.render(5);
        h.send(RenderCmd::Pause { id: 1, fade: true });
        h.render(3);
        h.events();
        h.send(RenderCmd::Pause { id: 1, fade: false });
        assert_eq!(h.render(3), vec![0.0; 3]);
        assert_eq!(h.events(), vec![RenderEvent::Paused { id: 1, epoch: 0, frames: 8 }]);
    }

    /// 手动切歌：上一首淡出，新的一首等它淡完才开始，并且淡入；两首不重叠
    #[test]
    fn manual_switch_fades_out_then_fades_in_without_overlap() {
        let mut h = Harness::new();
        let (a, mut fa) = voice(1);
        let (b, mut fb) = voice(2);
        fa.push_const(1.0, 60);
        fb.push_const(1.0, 60);
        h.send(RenderCmd::Play { voice: a, auto_start: true, fade_in: false });
        h.render(5);
        h.events();
        h.send(RenderCmd::Stop { fade: true });
        h.send(RenderCmd::Play { voice: b, auto_start: true, fade_in: true });
        let out = h.render(20);
        let expected: Vec<f32> = (0..10).map(|i| 1.0 - i as f32 / 10.0).chain((0..10).map(|i| i as f32 / 10.0)).collect();
        for (o, e) in out.iter().zip(expected.iter()) {
            assert!((o - e).abs() < 1e-6, "{out:?}");
        }
        assert_eq!(h.events(), vec![RenderEvent::Started { id: 2, epoch: 0 }]);
        // 上一首交回给引擎线程释放了
        assert!(matches!(h.link.garbage.pop(), Ok(Garbage::Voice(_))));
    }

    /// 不带淡出的停止连还在淡出的上一首一起掐掉（删文件前要当场放句柄）
    #[test]
    fn hard_stop_kills_outgoing_fade() {
        let mut h = Harness::new();
        let (a, mut fa) = voice(1);
        fa.push_const(1.0, 60);
        h.send(RenderCmd::Play { voice: a, auto_start: true, fade_in: false });
        h.render(5);
        h.send(RenderCmd::Stop { fade: true });
        h.render(2);
        h.send(RenderCmd::Stop { fade: false });
        assert_eq!(h.render(3), vec![0.0; 3]);
        assert!(h.renderer.outgoing.is_none());
    }

    #[test]
    fn underrun_is_reported_after_threshold_and_recovers_with_hysteresis() {
        let mut h = Harness::new();
        let (a, mut fa) = voice(1);
        fa.push_const(0.5, 5);
        h.send(RenderCmd::Play { voice: a, auto_start: true, fade_in: false });
        assert_eq!(h.render(5), vec![0.5; 5]);
        h.events();
        assert_eq!(h.render(3), vec![0.0; 3]);
        assert!(h.events().is_empty(), "短暂见底不报");
        h.render(3);
        assert_eq!(h.events(), vec![RenderEvent::Underrun { id: 1 }]);
        fa.push_const(0.5, 4);
        assert_eq!(h.render(2), vec![0.0; 2], "攒回量不够不出声");
        fa.push_const(0.5, 4);
        assert_eq!(h.render(2), vec![0.5; 2]);
        assert_eq!(h.events(), vec![RenderEvent::Recovered { id: 1 }]);
    }

    /// 定位：换流后从新流的样本开始，帧数从零算，epoch 跟着换
    #[test]
    fn replace_stream_restarts_counting_with_new_epoch() {
        let mut h = Harness::new();
        let (a, mut fa) = voice(1);
        fa.push_const(0.1, 30);
        h.send(RenderCmd::Play { voice: a, auto_start: true, fade_in: false });
        h.render(5);
        let (s, mut fs) = stream();
        fs.push_const(0.9, 10);
        h.send(RenderCmd::ReplaceStream { id: 1, epoch: 3, stream: s });
        assert_eq!(h.render(4), vec![0.9; 4]);
        assert_eq!(h.last_position(), Some(RenderEvent::Position { id: 1, epoch: 3, frames: 4, audible: true, active: true }));
        assert!(matches!(h.link.garbage.pop(), Ok(Garbage::Stream(_))));
    }

    /// 放完之后定位，可以接着放（顺序模式到队尾暂停后再按播放）
    #[test]
    fn replace_stream_after_end_revives_voice() {
        let mut h = Harness::new();
        let (a, mut fa) = voice(1);
        fa.push_const(0.1, 4);
        fa.finish();
        h.send(RenderCmd::Play { voice: a, auto_start: true, fade_in: false });
        h.render(6);
        h.events();
        let (s, mut fs) = stream();
        fs.push_const(0.3, 10);
        h.send(RenderCmd::ReplaceStream { id: 1, epoch: 1, stream: s });
        assert_eq!(h.render(2), vec![0.0; 2], "放完的段换了流仍是停着的，要等 Resume");
        h.send(RenderCmd::Resume { id: 1, fade: false });
        assert_eq!(h.render(2), vec![0.3; 2]);
    }

    /// 定位后按开头预充的量等，不按欠载恢复的量：拖进度条不该比起播还慢
    #[test]
    fn refill_after_seek_uses_start_threshold() {
        let mut h = Harness::new();
        let (a, mut fa) = voice(1);
        fa.push_const(0.1, 30);
        h.send(RenderCmd::Play { voice: a, auto_start: true, fade_in: false });
        h.render(5);
        let (s, mut fs) = stream();
        fs.push_const(0.9, 4); // 够开头预充（4），不够欠载恢复（6）
        h.send(RenderCmd::ReplaceStream { id: 1, epoch: 1, stream: s });
        assert_eq!(h.render(2), vec![0.9; 2]);
    }

    /// 在等缓冲时也算"还要出声"，引擎据此不停输出流
    #[test]
    fn position_reports_active_while_waiting_for_data() {
        let mut h = Harness::new();
        let (a, _fa) = voice(1);
        h.send(RenderCmd::Play { voice: a, auto_start: true, fade_in: false });
        h.render(4);
        assert_eq!(h.last_position(), Some(RenderEvent::Position { id: 1, epoch: 0, frames: 0, audible: false, active: true }));
        h.send(RenderCmd::Pause { id: 1, fade: false });
        h.render(4);
        assert_eq!(h.last_position(), Some(RenderEvent::Position { id: 1, epoch: 0, frames: 0, audible: false, active: false }));
    }

    #[test]
    fn stale_ids_are_ignored() {
        let mut h = Harness::new();
        let (a, mut fa) = voice(1);
        fa.push_const(0.5, 20);
        h.send(RenderCmd::Play { voice: a, auto_start: true, fade_in: false });
        h.send(RenderCmd::Pause { id: 7, fade: false });
        assert_eq!(h.render(3), vec![0.5; 3]);
        let (s, _fs) = stream();
        h.send(RenderCmd::ReplaceStream { id: 7, epoch: 1, stream: s });
        assert_eq!(h.render(3), vec![0.5; 3]);
        assert!(matches!(h.link.garbage.pop(), Ok(Garbage::Stream(_))), "对不上的新流原样回收");
    }

    #[test]
    fn turning_fade_off_completes_pause_fade_immediately() {
        let mut h = Harness::new();
        let (a, mut fa) = voice(1);
        fa.push_const(1.0, 60);
        h.send(RenderCmd::Play { voice: a, auto_start: true, fade_in: false });
        h.render(5);
        h.send(RenderCmd::Pause { id: 1, fade: true });
        h.render(2);
        h.events();
        h.send(RenderCmd::SetFade(false));
        assert_eq!(h.render(2), vec![0.0; 2]);
        assert_eq!(h.events(), vec![RenderEvent::Paused { id: 1, epoch: 0, frames: 7 }]);
    }

    #[test]
    fn volume_scales_output_and_maps_to_device_channels() {
        let mut h = Harness::new();
        let (a, mut fa) = voice(1);
        fa.push_const(1.0, 20);
        h.send(RenderCmd::Play { voice: a, auto_start: true, fade_in: false });
        h.send(RenderCmd::SetVolume(0.5));
        h.render(4); // 这一块从 1.0 过渡到 0.5
        let mut out = vec![9.0; 3 * 4];
        h.renderer.render(&mut out, 4);
        assert_eq!(out, vec![0.5, 0.5, 0.0, 0.0, 0.5, 0.5, 0.0, 0.0, 0.5, 0.5, 0.0, 0.0]);
        let mut mono = vec![9.0; 2];
        h.renderer.render(&mut mono, 1);
        assert_eq!(mono, vec![0.5, 0.5]);
    }

    #[test]
    fn remove_drops_matching_voice_wherever_it_is() {
        let mut h = Harness::new();
        let (a, mut fa) = voice(1);
        let (b, _fb) = voice(2);
        fa.push_const(1.0, 20);
        h.send(RenderCmd::Play { voice: a, auto_start: true, fade_in: false });
        h.send(RenderCmd::ArmNext(Some(b)));
        h.send(RenderCmd::Remove { id: 2 });
        h.render(1);
        assert!(h.renderer.next.is_none());
        assert!(h.renderer.current.is_some());
    }
}
