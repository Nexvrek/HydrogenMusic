// 音量合成器里把本应用的音频会话改成本应用的名字与图标。
//
// 两路声音：歌曲走原生播放引擎，会话挂在主进程上；在线 MV 还是从 WebView2 的子进程出声，Windows 给那种会话贴的标签取自创建它的进程，于是音量合成器里显示的是 Microsoft Edge WebView2 和 Edge 的图标，用户找不到我们。
// WebView2 官方没有对应 API（WebView2Feedback #2236，官方答复无进展），只能从宿主这边用 Core Audio 把会话的 DisplayName 与 IconPath 改掉。主进程自己的会话按 exe 的文件描述显示，本来就对，一并改只是让两路标签一致。
//
// 认领规则：会话的进程就是本进程，或者沿父进程链往上爬能爬到本进程，就是我们家的。WebView2 的音频会话通常挂在它的音频工具进程上，与浏览器进程隔一层，所以要爬链不能只比父 PID。用 SetGroupingParam 归组是行不通的：Sndvol 对一组会话任选一个当标签来源，撞运气。
//
// 会话是播放开始时才创建、静默一阵会过期重建的，所以启动扫一遍之后还要挂 IAudioSessionNotification，每个新会话出现时再认领一次。
// 默认输出设备换了，新设备上的会话归新设备的会话管理器管：挂 IMMNotificationClient 听默认设备变化，换到新设备的管理器上重新扫一遍、重新挂通知。
// 设备角色用 eConsole：cpal 与 Chromium 取默认输出设备都用它（用户把"默认设备"与"默认通信设备"分开设时两者才有区别）。
//
// 线程模型：专用线程做 COM 初始化与注册，然后阻塞等信号（默认设备变了、退出）；OnSessionCreated 由音频服务的线程回调进来，回调里直接对传入的会话改名改图标。
// OnDefaultDeviceChanged 也在系统线程上回调，规矩是不能在里面调回设备枚举器，所以只发一个信号给专用线程去换。
// MTA 下接口指针跨线程可用，这里也不持有任何跨回调的 COM 对象，只在回调内用完即丢。
use std::sync::mpsc::{sync_channel, Receiver, SyncSender, TrySendError};
use std::sync::OnceLock;
use std::time::Duration;

use windows::core::{implement, Interface, PCWSTR, HSTRING};
use windows::Win32::Foundation::S_OK;
use windows::Win32::Media::Audio::{
    eConsole, eRender, EDataFlow, ERole, IAudioSessionControl, IAudioSessionControl2,
    IAudioSessionManager2, IAudioSessionNotification, IAudioSessionNotification_Impl,
    IMMDeviceEnumerator, IMMNotificationClient, IMMNotificationClient_Impl, MMDeviceEnumerator,
    DEVICE_STATE,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL,
    COINIT_MULTITHREADED,
};
use windows::Win32::UI::Shell::PropertiesSystem::PROPERTYKEY;

use super::process_tree::{is_descendant_in, snapshot};
use crate::{dbg_log, err_log};

/// 音量合成器里显示的名字
const DISPLAY_NAME: &str = "HydrogenMusic";

enum Signal {
    /// 默认输出设备变了
    DefaultDeviceChanged,
    Shutdown(SyncSender<()>),
}

static SIGNAL_TX: OnceLock<SyncSender<Signal>> = OnceLock::new();

/// 应用启动时调一次。失败只影响音量合成器里的标签，不影响播放，所以不上抛
pub fn setup() {
    // 默认设备变化的信号只要知道"变过"就行，攒着没处理的多来几个也只换一次，队列给小一点
    let (tx, rx) = sync_channel::<Signal>(4);
    if SIGNAL_TX.set(tx).is_err() {
        return;
    }
    std::thread::spawn(move || worker_main(rx));
}

/// 退出时调一次：注销通知并释放 COM。工作线程卡住时不无限阻塞退出
pub fn shutdown() {
    if let Some(tx) = SIGNAL_TX.get() {
        let (ack_tx, ack_rx) = sync_channel::<()>(1);
        // 不用会阻塞的 send：工作线程卡住时队列会被设备变化的信号塞满，send 会在开始等回执之前就卡死
        match tx.try_send(Signal::Shutdown(ack_tx)) {
            Ok(()) => {
                let _ = ack_rx.recv_timeout(Duration::from_secs(1));
            }
            Err(TrySendError::Full(_)) => err_log!("[audio-session] 工作线程卡住了，关停信号发不进去，不等它"),
            Err(TrySendError::Disconnected(_)) => {}
        }
    }
}

/// 挂在某个设备会话管理器上的那一套
struct Attached {
    manager: IAudioSessionManager2,
    notification: IAudioSessionNotification,
    device_id: String,
}

fn worker_main(rx: Receiver<Signal>) {
    // SAFETY: 本线程独占，CoUninitialize 在同线程末尾配对调用
    unsafe {
        if let Err(e) = CoInitializeEx(None, COINIT_MULTITHREADED).ok() {
            err_log!("[audio-session] CoInitializeEx failed: {}", e);
            return;
        }
    }
    // SAFETY: 标准 Core Audio 初始化
    let enumerator: IMMDeviceEnumerator = match unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) } {
        Ok(e) => e,
        Err(e) => {
            err_log!("[audio-session] create device enumerator failed: {}", e);
            unsafe { CoUninitialize() };
            return;
        }
    };
    let host_pid = std::process::id();
    let icon_path = std::env::current_exe()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();

    let device_watcher: Option<IMMNotificationClient> = SIGNAL_TX.get().map(|tx| DeviceWatcher { tx: tx.clone() }.into());
    if let Some(watcher) = &device_watcher {
        // SAFETY: enumerator 有效，watcher 由 COM 引用计数持有到注销
        if let Err(e) = unsafe { enumerator.RegisterEndpointNotificationCallback(watcher) } {
            err_log!("[audio-session] RegisterEndpointNotificationCallback failed: {}", e);
        }
    }

    let mut attached = attach(&enumerator, host_pid, &icon_path);
    let ack = loop {
        match rx.recv() {
            Ok(Signal::DefaultDeviceChanged) => {
                let new_id = default_device_id(&enumerator);
                if new_id.is_some() && new_id.as_deref() == attached.as_ref().map(|a| a.device_id.as_str()) {
                    continue;
                }
                dbg_log!("[audio-session] default render device changed, re-attaching");
                detach(attached.take());
                attached = attach(&enumerator, host_pid, &icon_path);
            }
            Ok(Signal::Shutdown(ack)) => break Some(ack),
            Err(_) => break None,
        }
    };

    detach(attached);
    if let Some(watcher) = &device_watcher {
        // SAFETY: 与注册配对
        unsafe {
            let _ = enumerator.UnregisterEndpointNotificationCallback(watcher);
        }
    }
    drop(device_watcher);
    drop(enumerator);
    unsafe { CoUninitialize() };
    if let Some(ack) = ack {
        let _ = ack.send(());
    }
}

fn default_device_id(enumerator: &IMMDeviceEnumerator) -> Option<String> {
    // SAFETY: 标准 Core Audio 调用，返回值经 Result 检查
    let id = unsafe { enumerator.GetDefaultAudioEndpoint(eRender, eConsole).and_then(|device| device.GetId()) };
    let id = match id {
        Ok(id) => id,
        Err(e) => {
            // 输出设备全拔了也会走到这里
            dbg_log!("[audio-session] 取默认输出设备的 ID 失败: {}", e);
            return None;
        }
    };
    // SAFETY: GetId 返回的字符串归调用方，读完用 CoTaskMemFree 释放，之后不再碰
    let text = unsafe {
        let text = id.to_string();
        CoTaskMemFree(Some(id.0 as *const _));
        text
    };
    match text {
        Ok(text) => Some(text),
        Err(e) => {
            dbg_log!("[audio-session] 默认输出设备的 ID 读不成字符串: {}", e);
            None
        }
    }
}

/// 打开当前默认输出设备的会话管理器，扫一遍已有会话，挂上新会话通知
fn attach(enumerator: &IMMDeviceEnumerator, host_pid: u32, icon_path: &str) -> Option<Attached> {
    // SAFETY: 标准 Core Audio 初始化序列，各步返回值都经 Result 检查
    let manager = unsafe {
        enumerator
            .GetDefaultAudioEndpoint(eRender, eConsole)
            .and_then(|device| device.Activate::<IAudioSessionManager2>(CLSCTX_ALL, None))
    };
    let manager = match manager {
        Ok(m) => m,
        Err(e) => {
            // 没有输出设备（全拔了）时也会走到这里，等下次默认设备变化再来
            err_log!("[audio-session] open session manager failed: {}", e);
            return None;
        }
    };
    let device_id = default_device_id(enumerator).unwrap_or_default();

    // 已经存在的会话（比如本次播放已开始）先扫一遍
    claim_existing_sessions(&manager, host_pid, icon_path);

    let notification: IAudioSessionNotification = SessionWatcher { host_pid, icon_path: icon_path.to_string() }.into();
    // SAFETY: manager 有效，notification 由 COM 引用计数持有到 Unregister
    if let Err(e) = unsafe { manager.RegisterSessionNotification(&notification) } {
        err_log!("[audio-session] RegisterSessionNotification failed: {}", e);
    } else {
        dbg_log!("[audio-session] watching default render device sessions");
    }
    Some(Attached { manager, notification, device_id })
}

fn detach(attached: Option<Attached>) {
    if let Some(a) = attached {
        // SAFETY: 与 attach 里的注册配对
        unsafe {
            let _ = a.manager.UnregisterSessionNotification(&a.notification);
        }
    }
}

fn claim_existing_sessions(manager: &IAudioSessionManager2, host_pid: u32, icon_path: &str) {
    // SAFETY: manager 有效；枚举器返回的每个会话都是独立引用
    unsafe {
        let list = match manager.GetSessionEnumerator() {
            Ok(l) => l,
            Err(e) => {
                err_log!("[audio-session] GetSessionEnumerator failed: {}", e);
                return;
            }
        };
        let count = list.GetCount().unwrap_or(0);
        for i in 0..count {
            if let Ok(session) = list.GetSession(i) {
                claim_if_ours(&session, host_pid, icon_path);
            }
        }
    }
}

/// 会话属于本进程树就改名改图标。每个分支都留日志：这条功能没有 UI 可见的反馈，出了问题只能靠日志判断是没认领到还是改失败了
fn claim_if_ours(session: &IAudioSessionControl, host_pid: u32, icon_path: &str) {
    // SAFETY: session 有效；cast 失败返回 Err 不会解引用
    unsafe {
        let session2 = match session.cast::<IAudioSessionControl2>() {
            Ok(s) => s,
            Err(e) => {
                dbg_log!("[audio-session] skip: cast IAudioSessionControl2 failed: {}", e);
                return;
            }
        };
        // 系统提示音会话没有进程归属，跳过。这个方法返回裸 HRESULT：S_OK 是"是"，S_FALSE 是"不是"，两个都是成功码，拿 is_ok 判会把所有会话都当成系统提示音
        if session2.IsSystemSoundsSession() == S_OK {
            dbg_log!("[audio-session] skip: system sounds session");
            return;
        }
        let pid = match session2.GetProcessId() {
            Ok(p) => p,
            Err(e) => {
                dbg_log!("[audio-session] skip: GetProcessId failed: {}", e);
                return;
            }
        };
        if pid == 0 {
            dbg_log!("[audio-session] skip: session has no process");
            return;
        }
        // 本进程自己的会话（原生播放引擎）直接认；WebView2 那边的要爬父链
        if pid != host_pid && !is_descendant_in(&snapshot(), pid, host_pid) {
            dbg_log!("[audio-session] skip: pid {} not under host {}", pid, host_pid);
            return;
        }
        dbg_log!("[audio-session] claim: pid {} is ours", pid);
        let name = HSTRING::from(DISPLAY_NAME);
        match session.SetDisplayName(PCWSTR(name.as_ptr()), std::ptr::null()) {
            Ok(()) => dbg_log!("[audio-session] pid {} display name set", pid),
            Err(e) => err_log!("[audio-session] pid {} SetDisplayName failed: {}", pid, e),
        }
        if icon_path.is_empty() {
            return;
        }
        let icon = HSTRING::from(icon_path);
        match session.SetIconPath(PCWSTR(icon.as_ptr()), std::ptr::null()) {
            Ok(()) => dbg_log!("[audio-session] pid {} icon path set", pid),
            Err(e) => err_log!("[audio-session] pid {} SetIconPath failed: {}", pid, e),
        }
    }
}

#[implement(IAudioSessionNotification)]
struct SessionWatcher {
    host_pid: u32,
    icon_path: String,
}

impl IAudioSessionNotification_Impl for SessionWatcher_Impl {
    fn OnSessionCreated(&self, newsession: Option<&IAudioSessionControl>) -> windows::core::Result<()> {
        if let Some(session) = newsession {
            claim_if_ours(session, self.host_pid, &self.icon_path);
        }
        Ok(())
    }
}

/// 听默认输出设备的变化。回调在系统线程上，只发信号，不碰设备枚举器
#[implement(IMMNotificationClient)]
struct DeviceWatcher {
    tx: SyncSender<Signal>,
}

impl IMMNotificationClient_Impl for DeviceWatcher_Impl {
    fn OnDeviceStateChanged(&self, _device_id: &PCWSTR, _state: DEVICE_STATE) -> windows::core::Result<()> {
        Ok(())
    }

    fn OnDeviceAdded(&self, _device_id: &PCWSTR) -> windows::core::Result<()> {
        Ok(())
    }

    fn OnDeviceRemoved(&self, _device_id: &PCWSTR) -> windows::core::Result<()> {
        Ok(())
    }

    fn OnDefaultDeviceChanged(&self, flow: EDataFlow, role: ERole, _device_id: &PCWSTR) -> windows::core::Result<()> {
        if flow == eRender && role == eConsole {
            // 队列满说明已经有没处理的同类信号，丢掉这一个不影响结果
            if let Err(TrySendError::Disconnected(_)) = self.tx.try_send(Signal::DefaultDeviceChanged) {
                dbg_log!("[audio-session] worker gone, default device change ignored");
            }
        }
        Ok(())
    }

    fn OnPropertyValueChanged(&self, _device_id: &PCWSTR, _key: &PROPERTYKEY) -> windows::core::Result<()> {
        Ok(())
    }
}
