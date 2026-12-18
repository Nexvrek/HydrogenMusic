// 进程树快照：ToolHelp 把整张进程表拍一次，供"这个进程是不是我们家的"判定用。比逐个 OpenProcess 便宜，也不需要对别的进程的访问权。WebView2 的子进程挂在它的浏览器进程下面、与宿主隔一层，所以判归属要爬父链，不能只比父 PID。
use windows::Win32::Foundation::CloseHandle;
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
    TH32CS_SNAPPROCESS,
};

use crate::err_log;

/// 爬父进程链的最大层数。PID 会被系统回收复用，链上理论上能出现环，封顶防止死循环
const MAX_PARENT_HOPS: usize = 8;

pub struct ProcessEntry {
    pub pid: u32,
    pub parent: u32,
    /// 可执行文件名（不含路径），已转小写，直接与 "msedgewebview2.exe" 这类常量比较
    pub exe: String,
}

/// 全表快照。失败返回空表，等于什么都认不到，日志留痕
pub fn snapshot() -> Vec<ProcessEntry> {
    let mut out = Vec::new();
    // SAFETY: 标准 ToolHelp 遍历，句柄在函数末尾关闭；PROCESSENTRY32W 按要求先填 dwSize
    unsafe {
        let snapshot = match CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) {
            Ok(h) => h,
            Err(e) => {
                err_log!("[process-tree] snapshot failed: {}", e);
                return out;
            }
        };
        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        if Process32FirstW(snapshot, &mut entry).is_ok() {
            loop {
                let len = entry
                    .szExeFile
                    .iter()
                    .position(|&c| c == 0)
                    .unwrap_or(entry.szExeFile.len());
                out.push(ProcessEntry {
                    pid: entry.th32ProcessID,
                    parent: entry.th32ParentProcessID,
                    exe: String::from_utf16_lossy(&entry.szExeFile[..len]).to_ascii_lowercase(),
                });
                if Process32NextW(snapshot, &mut entry).is_err() {
                    break;
                }
            }
        }
        let _ = CloseHandle(snapshot);
    }
    out
}

/// pid 沿父进程链往上爬能否爬到 ancestor。纯逻辑，单测钉住：环、缺失节点、层数封顶都不能让它死循环或误判
pub fn is_descendant_in(entries: &[ProcessEntry], pid: u32, ancestor: u32) -> bool {
    let mut current = pid;
    for _ in 0..MAX_PARENT_HOPS {
        let Some(entry) = entries.iter().find(|e| e.pid == current) else {
            return false;
        };
        if entry.parent == ancestor {
            return true;
        }
        if entry.parent == 0 || entry.parent == current {
            return false;
        }
        current = entry.parent;
    }
    false
}

#[cfg(test)]
mod tests {
    use super::{is_descendant_in, ProcessEntry};

    fn tree(pairs: &[(u32, u32)]) -> Vec<ProcessEntry> {
        pairs
            .iter()
            .map(|&(pid, parent)| ProcessEntry { pid, parent, exe: String::new() })
            .collect()
    }

    #[test]
    fn direct_child_and_grandchild_are_descendants() {
        // host 100 → browser 200 → audio utility 300
        let t = tree(&[(200, 100), (300, 200)]);
        assert!(is_descendant_in(&t, 200, 100));
        assert!(is_descendant_in(&t, 300, 100));
    }

    #[test]
    fn unrelated_and_missing_are_not() {
        let t = tree(&[(200, 100), (300, 200), (400, 1)]);
        assert!(!is_descendant_in(&t, 400, 100));
        assert!(!is_descendant_in(&t, 999, 100));
        assert!(!is_descendant_in(&t, 100, 100));
    }

    #[test]
    fn cycles_and_depth_cap_terminate() {
        // PID 被回收复用能拼出环：500 → 600 → 500
        let t = tree(&[(500, 600), (600, 500)]);
        assert!(!is_descendant_in(&t, 500, 100));
        // 自己指自己
        assert!(!is_descendant_in(&tree(&[(7, 7)]), 7, 100));
        // 超过封顶层数的祖先不认
        let long: Vec<(u32, u32)> = (1..=20).map(|i| (i + 1, i)).collect();
        let long = tree(&long);
        assert!(!is_descendant_in(&long, 21, 1));
        assert!(is_descendant_in(&long, 5, 1));
    }
}
