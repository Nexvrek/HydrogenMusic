// 进程级单实例纯互斥：进程入口第一步就抢命名 Mutex，已存在就静默退出，不弹窗不聚焦，第二次启动看起来像没反应。用原生 Mutex 而不是 tauri-plugin-single-instance，是因为上游插件在 mutex 已存在但主实例消息窗口还没建出来的窗口期，会放第二个实例继续跑 bootstrap（启动竞态）。这里判定只看 mutex 本身，而且抢在一切插件初始化和 bootstrap 写操作之前。名字用 Global\ + 当前用户 SID，每个用户一个实例，跟 %APPDATA% 的数据边界对齐：同一个用户跨会话（本地+RDP）互斥；Local\ 是每会话独立的，拦不住同用户双会话双开；不同用户名字不一样，互不干扰。建 mutex 不需要 SeCreateGlobal 特权，那个限制只管 file-mapping/符号链接对象（见 MS Kernel object namespaces 文档）。取 SID 失败或创建失败（不是"已存在"那种）一律拒绝启动，fail-closed。句柄故意不关，随进程活着，退出时 OS 回收（HANDLE 没有 Drop，放着就是进程级持有）
use windows::core::{w, HSTRING, PWSTR};
use windows::Win32::Foundation::{
    CloseHandle, GetLastError, LocalFree, ERROR_ALREADY_EXISTS, HANDLE, HLOCAL,
};
use windows::Win32::Security::Authorization::ConvertSidToStringSidW;
use windows::Win32::Security::{GetTokenInformation, TokenUser, TOKEN_QUERY, TOKEN_USER};
use windows::Win32::System::Threading::{CreateMutexW, GetCurrentProcess, OpenProcessToken};
use windows::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR};

/// 抢占本用户的单实例 Mutex。已有实例在跑时直接 `exit(0)`，互斥保护建立不了时弹框后 `exit(1)`，只有作为唯一实例时才返回。必须是进程入口的第一条运行时语句，早于任何写操作
pub fn claim_single_instance() {
    let Some(sid) = current_user_sid() else {
        refuse_start()
    };
    let mutex_name = HSTRING::from(format!("Global\\HydrogenMusic_SingleInstance_{sid}"));
    let handle = unsafe { CreateMutexW(None, true, &mutex_name) };
    let already_running = unsafe { GetLastError() } == ERROR_ALREADY_EXISTS;
    if already_running {
        std::process::exit(0);
    }
    if handle.is_err() {
        refuse_start();
    }
}

fn current_user_sid() -> Option<String> {
    unsafe {
        let mut token = HANDLE::default();
        OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).ok()?;
        // Token 句柄跟 mutex 的生命周期没关系，查完 SID 就关掉。内层闭包把 ? 的提前返回吸收掉，成功失败都会走到 CloseHandle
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

fn refuse_start() -> ! {
    // 互斥保护建立不了就不启动：双开互踩数据的风险大于"打不开"的不便
    unsafe {
        MessageBoxW(
            None,
            w!("单实例保护初始化失败，无法启动。请重启系统后重试。"),
            w!("HydrogenMusic 无法启动"),
            MB_ICONERROR,
        );
    }
    std::process::exit(1);
}
