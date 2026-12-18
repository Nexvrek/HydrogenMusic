// 应用数据目录分区：app_data_dir 下按数据性质分七类子目录，各模块只允许持有自己那一类的路径，从根上杜绝"清缓存误删设置/凭证/日志"，把整个 app_data_dir 当缓存目录就会误删。
//
// app_data_dir/
//   config/       用户意图（settings.json），需备份/迁移
//   data/         用户/持久数据（bpm_data.json、library.json、mv.json 等），不可随缓存清除
//   session/      运行痕迹（session.json：音量/播放模式/队列等），高频写、可丢弃
//   credentials/  凭证（plugin-<插件 id>.json）
//   cache/        临时文件，"清空缓存"只允许碰这里
//   logs/         调试日志（debug.log）
//   downloads/    默认下载目录

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

/// 原子写文件：唯一临时名 + rename 替换。
/// 临时名带进程内递增序号：并发写同一目标时各写各的 tmp 不互踩，rename（Windows 带 REPLACE_EXISTING 语义）保证目标要么旧完整、要么新完整；并发下"最后完成者赢"，同名内容的先后顺序由前端保存队列保证（这里是纵深第二层）。
/// 选唯一 tmp 名而非 Mutex：无锁无死锁，异名写入天然并行
pub fn atomic_write(path: &Path, content: &str) -> Result<(), String> {
    atomic_write_bytes(path, content.as_bytes())
}

/// 字节版原子写。插件包（.hmplugin）是二进制，走不了文本版。两者共用同一套临时名与替换逻辑，不另起一份，免得将来只改一边
pub fn atomic_write_bytes(path: &Path, content: &[u8]) -> Result<(), String> {
    static TMP_SEQ: AtomicU64 = AtomicU64::new(0);
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let mut tmp_name = path.file_name().map(|n| n.to_os_string()).unwrap_or_default();
    tmp_name.push(format!(".tmp{}", seq));
    let tmp = path.with_file_name(tmp_name);
    std::fs::write(&tmp, content).map_err(|e| format!("写入失败: {}", e))?;
    std::fs::rename(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("替换文件失败: {}", e)
    })
}

pub struct AppPaths {
    // 分区根（app_data_dir），迁移与展示用
    root: PathBuf,
    pub config: PathBuf,
    pub data: PathBuf,
    pub session: PathBuf,
    pub credentials: PathBuf,
    pub cache: PathBuf,
    pub logs: PathBuf,
    pub downloads: PathBuf,
}

impl AppPaths {
    pub fn new(root: PathBuf) -> Self {
        Self {
            config: root.join("config"),
            data: root.join("data"),
            session: root.join("session"),
            credentials: root.join("credentials"),
            cache: root.join("cache"),
            logs: root.join("logs"),
            downloads: root.join("downloads"),
            root,
        }
    }

    /// 创建全部子目录（幂等）
    pub fn ensure_dirs(&self) -> std::io::Result<()> {
        for dir in [
            &self.config,
            &self.data,
            &self.session,
            &self.credentials,
            &self.cache,
            &self.logs,
            &self.downloads,
        ] {
            std::fs::create_dir_all(dir)?;
        }
        Ok(())
    }

    /// 应用自有歌词根目录。曲目子目录与文件名必须由 Rust 侧继续构造。
    pub fn lyrics_dir(&self) -> PathBuf {
        self.data.join("lyrics")
    }

    /// 启动写入自检：基础写入不正常就拒绝启动。
    /// 对七个分区各执行 探针写入→读回比对→删除，走 atomic_write 同一管道测得真实。
    /// 通过后，运行中的写失败降格为罕见异常（带病启动被此处拦截，更新失败循环也因每圈都要过这道门槛而无法带病空转）。
    /// 失败返回 Err(出问题的分区路径)，由调用方弹原生对话框后拒绝启动。
    pub fn self_check(&self) -> Result<(), String> {
        let probe_content = format!("hydrogen-write-probe-{}", std::process::id());
        // 探针名带 PID：避免覆盖删除同名既有文件
        let probe_name = format!(".write-probe-{}", std::process::id());
        for dir in [
            &self.config,
            &self.data,
            &self.session,
            &self.credentials,
            &self.cache,
            &self.logs,
            &self.downloads,
        ] {
            let probe = dir.join(&probe_name);
            atomic_write(&probe, &probe_content)
                .map_err(|e| format!("{}（{}）", dir.display(), e))?;
            let read_back = std::fs::read_to_string(&probe)
                .map_err(|e| format!("{}（读回失败: {}）", dir.display(), e))?;
            // 删除也是"可写"的一部分：只许创建不许删除的目录同样是受限环境，自检必须报出而不是留探针残骸装通过
            std::fs::remove_file(&probe)
                .map_err(|e| format!("{}（探针删除失败: {}）", dir.display(), e))?;
            if read_back != probe_content {
                return Err(format!("{}（读回内容不一致）", dir.display()));
            }
        }
        Ok(())
    }

    /// 一次性迁移：把分区前散落在 app_data_dir 根的旧文件搬进对应子目录。
    /// 只"搬"不解析内容（settings.json 的格式升级由设置系统负责）。
    /// 目标已存在或源不存在时跳过，幂等安全。
    pub fn migrate_legacy_files(&self) {
        // 旧版内置平台实现留下的凭证文件不在此列：内置实现已删除，那份凭证没有任何读取方，搬进 credentials/ 只是把废文件换个地方放。清单外的文件一律不动
        let moves: [(&str, &PathBuf); 3] = [
            ("settings.json", &self.config),
            ("bpm_data.json", &self.data),
            ("debug.log", &self.logs),
        ];
        for (name, dest_dir) in moves {
            let src = self.root.join(name);
            let dest = dest_dir.join(name);
            if src.is_file() && !dest.exists() {
                let _ = std::fs::rename(&src, &dest);
            }
        }
        // 旧版默认下载目录本来就是 root/downloads，与新分区位置一致，无需迁移
    }

    /// 清理上次异常退出残留的原子写临时文件（*.tmp* 后缀）。只扫写入 JSON 的三个分区，非递归，正式文件永远不带 .tmp 后缀
    pub fn clean_orphan_tmp(&self) {
        for dir in [&self.config, &self.data, &self.session] {
            let Ok(entries) = std::fs::read_dir(dir) else { continue };
            for entry in entries.flatten() {
                let name = entry.file_name();
                if name.to_string_lossy().contains(".tmp") && entry.path().is_file() {
                    let _ = std::fs::remove_file(entry.path());
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "hydrogen-paths-test-{}-{}",
            tag,
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn migrate_moves_legacy_files_into_partitions() {
        let root = temp_root("migrate");
        // 模拟分区前的旧布局
        for name in ["settings.json", "bpm_data.json", "debug.log"] {
            std::fs::write(root.join(name), b"{}").unwrap();
        }
        // 迁移清单之外的遗留文件，代表旧版内置平台实现留下的那份废弃凭证
        std::fs::write(root.join("legacy_credentials.json"), b"{}").unwrap();

        let paths = AppPaths::new(root.clone());
        paths.ensure_dirs().unwrap();
        paths.migrate_legacy_files();

        assert!(paths.config.join("settings.json").is_file());
        assert!(paths.data.join("bpm_data.json").is_file());
        assert!(paths.logs.join("debug.log").is_file());
        // 根目录不再残留旧文件
        for name in ["settings.json", "bpm_data.json", "debug.log"] {
            assert!(!root.join(name).exists());
        }
        // 清单外的文件既不搬走也不删除：搬进分区只是换个地方放垃圾，而主动删用户文件不是迁移该干的事
        assert!(root.join("legacy_credentials.json").is_file());
        assert!(!paths.credentials.join("legacy_credentials.json").exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    // 卸载数据清理的 NSIS hook（windows/nsis-hooks.nsh）按分区目录名删，那是这份分区表的第二份。解析 hook 里全部 RMDir /r "$R1\<dir>"，必须与七分区一一对应：改了这里没改 hook，卸载就会删漏或删错
    #[test]
    fn nsis_uninstall_hook_covers_exactly_the_partitions() {
        let hook = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("windows/nsis-hooks.nsh");
        let text = std::fs::read_to_string(&hook).expect("read nsis-hooks.nsh");
        let mut in_hook: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
        for line in text.lines() {
            if let Some(rest) = line.trim().strip_prefix("RMDir /r \"$R1\\") {
                if let Some(dir) = rest.strip_suffix('"') {
                    in_hook.insert(dir.to_string());
                }
            }
        }
        let paths = AppPaths::new(PathBuf::from("root"));
        let partitions: std::collections::BTreeSet<String> = [
            &paths.config,
            &paths.data,
            &paths.session,
            &paths.credentials,
            &paths.cache,
            &paths.logs,
            &paths.downloads,
        ]
        .into_iter()
        .map(|p| p.file_name().unwrap().to_string_lossy().to_string())
        .collect();
        assert_eq!(in_hook, partitions, "nsis-hooks.nsh 的分区目录与 paths.rs 不一致");
    }

    #[test]
    fn self_check_passes_on_writable_partitions() {
        let root = temp_root("selfcheck-ok");
        let paths = AppPaths::new(root.clone());
        paths.ensure_dirs().unwrap();
        assert!(paths.self_check().is_ok());
        // 探针文件不残留。要按实际的动态名断言，写死文件名的话探针名带 PID，断言个寂寞
        let probe_name = format!(".write-probe-{}", std::process::id());
        assert!(!paths.config.join(&probe_name).exists());
        // 同名既有文件不被自检破坏（PID 名不冲突）
        std::fs::write(paths.data.join(".write-probe"), b"user-file").unwrap();
        assert!(paths.self_check().is_ok());
        assert_eq!(
            std::fs::read(paths.data.join(".write-probe")).unwrap(),
            b"user-file"
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn self_check_fails_when_partition_missing() {
        let root = temp_root("selfcheck-fail");
        let paths = AppPaths::new(root.clone());
        paths.ensure_dirs().unwrap();
        // 模拟分区不可写：直接删掉 cache 目录（探针写入必然失败）
        std::fs::remove_dir_all(&paths.cache).unwrap();
        let err = paths.self_check().unwrap_err();
        assert!(err.contains("cache"));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn atomic_write_bytes_round_trips_binary() {
        let root = temp_root("bytes");
        let target = root.join("blob.bin");
        // 含 NUL 和非 UTF-8 序列，文本版写不了这种内容
        let payload: Vec<u8> = vec![0x00, 0xff, 0xfe, b'P', b'K', 0x03, 0x04, 0x00];
        atomic_write_bytes(&target, &payload).unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), payload);

        // 覆盖写同样是原子替换，不留临时文件
        atomic_write_bytes(&target, &[0x01, 0x02]).unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), vec![0x01, 0x02]);
        let leftovers: Vec<_> = std::fs::read_dir(&root)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().contains(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "残留临时文件: {:?}", leftovers);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn migrate_is_idempotent_and_never_overwrites() {
        let root = temp_root("idempotent");
        let paths = AppPaths::new(root.clone());
        paths.ensure_dirs().unwrap();
        // 新位置已有文件时，旧文件不覆盖它
        std::fs::write(paths.config.join("settings.json"), b"new").unwrap();
        std::fs::write(root.join("settings.json"), b"old").unwrap();
        paths.migrate_legacy_files();
        let kept = std::fs::read_to_string(paths.config.join("settings.json")).unwrap();
        assert_eq!(kept, "new");
        // 二次调用无副作用
        paths.migrate_legacy_files();
        let _ = std::fs::remove_dir_all(&root);
    }
}
