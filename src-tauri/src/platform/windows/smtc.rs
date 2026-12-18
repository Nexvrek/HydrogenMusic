// 系统媒体控件 SMTC：按音量键弹出的媒体浮层、键盘媒体键、锁屏上的播放控件。
//
// 歌曲由原生播放引擎在主进程里出声，WebView2 不再替我们建媒体会话，所以宿主自己接 SMTC。取法是 ISystemMediaTransportControlsInterop::GetForWindow(主窗口)。SMTC 绑在哪个窗口，Windows 就按那个窗口的 AppUserModelID 解析浮层里的名字和图标，所以取之前先把 bundle identifier 打到主窗口上（与 media_identity 给 WebView2 窗口打的是同一个值，开始菜单快捷方式上也是它）。
//
// 懒建：第一次收到前端推来的状态才建，在那之前系统里什么都不出现。没有当前曲时关掉 IsEnabled，浮层里不显示。
//
// 线程模型：GetForWindow 放到主线程（窗口所在线程）上调，拿到的 SystemMediaTransportControls 是 agile 对象，交给专用线程，之后的所有调用都在专用线程上做；按钮与拖进度的回调由系统线程调进来，只 try_send 给转发线程，由转发线程 emit 给主窗口，回调里不做别的事（照 thumbbar 的分工）。
use std::sync::mpsc::{sync_channel, Receiver, SyncSender, TrySendError};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use base64::Engine;
use tauri::{AppHandle, Emitter};
use windows::core::{factory, HSTRING};
use windows::Foundation::{EventRegistrationToken, TimeSpan, TypedEventHandler, Uri};
use windows::Media::{
    MediaPlaybackStatus, MediaPlaybackType, PlaybackPositionChangeRequestedEventArgs,
    SystemMediaTransportControls, SystemMediaTransportControlsButton,
    SystemMediaTransportControlsButtonPressedEventArgs, SystemMediaTransportControlsTimelineProperties,
};
use windows::Storage::Streams::{DataWriter, InMemoryRandomAccessStream, RandomAccessStreamReference};
use windows::Win32::Foundation::HWND;
use windows::Win32::System::WinRT::{
    ISystemMediaTransportControlsInterop, RoInitialize, RoUninitialize, RO_INIT_MULTITHREADED,
};

use super::media_identity;
use crate::platform::{MediaControlsAction, MediaControlsState, MediaCover, MediaStatus, MEDIA_CONTROLS_EVENT};
use crate::{dbg_log, err_log};

/// 进度不必每次都刷给系统：隔这么久刷一次，或者与按播放推算的位置差出这么多（拖了进度条）就当场刷
const TIMELINE_INTERVAL: Duration = Duration::from_secs(1);
const TIMELINE_JUMP_SECONDS: f64 = 1.5;
/// 封面字节上限。内嵌封面与自定义曲绘一般几百 KB，超了不显示封面，也不至于把一个超大文件读进内存
const MAX_COVER_BYTES: usize = 16 * 1024 * 1024;
/// 在主线程上取 SMTC 的等待上限
const ACQUIRE_TIMEOUT: Duration = Duration::from_secs(3);
/// WinRT 的 TimeSpan 以 100 纳秒为单位
const TICKS_PER_SECOND: f64 = 10_000_000.0;

enum Msg {
    Update(Box<MediaControlsState>),
    Shutdown(SyncSender<()>),
}

static TX: OnceLock<SyncSender<Msg>> = OnceLock::new();

/// 主窗口就绪后调一次：只起线程，不建 SMTC
pub fn setup(hwnd: isize, app: AppHandle, app_id: String) {
    let (tx, rx) = sync_channel::<Msg>(32);
    if TX.set(tx).is_err() {
        return;
    }
    let (action_tx, action_rx) = sync_channel::<MediaControlsAction>(16);
    let forward_app = app.clone();
    std::thread::spawn(move || {
        while let Ok(action) = action_rx.recv() {
            dbg_log!("[smtc] action: {:?}", action);
            let _ = forward_app.emit_to("main", MEDIA_CONTROLS_EVENT, action);
        }
    });
    std::thread::spawn(move || owner_main(rx, hwnd, app, app_id, action_tx));
}

/// 前端推来的状态，任意线程可调
pub fn update(state: MediaControlsState) {
    if let Some(tx) = TX.get() {
        // 队列满说明专用线程卡住半分钟以上了（前端至多每秒推一次，状态变化另算），这一次丢掉；卡成这样系统控件本来也刷不动
        let _ = tx.try_send(Msg::Update(Box::new(state)));
    }
}

/// 退出时调：注销回调、清掉浮层。卡住时最多等一秒
pub fn shutdown() {
    if let Some(tx) = TX.get() {
        let (ack_tx, ack_rx) = sync_channel::<()>(1);
        // 不用会阻塞的 send：专用线程卡住时队列会被状态推送塞满，send 会在开始等回执之前就卡死
        match tx.try_send(Msg::Shutdown(ack_tx)) {
            Ok(()) => {
                let _ = ack_rx.recv_timeout(Duration::from_secs(1));
            }
            Err(TrySendError::Full(_)) => err_log!("[smtc] 专用线程卡住了，关停消息发不进去，不等它"),
            Err(TrySendError::Disconnected(_)) => {}
        }
    }
}

struct Live {
    controls: SystemMediaTransportControls,
    button_token: EventRegistrationToken,
    seek_token: EventRegistrationToken,
}

/// 上一次真正刷给系统的东西，没变就不重刷（封面尤其贵）
#[derive(Default)]
struct Shown {
    status: Option<MediaStatus>,
    meta: Option<(String, String, String, Option<MediaCover>)>,
    duration: Option<f64>,
    timeline_at: Option<(Instant, f64)>,
}

fn owner_main(rx: Receiver<Msg>, hwnd: isize, app: AppHandle, app_id: String, action_tx: SyncSender<MediaControlsAction>) {
    // SAFETY: 本线程独占，RoUninitialize 在同线程末尾配对调用
    if let Err(e) = unsafe { RoInitialize(RO_INIT_MULTITHREADED) } {
        err_log!("[smtc] RoInitialize failed: {}", e);
        return;
    }
    let mut live: Option<Live> = None;
    let mut acquire_failed = false;
    let mut shown = Shown::default();
    let ack = loop {
        match rx.recv() {
            Ok(Msg::Update(state)) => {
                if live.is_none() && !acquire_failed {
                    match acquire(hwnd, &app, &app_id, &action_tx) {
                        Ok(l) => live = Some(l),
                        Err(e) => {
                            // 取不到就不再试：功能是锦上添花，反复去主线程上折腾不值
                            err_log!("[smtc] acquire failed: {}", e);
                            acquire_failed = true;
                        }
                    }
                }
                if let Some(l) = &live {
                    if let Err(e) = apply(&l.controls, &state, &mut shown) {
                        err_log!("[smtc] update failed: {}", e);
                    }
                }
            }
            Ok(Msg::Shutdown(ack)) => break Some(ack),
            Err(_) => break None,
        }
    };
    if let Some(l) = live.take() {
        let _ = l.controls.RemoveButtonPressed(l.button_token);
        let _ = l.controls.RemovePlaybackPositionChangeRequested(l.seek_token);
        if let Ok(updater) = l.controls.DisplayUpdater() {
            let _ = updater.ClearAll();
            let _ = updater.Update();
        }
        let _ = l.controls.SetIsEnabled(false);
    }
    // SAFETY: 与开头的 RoInitialize 配对
    unsafe { RoUninitialize() };
    if let Some(ack) = ack {
        let _ = ack.send(());
    }
}

/// 打身份、在主线程上取 SMTC、开按钮、挂回调
fn acquire(hwnd: isize, app: &AppHandle, app_id: &str, action_tx: &SyncSender<MediaControlsAction>) -> Result<Live, String> {
    // SAFETY: hwnd 是主窗口句柄，窗口活到进程退出
    let window: HWND = unsafe { std::mem::transmute(hwnd) };
    media_identity::stamp(window, app_id).map_err(|e| format!("主窗口打 AppUserModelID 失败: {e}"))?;
    let (tx, rx) = sync_channel(1);
    app.run_on_main_thread(move || {
        // SAFETY: 同上；GetForWindow 返回的接口由 windows-rs 管引用计数
        let result = unsafe {
            factory::<SystemMediaTransportControls, ISystemMediaTransportControlsInterop>().and_then(|interop| {
                let window: HWND = std::mem::transmute(hwnd);
                interop.GetForWindow::<_, SystemMediaTransportControls>(window)
            })
        };
        let _ = tx.send(result);
    })
    .map_err(|e| format!("投递到主线程失败: {e}"))?;
    let controls = rx
        .recv_timeout(ACQUIRE_TIMEOUT)
        .map_err(|_| "主线程没有在时限内取到".to_string())?
        .map_err(|e| format!("GetForWindow: {e}"))?;
    let setup = || -> windows::core::Result<Live> {
        controls.SetIsPlayEnabled(true)?;
        controls.SetIsPauseEnabled(true)?;
        controls.SetIsNextEnabled(true)?;
        controls.SetIsPreviousEnabled(true)?;
        let tx = action_tx.clone();
        let button_token = controls.ButtonPressed(&TypedEventHandler::new(
            move |_: &Option<SystemMediaTransportControls>, args: &Option<SystemMediaTransportControlsButtonPressedEventArgs>| {
                if let Some(args) = args {
                    let action = match args.Button()? {
                        SystemMediaTransportControlsButton::Play => Some(MediaControlsAction::Play),
                        SystemMediaTransportControlsButton::Pause => Some(MediaControlsAction::Pause),
                        SystemMediaTransportControlsButton::Next => Some(MediaControlsAction::Next),
                        SystemMediaTransportControlsButton::Previous => Some(MediaControlsAction::Previous),
                        _ => None,
                    };
                    if let Some(action) = action {
                        let _ = tx.try_send(action);
                    }
                }
                Ok(())
            },
        ))?;
        let tx = action_tx.clone();
        let seek_token = controls.PlaybackPositionChangeRequested(&TypedEventHandler::new(
            move |_: &Option<SystemMediaTransportControls>, args: &Option<PlaybackPositionChangeRequestedEventArgs>| {
                if let Some(args) = args {
                    let position = args.RequestedPlaybackPosition()?.Duration as f64 / TICKS_PER_SECOND;
                    let _ = tx.try_send(MediaControlsAction::Seek { position: position.max(0.0) });
                }
                Ok(())
            },
        ))?;
        Ok(Live { controls: controls.clone(), button_token, seek_token })
    };
    let live = setup().map_err(|e| format!("配置 SMTC 失败: {e}"))?;
    dbg_log!("[smtc] acquired for main window as {}", app_id);
    Ok(live)
}

fn timespan(seconds: f64) -> TimeSpan {
    TimeSpan { Duration: (seconds.max(0.0) * TICKS_PER_SECOND) as i64 }
}

fn apply(controls: &SystemMediaTransportControls, state: &MediaControlsState, shown: &mut Shown) -> windows::core::Result<()> {
    if state.status == MediaStatus::None {
        if shown.status != Some(MediaStatus::None) {
            let updater = controls.DisplayUpdater()?;
            updater.ClearAll()?;
            updater.Update()?;
            controls.SetPlaybackStatus(MediaPlaybackStatus::Closed)?;
            controls.SetIsEnabled(false)?;
            *shown = Shown { status: Some(MediaStatus::None), ..Shown::default() };
        }
        return Ok(());
    }
    if shown.status.is_none_or(|s| s == MediaStatus::None) {
        controls.SetIsEnabled(true)?;
    }
    let meta = (state.title.clone(), state.artist.clone(), state.album.clone(), state.cover.clone());
    if shown.meta.as_ref() != Some(&meta) {
        let updater = controls.DisplayUpdater()?;
        updater.SetType(MediaPlaybackType::Music)?;
        let music = updater.MusicProperties()?;
        music.SetTitle(&HSTRING::from(&state.title))?;
        music.SetArtist(&HSTRING::from(&state.artist))?;
        music.SetAlbumTitle(&HSTRING::from(&state.album))?;
        match state.cover.as_ref().map(thumbnail) {
            Some(Ok(reference)) => updater.SetThumbnail(&reference)?,
            Some(Err(e)) => {
                dbg_log!("[smtc] cover skipped: {}", e);
                updater.SetThumbnail(None)?;
            }
            None => updater.SetThumbnail(None)?,
        }
        updater.Update()?;
        shown.meta = Some(meta);
        shown.timeline_at = None;
    }
    if shown.status != Some(state.status) {
        let status = if state.status == MediaStatus::Playing { MediaPlaybackStatus::Playing } else { MediaPlaybackStatus::Paused };
        controls.SetPlaybackStatus(status)?;
        shown.status = Some(state.status);
        shown.timeline_at = None;
    }
    update_timeline(controls, state, shown)
}

fn update_timeline(controls: &SystemMediaTransportControls, state: &MediaControlsState, shown: &mut Shown) -> windows::core::Result<()> {
    let (Some(duration), Some(position)) = (state.duration.filter(|d| *d > 0.0), state.position) else {
        return Ok(());
    };
    let position = position.clamp(0.0, duration);
    let due = match shown.timeline_at {
        None => true,
        Some((at, last)) => {
            let elapsed = at.elapsed();
            let predicted = if state.status == MediaStatus::Playing { last + elapsed.as_secs_f64() } else { last };
            shown.duration != Some(duration) || elapsed >= TIMELINE_INTERVAL || (position - predicted).abs() > TIMELINE_JUMP_SECONDS
        }
    };
    if !due {
        return Ok(());
    }
    let timeline = SystemMediaTransportControlsTimelineProperties::new()?;
    timeline.SetStartTime(timespan(0.0))?;
    timeline.SetEndTime(timespan(duration))?;
    timeline.SetMinSeekTime(timespan(0.0))?;
    timeline.SetMaxSeekTime(timespan(duration))?;
    timeline.SetPosition(timespan(position))?;
    controls.UpdateTimelineProperties(&timeline)?;
    shown.duration = Some(duration);
    shown.timeline_at = Some((Instant::now(), position));
    Ok(())
}

/// 封面转成系统要的流引用：网络地址交给系统自己取，其余读出字节放进内存流
fn thumbnail(cover: &MediaCover) -> Result<RandomAccessStreamReference, String> {
    let bytes = match cover {
        MediaCover::Url { url } => {
            if !(url.starts_with("https://") || url.starts_with("http://")) {
                return Err("封面地址不是 http".into());
            }
            let uri = Uri::CreateUri(&HSTRING::from(url)).map_err(|e| e.to_string())?;
            return RandomAccessStreamReference::CreateFromUri(&uri).map_err(|e| e.to_string());
        }
        MediaCover::DataUrl { data_url } => decode_data_url(data_url)?,
        MediaCover::File { path } => {
            let meta = std::fs::metadata(path).map_err(|e| format!("读封面文件失败: {e}"))?;
            if meta.len() > MAX_COVER_BYTES as u64 {
                return Err("封面文件太大".into());
            }
            std::fs::read(path).map_err(|e| format!("读封面文件失败: {e}"))?
        }
    };
    stream_from_bytes(&bytes).map_err(|e| format!("封面写入内存流失败: {e}"))
}

fn decode_data_url(data_url: &str) -> Result<Vec<u8>, String> {
    let (head, payload) = data_url.split_once(',').ok_or("data URL 格式不对")?;
    if !head.starts_with("data:") || !head.ends_with(";base64") {
        return Err("只认 base64 的 data URL".into());
    }
    if payload.len() / 4 * 3 > MAX_COVER_BYTES {
        return Err("封面太大".into());
    }
    base64::engine::general_purpose::STANDARD.decode(payload).map_err(|e| format!("data URL 解码失败: {e}"))
}

fn stream_from_bytes(bytes: &[u8]) -> windows::core::Result<RandomAccessStreamReference> {
    let stream = InMemoryRandomAccessStream::new()?;
    let writer = DataWriter::CreateDataWriter(&stream)?;
    writer.WriteBytes(bytes)?;
    writer.StoreAsync()?.get()?;
    writer.FlushAsync()?.get()?;
    writer.DetachStream()?;
    stream.Seek(0)?;
    RandomAccessStreamReference::CreateFromStream(&stream)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn data_url_decodes_base64_payload_only() {
        assert_eq!(decode_data_url("data:image/png;base64,aGk=").unwrap(), b"hi");
        assert!(decode_data_url("data:image/png,raw").is_err());
        assert!(decode_data_url("nonsense").is_err());
    }

    #[test]
    fn timespan_uses_100ns_ticks() {
        assert_eq!(timespan(1.5).Duration, 15_000_000);
        assert_eq!(timespan(-3.0).Duration, 0);
    }
}
