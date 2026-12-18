//! 真声卡上的无缝验收（默认不跑，要出声）：
//! cargo test --lib real_device_gapless_probe -- --ignored --nocapture
//!
//! 用真的引擎线程与 cpal 输出放两段，同时在同一个输出设备上开 WASAPI 环回录音，录下实际送到声卡的声音；再分别找拼接点前、后两小段在录音里的位置，两段的偏移一样就说明拼接处没有多出也没有少掉任何样本。
//! 默认放仓里的扫频夹具；设环境变量 HM_PROBE_A、HM_PROBE_B（本地文件路径）就放真歌。
//! 录音会把同一时刻别的程序的声音一起录进去，跑之前把别的声音关掉。

use super::*;
use crate::audio::decode::tests::{decode_source, fixture};
use crate::audio::output::CpalFactory;
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use std::sync::Mutex;

struct CollectSink(Arc<Mutex<Vec<AudioEvent>>>);

impl EventSink for CollectSink {
    fn emit(&mut self, event: AudioEvent) {
        self.0.lock().unwrap().push(event);
    }
}

/// 把整首解成设备采样率的左声道，当参考
fn reference(path: &Path, rate: u32) -> Vec<f32> {
    let owned = path.to_path_buf();
    let ext = path.extension().map(|e| e.to_string_lossy().into_owned());
    let open: Box<dyn FnMut() -> std::io::Result<Box<dyn MediaSource>> + Send> =
        Box::new(move || Ok(Box::new(std::fs::File::open(&owned)?) as Box<dyn MediaSource>));
    decode_source(open, ext, 0.0, rate).0
}

/// 先在降采样 8 倍的信号上粗找，再在附近逐帧细找，比逐帧全搜快几十倍
fn locate_fast(hay: &[f32], needle: &[f32], from: usize, to: usize) -> (usize, f64) {
    const STEP: usize = 8;
    let decimate = |v: &[f32]| v.chunks(STEP).map(|c| c.iter().sum::<f32>() / c.len() as f32).collect::<Vec<_>>();
    let (coarse, _) = locate(&decimate(hay), &decimate(needle), from / STEP, to / STEP + 1);
    let centre = coarse * STEP;
    locate(hay, needle, centre.saturating_sub(2 * STEP), centre + 2 * STEP + 1)
}

/// needle 在 hay 里 [from, to) 范围内最像的起点（归一化相关）
fn locate(hay: &[f32], needle: &[f32], from: usize, to: usize) -> (usize, f64) {
    let mut best = (from, f64::MIN);
    let norm_n: f64 = needle.iter().map(|&x| f64::from(x).powi(2)).sum::<f64>().sqrt();
    for start in from..to.min(hay.len().saturating_sub(needle.len())) {
        let seg = &hay[start..start + needle.len()];
        let dot: f64 = seg.iter().zip(needle).map(|(&a, &b)| f64::from(a) * f64::from(b)).sum();
        let norm_s: f64 = seg.iter().map(|&x| f64::from(x).powi(2)).sum::<f64>().sqrt();
        let score = dot / (norm_s * norm_n + 1e-12);
        if score > best.1 {
            best = (start, score);
        }
    }
    best
}

#[test]
#[ignore = "要出声，手动跑"]
fn real_device_gapless_probe() {
    let a = std::env::var("HM_PROBE_A").map(PathBuf::from).unwrap_or_else(|_| fixture("chirp-a.flac"));
    let b = std::env::var("HM_PROBE_B").map(PathBuf::from).unwrap_or_else(|_| fixture("chirp-b.flac"));

    let device = cpal::default_host().default_output_device().expect("没有默认输出设备");
    let config = device.default_output_config().unwrap();
    let rate = config.sample_rate();
    let channels = usize::from(config.channels());
    println!("输出设备 {} Hz {} 声道", rate, channels);

    // 环回录音：在输出设备上建输入流
    let recorded = Arc::new(Mutex::new(Vec::<f32>::new()));
    let sink = recorded.clone();
    let capture = device
        .build_input_stream::<f32, _, _>(
            config.config(),
            move |data: &[f32], _: &cpal::InputCallbackInfo| {
                sink.lock().unwrap().extend(data.iter().step_by(channels));
            },
            |e| eprintln!("录音: {e}"),
            None,
        )
        .expect("建环回录音失败");
    capture.play().unwrap();

    let ref_a = reference(&a, rate);
    let ref_b = reference(&b, rate);

    let (tx, rx) = std::sync::mpsc::channel();
    let events = Arc::new(Mutex::new(Vec::new()));
    let job_tx = tx.clone();
    let event_sink = CollectSink(events.clone());
    let engine = std::thread::spawn(move || {
        let mut core = EngineCore::new(Box::new(event_sink), Box::new(CpalFactory), job_tx, None);
        core.run(rx);
    });
    let send = |c: Command| tx.send(Msg::Command(c)).unwrap();
    send(Command::SetVolume(0.3));
    let spec = |p: &Path| SourceSpec::File { path: p.to_string_lossy().into_owned() };
    // 真歌只放 A 的最后几秒，录音不用录整首
    let a_from = ref_a.len().saturating_sub(rate as usize * PROBE_TAIL_SECONDS);
    let start_at = a_from as f64 / f64::from(rate);
    send(Command::Play { id: 1, source: spec(&a), start_at, auto_start: true });
    send(Command::ArmNext(Some((2, spec(&b)))));

    let deadline = Instant::now() + Duration::from_secs_f64((ref_a.len() - a_from + ref_b.len()) as f64 / f64::from(rate) + 10.0);
    loop {
        if events.lock().unwrap().iter().any(|e| matches!(e, AudioEvent::Ended { playback_id: 2 })) {
            break;
        }
        assert!(Instant::now() < deadline, "没等到第二段放完: {:?}", events.lock().unwrap());
        std::thread::sleep(Duration::from_millis(20));
    }
    std::thread::sleep(Duration::from_millis(500));
    drop(capture);
    let (reply, _done) = oneshot::channel();
    send(Command::Shutdown { reply });
    engine.join().unwrap();

    let rec = recorded.lock().unwrap().clone();
    let (gap, score_before, score_after) = splice_gap(&rec, &ref_a[a_from..], &ref_b, 0.3, rate);
    println!("拼接点前后两段的相关：{score_before:.4} / {score_after:.4}");
    println!("拼接处多出 {gap} 帧（{:.3} 毫秒，正 = 有空档，负 = 少了一段）", gap as f64 * 1000.0 / f64::from(rate));
    assert!(score_before > 0.9 && score_after > 0.9, "相关太低，录音可能混进了别的声音");
    assert_eq!(gap, 0);
}

/// 真歌只放 A 结尾前这么多秒
const PROBE_TAIL_SECONDS: usize = 4;

/// 在录音里分别找 a 结尾前、b 开头后的一小段，返回拼接处多出的帧数与两段的相关系数。
/// a 是实际放出来的那一截（从开始放的位置到结尾）
fn splice_gap(rec: &[f32], a: &[f32], b: &[f32], gain: f32, rate: u32) -> (i64, f64, f64) {
    let window = (rate as usize) * 3 / 10;
    let guard = (rate as usize) / 20;
    // 按电平找到开始出声的位置，再在预期位置前后半秒里找
    let onset = rec.iter().position(|&s| s.abs() > 0.01).expect("录音里没有声音");
    let before: Vec<f32> = a[a.len() - guard - window..a.len() - guard].iter().map(|s| s * gain).collect();
    let after: Vec<f32> = b[guard..guard + window].iter().map(|s| s * gain).collect();
    let expect_before = onset + a.len() - guard - window;
    let span = rate as usize / 2;
    let (pos_before, score_before) = locate_fast(rec, &before, expect_before.saturating_sub(span), expect_before + span);
    let expect_after = pos_before + window + 2 * guard;
    let (pos_after, score_after) = locate_fast(rec, &after, expect_after.saturating_sub(span), expect_after + span);
    (pos_after as i64 - expect_after as i64, score_before, score_after)
}

/// 分析法自证区分力：人为插 48 帧（1 毫秒）静音能量出 48，不插量出 0
#[test]
fn splice_gap_analysis_detects_inserted_silence() {
    use crate::audio::decode::tests::{chirp, CHIRP_FRAMES, CHIRP_SPLIT};
    let a = chirp(0, CHIRP_SPLIT);
    let b = chirp(CHIRP_SPLIT, CHIRP_FRAMES);
    for inserted in [0usize, 48, 3840] {
        let mut rec = vec![0.0f32; 1234];
        rec.extend(a.iter().map(|s| s * 0.3));
        rec.extend(std::iter::repeat_n(0.0, inserted));
        rec.extend(b.iter().map(|s| s * 0.3));
        rec.extend(std::iter::repeat_n(0.0, 4800));
        let (gap, _, _) = splice_gap(&rec, &a, &b, 0.3, 48_000);
        assert_eq!(gap, inserted as i64);
    }
}
