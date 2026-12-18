//! 读 NSIS 模板写下的注册表：卸载键（有效安装的判据）与记录上次安装目录的键（只当默认目录预填）。
//! 模板把 InstallLocation 带引号写入，UninstallString/QuietUninstallString 也各有各的引号形态，所以路径比较统一走 normalize_path：去引号、去尾分隔符、不分大小写。

use std::path::PathBuf;

/// `${UNINSTKEY}`，键名用的是 productName 不是 bundle id
pub const UNINSTALL_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\HydrogenMusic";
/// `${MANUPRODUCTKEY}`，默认值存上次安装目录（无引号）
pub const MANU_PRODUCT_KEY: &str = r"Software\nexvrek\HydrogenMusic";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UninstallRecord {
    pub install_location: String,
    pub display_version: Option<String>,
    pub uninstall_string: String,
    pub quiet_uninstall_string: Option<String>,
}

impl UninstallRecord {
    pub fn dir(&self) -> PathBuf {
        PathBuf::from(strip_quotes(&self.install_location))
    }
}

pub fn strip_quotes(raw: &str) -> &str {
    raw.trim().trim_matches('"').trim()
}

/// 比较用的规范形：去引号、去尾分隔符（盘根保留）、正斜杠统一成反斜杠、小写
pub fn normalize_path(raw: &str) -> String {
    let unquoted = strip_quotes(raw).replace('/', "\\");
    let trimmed = unquoted.trim_end_matches('\\');
    let kept = if trimmed.len() == 2 && trimmed.ends_with(':') {
        format!("{trimmed}\\")
    } else {
        trimmed.to_string()
    };
    kept.to_lowercase()
}

pub fn same_path(a: &str, b: &str) -> bool {
    normalize_path(a) == normalize_path(b)
}

#[cfg(windows)]
pub fn read_hkcu_string(subkey: &str, value: Option<&str>) -> Option<String> {
    use windows::core::{HSTRING, PCWSTR};
    use windows::Win32::Foundation::ERROR_SUCCESS;
    use windows::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_SZ};

    let subkey = HSTRING::from(subkey);
    let value = value.map(HSTRING::from);
    let value_ptr = value
        .as_ref()
        .map(|v| PCWSTR(v.as_ptr()))
        .unwrap_or(PCWSTR::null());
    unsafe {
        let mut size = 0u32;
        let status = RegGetValueW(
            HKEY_CURRENT_USER,
            PCWSTR(subkey.as_ptr()),
            value_ptr,
            RRF_RT_REG_SZ,
            None,
            None,
            Some(&mut size),
        );
        if status != ERROR_SUCCESS || size < 2 {
            return None;
        }
        let mut buffer = vec![0u16; (size as usize).div_ceil(2)];
        let status = RegGetValueW(
            HKEY_CURRENT_USER,
            PCWSTR(subkey.as_ptr()),
            value_ptr,
            RRF_RT_REG_SZ,
            None,
            Some(buffer.as_mut_ptr() as *mut _),
            Some(&mut size),
        );
        if status != ERROR_SUCCESS {
            return None;
        }
        let end = buffer.iter().position(|&c| c == 0).unwrap_or(buffer.len());
        Some(String::from_utf16_lossy(&buffer[..end]))
    }
}

/// 卸载键：UninstallString 与 InstallLocation 都在才算有记录（模板自己判"已安装"就看这两个）
#[cfg(windows)]
pub fn uninstall_record() -> Option<UninstallRecord> {
    let uninstall_string = read_hkcu_string(UNINSTALL_KEY, Some("UninstallString"))?;
    let install_location = read_hkcu_string(UNINSTALL_KEY, Some("InstallLocation"))?;
    if strip_quotes(&install_location).is_empty() {
        return None;
    }
    Some(UninstallRecord {
        install_location,
        display_version: read_hkcu_string(UNINSTALL_KEY, Some("DisplayVersion")),
        uninstall_string,
        quiet_uninstall_string: read_hkcu_string(UNINSTALL_KEY, Some("QuietUninstallString")),
    })
}

#[cfg(windows)]
pub fn uninstall_key_exists() -> bool {
    use windows::core::{HSTRING, PCWSTR};
    use windows::Win32::Foundation::ERROR_SUCCESS;
    use windows::Win32::System::Registry::{RegCloseKey, RegOpenKeyExW, HKEY, HKEY_CURRENT_USER, KEY_READ};
    let subkey = HSTRING::from(UNINSTALL_KEY);
    unsafe {
        let mut key = HKEY::default();
        let status = RegOpenKeyExW(HKEY_CURRENT_USER, PCWSTR(subkey.as_ptr()), 0, KEY_READ, &mut key);
        if status == ERROR_SUCCESS {
            let _ = RegCloseKey(key);
            true
        } else {
            false
        }
    }
}

/// 上次安装目录（模板的 RestorePreviousInstallLocation 读的就是它）。存在不代表已安装
#[cfg(windows)]
pub fn last_install_dir() -> Option<PathBuf> {
    let raw = read_hkcu_string(MANU_PRODUCT_KEY, None)?;
    let dir = strip_quotes(&raw);
    if dir.is_empty() {
        None
    } else {
        Some(PathBuf::from(dir))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_strips_quotes_case_and_trailing_separators() {
        assert_eq!(normalize_path(r#""C:\Users\A\HydrogenMusic""#), r"c:\users\a\hydrogenmusic");
        assert_eq!(normalize_path(r"C:\Users\A\HydrogenMusic\"), r"c:\users\a\hydrogenmusic");
        assert_eq!(normalize_path(r"C:/Users/A/HydrogenMusic/"), r"c:\users\a\hydrogenmusic");
        assert_eq!(normalize_path(r#""D:\""#), r"d:\");
        assert_eq!(normalize_path("D:"), r"d:\");
        assert_eq!(normalize_path(r"E:\音乐\HydrogenMusic"), r"e:\音乐\hydrogenmusic");
    }

    #[test]
    fn same_path_ignores_formatting_differences() {
        assert!(same_path(r#""C:\a b\HydrogenMusic""#, r"c:\A B\hydrogenmusic\"));
        assert!(!same_path(r"C:\a\HydrogenMusic", r"C:\a\HydrogenMusic2"));
    }

    #[test]
    fn record_dir_is_unquoted() {
        let record = UninstallRecord {
            install_location: r#""C:\x\HydrogenMusic""#.to_string(),
            display_version: None,
            uninstall_string: String::new(),
            quiet_uninstall_string: None,
        };
        assert_eq!(record.dir(), PathBuf::from(r"C:\x\HydrogenMusic"));
    }
}
