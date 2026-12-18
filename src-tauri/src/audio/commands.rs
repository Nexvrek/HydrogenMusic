//! 前端调用的命令。只做参数检查，然后发给引擎线程；要结果的（预载、释放文件、快照）等引擎回执。
//! 引擎的事件经 audio:event 定向发给主窗口，辅助窗口不收。

use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use serde::Deserialize;
use tauri::{AppHandle, Emitter, State};
use tokio::sync::oneshot;

use super::engine::{Command, EngineCore, KeptPreload, Msg, Snapshot, SourceSpec};
use super::events::{AudioEvent, EventSink};
use super::output::CpalFactory;
use super::render::PlaybackId;
use super::source::http::HttpResource;

/// 退出时等引擎收尾的上限，与平台层其他组件的关停回执一致
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(1);

pub(crate) struct AudioEngine {
    tx: Sender<Msg>,
    thread: Mutex<Option<JoinHandle<()>>>,
}

struct TauriSink(AppHandle);

impl EventSink for TauriSink {
    fn emit(&mut self, event: AudioEvent) {
        // 主窗口没了（退出途中）发不出去，没人要听了，丢掉即可
        let _ = self.0.emit_to("main", "audio:event", event);
    }
}

impl AudioEngine {
    /// 起引擎线程。输出设备等第一次真要放歌或预载时才打开
    pub(crate) fn start(app: AppHandle) -> Self {
        let (tx, rx) = mpsc::channel();
        let job_tx = tx.clone();
        let thread = std::thread::Builder::new()
            .name("hm-audio-engine".into())
            .spawn(move || {
                let mut core = EngineCore::new(Box::new(TauriSink(app)), Box::new(CpalFactory), job_tx, None);
                core.run(rx);
            })
            .expect("播放引擎线程起不来");
        Self { tx, thread: Mutex::new(Some(thread)) }
    }

    fn send(&self, command: Command) -> Result<(), String> {
        self.tx.send(Msg::Command(command)).map_err(|_| "播放引擎已停止".to_string())
    }

    /// 退出请求一到就停声：前端 flush 期间不该还在响
    pub(crate) fn silence_for_exit(&self) {
        let _ = self.send(Command::Stop { fade: false });
    }

    /// 进程退出前收尾：停输出、停全部解码线程。最多等一秒，等不到也照样往下退
    pub(crate) fn shutdown(&self) {
        let (reply, mut done) = oneshot::channel();
        if self.send(Command::Shutdown { reply }).is_err() {
            return;
        }
        let deadline = Instant::now() + SHUTDOWN_TIMEOUT;
        while Instant::now() < deadline {
            if done.try_recv().is_ok() {
                if let Some(thread) = self.thread.lock().ok().and_then(|mut t| t.take()) {
                    let _ = thread.join();
                }
                return;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        crate::err_log!("[audio] 引擎关停超时");
    }

    /// 当前在放的这首要是这个地址，借它的下载缓存（见 Command::CurrentResource）。拿着它期间资源不会被放掉，用完尽快丢
    pub(crate) async fn current_resource(&self, url: String) -> Result<Option<Arc<HttpResource>>, String> {
        self.request(|reply| Command::CurrentResource { url, reply }).await
    }

    async fn request<T>(&self, make: impl FnOnce(oneshot::Sender<T>) -> Command) -> Result<T, String> {
        let (reply, response) = oneshot::channel();
        self.send(make(reply))?;
        response.await.map_err(|_| "播放引擎已停止".to_string())
    }
}

fn finite(name: &str, value: f64) -> Result<f64, String> {
    if value.is_finite() {
        Ok(value)
    } else {
        Err(format!("{name} 不是有效数字"))
    }
}

#[tauri::command]
pub(crate) fn audio_play(
    engine: State<'_, AudioEngine>,
    playback_id: PlaybackId,
    source: SourceSpec,
    start_at: f64,
    auto_start: bool,
) -> Result<(), String> {
    // 退出流程开始后不再起新的播放，而且是不声不响地不起：报错的话前端会当成这首放不了、走失败链换下一首，退出前 flush 存下来的当前曲就变了
    if crate::exit_requested() {
        crate::dbg_log!("[audio] 正在退出，忽略 play {playback_id}");
        return Ok(());
    }
    let start_at = finite("startAt", start_at)?.max(0.0);
    engine.send(Command::Play { id: playback_id, source, start_at, auto_start })
}

#[tauri::command]
pub(crate) fn audio_resume(engine: State<'_, AudioEngine>, playback_id: PlaybackId) -> Result<(), String> {
    // 同 audio_play，退出途中不出声也不报错
    if crate::exit_requested() {
        return Ok(());
    }
    engine.send(Command::Resume { id: playback_id })
}

#[tauri::command]
pub(crate) fn audio_pause(engine: State<'_, AudioEngine>, playback_id: PlaybackId, user: bool) -> Result<(), String> {
    engine.send(Command::Pause { id: playback_id, user })
}

#[tauri::command]
pub(crate) fn audio_seek(
    engine: State<'_, AudioEngine>,
    playback_id: PlaybackId,
    time: f64,
    resume: bool,
) -> Result<(), String> {
    let time = finite("time", time)?;
    let resume = resume && !crate::exit_requested();
    engine.send(Command::Seek { id: playback_id, time, resume })
}

#[tauri::command]
pub(crate) fn audio_stop(engine: State<'_, AudioEngine>, fade: bool) -> Result<(), String> {
    engine.send(Command::Stop { fade })
}

#[tauri::command]
pub(crate) fn audio_set_volume(engine: State<'_, AudioEngine>, volume: f64) -> Result<(), String> {
    let volume = finite("volume", volume)?.clamp(0.0, 1.0) as f32;
    engine.send(Command::SetVolume(volume))
}

#[tauri::command]
pub(crate) fn audio_set_fade(engine: State<'_, AudioEngine>, enabled: bool) -> Result<(), String> {
    engine.send(Command::SetFade(enabled))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ArmNextArgs {
    playback_id: PlaybackId,
    source: SourceSpec,
}

/// 预排无缝衔接的下一首；传 null 撤销
#[tauri::command]
pub(crate) fn audio_arm_next(engine: State<'_, AudioEngine>, next: Option<ArmNextArgs>) -> Result<(), String> {
    engine.send(Command::ArmNext(next.map(|n| (n.playback_id, n.source))))
}

/// 预载：先把开头解好放着。返回是否就绪（失败或被撤掉都是 false）。order 是这首在预载带里的位置，定下载优先级
#[tauri::command]
pub(crate) async fn audio_prepare(
    engine: State<'_, AudioEngine>,
    source: SourceSpec,
    seconds: f64,
    bitrate: Option<u64>,
    order: u32,
) -> Result<bool, String> {
    let seconds = finite("seconds", seconds)?.max(0.0);
    engine.request(|reply| Command::Prepare { source, seconds, bitrate, order, reply }).await
}

/// 只留 keep 里的预载（按路径或地址认），其余放掉；留下的按带来的位置重排下载优先级
#[tauri::command]
pub(crate) fn audio_release_prepared(engine: State<'_, AudioEngine>, keep: Vec<KeptPreload>) -> Result<(), String> {
    engine.send(Command::ReleasePrepared { keep })
}

#[tauri::command]
pub(crate) fn audio_drop_prepared(engine: State<'_, AudioEngine>, key: String) -> Result<(), String> {
    engine.send(Command::DropPrepared { key })
}

/// 删本地文件前调：所有打开过这个文件的解码线程都退出、句柄放掉之后才返回
#[tauri::command]
pub(crate) async fn audio_release_file(engine: State<'_, AudioEngine>, path: String) -> Result<(), String> {
    engine.request(|reply| Command::ReleaseFile { path, reply }).await?
}

#[tauri::command]
pub(crate) async fn audio_snapshot(engine: State<'_, AudioEngine>) -> Result<Snapshot, String> {
    engine.request(|reply| Command::Snapshot { reply }).await
}
