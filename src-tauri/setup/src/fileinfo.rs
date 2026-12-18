//! exe 的 VERSIONINFO。静默安装时 NSIS 写文件失败会按默认答 Ignore 且退出 0，被占用的旧 exe 原样留下，所以"文件存在"证明不了"换成新版了"，要看版本号。

use std::path::Path;
use windows::core::{w, HSTRING, PCWSTR};
use windows::Win32::Storage::FileSystem::{
    GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW, VS_FIXEDFILEINFO,
};

/// (major, minor, patch, build)
pub fn file_version(path: &Path) -> Option<(u16, u16, u16, u16)> {
    let path = HSTRING::from(path.as_os_str());
    unsafe {
        let size = GetFileVersionInfoSizeW(PCWSTR(path.as_ptr()), None);
        if size == 0 {
            return None;
        }
        let mut block = vec![0u8; size as usize];
        GetFileVersionInfoW(PCWSTR(path.as_ptr()), 0, size, block.as_mut_ptr() as *mut _).ok()?;
        let mut info: *mut std::ffi::c_void = std::ptr::null_mut();
        let mut len = 0u32;
        if !VerQueryValueW(block.as_ptr() as *const _, w!("\\"), &mut info, &mut len).as_bool()
            || info.is_null()
            || (len as usize) < std::mem::size_of::<VS_FIXEDFILEINFO>()
        {
            return None;
        }
        let fixed = &*(info as *const VS_FIXEDFILEINFO);
        Some((
            (fixed.dwFileVersionMS >> 16) as u16,
            (fixed.dwFileVersionMS & 0xffff) as u16,
            (fixed.dwFileVersionLS >> 16) as u16,
            (fixed.dwFileVersionLS & 0xffff) as u16,
        ))
    }
}

/// 只比 major.minor.patch，第四段 tauri-build 写的是 0，包版本没有它
pub fn matches_package_version(file: (u16, u16, u16, u16), package: &str) -> bool {
    let mut parts = package.split('.').map(|p| p.trim().parse::<u16>().ok());
    let (Some(Some(major)), Some(Some(minor)), Some(Some(patch))) = (parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    file.0 == major && file.1 == minor && file.2 == patch
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compares_first_three_components() {
        assert!(matches_package_version((0, 1, 2, 0), "0.1.2"));
        assert!(matches_package_version((0, 1, 2, 7), "0.1.2"));
        assert!(!matches_package_version((0, 1, 10, 0), "0.1.9"));
        assert!(!matches_package_version((0, 1, 2, 0), "0.1"));
        assert!(!matches_package_version((0, 1, 2, 0), "x.y.z"));
    }
}
