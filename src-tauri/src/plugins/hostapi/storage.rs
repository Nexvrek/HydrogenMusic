// host.storage：插件私有 KV
//
// 落 data/plugins/<id>/store.json，每个插件一个目录，互相看不见。给插件放"下次还想用"的非敏感东西用，比如已解析的接口参数、榜单 id 之类。
//
// 凭证不许存这里：这个文件是明文 JSON，而且卸载插件时会连目录一起删。代码上没办法区分一个字符串是不是 token，只能靠文档和 review 约束。
//
// 与 credentials 一样，set/remove 只改内存加标脏，落盘由调用收尾统一做，免得插件在循环里 set 一百次就写一百次盘。

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::err_log;
use crate::paths::atomic_write;

const MAX_KEY_BYTES: usize = 256;
const MAX_VALUE_BYTES: usize = 256 * 1024;
/// 单个插件的存储总量。超了说明插件在拿它当数据库用，那不是这个东西的定位
const MAX_TOTAL_BYTES: usize = 4 * 1024 * 1024;

#[derive(Debug, Default, Serialize, Deserialize)]
struct StorageFile {
    version: u32,
    entries: BTreeMap<String, String>,
}

pub struct PluginStorage {
    dir: PathBuf,
    path: PathBuf,
    entries: Mutex<BTreeMap<String, String>>,
    dirty: AtomicBool,
}

impl PluginStorage {
    pub fn load(plugins_dir: &Path, plugin_id: &str) -> Self {
        let dir = plugins_dir.join(plugin_id);
        let path = dir.join("store.json");
        let entries = match std::fs::read_to_string(&path) {
            Ok(text) => match serde_json::from_str::<StorageFile>(&text) {
                Ok(file) => file.entries,
                Err(e) => {
                    err_log!("[plugin:{}] 私有存储解析失败，按空处理: {}", plugin_id, e);
                    BTreeMap::new()
                }
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => BTreeMap::new(),
            Err(e) => {
                err_log!("[plugin:{}] 私有存储读取失败，按空处理: {}", plugin_id, e);
                BTreeMap::new()
            }
        };
        Self {
            dir,
            path,
            entries: Mutex::new(entries),
            dirty: AtomicBool::new(false),
        }
    }

    pub fn get(&self, key: &str) -> Option<String> {
        self.entries.lock().ok()?.get(key).cloned()
    }

    pub fn set(&self, key: &str, value: &str) -> Result<(), String> {
        if key.is_empty() || key.len() > MAX_KEY_BYTES {
            return Err(format!("键名长度必须在 1 到 {} 字节之间", MAX_KEY_BYTES));
        }
        if value.len() > MAX_VALUE_BYTES {
            return Err(format!(
                "单个值超过 {} 字节上限（收到 {} 字节）",
                MAX_VALUE_BYTES,
                value.len()
            ));
        }
        let mut entries = self.entries.lock().map_err(|_| "存储锁不可用".to_string())?;
        let projected: usize = entries
            .iter()
            .filter(|(k, _)| k.as_str() != key)
            .map(|(k, v)| k.len() + v.len())
            .sum::<usize>()
            + key.len()
            + value.len();
        if projected > MAX_TOTAL_BYTES {
            return Err(format!("插件存储总量超过 {} 字节上限", MAX_TOTAL_BYTES));
        }
        if entries.get(key).is_some_and(|existing| existing == value) {
            return Ok(());
        }
        entries.insert(key.to_string(), value.to_string());
        self.dirty.store(true, Ordering::Relaxed);
        Ok(())
    }

    pub fn remove(&self, key: &str) -> Result<(), String> {
        let mut entries = self.entries.lock().map_err(|_| "存储锁不可用".to_string())?;
        if entries.remove(key).is_some() {
            self.dirty.store(true, Ordering::Relaxed);
        }
        Ok(())
    }

    pub fn persist_if_dirty(&self) -> Result<(), String> {
        if !self.dirty.swap(false, Ordering::Relaxed) {
            return Ok(());
        }
        let entries = self
            .entries
            .lock()
            .map_err(|_| "存储锁不可用".to_string())?
            .clone();
        std::fs::create_dir_all(&self.dir)
            .map_err(|e| format!("创建插件存储目录失败: {}", e))?;
        let file = StorageFile {
            version: 1,
            entries,
        };
        let text = serde_json::to_string(&file).map_err(|e| format!("存储序列化失败: {}", e))?;
        atomic_write(&self.path, &text)
    }

    /// 卸载插件时连目录一起删。目录不存在视为成功
    pub fn remove_all(plugins_dir: &Path, plugin_id: &str) -> Result<(), String> {
        let dir = plugins_dir.join(plugin_id);
        match std::fs::remove_dir_all(&dir) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(format!("删除插件存储目录失败: {}", e)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "hydrogen-plugin-store-{}-{}",
            tag,
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn set_get_remove_round_trip() {
        let root = temp_dir("basic");
        let store = PluginStorage::load(&root, "demo");
        assert!(store.get("k").is_none());

        store.set("k", "v").unwrap();
        assert_eq!(store.get("k").as_deref(), Some("v"));
        store.persist_if_dirty().unwrap();

        let reloaded = PluginStorage::load(&root, "demo");
        assert_eq!(reloaded.get("k").as_deref(), Some("v"));

        reloaded.remove("k").unwrap();
        reloaded.persist_if_dirty().unwrap();
        assert!(PluginStorage::load(&root, "demo").get("k").is_none());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn each_plugin_gets_its_own_directory() {
        let root = temp_dir("isolation");
        let a = PluginStorage::load(&root, "alpha");
        let b = PluginStorage::load(&root, "beta");
        a.set("shared", "from-alpha").unwrap();
        a.persist_if_dirty().unwrap();

        assert!(b.get("shared").is_none());
        assert!(root.join("alpha").join("store.json").is_file());
        assert!(!root.join("beta").exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn rejects_oversized_value_and_key() {
        let root = temp_dir("limits");
        let store = PluginStorage::load(&root, "demo");
        assert!(store.set("k", &"x".repeat(MAX_VALUE_BYTES + 1)).is_err());
        assert!(store.set(&"k".repeat(MAX_KEY_BYTES + 1), "v").is_err());
        assert!(store.set("", "v").is_err());
        // 被拒的值不该留在内存里
        assert!(store.get("k").is_none());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn rejects_when_total_exceeds_budget() {
        let root = temp_dir("total");
        let store = PluginStorage::load(&root, "demo");
        let chunk = "x".repeat(MAX_VALUE_BYTES);
        let mut accepted = 0;
        for i in 0..64 {
            if store.set(&format!("k{}", i), &chunk).is_ok() {
                accepted += 1;
            } else {
                break;
            }
        }
        assert!(accepted > 0 && accepted < 64, "实际写入 {} 条", accepted);
        // 拒绝之后已有内容不受影响
        assert_eq!(store.get("k0").as_deref(), Some(chunk.as_str()));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn persist_is_skipped_when_unchanged() {
        let root = temp_dir("nodirty");
        let store = PluginStorage::load(&root, "demo");
        store.set("k", "v").unwrap();
        store.persist_if_dirty().unwrap();
        assert!(store.path.exists());

        std::fs::remove_file(&store.path).unwrap();
        store.set("k", "v").unwrap();
        store.persist_if_dirty().unwrap();
        assert!(!store.path.exists(), "内容没变却发生了写入");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn remove_all_deletes_directory() {
        let root = temp_dir("removeall");
        let store = PluginStorage::load(&root, "demo");
        store.set("k", "v").unwrap();
        store.persist_if_dirty().unwrap();
        assert!(root.join("demo").exists());

        PluginStorage::remove_all(&root, "demo").unwrap();
        assert!(!root.join("demo").exists());
        // 目录已经没了，再删一次也算成功
        PluginStorage::remove_all(&root, "demo").unwrap();
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn corrupt_file_falls_back_to_empty() {
        let root = temp_dir("corrupt");
        std::fs::create_dir_all(root.join("demo")).unwrap();
        std::fs::write(root.join("demo").join("store.json"), b"{oops").unwrap();
        let store = PluginStorage::load(&root, "demo");
        assert!(store.get("anything").is_none());
        let _ = std::fs::remove_dir_all(&root);
    }
}
