//! 引擎端到端测试：真的解码线程、真的回调逻辑，输出换成手动驱动的假声卡，逐样本核对出来的声音

use super::*;
use crate::audio::decode::tests::{chirp, fixture, CHIRP_FRAMES, CHIRP_SPLIT};
use crate::audio::render::Renderer;
use std::sync::mpsc;
use std::sync::Mutex;

struct CollectSink(Arc<Mutex<Vec<AudioEvent>>>);

impl EventSink for CollectSink {
    fn emit(&mut self, event: AudioEvent) {
        self.0.lock().unwrap().push(event);
    }
}

#[derive(Clone)]
struct ManualDevice {
    renderer: Arc<Mutex<Option<Renderer>>>,
    broken: Arc<AtomicBool>,
    running: Arc<AtomicBool>,
    builds: Arc<Mutex<u32>>,
}

struct ManualFactory(ManualDevice);

const RATE: u32 = 48_000;

impl OutputFactory for ManualFactory {
    fn probe(&mut self) -> Result<DeviceFormat, String> {
        Ok(DeviceFormat { rate: RATE, channels: 2 })
    }

    fn build(&mut self, _format: DeviceFormat, renderer: Renderer) -> Result<Box<dyn Output>, String> {
        *self.0.renderer.lock().unwrap() = Some(renderer);
        self.0.broken.store(false, Ordering::Release);
        *self.0.builds.lock().unwrap() += 1;
        Ok(Box::new(ManualOutput { device: self.0.clone() }))
    }
}

struct ManualOutput {
    device: ManualDevice,
}

impl Output for ManualOutput {
    fn start(&mut self) -> Result<(), String> {
        self.device.running.store(true, Ordering::Release);
        Ok(())
    }
    fn stop(&mut self) {
        self.device.running.store(false, Ordering::Release);
    }
    fn broken(&self) -> bool {
        self.device.broken.load(Ordering::Acquire)
    }
}

struct Rig {
    core: EngineCore,
    rx: Receiver<Msg>,
    events: Arc<Mutex<Vec<AudioEvent>>>,
    device: ManualDevice,
    finished_jobs: usize,
}

impl Rig {
    fn new() -> Self {
        let (tx, rx) = mpsc::channel();
        let events = Arc::new(Mutex::new(Vec::new()));
        let device = ManualDevice {
            renderer: Arc::new(Mutex::new(None)),
            broken: Arc::new(AtomicBool::new(false)),
            running: Arc::new(AtomicBool::new(false)),
            builds: Arc::new(Mutex::new(0)),
        };
        let core = EngineCore::new(
            Box::new(CollectSink(events.clone())),
            Box::new(ManualFactory(device.clone())),
            tx,
            Some(crate::audio::source::http::tests::test_client()),
        );
        Self { core, rx, events, device, finished_jobs: 0 }
    }

    fn cmd(&mut self, command: Command) {
        self.core.handle(Msg::Command(command));
    }

    fn file(name: &str) -> SourceSpec {
        SourceSpec::File { path: fixture(name).to_string_lossy().into_owned() }
    }

    fn play(&mut self, id: PlaybackId, name: &str) {
        self.cmd(Command::Play { id, source: Self::file(name), start_at: 0.0, auto_start: true });
    }

    /// 把解码线程报上来的事交给引擎，再走一轮例行事
    fn pump(&mut self) {
        while let Ok(msg) = self.rx.try_recv() {
            if let Msg::Job { event: JobEvent::Finished { .. }, .. } = &msg {
                self.finished_jobs += 1;
            }
            self.core.handle(msg);
        }
        self.core.tick();
    }

    /// 等到累计有 n 个解码线程解完（夹具都比环形缓冲短，解完就全在缓冲里了，之后渲染不会欠载）
    fn wait_decoded(&mut self, n: usize) {
        let deadline = Instant::now() + Duration::from_secs(10);
        while self.finished_jobs < n {
            assert!(Instant::now() < deadline, "解码没在时限内完成");
            std::thread::sleep(Duration::from_millis(1));
            self.pump();
        }
    }

    /// 渲染 frames 帧，返回左声道
    fn render(&mut self, frames: usize) -> Vec<f32> {
        let mut left = Vec::with_capacity(frames);
        let mut done = 0;
        while done < frames {
            let n = (frames - done).min(480);
            let mut buf = vec![0.0f32; n * 2];
            self.device.renderer.lock().unwrap().as_mut().expect("输出还没建").render(&mut buf, 2);
            left.extend(buf.iter().step_by(2));
            done += n;
            self.pump();
        }
        left
    }

    fn events(&self) -> Vec<AudioEvent> {
        self.events.lock().unwrap().iter().filter(|e| !matches!(e, AudioEvent::Position { .. })).cloned().collect()
    }

    fn wait_for(&mut self, what: impl Fn(&AudioEvent) -> bool) -> AudioEvent {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            if let Some(e) = self.events.lock().unwrap().iter().find(|e| what(e)).cloned() {
                return e;
            }
            assert!(Instant::now() < deadline, "等不到事件，已有: {:?}", self.events());
            std::thread::sleep(Duration::from_millis(1));
            self.pump();
        }
    }
}

fn max_diff(a: &[f32], b: &[f32]) -> f32 {
    assert_eq!(a.len(), b.len());
    a.iter().zip(b).map(|(x, y)| (x - y).abs()).fold(0.0, f32::max)
}

const LSB: f32 = 1.5 / 32768.0;

/// 验收的核心：预排下一首后，假声卡收到的声音与切开之前的整段原始信号逐样本一致，拼接点没有多一个也没有少一个样本
#[test]
fn gapless_splice_is_sample_exact_end_to_end() {
    let mut rig = Rig::new();
    rig.play(1, "chirp-a.flac");
    rig.cmd(Command::ArmNext(Some((2, Rig::file("chirp-b.flac")))));
    rig.wait_decoded(2);
    let out = rig.render(CHIRP_FRAMES + 2000);
    assert!(max_diff(&out[..CHIRP_FRAMES], &chirp(0, CHIRP_FRAMES)) <= LSB);
    assert!(out[CHIRP_FRAMES..].iter().all(|&s| s == 0.0), "放完之后是静音");
    let events = rig.events();
    let loaded = AudioEvent::Loaded { playback_id: 1, duration: Some(CHIRP_SPLIT as f64 / 48000.0), seekable: true };
    assert!(events.contains(&loaded), "{events:?}");
    let order: Vec<&str> = events.iter().map(|e| e.name()).filter(|n| *n != "buffered-ranges").collect();
    assert_eq!(order, vec!["loaded", "started", "advanced", "ended"], "{events:?}");
    assert!(events.contains(&AudioEvent::Advanced {
        from: 1,
        to: 2,
        duration: Some((CHIRP_FRAMES - CHIRP_SPLIT) as f64 / 48000.0),
        seekable: true
    }));
    assert!(events.contains(&AudioEvent::Ended { playback_id: 2 }));
}

/// 没有预排：放完发 ended，不会自己接下一首
#[test]
fn natural_end_without_armed_next_emits_ended() {
    let mut rig = Rig::new();
    rig.play(1, "chirp-a.flac");
    rig.wait_decoded(1);
    rig.render(CHIRP_SPLIT + 500);
    let events = rig.events();
    assert!(events.contains(&AudioEvent::Ended { playback_id: 1 }));
    assert!(!events.iter().any(|e| e.name() == "advanced"));
}

/// 预载接管：样本流整个拿过来，格式早就探好，loaded 当场就发，出声的第一块就是歌的开头
#[test]
fn prepared_track_is_adopted_with_samples_ready() {
    let mut rig = Rig::new();
    let (reply, ready) = oneshot::channel();
    rig.cmd(Command::Prepare { source: Rig::file("chirp-b.flac"), seconds: 20.0, bitrate: None, order: 0, reply });
    rig.wait_decoded(1);
    let mut ready = ready;
    assert_eq!(ready.try_recv(), Ok(true));
    rig.play(5, "chirp-b.flac");
    let events = rig.events();
    assert_eq!(events.first().map(AudioEvent::name), Some("loaded"), "接管时当场补 loaded: {events:?}");
    let out = rig.render(480);
    assert!(max_diff(&out, &chirp(CHIRP_SPLIT, CHIRP_SPLIT + 480)) <= LSB, "第一块就是歌的开头");
    assert!(rig.events().contains(&AudioEvent::Started { playback_id: 5, position: 0.0 }));
    assert_eq!(rig.finished_jobs, 1, "没有另开解码线程");
}

/// 预排不拿走预载的那份：用户按下一首正好切到预排的这首时，切歌先停（预排的随之作废）再播，这时还得靠预载当场出声
#[test]
fn arming_keeps_the_prepared_copy_for_a_manual_switch() {
    let mut rig = Rig::new();
    let (reply, mut ready) = oneshot::channel();
    rig.cmd(Command::Prepare { source: Rig::file("chirp-b.flac"), seconds: 20.0, bitrate: None, order: 0, reply });
    rig.wait_decoded(1);
    assert_eq!(ready.try_recv(), Ok(true));
    let key = Rig::file("chirp-b.flac").key().to_string();

    rig.play(1, "chirp-a.flac");
    rig.cmd(Command::ArmNext(Some((2, Rig::file("chirp-b.flac")))));
    assert!(rig.core.prepared.contains_key(&key), "预排之后预载还在");

    rig.cmd(Command::Stop { fade: false });
    rig.play(3, "chirp-b.flac");
    assert!(!rig.core.prepared.contains_key(&key), "切过去接管了预载");
    // 接管的预载早就探好格式，loaded 当场就发；新开的解码线程要等它报上来才有
    assert!(rig.events().contains(&AudioEvent::Loaded {
        playback_id: 3,
        duration: Some((CHIRP_FRAMES - CHIRP_SPLIT) as f64 / 48000.0),
        seekable: true
    }));
}

/// 网络歌的下载优先级跟着谁在用走：当前这首最先，预载按在预载带里的位置，预排的与带里的下一首同级；预载带变了跟着重排
#[test]
fn network_sources_are_prioritized_by_role() {
    use crate::audio::source::http::tests::{serve, ServerConfig, TestServer};
    let data = std::fs::read(fixture("chirp-a.mp3")).unwrap();
    let [a, b, c] = [(); 3].map(|_| serve(data.clone(), ServerConfig { ranges: true, ..Default::default() }));
    let spec = |s: &TestServer| SourceSpec::Url { url: s.url.to_string() };
    let priority = |rig: &Rig, s: &TestServer| {
        rig.core.resources.get(s.url.as_str()).and_then(Weak::upgrade).and_then(|r| r.priority())
    };
    let mut rig = Rig::new();
    let (reply, _b_ready) = oneshot::channel();
    rig.cmd(Command::Prepare { source: spec(&b), seconds: 20.0, bitrate: None, order: 0, reply });
    let (reply, _c_ready) = oneshot::channel();
    rig.cmd(Command::Prepare { source: spec(&c), seconds: 20.0, bitrate: None, order: 1, reply });
    rig.cmd(Command::Play { id: 1, source: spec(&a), start_at: 0.0, auto_start: true });
    assert_eq!([priority(&rig, &a), priority(&rig, &b), priority(&rig, &c)], [Some(0), Some(1), Some(2)]);

    // 换了歌：c 成了下一首，b 成了上一首
    let kept = |s: &TestServer, order| KeptPreload { key: s.url.to_string(), order };
    rig.cmd(Command::ReleasePrepared { keep: vec![kept(&c, 0), kept(&b, 1)] });
    assert_eq!([priority(&rig, &b), priority(&rig, &c)], [Some(2), Some(1)]);

    // 预排 b：与下一首同级
    rig.cmd(Command::ArmNext(Some((2, spec(&b)))));
    assert_eq!(priority(&rig, &b), Some(1));
}

/// 同一 URL 被当前曲 / 预载 / 预排共用时，leader 与下载策略按角色走：当前 > 预排 > 预载；都不在只剩资源 Arc 时立刻 Stopped
#[test]
fn roles_sharing_one_url_follow_current_then_armed_then_prepared_then_stopped() {
    use crate::audio::source::http::DownloadPolicy;
    use crate::audio::source::http::tests::{serve, ServerConfig};
    let data = std::fs::read(fixture("chirp-a.mp3")).unwrap();
    let server = serve(data, ServerConfig { ranges: true, ..Default::default() });
    let url = server.url.to_string();
    let spec = SourceSpec::Url { url: url.clone() };
    let mut rig = Rig::new();
    rig.cmd(Command::Play { id: 1, source: spec.clone(), start_at: 0.0, auto_start: true });
    let resource = rig.core.resources.get(&url).and_then(Weak::upgrade).expect("应已建资源");
    let current_job = rig.core.current.as_ref().unwrap().job.id;
    let (leader, policy, _) = resource.role_snapshot();
    assert_eq!(leader, Some(current_job));
    assert_eq!(policy, DownloadPolicy::WholeFile);

    let (reply, _ready) = oneshot::channel();
    rig.cmd(Command::Prepare { source: spec.clone(), seconds: 20.0, bitrate: None, order: 0, reply });
    let prep_job = rig.core.prepared.get(&url).unwrap().job.id;
    let (leader, policy, _) = resource.role_snapshot();
    assert_eq!(leader, Some(current_job), "当前播放压过预载");
    assert_eq!(policy, DownloadPolicy::WholeFile);

    rig.cmd(Command::ArmNext(Some((2, spec.clone()))));
    let armed_job = rig.core.armed.as_ref().unwrap().job.id;
    assert_ne!(armed_job, current_job);
    let (leader, _, _) = resource.role_snapshot();
    assert_eq!(leader, Some(current_job), "当前播放压过预排");

    // 停掉当前与预排之后只剩预载：leader 切到预载 job，策略收成预取上限
    rig.cmd(Command::Stop { fade: false });
    let prep_limit = rig.core.prepared.get(&url).unwrap().limit;
    let (leader, policy, _) = resource.role_snapshot();
    assert_eq!(leader, Some(prep_job));
    assert_eq!(policy, DownloadPolicy::FixedLimit(prep_limit));

    // 预载也撤掉之后只剩外部持有的 Arc：Stopped，不再有任何 want/请求
    rig.cmd(Command::DropPrepared { key: url.clone() });
    let (leader, policy, want) = resource.role_snapshot();
    assert_eq!(leader, None);
    assert_eq!(policy, DownloadPolicy::Stopped);
    assert!(want.is_none());
}

/// 大文件窗口参数：按平均码率折 60 秒 ×1.5，夹在 8–32 MiB；迟滞 ahead/4 夹在 2–8 MiB；时长未知用默认 8/2 MiB
#[test]
fn large_window_policy_sizes_and_clamps() {
    let mib = 1024 * 1024;
    let default = large_window_policy(None, None);
    assert_eq!(default, DownloadPolicy::Window { ahead: 8 * mib, hysteresis: 2 * mib });
    // 100 MiB / 1000 秒 ≈ 104.8 KiB/s：60s×1.5 ≈ 9 MiB；迟滞 9/4 ≈ 2.25 MiB（夹在 2–8 内）
    let mid = large_window_policy(Some(100 * mib), Some(1000.0));
    assert_eq!(mid, DownloadPolicy::Window { ahead: 9 * mib, hysteresis: 9 * mib / 4 });
    // 高码率（2 MiB/s）：提前量夹到 32 MiB，迟滞夹到 8 MiB
    assert_eq!(
        large_window_policy(Some(2 * mib * 1000), Some(1000.0)),
        DownloadPolicy::Window { ahead: 32 * mib, hysteresis: 8 * mib }
    );
    // 低码率（16 KiB/s）：提前量托底 8 MiB，迟滞托底 2 MiB
    assert_eq!(
        large_window_policy(Some(16 * 1024 * 1000), Some(1000.0)),
        DownloadPolicy::Window { ahead: 8 * mib, hysteresis: 2 * mib }
    );
    // duration 无效时退回默认
    assert_eq!(large_window_policy(Some(2 * mib * 1000), Some(0.0)), default);
}

/// 不支持分段且长度未知的网络源：loaded.seekable=false；显式定位被拒（SeekRejected），不切歌不报错
#[test]
fn unseekable_network_source_rejects_seek_without_failing_playback() {
    use crate::audio::source::http::tests::{serve, ServerConfig};
    let data = std::fs::read(fixture("chirp-a.mp3")).unwrap();
    let server = serve(data, ServerConfig { ranges: false, ..Default::default() });
    let spec = SourceSpec::Url { url: server.url.to_string() };
    let mut rig = Rig::new();
    rig.cmd(Command::Play { id: 1, source: spec, start_at: 0.0, auto_start: true });
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        rig.pump();
        if rig.events().iter().any(|e| matches!(e, AudioEvent::Loaded { playback_id: 1, seekable: false, .. })) {
            break;
        }
        assert!(Instant::now() < deadline, "应收到 seekable=false 的 loaded: {:?}", rig.events());
        std::thread::sleep(Duration::from_millis(5));
    }
    rig.cmd(Command::Seek { id: 1, time: 0.3, resume: true });
    rig.pump();
    let events = rig.events();
    assert!(
        events.iter().any(|e| matches!(e, AudioEvent::SeekRejected { playback_id: 1, position, reason } if *position == 0.0 && reason == "unseekable")),
        "应发 SeekRejected: {events:?}"
    );
    assert!(!events.iter().any(|e| matches!(e, AudioEvent::Seeked { .. })), "不应发 Seeked: {events:?}");
    assert!(!events.iter().any(|e| matches!(e, AudioEvent::Error { .. })), "不能当失败处理: {events:?}");
    assert!(rig.core.current.as_ref().is_some_and(|p| !p.failed));
}

#[test]
fn prepare_of_unreadable_file_replies_false() {
    let mut rig = Rig::new();
    let (reply, mut result) = oneshot::channel();
    rig.cmd(Command::Prepare { source: Rig::file("not-audio.mp3"), seconds: 20.0, bitrate: None, order: 0, reply });
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        rig.pump();
        match result.try_recv() {
            Ok(value) => {
                assert!(!value);
                break;
            }
            Err(_) => assert!(Instant::now() < deadline),
        }
        std::thread::sleep(Duration::from_millis(1));
    }
}

#[test]
fn seek_lands_exactly_and_reports_seeked() {
    let mut rig = Rig::new();
    rig.play(1, "chirp-a.flac");
    rig.wait_decoded(1);
    rig.render(4800);
    rig.cmd(Command::Seek { id: 1, time: 0.5, resume: true });
    rig.wait_for(|e| matches!(e, AudioEvent::Seeked { playback_id: 1, .. }));
    rig.wait_decoded(2);
    let out = rig.render(9600);
    assert!(max_diff(&out, &chirp(24_000, 24_000 + 9600)) <= LSB);
    let seeked = rig.events().into_iter().find(|e| e.name() == "seeked");
    assert_eq!(seeked, Some(AudioEvent::Seeked { playback_id: 1, position: 0.5 }));
}

/// 回调放完了旧流、结束事件还没被引擎取走时用户拖了进度：那次结束作废，不报 ended（报了前端会自动切歌）
#[test]
fn stale_end_from_before_a_seek_is_dropped() {
    let mut rig = Rig::new();
    rig.play(1, "chirp-a.flac");
    rig.wait_decoded(1);
    rig.render(CHIRP_SPLIT - 480);
    // 最后一段直接在假声卡上拉，不给引擎取事件的机会，结束事件留在队列里
    let mut buf = vec![0.0f32; 960 * 2];
    rig.device.renderer.lock().unwrap().as_mut().expect("输出还没建").render(&mut buf, 2);
    rig.cmd(Command::Seek { id: 1, time: 0.5, resume: true });
    rig.wait_decoded(2);
    let out = rig.render(4800);
    assert!(max_diff(&out, &chirp(24_000, 24_000 + 4800)) <= LSB);
    let events = rig.events();
    assert!(!events.iter().any(|e| e.name() == "ended"), "{events:?}");
}

/// 开着淡入淡出时用户暂停：淡出 300 毫秒后真正停下，paused 带的是停下那一刻的位置
#[test]
fn user_pause_fades_out_then_reports_position() {
    let mut rig = Rig::new();
    rig.cmd(Command::SetFade(true));
    rig.play(1, "chirp-a.flac");
    rig.wait_decoded(1);
    // 起播的淡入走完再按暂停，暂停淡出才是满长度的（淡入途中按的话从当时的音量按比例淡）
    rig.render(19_200);
    rig.cmd(Command::Pause { id: 1, user: true });
    let out = rig.render(14_400 + 4800);
    let fade = (FADE_MS * RATE / 1000) as usize;
    assert!(out[..fade - 1].iter().any(|&s| s != 0.0), "淡出期间还有声");
    assert!(out[fade + 1..].iter().all(|&s| s == 0.0), "淡完之后静音");
    let paused = rig.wait_for(|e| matches!(e, AudioEvent::Paused { .. }));
    assert_eq!(paused, AudioEvent::Paused { playback_id: 1, position: (19_200 + fade) as f64 / 48000.0 });
}

/// 程序化暂停（在线 MV 代按）不淡出，当场停
#[test]
fn programmatic_pause_is_immediate_even_with_fade_enabled() {
    let mut rig = Rig::new();
    rig.cmd(Command::SetFade(true));
    rig.play(1, "chirp-a.flac");
    rig.wait_decoded(1);
    rig.render(4800);
    rig.cmd(Command::Pause { id: 1, user: false });
    assert!(rig.render(960).iter().all(|&s| s == 0.0));
}

/// 放完之后 seek 回开头并恢复（single 自动重播走的就是这条）：开着淡入淡出照常淡入
#[test]
fn resuming_seek_after_end_fades_in() {
    let mut rig = Rig::new();
    rig.cmd(Command::SetFade(true));
    rig.play(1, "chirp-a.flac");
    rig.wait_decoded(1);
    rig.render(CHIRP_SPLIT + 480);
    rig.wait_for(|e| matches!(e, AudioEvent::Ended { .. }));
    rig.cmd(Command::Seek { id: 1, time: 0.0, resume: true });
    rig.wait_decoded(2);
    // 头 100 毫秒还在 300 毫秒的淡入里，音量明显偏小
    assert!(max_diff(&rig.render(4800), &chirp(0, 4800)) > 0.1);
}

/// 开着淡入淡出时的自然衔接：上一首最后 300 毫秒淡到底、下一首头 300 毫秒从零淡入，增益之外逐样本与原始信号一致，拼接点没有多一个也没有少一个样本
#[test]
fn gapless_splice_with_fade_on_fades_both_sides_and_stays_aligned() {
    let mut rig = Rig::new();
    rig.cmd(Command::SetFade(true));
    rig.play(1, "chirp-a.flac");
    rig.cmd(Command::ArmNext(Some((2, Rig::file("chirp-b.flac")))));
    rig.wait_decoded(2);
    let out = rig.render(CHIRP_FRAMES);
    let fade = (FADE_MS * RATE / 1000) as usize;
    let original = chirp(0, CHIRP_FRAMES);
    let expected: Vec<f32> = (CHIRP_SPLIT - fade..CHIRP_SPLIT + fade)
        .map(|i| {
            let gain = if i < CHIRP_SPLIT { (CHIRP_SPLIT - i) as f32 } else { (i - CHIRP_SPLIT) as f32 } / fade as f32;
            original[i] * gain
        })
        .collect();
    assert!(max_diff(&out[CHIRP_SPLIT - fade..CHIRP_SPLIT + fade], &expected) <= LSB);
    assert!(max_diff(&out[fade..CHIRP_SPLIT - fade], &original[fade..CHIRP_SPLIT - fade]) <= LSB, "上一首中段原样");
    assert!(
        max_diff(&out[CHIRP_SPLIT + fade..CHIRP_FRAMES - fade], &original[CHIRP_SPLIT + fade..CHIRP_FRAMES - fade]) <= LSB,
        "下一首中段原样，没有错位"
    );
    assert!(rig.events().contains(&AudioEvent::Advanced {
        from: 1,
        to: 2,
        duration: Some((CHIRP_FRAMES - CHIRP_SPLIT) as f64 / 48000.0),
        seekable: true
    }));
}

/// 衔接过去的这首时长已经随 advanced 给了前端，之后定位不再补发一次 loaded
#[test]
fn seek_after_gapless_advance_does_not_repeat_loaded() {
    let mut rig = Rig::new();
    rig.play(1, "chirp-a.flac");
    rig.cmd(Command::ArmNext(Some((2, Rig::file("chirp-b.flac")))));
    rig.wait_decoded(2);
    rig.render(CHIRP_SPLIT + 480);
    rig.wait_for(|e| matches!(e, AudioEvent::Advanced { .. }));
    rig.cmd(Command::Seek { id: 2, time: 0.2, resume: true });
    rig.wait_decoded(3);
    rig.render(480);
    let events = rig.events();
    assert!(!events.iter().any(|e| matches!(e, AudioEvent::Loaded { playback_id: 2, .. })), "{events:?}");
}

/// 停在结尾按播放：从头开始放
#[test]
fn resume_after_end_restarts_from_beginning() {
    let mut rig = Rig::new();
    rig.play(1, "chirp-a.flac");
    rig.wait_decoded(1);
    rig.render(CHIRP_SPLIT + 480);
    rig.wait_for(|e| matches!(e, AudioEvent::Ended { .. }));
    rig.cmd(Command::Resume { id: 1 });
    rig.wait_decoded(2);
    let out = rig.render(4800);
    assert!(max_diff(&out, &chirp(0, 4800)) <= LSB);
}

#[test]
fn commands_for_stale_playback_ids_are_ignored() {
    let mut rig = Rig::new();
    rig.play(1, "chirp-a.flac");
    rig.wait_decoded(1);
    rig.cmd(Command::Pause { id: 99, user: false });
    rig.cmd(Command::Seek { id: 99, time: 0.5, resume: true });
    let out = rig.render(4800);
    assert!(max_diff(&out, &chirp(0, 4800)) <= LSB);
}

#[test]
fn undecodable_file_reports_error_with_code() {
    let mut rig = Rig::new();
    rig.play(1, "not-audio.mp3");
    let error = rig.wait_for(|e| e.name() == "error");
    assert!(matches!(error, AudioEvent::Error { playback_id: 1, ref code, .. } if code == "unsupported"), "{error:?}");
}

/// 预排的下一首坏了：撤掉，当前这首照常放完发 ended，由前端走正常的加载流程去报原因
#[test]
fn broken_armed_next_falls_back_to_plain_end() {
    let mut rig = Rig::new();
    rig.play(1, "chirp-a.flac");
    rig.cmd(Command::ArmNext(Some((2, Rig::file("not-audio.mp3")))));
    rig.wait_decoded(1);
    let deadline = Instant::now() + Duration::from_secs(5);
    while rig.core.armed.is_some() {
        assert!(Instant::now() < deadline);
        std::thread::sleep(Duration::from_millis(1));
        rig.pump();
    }
    rig.render(CHIRP_SPLIT + 480);
    let events = rig.events();
    assert!(events.contains(&AudioEvent::Ended { playback_id: 1 }), "{events:?}");
    assert!(!events.iter().any(|e| e.name() == "advanced" || e.name() == "error"));
}

/// 删文件前的释放：回执回来时所有打开过这个文件的解码线程都已退出
#[test]
fn release_file_returns_after_decoder_threads_exit() {
    let mut rig = Rig::new();
    let path = fixture("chirp-a.flac");
    rig.play(1, "chirp-a.flac");
    let (reply, mut prep) = oneshot::channel();
    rig.cmd(Command::Prepare { source: Rig::file("chirp-a.flac"), seconds: 20.0, bitrate: None, order: 0, reply });
    let (reply, mut released) = oneshot::channel();
    rig.cmd(Command::ReleaseFile { path: path.to_string_lossy().into_owned(), reply });
    assert_eq!(released.try_recv(), Ok(Ok(())));
    assert!(rig.core.current.is_none());
    assert!(rig.core.prepared.is_empty());
    assert!(!rig.core.retired.iter().any(|j| j.path.as_deref() == Some(path.as_path())));
    assert_eq!(prep.try_recv(), Ok(false), "被释放的预载回复失败");
}

/// 输出设备换了：重建输出，当前这首从停下的地方接着放，前端收到 deviceChanged
#[test]
fn output_rebuild_continues_from_position() {
    let mut rig = Rig::new();
    rig.play(1, "chirp-a.flac");
    rig.wait_decoded(1);
    rig.render(24_000);
    rig.device.broken.store(true, Ordering::Release);
    rig.pump();
    assert_eq!(*rig.device.builds.lock().unwrap(), 2);
    assert!(rig.events().contains(&AudioEvent::DeviceChanged));
    rig.wait_decoded(2);
    let out = rig.render(4800);
    assert!(max_diff(&out, &chirp(24_000, 28_800)) <= LSB);
}

/// 还没出声就换了设备（弱网下开头还在缓冲那几秒）：重建之后照样起播，第一帧出去时照常报 started，前端靠它落地
#[test]
fn output_rebuild_before_first_sound_still_starts() {
    let mut rig = Rig::new();
    rig.play(1, "chirp-a.flac");
    rig.device.broken.store(true, Ordering::Release);
    rig.pump();
    assert_eq!(*rig.device.builds.lock().unwrap(), 2);
    let deadline = Instant::now() + Duration::from_secs(10);
    while !rig.events().iter().any(|e| matches!(e, AudioEvent::Started { playback_id: 1, .. })) {
        assert!(Instant::now() < deadline, "重建之后一直没出声: {:?}", rig.events());
        std::thread::sleep(Duration::from_millis(1));
        rig.render(48);
    }
    assert!(rig.events().contains(&AudioEvent::Started { playback_id: 1, position: 0.0 }));
}

/// 预载还在解开头时换了设备：重建时新开解码线程接着备，等回执的照样拿到结果，不会收到"引擎已停止"
#[test]
fn pending_prepare_still_replies_after_output_rebuild() {
    let mut rig = Rig::new();
    let (reply, mut ready) = oneshot::channel();
    rig.cmd(Command::Prepare { source: Rig::file("chirp-b.flac"), seconds: 20.0, bitrate: None, order: 0, reply });
    // 解码线程报上来的事还没交给引擎，这时重建就是预载还没就绪
    rig.core.rebuild_output();
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        rig.pump();
        match ready.try_recv() {
            Ok(value) => {
                assert!(value, "重开的那份解好了开头");
                break;
            }
            Err(oneshot::error::TryRecvError::Empty) => assert!(Instant::now() < deadline, "等不到回执"),
            Err(oneshot::error::TryRecvError::Closed) => panic!("回执在重建时被丢了"),
        }
        std::thread::sleep(Duration::from_millis(1));
    }
}

/// 输出流空闲停掉之后再来的指令（比如暂停时拖音量条）会先把流开起来，不会堆在没人取的队列里
#[test]
fn commands_restart_idle_output() {
    let mut rig = Rig::new();
    rig.play(1, "chirp-a.flac");
    rig.wait_decoded(1);
    rig.cmd(Command::Pause { id: 1, user: false });
    rig.render(480);
    rig.core.last_activity = Instant::now().checked_sub(IDLE_SUSPEND_AFTER * 2).unwrap();
    rig.pump();
    assert!(!rig.device.running.load(Ordering::Acquire), "空闲后停流");
    for _ in 0..1000 {
        rig.cmd(Command::SetVolume(0.5));
        assert!(rig.device.running.load(Ordering::Acquire));
        rig.render(1);
    }
}

/// 预排的下一首越过拼接点时格式还没探出来：advanced 不带时长，探出来以后补发 loaded
#[test]
fn advanced_before_probe_sends_duration_later() {
    let mut rig = Rig::new();
    rig.play(1, "chirp-a.flac");
    rig.wait_decoded(1);
    rig.cmd(Command::ArmNext(Some((2, Rig::file("chirp-b.flac")))));
    let armed_job = rig.core.armed.as_ref().unwrap().job.id;
    // 扣住下一首解码线程报上来的事，让引擎以为它还没探完格式
    let mut held = Vec::new();
    let deadline = Instant::now() + Duration::from_secs(10);
    while !held.iter().any(|m| matches!(m, Msg::Job { event: JobEvent::Finished { .. }, .. })) {
        assert!(Instant::now() < deadline);
        while let Ok(msg) = rig.rx.try_recv() {
            match &msg {
                Msg::Job { job, .. } if *job == armed_job => held.push(msg),
                _ => rig.core.handle(msg),
            }
        }
        std::thread::sleep(Duration::from_millis(1));
    }
    rig.render(CHIRP_SPLIT + 480);
    assert!(rig.events().contains(&AudioEvent::Advanced { from: 1, to: 2, duration: None, seekable: true }));
    for msg in held {
        rig.core.handle(msg);
    }
    let duration = Some((CHIRP_FRAMES - CHIRP_SPLIT) as f64 / 48000.0);
    assert!(rig.events().contains(&AudioEvent::Loaded { playback_id: 2, duration, seekable: true }), "{:?}", rig.events());
}

#[test]
fn source_spec_ext_strips_query() {
    let spec = SourceSpec::Url { url: "https://cdn.example.com/a/b/song.FLAC?sign=x".into() };
    assert_eq!(spec.ext().as_deref(), Some("flac"));
    let spec = SourceSpec::File { path: "C:\\Music\\x.mp3".into() };
    assert_eq!(spec.ext().as_deref(), Some("mp3"));
    let spec = SourceSpec::Url { url: "https://cdn.example.com/stream?id=1".into() };
    assert_eq!(spec.ext(), None);
}

#[test]
fn source_spec_deserializes_from_frontend_shape() {
    let spec: SourceSpec = serde_json::from_str(r#"{"kind":"url","url":"https://x/y.mp3"}"#).unwrap();
    assert_eq!(spec, SourceSpec::Url { url: "https://x/y.mp3".into() });
    let spec: SourceSpec = serde_json::from_str(r#"{"kind":"file","path":"C:\\a.flac"}"#).unwrap();
    assert_eq!(spec, SourceSpec::File { path: "C:\\a.flac".into() });
}
