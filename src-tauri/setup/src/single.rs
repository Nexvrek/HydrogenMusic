//! 壳自己的单实例：三种 UI 模式共用一个命名 Mutex，两份安装器同时双击、安装与卸载同开、更新撞上开着的卸载页都被它挡住。
//! NSIS 的 CheckIfAppIsRunning 只管主程序，不管两个安装器互撞。
//! 名字照主应用的做法用 Global\ + 用户 SID：%TEMP% 是每用户不分会话的，本地与 RDP 两个会话共用同一个目录，互斥也得按用户算。
//! 句柄故意不关，随进程活着。

use std::time::Duration;
use windows::core::{HSTRING, PWSTR};
use windows::Win32::Foundation::{
    CloseHandle, GetLastError, LocalFree, ERROR_ALREADY_EXISTS, HANDLE, HLOCAL, WAIT_ABANDONED_0,
    WAIT_OBJECT_0, WAIT_TIMEOUT,
};
use windows::Win32::Security::Authorization::ConvertSidToStringSidW;
use windows::Win32::Security::{GetTokenInformation, TokenUser, TOKEN_QUERY, TOKEN_USER};
use windows::Win32::System::Threading::{
    CreateMutexW, GetCurrentProcess, OpenProcessToken, WaitForSingleObject,
};

#[derive(Debug, PartialEq, Eq)]
pub enum Acquire {
    Acquired,
    /// 别的实例持有，等待（如果等了）也没等到
    Busy,
    Failed(String),
}

/// 拿 Mutex。`wait` 给了就等对方退出，`WAIT_ABANDONED_0` 也算拿到：对方壳被 × 掉时持有线程直接终止，返回的就是它，这是正常路径不是异常
pub fn acquire(wait: Option<Duration>) -> Acquire {
    let Some(sid) = current_user_sid() else {
        return Acquire::Failed("读取当前用户 SID 失败".to_string());
    };
    let name = HSTRING::from(format!("Global\\HydrogenMusic_Setup_{sid}"));
    let handle = match unsafe { CreateMutexW(None, true, &name) } {
        Ok(handle) => handle,
        Err(error) => return Acquire::Failed(format!("CreateMutexW 失败: {error}")),
    };
    let already_exists = unsafe { GetLastError() } == ERROR_ALREADY_EXISTS;
    // HANDLE 没有 Drop，不 CloseHandle 就一直持有到进程退出，正是要的效果
    if !already_exists {
        return Acquire::Acquired;
    }
    let Some(wait) = wait else {
        return Acquire::Busy;
    };
    let result = unsafe { WaitForSingleObject(handle, wait.as_millis().min(u32::MAX as u128) as u32) };
    if result == WAIT_OBJECT_0 || result == WAIT_ABANDONED_0 {
        Acquire::Acquired
    } else if result == WAIT_TIMEOUT {
        Acquire::Busy
    } else {
        Acquire::Failed(format!("WaitForSingleObject 返回 {}", result.0))
    }
}

fn current_user_sid() -> Option<String> {
    unsafe {
        let mut token = HANDLE::default();
        OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).ok()?;
        let result = (|| {
            let mut needed = 0u32;
            let _ = GetTokenInformation(token, TokenUser, None, 0, &mut needed);
            let mut buffer = vec![0u8; needed as usize];
            GetTokenInformation(
                token,
                TokenUser,
                Some(buffer.as_mut_ptr() as *mut _),
                needed,
                &mut needed,
            )
            .ok()?;
            let user = &*(buffer.as_ptr() as *const TOKEN_USER);
            let mut sid_string = PWSTR::null();
            ConvertSidToStringSidW(user.User.Sid, &mut sid_string).ok()?;
            let result = sid_string.to_string().ok();
            let _ = LocalFree(HLOCAL(sid_string.as_ptr() as *mut _));
            result
        })();
        let _ = CloseHandle(token);
        result
    }
}
