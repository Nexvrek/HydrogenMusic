//! .lnk 的目标。模板卸载时只删目标仍指向主程序的快捷方式（用户改过目标的刻意保留），壳的卸载校验与"不勾桌面快捷方式"的删除都按同一判据：目标是我们的 exe 才算我们的。

use std::path::{Path, PathBuf};
use windows::core::{Interface, HSTRING, PCWSTR};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, IPersistFile, CLSCTX_INPROC_SERVER,
    COINIT_APARTMENTTHREADED, STGM_READ,
};
use windows::Win32::UI::Shell::{IShellLinkW, ShellLink};

use crate::registry::same_path;

/// 读 .lnk 的目标路径。文件不在、不是快捷方式、COM 出错都返回 None
pub fn target_of(lnk: &Path) -> Option<PathBuf> {
    if !lnk.is_file() {
        return None;
    }
    unsafe {
        // 建窗前后都可能调用，线程的 COM 初始化状态不确定：成功了就配对 Uninitialize，已初始化过（S_FALSE / 模式不同）就不动
        let init = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let result = (|| {
            let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).ok()?;
            let persist: IPersistFile = link.cast().ok()?;
            let path = HSTRING::from(lnk.as_os_str());
            persist.Load(PCWSTR(path.as_ptr()), STGM_READ).ok()?;
            let mut buffer = [0u16; 1024];
            link.GetPath(&mut buffer, std::ptr::null_mut(), 0).ok()?;
            let end = buffer.iter().position(|&c| c == 0).unwrap_or(buffer.len());
            if end == 0 {
                return None;
            }
            Some(PathBuf::from(String::from_utf16_lossy(&buffer[..end])))
        })();
        if init.is_ok() {
            CoUninitialize();
        }
        result
    }
}

/// 这个 .lnk 是不是指向我们的 exe
pub fn points_to(lnk: &Path, exe: &Path) -> bool {
    target_of(lnk)
        .map(|target| same_path(&target.to_string_lossy(), &exe.to_string_lossy()))
        .unwrap_or(false)
}

/// 目标是我们的 exe 才删。返回是否真的删了
pub fn remove_if_points_to(lnk: &Path, exe: &Path) -> std::io::Result<bool> {
    if !points_to(lnk, exe) {
        return Ok(false);
    }
    std::fs::remove_file(lnk)?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::Foundation::BOOL;

    /// 用同一套 COM 写一个真 .lnk 出来当夹具
    fn write_lnk(lnk: &Path, target: &Path) {
        unsafe {
            let init = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
            let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).unwrap();
            let target = HSTRING::from(target.as_os_str());
            link.SetPath(PCWSTR(target.as_ptr())).unwrap();
            let persist: IPersistFile = link.cast().unwrap();
            let path = HSTRING::from(lnk.as_os_str());
            persist.Save(PCWSTR(path.as_ptr()), BOOL::from(true)).unwrap();
            drop(persist);
            drop(link);
            if init.is_ok() {
                CoUninitialize();
            }
        }
    }

    #[test]
    fn reads_target_and_matches_case_insensitively() {
        let dir = std::env::temp_dir().join(format!("hm-setup-lnk-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let exe = dir.join("HydrogenMusic").join("hydrogen-music.exe");
        std::fs::create_dir_all(exe.parent().unwrap()).unwrap();
        std::fs::write(&exe, b"MZ").unwrap();
        let lnk = dir.join("HydrogenMusic.lnk");
        write_lnk(&lnk, &exe);

        let target = target_of(&lnk).expect("read target");
        assert!(crate::registry::same_path(&target.to_string_lossy(), &exe.to_string_lossy()));
        let upper = exe.to_string_lossy().to_uppercase();
        assert!(points_to(&lnk, Path::new(&upper)));
        assert!(!points_to(&lnk, &dir.join("other.exe")));
        assert!(target_of(&dir.join("missing.lnk")).is_none());
        // 不是快捷方式的文件：读不出目标
        let plain = dir.join("plain.txt");
        std::fs::write(&plain, b"x").unwrap();
        assert!(target_of(&plain).is_none());

        assert!(!remove_if_points_to(&lnk, &dir.join("other.exe")).unwrap());
        assert!(lnk.exists());
        assert!(remove_if_points_to(&lnk, &exe).unwrap());
        assert!(!lnk.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
