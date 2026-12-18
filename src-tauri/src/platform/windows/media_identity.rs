// 媒体浮层（SMTC）里的应用身份：把本应用的 AppUserModelID 打到 WebView2 浏览器进程的顶层窗口上。
//
// Chromium 把 SMTC 会话绑在浏览器进程自己的隐藏窗口（gfx::SingletonHwnd）上，Windows 按那个窗口的 AppUserModelID 解析浮层里的应用名和图标；WebView2 的浏览器进程没有任何身份，浮层就显示"未知应用"。
// 跨进程用 SHGetPropertyStoreForWindow 给它的窗口写 System.AppUserModel.ID 是有效的（实测），Chromium 在第一次播放时才建会话、那时从窗口上读走，所以要赶在第一次播放之前打：宿主在 WebView 起来后立即调。
//
// 名字和图标不是这里给的：浮层只认带同一 AppUserModelID 的开始菜单快捷方式（注册表 HKCU\Software\Classes\AppUserModelId 那套只给 toast 通知用，实测浮层不认）。安装器已经给快捷方式写了 bundle identifier，装机版零额外登记；dev 没有快捷方式，浮层仍是"未知应用"，属预期。
use std::time::Duration;

use windows::Win32::Foundation::{BOOL, HWND, LPARAM, E_OUTOFMEMORY};
use windows::Win32::Storage::EnhancedStorage::PKEY_AppUserModel_ID;
use windows::Win32::System::Com::{
    CoInitializeEx, CoTaskMemAlloc, CoUninitialize, COINIT_APARTMENTTHREADED,
};
use windows::Win32::UI::Shell::PropertiesSystem::{IPropertyStore, SHGetPropertyStoreForWindow};
use windows::Win32::UI::WindowsAndMessaging::{EnumWindows, GetWindowThreadProcessId};
use windows_core::{imp, PROPVARIANT};

use super::process_tree::{is_descendant_in, snapshot};
use crate::{dbg_log, err_log};

/// WebView2 的浏览器进程名，SMTC 会话所在的进程
const BROWSER_EXE: &str = "msedgewebview2.exe";
/// 浏览器进程的窗口在 WebView 建好后通常已经存在；没等到就短间隔重试几次
const ATTEMPTS: usize = 10;
const RETRY_INTERVAL: Duration = Duration::from_millis(300);
/// wtypes.h 的 VT_LPWSTR。windows-core 的 PROPVARIANT 只提供 BSTR 形态的构造，这里手工拼 LPWSTR
const VT_LPWSTR: u16 = 31;

/// WebView 建好之后调一次。工作在独立线程，失败只影响浮层里的名字图标，不上抛
pub fn claim(app_id: String) {
    std::thread::spawn(move || worker(&app_id));
}

fn worker(app_id: &str) {
    // SAFETY: 本线程独占，CoUninitialize 在同线程末尾配对调用
    unsafe {
        if let Err(e) = CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok() {
            err_log!("[media-identity] CoInitializeEx failed: {}", e);
            return;
        }
    }
    let host_pid = std::process::id();
    let mut stamped = 0usize;
    for attempt in 1..=ATTEMPTS {
        let pids = browser_pids(host_pid);
        let windows = if pids.is_empty() {
            Vec::new()
        } else {
            top_level_windows_of(&pids)
        };
        for &(hwnd, pid) in &windows {
            match stamp(hwnd, app_id) {
                Ok(()) => {
                    stamped += 1;
                    dbg_log!(
                        "[media-identity] stamped hwnd {:#x} (pid {}) as {}",
                        hwnd.0 as isize,
                        pid,
                        app_id
                    );
                }
                Err(e) => err_log!(
                    "[media-identity] hwnd {:#x} (pid {}) stamp failed: {}",
                    hwnd.0 as isize,
                    pid,
                    e
                ),
            }
        }
        if stamped > 0 {
            break;
        }
        dbg_log!(
            "[media-identity] attempt {}: browser processes {:?}, top-level windows {}",
            attempt,
            pids,
            windows.len()
        );
        std::thread::sleep(RETRY_INTERVAL);
    }
    if stamped == 0 {
        err_log!(
            "[media-identity] skip: no webview browser window found under host {}",
            host_pid
        );
    }
    // SAFETY: 与 CoInitializeEx 配对
    unsafe { CoUninitialize() };
}

/// 本进程树下的 WebView2 浏览器进程。工具进程/渲染进程也是这个名字，一并收进来无害：它们没有顶层窗口
fn browser_pids(host_pid: u32) -> Vec<u32> {
    let entries = snapshot();
    entries
        .iter()
        .filter(|e| e.exe == BROWSER_EXE && is_descendant_in(&entries, e.pid, host_pid))
        .map(|e| e.pid)
        .collect()
}

struct EnumState<'a> {
    pids: &'a [u32],
    found: Vec<(HWND, u32)>,
}

unsafe extern "system" fn collect_window(hwnd: HWND, lparam: LPARAM) -> BOOL {
    // SAFETY: lparam 是 top_level_windows_of 栈上 EnumState 的地址，只在 EnumWindows 调用期间有效
    let state = &mut *(lparam.0 as *mut EnumState);
    let mut pid = 0u32;
    GetWindowThreadProcessId(hwnd, Some(&mut pid));
    if state.pids.contains(&pid) {
        state.found.push((hwnd, pid));
    }
    true.into()
}

fn top_level_windows_of(pids: &[u32]) -> Vec<(HWND, u32)> {
    let mut state = EnumState {
        pids,
        found: Vec::new(),
    };
    // SAFETY: 回调只在这次 EnumWindows 调用期间解引用 state，state 活到函数返回
    if let Err(e) = unsafe { EnumWindows(Some(collect_window), LPARAM(&mut state as *mut _ as isize)) } {
        err_log!("[media-identity] EnumWindows failed: {}", e);
    }
    state.found
}

/// 给一个窗口写 System.AppUserModel.ID。别的进程的窗口也能写（WebView2 浏览器进程那几个就是这么打的）；smtc.rs 用它给主窗口打
pub(super) fn stamp(hwnd: HWND, app_id: &str) -> windows::core::Result<()> {
    // SAFETY: 标准属性存储写入序列；PROPVARIANT 由 windows-core 的 Drop 走 PropVariantClear 释放
    unsafe {
        let store: IPropertyStore = SHGetPropertyStoreForWindow(hwnd)?;
        let value = lpwstr_propvariant(app_id)?;
        store.SetValue(&PKEY_AppUserModel_ID, &value)?;
        store.Commit()
    }
}

/// VT_LPWSTR 形态的字符串 PROPVARIANT，与 shell 自己写这个属性用的类型一致。字符串放 CoTaskMem，所有权交给 PROPVARIANT，PropVariantClear 时释放
fn lpwstr_propvariant(text: &str) -> windows::core::Result<PROPVARIANT> {
    let wide: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
    // SAFETY: 分配长度按 wide 的字节数算，copy 不越界；from_raw 接管的结构字段按 wtypes.h 布局填
    unsafe {
        let ptr = CoTaskMemAlloc(wide.len() * std::mem::size_of::<u16>()) as *mut u16;
        if ptr.is_null() {
            return Err(E_OUTOFMEMORY.into());
        }
        std::ptr::copy_nonoverlapping(wide.as_ptr(), ptr, wide.len());
        Ok(PROPVARIANT::from_raw(imp::PROPVARIANT {
            Anonymous: imp::PROPVARIANT_0 {
                Anonymous: imp::PROPVARIANT_0_0 {
                    vt: VT_LPWSTR,
                    wReserved1: 0,
                    wReserved2: 0,
                    wReserved3: 0,
                    Anonymous: imp::PROPVARIANT_0_0_0 { pwszVal: ptr },
                },
            },
        }))
    }
}
