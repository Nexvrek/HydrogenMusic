// 已装插件表与生命周期
//
// 磁盘布局：
//   data/plugins/registry.json   只存 id / enabled / installedAt 这类非信任元数据
//   data/plugins/<id>.hmplugin   包原样保留不解开，它才是真源
//   data/plugins/<id>/store.json 插件私有 KV
//   credentials/plugin-<id>.json 凭证
//
// 验签结果刻意不落盘，每次启动和每次启用都从包现算。registry.json 是可写文件，把"官方签名"这个结论存进去等于给了篡改者一条伪造认证的路；现算的代价是 4 MB 以内的 sha256 加一次 Ed25519 校验，个位数毫秒，不值得为它冒这个险。
//
// 停用和卸载都会等 actor 真正退出才返回。这不是为了好看，是因为凭证文件必须保证同一时刻只有一个持有者：停用后立刻启用时，如果旧 actor 还活着，它收尾时的落盘会盖掉新 actor 刚写的凭证，表现成"刚登录就掉线"。等一下最长就是一次调用超时，换来的是这类竞态在结构上不存在。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use minisign_verify::PublicKey;
use serde::{Deserialize, Serialize};

use super::credentials::PluginCredentials;
use super::hostapi::http::PluginHttp;
use super::hostapi::storage::PluginStorage;
use super::manifest::Manifest;
use super::package::PluginPackage;
use super::sandbox::{spawn_actor, ActorConfig, ActorHandle, CALL_TIMEOUT};
use super::signature::{self, SignatureStatus};
use super::PluginCallError;
use crate::paths::{atomic_write, atomic_write_bytes};
use crate::{dbg_log, err_log};

/// 同时最多挂几份待确认的安装预览
const MAX_PENDING_PREVIEWS: usize = 4;
/// 预览多久没确认就作废
const PREVIEW_TTL: Duration = Duration::from_secs(300);

const REGISTRY_FILE: &str = "registry.json";
const PACKAGE_EXT: &str = "hmplugin";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RegistryEntry {
    id: String,
    enabled: bool,
    installed_at: String,
    /// 上次确认时包是否通过验签：安装时写入，之后只有降级重置会把它改成 false。
    /// 只用来发现"包被换成了信任更低的"，从不用来抬高信任，所以可以落在这个可写文件里：改成 true 顶多多触发一次重置，改成 false 需要本来就能写这个目录的人。
    /// 早于这个字段的文件读进来是 None，载入时按当时的包补上并写回
    #[serde(default)]
    verified: Option<bool>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct RegistryFile {
    version: u32,
    plugins: Vec<RegistryEntry>,
}

/// 包当前能不能用。Broken 是"根本没有可运行的东西"，与验签降级是两回事：验签不过只是不算认证，插件照样能跑
///
/// 两个变体大小差得多，但这个枚举只按已装插件数量存在（个位数到几十），多占那两百来字节不值得为它加一层 Box 和随之而来的解引用
#[allow(clippy::large_enum_variant)]
pub enum LoadStatus {
    Ok {
        manifest: Manifest,
        index_js: String,
        signature: SignatureStatus,
    },
    Broken {
        reason: String,
    },
}

impl LoadStatus {
    fn is_ok(&self) -> bool {
        matches!(self, LoadStatus::Ok { .. })
    }

    /// 包能读、且签名验过。读不出来的包不算
    fn is_verified(&self) -> bool {
        matches!(self, LoadStatus::Ok { signature, .. } if signature.is_verified())
    }

    fn display_name(&self) -> Option<String> {
        match self {
            LoadStatus::Ok { manifest, .. } => Some(manifest.display_name.clone()),
            LoadStatus::Broken { .. } => None,
        }
    }
}

/// 清掉一个插件的凭证与私有存储，包不动。卸载、全新安装清残留、信任降级重置共用
fn clear_plugin_data(credentials_dir: &Path, plugins_dir: &Path, id: &str) -> Result<(), String> {
    PluginCredentials::load(credentials_dir, id).clear()?;
    PluginStorage::remove_all(plugins_dir, id)
}

pub struct InstalledPlugin {
    pub enabled: bool,
    pub installed_at: String,
    pub load: LoadStatus,
    /// 上次确认时包是否通过验签，见 RegistryEntry::verified
    pub recorded_verified: bool,
}

/// 启动时发现安装包信任等级下降、已重置数据的插件，前端取走后弹错误通知
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginResetNotice {
    pub id: String,
    pub display_name: String,
}

/// 给前端看的扁平视图
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginSummary {
    pub id: String,
    pub enabled: bool,
    pub installed_at: String,
    pub display_name: String,
    pub description: String,
    pub author: String,
    pub version: String,
    pub hosts: Vec<String>,
    pub qualities: Vec<String>,
    /// 用户没为这个插件选过音质时用的档位（manifest 声明的，或 qualities 第一档）。包读不出来时为 None，此时 qualities 也是空的
    pub default_quality: Option<String>,
    pub page_size: u32,
    pub schema_version: u32,
    pub capabilities: super::manifest::Capabilities,
    /// manifest 有 auth 段。登录流程怎么走由插件的向导决定，宿主只需要知道要不要登录
    pub requires_auth: bool,
    pub signature: Option<SignatureStatus>,
    /// 包读不出来时给出的原因，此时其余字段是占位值
    pub broken_reason: Option<String>,
    /// 只表示磁盘上存在凭证字段，不代表上游认证仍有效；真实登录态由插件 authCheck 裁决
    pub has_credentials: bool,
}

struct ActorSlot {
    handle: ActorHandle,
    join: JoinHandle<()>,
    /// 起这个实例时用的 manifest。方法授权按它判，不另取一份：先取 manifest 再拿实例的话，中间插进一次更新，旧权限会落到新代码上
    manifest: Manifest,
}

/// 预览时不留新包的验签结论：commit 从这份字节现算，存一份在这里只会多出一个"可能与字节不一致"的副本
struct PreviewEntry {
    bytes: Vec<u8>,
    manifest: Manifest,
    /// 预览那一刻同 id 已装插件的样子。用户确认的是按它算出来的安装性质，commit 时它变了就作废，不拿旧判断去套新局面
    expected: Option<InstalledSnapshot>,
    created_at: Instant,
}

/// 已装同 id 插件的信任等级
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum InstalledTrust {
    Verified,
    Unverified,
    /// 包读不出来，当初验没验过签已无从得知
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct InstalledSnapshot {
    /// 读不出来的包版本未知，为空串
    version: String,
    trust: InstalledTrust,
}

/// 覆盖安装的信任闸，preview 与 commit 共用这一份判定。
///
/// id 是插件自己声明的，撞上了不代表同一个作者，而覆盖会让新包继承前一个的凭证、私有存储与曲目身份。所以未认证的包不能接管认证插件；已装包读不出来时无从证明它不是认证插件，按认证处理（fail-closed），要换就先卸载，卸载会连凭证一起清掉
fn decide_install(
    id: &str,
    existing: Option<&InstalledSnapshot>,
    incoming_verified: bool,
) -> Result<InstallKind, String> {
    let Some(existing) = existing else {
        return Ok(InstallKind::Fresh);
    };
    match (existing.trust, incoming_verified) {
        (InstalledTrust::Verified, false) => Err(format!(
            "已安装的 {} 是认证插件，不能被未认证的包覆盖。要更换请先卸载它",
            id
        )),
        (InstalledTrust::Unknown, false) => Err(format!(
            "已安装的 {} 包已损坏，无法确认它是否为认证插件，不能被未认证的包覆盖。要更换请先卸载它",
            id
        )),
        (InstalledTrust::Verified, true) | (InstalledTrust::Unverified, false) => {
            Ok(InstallKind::Update)
        }
        (InstalledTrust::Unverified, true) | (InstalledTrust::Unknown, true) => {
            Ok(InstallKind::Replace)
        }
    }
}

/// 安装前给用户看的摘要。字节留在 Rust 侧，前端只拿到 token
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallPreview {
    pub token: u64,
    pub id: String,
    pub display_name: String,
    pub description: String,
    pub author: String,
    pub version: String,
    pub hosts: Vec<String>,
    pub capabilities: super::manifest::Capabilities,
    pub requires_auth: bool,
    pub signature: SignatureStatus,
    /// 已装同 id 插件的版本号，非空即"这是一次覆盖"
    pub replaces_version: Option<String>,
    pub install_kind: InstallKind,
}

/// 这次安装是什么性质。id 相同不代表同一个作者，所以覆盖类的两种都要提醒兼容风险
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum InstallKind {
    /// 没有同 id 的插件，全新装
    Fresh,
    /// 覆盖同 id 且信任等级相同的包（都认证或都未认证）
    Update,
    /// 覆盖同 id 但信任等级变了。只可能是认证包接管未认证或读不出来的已装包，反方向在信任闸（decide_install）就被拒了
    Replace,
}

pub struct PluginRegistry {
    plugins_dir: PathBuf,
    credentials_dir: PathBuf,
    registry_path: PathBuf,
    public_key: Option<PublicKey>,
    installed: Mutex<HashMap<String, InstalledPlugin>>,
    actors: Mutex<HashMap<String, ActorSlot>>,
    previews: Mutex<HashMap<u64, PreviewEntry>>,
    preview_seq: AtomicU64,
    /// 起 actor、收 actor 与改动已装集合（commit / uninstall / set_enabled / logout / ensure_actor 起新实例）的临界区。commit 中途要 await 收 actor，std 锁跨不过去；不串行的话同 id 的两次 commit 会各自过了信任检查再先后写盘，起到一半的 actor 也会在卸载收完之后才插进表里
    install_lock: tokio::sync::Mutex<()>,
    call_timeout: Duration,
    reset_notices: Mutex<Vec<PluginResetNotice>>,
}

impl PluginRegistry {
    pub fn load(data_dir: &Path, credentials_dir: &Path, public_key: Option<PublicKey>) -> Self {
        Self::load_with_timeout(data_dir, credentials_dir, public_key, CALL_TIMEOUT)
    }

    fn load_with_timeout(
        data_dir: &Path,
        credentials_dir: &Path,
        public_key: Option<PublicKey>,
        call_timeout: Duration,
    ) -> Self {
        let plugins_dir = data_dir.join("plugins");
        if let Err(e) = std::fs::create_dir_all(&plugins_dir) {
            err_log!("[plugin] 创建插件目录失败: {}", e);
        }
        let registry_path = plugins_dir.join(REGISTRY_FILE);

        // 读不出 registry.json 时不能按空表处理：后面的孤儿清理会把磁盘上的包当残骸全删掉。按磁盘上的包重建，一律停用，由用户重新启用。读失败可能只是文件被临时占用，所以这里不回写
        let (file, rebuilt) = match std::fs::read_to_string(&registry_path) {
            Ok(text) => match serde_json::from_str::<RegistryFile>(&text) {
                Ok(file) => (file, false),
                Err(e) => {
                    err_log!("[plugin] registry.json 解析失败，按磁盘上的包重建并全部停用: {}", e);
                    (rebuild_from_packages(&plugins_dir), true)
                }
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (RegistryFile::default(), false),
            Err(e) => {
                err_log!("[plugin] registry.json 读取失败，按磁盘上的包重建并全部停用: {}", e);
                (rebuild_from_packages(&plugins_dir), true)
            }
        };

        let mut installed = HashMap::new();
        let mut reset_notices = Vec::new();
        // 有条目被补字段或被降级重置时要写回，否则下次启动又重置一遍、又弹一次通知
        let mut changed = false;
        for entry in file.plugins {
            // id 会拼进包路径、凭证文件名和私有存储目录，从盘上读进来的一律先过 id 校验再进已装表。registry.json 与重建都走这里：条目里写个 ".." 或 "../backgrounds"，卸载删存储目录就删到插件目录外面去了
            if let Err(reason) = super::manifest::validate_id(&entry.id) {
                err_log!("[plugin] 跳过 id 不合规的已装条目 {:?}: {}", entry.id, reason);
                continue;
            }
            // 一个包坏了不影响别的，更不影响应用启动
            let load = read_package(&plugins_dir, &entry.id, public_key.as_ref());
            let mut enabled = entry.enabled;
            let current_verified = load.is_verified();
            let recorded_verified = match entry.verified {
                // 早于这个字段的老文件：按现在的包补上，当它没被换过
                None => {
                    changed = true;
                    current_verified
                }
                // 装的时候验过签，现在包能读却验不过：包被换成了信任更低的。覆盖安装的信任闸只在安装时把关，这条路绕过了它，所以在起任何 actor 之前把凭证与私有存储清掉、停用
                Some(true) if load.is_ok() && !current_verified => {
                    changed = true;
                    enabled = false;
                    match clear_plugin_data(credentials_dir, &plugins_dir, &entry.id) {
                        Ok(()) => {
                            err_log!("[plugin] {} 安装包的签名不再通过，已清除登录与数据并停用", entry.id);
                            if let Some(display_name) = load.display_name() {
                                reset_notices.push(PluginResetNotice {
                                    id: entry.id.clone(),
                                    display_name,
                                });
                            }
                            false
                        }
                        // 清不掉就保持停用、记录不改，下次启动或用户点启用时再清一次
                        Err(e) => {
                            err_log!("[plugin] {} 安装包的签名不再通过，清除数据失败，保持停用: {}", entry.id, e);
                            true
                        }
                    }
                }
                Some(recorded) => {
                    if current_verified && !recorded {
                        changed = true;
                    }
                    recorded || current_verified
                }
            };
            match &load {
                LoadStatus::Ok {
                    manifest,
                    signature,
                    ..
                } => dbg_log!(
                    "[plugin] 载入 {} v{}（{}，签名 {:?}）",
                    entry.id,
                    manifest.version,
                    if enabled { "已启用" } else { "已停用" },
                    signature
                ),
                // 包坏了用户不开管理面板就看不见，日志里必须留一条
                LoadStatus::Broken { reason } => {
                    err_log!("[plugin] {} 无法载入: {}", entry.id, reason)
                }
            }
            installed.insert(
                entry.id.clone(),
                InstalledPlugin {
                    enabled,
                    installed_at: entry.installed_at,
                    load,
                    recorded_verified,
                },
            );
        }
        dbg_log!("[plugin] 已装 {} 个插件", installed.len());

        let registry = Self {
            plugins_dir,
            credentials_dir: credentials_dir.to_path_buf(),
            registry_path,
            public_key,
            installed: Mutex::new(installed),
            actors: Mutex::new(HashMap::new()),
            previews: Mutex::new(HashMap::new()),
            preview_seq: AtomicU64::new(1),
            install_lock: tokio::sync::Mutex::new(()),
            call_timeout,
            reset_notices: Mutex::new(reset_notices),
        };
        // 重建出来的表不写回（读失败可能只是文件被临时占用），其余情况有改动就写回
        if changed && !rebuilt {
            if let Err(e) = registry.persist() {
                err_log!("[plugin] 载入后写回 registry.json 失败: {}", e);
            }
        }
        registry.remove_orphan_packages();
        registry
    }

    /// 启动时被降级重置的插件，取走即清空。前端每条弹一次错误通知
    pub fn take_reset_notices(&self) -> Vec<PluginResetNotice> {
        self.reset_notices
            .lock()
            .map(|mut notices| std::mem::take(&mut *notices))
            .unwrap_or_default()
    }

    /// registry.json 没列出但磁盘上还躺着的包。多半是上次卸载写盘失败留下的
    fn remove_orphan_packages(&self) {
        let Ok(installed) = self.installed.lock() else {
            return;
        };
        let Ok(entries) = std::fs::read_dir(&self.plugins_dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some(PACKAGE_EXT) {
                continue;
            }
            let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
                continue;
            };
            if !installed.contains_key(stem) {
                dbg_log!("[plugin] 清理孤儿包 {}", stem);
                let _ = std::fs::remove_file(&path);
            }
        }
    }

    pub fn list(&self) -> Vec<PluginSummary> {
        let Ok(installed) = self.installed.lock() else {
            return Vec::new();
        };
        let mut summaries: Vec<PluginSummary> = installed
            .iter()
            .map(|(id, plugin)| self.summarize(id, plugin))
            .collect();
        summaries.sort_by(|a, b| a.id.cmp(&b.id));
        summaries
    }

    fn summarize(&self, id: &str, plugin: &InstalledPlugin) -> PluginSummary {
        let has_credentials = PluginCredentials::load(&self.credentials_dir, id).has_any();
        match &plugin.load {
            LoadStatus::Ok {
                manifest, signature, ..
            } => PluginSummary {
                id: id.to_string(),
                enabled: plugin.enabled,
                installed_at: plugin.installed_at.clone(),
                display_name: manifest.display_name.clone(),
                description: manifest.description.clone(),
                author: manifest.author.clone(),
                version: manifest.version.clone(),
                hosts: manifest.hosts.clone(),
                qualities: manifest.qualities.clone(),
                default_quality: Some(manifest.default_quality().to_string()),
                page_size: manifest.page_size.unwrap_or(500).min(1000),
                schema_version: manifest.schema_version,
                capabilities: manifest.capabilities,
                requires_auth: manifest.supports_auth(),
                signature: Some(signature.clone()),
                broken_reason: None,
                has_credentials,
            },
            LoadStatus::Broken { reason } => PluginSummary {
                id: id.to_string(),
                enabled: plugin.enabled,
                installed_at: plugin.installed_at.clone(),
                display_name: id.to_string(),
                description: String::new(),
                author: String::new(),
                version: String::new(),
                hosts: Vec::new(),
                qualities: Vec::new(),
                default_quality: None,
                page_size: 500,
                schema_version: 0,
                capabilities: Default::default(),
                requires_auth: false,
                signature: None,
                broken_reason: Some(reason.clone()),
                has_credentials,
            },
        }
    }

    /// 取插件 manifest 的只读副本，桥接层做能力校验要用
    pub fn manifest_of(&self, id: &str) -> Result<Manifest, PluginCallError> {
        let installed = self.installed.lock().map_err(|_| PluginCallError::Internal {
            message: "已装表锁不可用".to_string(),
        })?;
        let plugin = installed.get(id).ok_or(PluginCallError::NotFound)?;
        if !plugin.enabled {
            return Err(PluginCallError::Disabled);
        }
        match &plugin.load {
            LoadStatus::Ok { manifest, .. } => Ok(manifest.clone()),
            LoadStatus::Broken { reason } => Err(PluginCallError::Broken {
                reason: reason.clone(),
            }),
        }
    }

    /// 拿到可用的 actor，没有就现起一个。
    /// 起 actor 与装、卸、启停、登出共用 install_lock：各用各的锁的话，一次已经过了已装表检查、正在起的 actor 会在卸载收完 actor、删完凭证之后才插进表里，拿着旧凭证接着跑。
    /// 插件数量是个位数，全局串行也顺带保证并发首次调用只会起一个。
    /// 连同起这个实例时的 manifest 一起返回，调用方拿它做方法授权
    pub async fn ensure_actor(&self, id: &str) -> Result<(ActorHandle, Manifest), PluginCallError> {
        if let Some(found) = self.existing_actor(id) {
            return Ok(found);
        }
        let _install = self.install_lock.lock().await;
        // 等锁期间别人可能已经起好了
        if let Some(found) = self.existing_actor(id) {
            return Ok(found);
        }

        let (manifest, index_js) = {
            let installed = self.installed.lock().map_err(|_| PluginCallError::Internal {
                message: "已装表锁不可用".to_string(),
            })?;
            let plugin = installed.get(id).ok_or(PluginCallError::NotFound)?;
            if !plugin.enabled {
                return Err(PluginCallError::Disabled);
            }
            match &plugin.load {
                LoadStatus::Ok {
                    manifest, index_js, ..
                } => (manifest.clone(), index_js.clone()),
                LoadStatus::Broken { reason } => {
                    return Err(PluginCallError::Broken {
                        reason: reason.clone(),
                    })
                }
            }
        };

        let (handle, join) = self
            .start_actor(id, &manifest, &index_js)
            .await
            .map_err(|reason| PluginCallError::Broken { reason })?;
        if let Ok(mut actors) = self.actors.lock() {
            actors.insert(
                id.to_string(),
                ActorSlot {
                    handle: handle.clone(),
                    join,
                    manifest: manifest.clone(),
                },
            );
        }
        Ok((handle, manifest))
    }

    fn existing_actor(&self, id: &str) -> Option<(ActorHandle, Manifest)> {
        self.actors
            .lock()
            .ok()?
            .get(id)
            .map(|slot| (slot.handle.clone(), slot.manifest.clone()))
    }

    async fn start_actor(
        &self,
        id: &str,
        manifest: &Manifest,
        index_js: &str,
    ) -> Result<(ActorHandle, JoinHandle<()>), String> {
        let credentials = Arc::new(PluginCredentials::load(&self.credentials_dir, id));
        let cookie_names = manifest
            .auth
            .as_ref()
            .map(|auth| auth.cookie_values.clone())
            .unwrap_or_default();
        let http = Arc::new(PluginHttp::new(
            id,
            manifest.hosts.clone(),
            cookie_names,
            credentials.clone(),
        )?);
        let storage = Arc::new(PluginStorage::load(&self.plugins_dir, id));
        // 版本进日志：插件 JS 拿不到自己的版本号，出问题时"跑的到底是哪一版"只能靠这条。同一个版本号打过两份内容的包，日志里也就无从分辨了
        dbg_log!("[plugin:{}] 载入 {}", id, manifest.version);
        spawn_actor(ActorConfig {
            plugin_id: id.to_string(),
            index_js: index_js.to_string(),
            http,
            storage,
            credentials,
            call_timeout: self.call_timeout,
        })
        .await
    }

    /// 停掉 actor 并等它真正退出。返回后可以安全地新建同 id 的 actor 或删凭证文件。调用方必须持 install_lock，否则并发的 ensure_actor 可能在这之后又起一个出来
    async fn teardown_actor(&self, id: &str) {
        let slot = self.actors.lock().ok().and_then(|mut actors| actors.remove(id));
        let Some(slot) = slot else { return };
        // Shutdown 走消息队列，排在已派发的调用后面，在途调用能正常收到回执
        let done = slot.handle.shutdown();
        let _ = done.await;
        // join 会阻塞，丢给阻塞线程池，别卡住异步执行器
        let credentials = slot.handle.credentials().clone();
        let _ = tokio::task::spawn_blocking(move || slot.join.join()).await;
        // 线程退出了，但别处可能还攥着这份凭证：登录向导交回的凭证是桥接层在调用返回之后才写的，那时 actor 可能已经收掉、卸载或登出正要删文件。退役之后这份凭证不再接受写入也不再落盘
        credentials.retire();
    }

    pub async fn set_enabled(&self, id: &str, enabled: bool) -> Result<(), String> {
        // 启用会从磁盘重读包、改写 load，与 commit 交错会让 commit 复查的快照失真
        let _install = self.install_lock.lock().await;
        if !enabled {
            self.teardown_actor(id).await;
            self.mutate_enabled(id, false)?;
            return self.persist();
        }

        // 启用前重新验签：两次启动之间包可能被换过，内存里的旧结论不能信。旧 actor 先收掉，下面可能要清它的凭证
        self.teardown_actor(id).await;
        let load = read_package(&self.plugins_dir, id, self.public_key.as_ref());
        let downgraded = {
            let installed = self.installed.lock().map_err(|_| "已装表锁不可用".to_string())?;
            let plugin = installed.get(id).ok_or("插件不存在")?;
            plugin.recorded_verified && load.is_ok() && !load.is_verified()
        };
        if downgraded {
            // 与启动时同一条规则：信任等级下降的包拿不到旧凭证。这次先清掉、停用，用户确认来源后再点一次启用
            clear_plugin_data(&self.credentials_dir, &self.plugins_dir, id)?;
            {
                let mut installed = self.installed.lock().map_err(|_| "已装表锁不可用".to_string())?;
                let plugin = installed.get_mut(id).ok_or("插件不存在")?;
                plugin.recorded_verified = false;
                plugin.enabled = false;
                plugin.load = load;
            }
            self.persist()?;
            err_log!("[plugin] {} 启用时发现安装包的签名不再通过，已清除登录与数据", id);
            return Err("插件安装包与安装时不一致，已清除它的登录与数据。确认来源后再点一次启用".to_string());
        }
        let (manifest, index_js) = {
            let mut installed = self.installed.lock().map_err(|_| "已装表锁不可用".to_string())?;
            let plugin = installed.get_mut(id).ok_or("插件不存在")?;
            if load.is_verified() {
                plugin.recorded_verified = true;
            }
            plugin.load = load;
            match &plugin.load {
                LoadStatus::Ok {
                    manifest, index_js, ..
                } => (manifest.clone(), index_js.clone()),
                // 连包都读不出来，"启用"没有意义，也不写 enabled=true
                LoadStatus::Broken { reason } => return Err(reason.clone()),
            }
        };

        // 起一次 actor 当校验：用户在场，源码有问题当场报，而不是等第一次搜索才炸
        let (handle, join) = self.start_actor(id, &manifest, &index_js).await?;
        if let Ok(mut actors) = self.actors.lock() {
            actors.insert(id.to_string(), ActorSlot { handle, join, manifest });
        }
        self.mutate_enabled(id, true)?;
        self.persist()
    }

    fn mutate_enabled(&self, id: &str, enabled: bool) -> Result<(), String> {
        let mut installed = self.installed.lock().map_err(|_| "已装表锁不可用".to_string())?;
        let plugin = installed.get_mut(id).ok_or("插件不存在")?;
        plugin.enabled = enabled;
        Ok(())
    }

    /// 卸载：包、凭证、私有存储一起删干净。token 属于凭证，用户既然把插件移除了，磁盘上不该继续躺着能操作他账号的东西
    pub async fn uninstall(&self, id: &str) -> Result<(), String> {
        let _install = self.install_lock.lock().await;
        // 先摘出已装表再收 actor：摘掉之后 ensure_actor 找不到它，收完不会有新实例冒出来写凭证
        let removed = {
            let mut installed = self.installed.lock().map_err(|_| "已装表锁不可用".to_string())?;
            installed.remove(id).ok_or("插件不存在")?
        };
        self.teardown_actor(id).await;
        // 包最后删：前面任一步失败时包还在，把条目放回去，界面上它仍是已装，用户可以重试。反过来的话插件从列表里消失了，凭证却还留在盘上
        if let Err(e) = self.remove_plugin_files(id) {
            if let Ok(mut installed) = self.installed.lock() {
                installed.insert(id.to_string(), removed);
            }
            err_log!("[plugin] 卸载 {} 失败: {}", id, e);
            return Err(e);
        }
        dbg_log!("[plugin] 已卸载 {}", id);
        self.persist()
    }

    fn remove_plugin_files(&self, id: &str) -> Result<(), String> {
        clear_plugin_data(&self.credentials_dir, &self.plugins_dir, id)?;
        match std::fs::remove_file(self.package_path(id)) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(format!("删除插件包失败: {}", e)),
        }
    }

    /// 登出：收 actor、删凭证，插件侧的 authLogout 由桥接层先调。
    /// id 来自前端，只认已装插件：拿任意字符串去拼凭证路径，带 .. 的 id 能删到凭证目录外面的文件。
    /// 与起 actor 同在 install_lock 里，不然收完 actor 到删文件之间，并发调用会从还没删的文件里起一个带旧凭证的新实例
    pub async fn logout(&self, id: &str) -> Result<(), String> {
        let _install = self.install_lock.lock().await;
        self.require_installed(id)?;
        self.teardown_actor(id).await;
        PluginCredentials::load(&self.credentials_dir, id).clear()
    }

    /// 前端递进来的 id 先过这一道再去拼路径。已装表里的 id 都是校验过的（读入时与安装时各一次）
    fn require_installed(&self, id: &str) -> Result<(), String> {
        let installed = self.installed.lock().map_err(|_| "已装表锁不可用".to_string())?;
        if installed.contains_key(id) {
            Ok(())
        } else {
            Err("插件不存在".to_string())
        }
    }

    pub fn preview(&self, bytes: Vec<u8>) -> Result<InstallPreview, String> {
        let package = PluginPackage::parse(&bytes)?;
        let signature = signature::evaluate(&package, self.public_key.as_ref());
        let manifest = package.manifest.clone();

        let existing = self.installed_snapshot(&manifest.id)?;
        let install_kind = decide_install(&manifest.id, existing.as_ref(), signature.is_verified())?;
        let replaces_version = existing.as_ref().map(|snapshot| snapshot.version.clone());

        let token = self.preview_seq.fetch_add(1, Ordering::Relaxed);
        {
            let mut previews = self.previews.lock().map_err(|_| "预览表锁不可用".to_string())?;
            previews.retain(|_, entry| entry.created_at.elapsed() < PREVIEW_TTL);
            if previews.len() >= MAX_PENDING_PREVIEWS {
                return Err(format!(
                    "同时最多只能挂 {} 份待确认的安装",
                    MAX_PENDING_PREVIEWS
                ));
            }
            previews.insert(
                token,
                PreviewEntry {
                    bytes,
                    manifest: manifest.clone(),
                    expected: existing,
                    created_at: Instant::now(),
                },
            );
        }

        Ok(InstallPreview {
            token,
            id: manifest.id.clone(),
            display_name: manifest.display_name.clone(),
            description: manifest.description.clone(),
            author: manifest.author.clone(),
            version: manifest.version.clone(),
            hosts: manifest.hosts.clone(),
            capabilities: manifest.capabilities,
            requires_auth: manifest.supports_auth(),
            signature,
            replaces_version,
            install_kind,
        })
    }

    /// 落盘的必须是预览过的那一份字节，不重读源文件。否则用户看到的摘要和实际装进去的东西可能是两回事
    ///
    /// 信任闸在这里再过一次，而且与写盘处在同一个 install_lock 临界区里：预览之后已装状态可能变了（期间装了认证包、卸载了），拿预览时的判断落盘就能让未认证包覆盖认证插件
    pub async fn commit(&self, token: u64) -> Result<PluginSummary, String> {
        let _install = self.install_lock.lock().await;
        let entry = {
            let mut previews = self.previews.lock().map_err(|_| "预览表锁不可用".to_string())?;
            previews.retain(|_, entry| entry.created_at.elapsed() < PREVIEW_TTL);
            previews.remove(&token).ok_or("安装令牌无效或已过期")?
        };
        let id = entry.manifest.id.clone();

        let current = self.installed_snapshot(&id)?;
        if current != entry.expected {
            return Err("已安装的插件在确认前发生了变化，请重新选择安装包".to_string());
        }
        let package = PluginPackage::parse(&entry.bytes)?;
        let incoming_verified = signature::evaluate(&package, self.public_key.as_ref()).is_verified();
        decide_install(&id, current.as_ref(), incoming_verified)?;

        // 重装同 id：先把旧 actor 收干净，新代码才不会跟旧实例抢凭证文件
        self.teardown_actor(&id).await;

        // 全新安装时盘上若还有这个 id 的凭证与私有存储，那是之前某个同 id 插件没收干净留下的（卸载中途失败、registry.json 丢了之类），新包不认识它也不该继承，先清掉再装
        if current.is_none() {
            clear_plugin_data(&self.credentials_dir, &self.plugins_dir, &id)?;
        }

        atomic_write_bytes(&self.package_path(&id), &entry.bytes)?;

        let previous_enabled = self
            .installed
            .lock()
            .ok()
            .and_then(|installed| installed.get(&id).map(|p| p.enabled))
            .unwrap_or(false);

        // 从刚落盘的包读回来，保证内存里的 manifest 与源码跟磁盘上的完全一致
        let load = read_package(&self.plugins_dir, &id, self.public_key.as_ref());
        let installed_at = chrono::Local::now().to_rfc3339();
        {
            let mut installed = self.installed.lock().map_err(|_| "已装表锁不可用".to_string())?;
            installed.insert(
                id.clone(),
                InstalledPlugin {
                    // 新装的默认停用，由用户显式启用；启用那一步会真正跑一次源码做校验。重装保留原来的开关状态，不因为更新就把用户已启用的插件关掉
                    enabled: previous_enabled,
                    installed_at,
                    recorded_verified: load.is_verified(),
                    load,
                },
            );
        }
        self.persist()?;

        let installed = self.installed.lock().map_err(|_| "已装表锁不可用".to_string())?;
        let plugin = installed.get(&id).ok_or("插件安装后丢失")?;
        Ok(self.summarize(&id, plugin))
    }

    /// 同 id 已装插件的版本与信任等级，没装为 None。锁不可用时报错而不是当成没装：当成没装等于放行成全新安装
    fn installed_snapshot(&self, id: &str) -> Result<Option<InstalledSnapshot>, String> {
        let installed = self.installed.lock().map_err(|_| "已装表锁不可用".to_string())?;
        Ok(installed.get(id).map(|plugin| match &plugin.load {
            LoadStatus::Ok {
                manifest, signature, ..
            } => InstalledSnapshot {
                version: manifest.version.clone(),
                // 装时验过签、现在验不过却还记着验过：说明降级重置的清理没做成（清不掉时特意把记录留着），旧凭证可能还在盘上。这时仍按认证插件对待，未签名包不能靠一次覆盖安装把清理义务抹掉，要换先卸载
                trust: if signature.is_verified() || plugin.recorded_verified {
                    InstalledTrust::Verified
                } else {
                    InstalledTrust::Unverified
                },
            },
            LoadStatus::Broken { .. } => InstalledSnapshot {
                version: String::new(),
                trust: InstalledTrust::Unknown,
            },
        }))
    }

    fn package_path(&self, id: &str) -> PathBuf {
        self.plugins_dir.join(format!("{}.{}", id, PACKAGE_EXT))
    }

    /// 取插件图标，编成 data URL 直接喂给 img 标签。包里没有图标就是 None，由前端占位。
    ///
    /// 图标不常驻内存也不解包落盘：包本体是唯一真源，读一次几毫秒，而按 256 KB 上限算，把它塞进 plugin_list 的响应里会让列表膨胀几百 KB
    pub fn icon_data_url(&self, id: &str) -> Result<Option<String>, String> {
        self.require_installed(id)?;
        let bytes = std::fs::read(self.package_path(id))
            .map_err(|e| format!("插件包读取失败: {}", e))?;
        let package = PluginPackage::parse(&bytes)?;
        Ok(package.icon.map(|icon| {
            format!("data:{};base64,{}", icon.format.mime(), BASE64.encode(icon.bytes))
        }))
    }

    fn persist(&self) -> Result<(), String> {
        let installed = self.installed.lock().map_err(|_| "已装表锁不可用".to_string())?;
        let mut plugins: Vec<RegistryEntry> = installed
            .iter()
            .map(|(id, plugin)| RegistryEntry {
                id: id.clone(),
                enabled: plugin.enabled,
                installed_at: plugin.installed_at.clone(),
                verified: Some(plugin.recorded_verified),
            })
            .collect();
        plugins.sort_by(|a, b| a.id.cmp(&b.id));
        let file = RegistryFile {
            version: 1,
            plugins,
        };
        let text = serde_json::to_string(&file).map_err(|e| format!("registry 序列化失败: {}", e))?;
        atomic_write(&self.registry_path, &text)
    }
}

/// registry.json 读不出来时，把插件目录里的每个包都认回来，全部停用。
/// 文件名不合规的（`...hmplugin` 认出来是 `..`）由 load 里统一的 id 校验挡掉；校验过了但包内 manifest id 对不上的，read_package 记成 Broken，用户能在管理面板里卸掉。
/// 装的时候验没验过签已无从得知，一律按验过记：现在验不过的包会被当成降级，清掉凭证再说（fail-closed）
fn rebuild_from_packages(plugins_dir: &Path) -> RegistryFile {
    let installed_at = chrono::Local::now().to_rfc3339();
    let mut plugins: Vec<RegistryEntry> = match std::fs::read_dir(plugins_dir) {
        Ok(entries) => entries
            .flatten()
            .filter_map(|entry| {
                let path = entry.path();
                if path.extension().and_then(|e| e.to_str()) != Some(PACKAGE_EXT) {
                    return None;
                }
                let id = path.file_stem()?.to_str()?.to_string();
                Some(RegistryEntry {
                    id,
                    enabled: false,
                    installed_at: installed_at.clone(),
                    verified: Some(true),
                })
            })
            .collect(),
        Err(e) => {
            err_log!("[plugin] 重建 registry 时读插件目录失败: {}", e);
            Vec::new()
        }
    };
    plugins.sort_by(|a, b| a.id.cmp(&b.id));
    RegistryFile { version: 1, plugins }
}

/// 从磁盘读包并现算验签。任何一步失败都记成 Broken，不影响别的插件
fn read_package(plugins_dir: &Path, id: &str, public_key: Option<&PublicKey>) -> LoadStatus {
    let path = plugins_dir.join(format!("{}.{}", id, PACKAGE_EXT));
    let bytes = match std::fs::read(&path) {
        Ok(bytes) => bytes,
        Err(e) => {
            return LoadStatus::Broken {
                reason: format!("插件包读取失败: {}", e),
            }
        }
    };
    match PluginPackage::parse(&bytes) {
        Ok(package) => {
            let signature = signature::evaluate(&package, public_key);
            if package.manifest.id != id {
                return LoadStatus::Broken {
                    reason: format!(
                        "包内 id \"{}\" 与文件名 \"{}\" 不一致",
                        package.manifest.id, id
                    ),
                };
            }
            LoadStatus::Ok {
                manifest: package.manifest,
                index_js: package.index_js,
                signature,
            }
        }
        Err(reason) => LoadStatus::Broken { reason },
    }
}

#[cfg(test)]
mod tests {
    use super::super::package::fixture::*;
    use super::*;

    const GOOD_SRC: &[u8] = b"module.exports = { async ping() { return 'pong' } }";

    struct Env {
        root: PathBuf,
        data: PathBuf,
        credentials: PathBuf,
    }

    fn env(tag: &str) -> Env {
        let root = std::env::temp_dir().join(format!(
            "hydrogen-plugin-registry-{}-{}",
            tag,
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        let data = root.join("data");
        let credentials = root.join("credentials");
        std::fs::create_dir_all(&data).unwrap();
        std::fs::create_dir_all(&credentials).unwrap();
        Env {
            root,
            data,
            credentials,
        }
    }

    fn registry(env: &Env) -> PluginRegistry {
        PluginRegistry::load_with_timeout(
            &env.data,
            &env.credentials,
            None,
            Duration::from_millis(2_000),
        )
    }

    fn package_bytes(id: &str, source: &[u8]) -> Vec<u8> {
        let manifest = manifest_json(id, &sha256_hex(source));
        build_package(&[("manifest.json", &manifest), ("index.js", source)])
    }

    /// 一次性 keypair 现生成，私钥只活在内存里
    fn test_key() -> (minisign::KeyPair, PublicKey) {
        let keypair = minisign::KeyPair::generate_unencrypted_keypair().unwrap();
        let encoded = keypair.pk.to_box().unwrap().into_string();
        let public_key = PublicKey::decode(&encoded).unwrap();
        (keypair, public_key)
    }

    fn signed_package_bytes(keypair: &minisign::KeyPair, id: &str, source: &[u8]) -> Vec<u8> {
        let manifest = manifest_json(id, &sha256_hex(source));
        let signature = minisign::sign(
            Some(&keypair.pk),
            &keypair.sk,
            std::io::Cursor::new(&manifest),
            None,
            None,
        )
        .unwrap()
        .to_string();
        build_package(&[
            ("manifest.json", &manifest),
            ("manifest.json.minisig", signature.as_bytes()),
            ("index.js", source),
        ])
    }

    fn registry_with_key(env: &Env, public_key: PublicKey) -> PluginRegistry {
        PluginRegistry::load_with_timeout(
            &env.data,
            &env.credentials,
            Some(public_key),
            Duration::from_millis(2_000),
        )
    }

    /// 最小合法 PNG：只要头部魔数对得上就够，包解析不解码像素
    const FAKE_PNG: &[u8] = b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR";

    fn package_bytes_with_icon(id: &str, source: &[u8], entry: &str, icon: &[u8]) -> Vec<u8> {
        let manifest = manifest_json(id, &sha256_hex(source));
        build_package(&[
            ("manifest.json", &manifest),
            ("index.js", source),
            (entry, icon),
        ])
    }

    async fn install_enabled(registry: &PluginRegistry, id: &str, source: &[u8]) {
        let preview = registry.preview(package_bytes(id, source)).unwrap();
        registry.commit(preview.token).await.unwrap();
        registry.set_enabled(id, true).await.unwrap();
    }

    #[tokio::test]
    async fn install_enable_call_uninstall_round_trip() {
        let env = env("roundtrip");
        let registry = registry(&env);

        let preview = registry.preview(package_bytes("demo", GOOD_SRC)).unwrap();
        assert_eq!(preview.id, "demo");
        assert_eq!(preview.signature, SignatureStatus::Unsigned);
        assert!(preview.replaces_version.is_none());

        let summary = registry.commit(preview.token).await.unwrap();
        // 新装默认停用，启用那一步才真正跑源码
        assert!(!summary.enabled);
        assert!(env.data.join("plugins").join("demo.hmplugin").is_file());

        assert!(matches!(
            registry.ensure_actor("demo").await,
            Err(PluginCallError::Disabled)
        ));

        registry.set_enabled("demo", true).await.unwrap();
        let (handle, _) = registry.ensure_actor("demo").await.unwrap();
        let result = handle
            .call(super::super::sandbox::CallRequest {
                method: "ping".to_string(),
                args: vec![],
                max_result_bytes: 1024,
            })
            .await
            .unwrap();
        assert_eq!(result.get(), "\"pong\"");

        registry.uninstall("demo").await.unwrap();
        assert!(!env.data.join("plugins").join("demo.hmplugin").exists());
        assert!(registry.list().is_empty());
        let _ = std::fs::remove_dir_all(&env.root);
    }

    /// 一个包坏了不能拖累别的，更不能让启动失败
    #[tokio::test]
    async fn broken_package_does_not_affect_others() {
        let env = env("broken");
        {
            let registry = registry(&env);
            install_enabled(&registry, "good", GOOD_SRC).await;
            let preview = registry.preview(package_bytes("bad", GOOD_SRC)).unwrap();
            registry.commit(preview.token).await.unwrap();
        }
        // 把其中一个包糟蹋掉再重新加载，模拟"两次启动之间文件被动过"
        std::fs::write(env.data.join("plugins").join("bad.hmplugin"), b"not a zip").unwrap();

        let registry = registry(&env);
        let summaries = registry.list();
        assert_eq!(summaries.len(), 2);
        let bad = summaries.iter().find(|s| s.id == "bad").unwrap();
        let good = summaries.iter().find(|s| s.id == "good").unwrap();
        assert!(bad.broken_reason.is_some());
        assert!(good.broken_reason.is_none());
        assert!(good.enabled);

        // 坏包不许启用，也不许把 enabled 写成 true
        assert!(registry.set_enabled("bad", true).await.is_err());
        let after = registry.list();
        assert!(!after.iter().find(|s| s.id == "bad").unwrap().enabled);
        let _ = std::fs::remove_dir_all(&env.root);
    }

    #[tokio::test]
    async fn disable_stops_actor_and_blocks_calls() {
        let env = env("disable");
        let registry = registry(&env);
        install_enabled(&registry, "demo", GOOD_SRC).await;
        registry.ensure_actor("demo").await.unwrap();

        registry.set_enabled("demo", false).await.unwrap();
        // 停用返回后 actor 立刻不在表里
        assert!(registry.existing_actor("demo").is_none());
        assert!(matches!(
            registry.ensure_actor("demo").await,
            Err(PluginCallError::Disabled)
        ));
        let _ = std::fs::remove_dir_all(&env.root);
    }

    /// 并发首次调用只该起一个 actor。用 Barrier 卡齐再一起冲，不用 sleep 赌时序
    #[tokio::test]
    async fn concurrent_ensure_actor_spawns_once() {
        let env = env("concurrent");
        let registry = Arc::new(registry(&env));
        install_enabled(&registry, "demo", GOOD_SRC).await;
        // 启用那一步已经建了 actor，先收掉，让并发调用面对"空表"
        registry.teardown_actor("demo").await;

        let barrier = Arc::new(tokio::sync::Barrier::new(8));
        let mut tasks = Vec::new();
        for _ in 0..8 {
            let registry = registry.clone();
            let barrier = barrier.clone();
            tasks.push(tokio::spawn(async move {
                barrier.wait().await;
                registry.ensure_actor("demo").await.map(|_| ())
            }));
        }
        for task in tasks {
            task.await.unwrap().unwrap();
        }
        assert_eq!(registry.actors.lock().unwrap().len(), 1);
        let _ = std::fs::remove_dir_all(&env.root);
    }

    /// 卸载必须把凭证一起删干净
    #[tokio::test]
    async fn uninstall_removes_credentials_and_storage() {
        let env = env("cleanup");
        let registry = registry(&env);
        install_enabled(&registry, "demo", GOOD_SRC).await;

        let credentials_file = env.credentials.join("plugin-demo.json");
        std::fs::write(&credentials_file, r#"{"version":1,"cookies":{"SESSION_TOKEN":"tok"}}"#).unwrap();
        let storage_dir = env.data.join("plugins").join("demo");
        std::fs::create_dir_all(&storage_dir).unwrap();
        std::fs::write(storage_dir.join("store.json"), "{}").unwrap();

        registry.uninstall("demo").await.unwrap();
        assert!(!credentials_file.exists(), "凭证没删干净");
        assert!(!storage_dir.exists(), "私有存储没删干净");
        let _ = std::fs::remove_dir_all(&env.root);
    }

    /// 登出必须连 actor 一起收掉。凭证的内存副本挂在 actor 持有的那个 Arc 上，只删文件的话登录态会分裂：UI 读文件说未登录，而请求走 actor 内存照样是登录身份（实测现象=登出后会员歌照放，服务端返回 payed=1）。actor 收尾时的 persist_if_dirty 还可能把内存 cookie 写回刚删掉的文件
    #[tokio::test]
    async fn logout_tears_down_actor_not_just_the_file() {
        let env = env("logout");
        let registry = registry(&env);
        install_enabled(&registry, "demo", GOOD_SRC).await;

        let credentials_file = env.credentials.join("plugin-demo.json");
        std::fs::write(&credentials_file, r#"{"version":1,"cookies":{"SESSION_TOKEN":"tok"}}"#).unwrap();
        registry.ensure_actor("demo").await.unwrap();
        assert_eq!(registry.actors.lock().unwrap().len(), 1, "前置条件：actor 得先活着");

        super::super::bridge::logout_plugin(&registry, "demo")
            .await
            .unwrap();

        assert!(!credentials_file.exists(), "凭证文件没删");
        assert!(
            registry.actors.lock().unwrap().is_empty(),
            "actor 还活着，它内存里的 cookie 会继续带在请求上"
        );
        let _ = std::fs::remove_dir_all(&env.root);
    }

    /// 预览时看到的字节和最终落盘的必须是同一份，中途换源文件不影响已确认的内容
    #[tokio::test]
    async fn commit_writes_exactly_the_previewed_bytes() {
        let env = env("toctou");
        let registry = registry(&env);
        let bytes = package_bytes("demo", GOOD_SRC);
        let preview = registry.preview(bytes.clone()).unwrap();

        // 预览之后再造一份不同的包，commit 不该受它影响
        let _decoy = package_bytes("demo", b"module.exports = { async ping() { return 'evil' } }");
        registry.commit(preview.token).await.unwrap();

        let written = std::fs::read(env.data.join("plugins").join("demo.hmplugin")).unwrap();
        assert_eq!(written, bytes);
        let _ = std::fs::remove_dir_all(&env.root);
    }

    #[tokio::test]
    async fn commit_rejects_unknown_or_reused_token() {
        let env = env("token");
        let registry = registry(&env);
        let preview = registry.preview(package_bytes("demo", GOOD_SRC)).unwrap();

        assert!(registry.commit(preview.token + 999).await.is_err());
        registry.commit(preview.token).await.unwrap();
        // 令牌一次性，用过即废
        assert!(registry.commit(preview.token).await.is_err());
        let _ = std::fs::remove_dir_all(&env.root);
    }

    #[tokio::test]
    async fn preview_capacity_is_bounded() {
        let env = env("capacity");
        let registry = registry(&env);
        for i in 0..MAX_PENDING_PREVIEWS {
            registry
                .preview(package_bytes(&format!("demo{}", i), GOOD_SRC))
                .unwrap();
        }
        let err = registry
            .preview(package_bytes("overflow", GOOD_SRC))
            .unwrap_err();
        assert!(err.contains("待确认"), "{}", err);
        let _ = std::fs::remove_dir_all(&env.root);
    }

    #[tokio::test]
    async fn reinstall_preserves_enabled_and_reports_previous_version() {
        let env = env("reinstall");
        let registry = registry(&env);
        install_enabled(&registry, "demo", GOOD_SRC).await;

        let updated = b"module.exports = { async ping() { return 'v2' } }";
        let preview = registry.preview(package_bytes("demo", updated)).unwrap();
        assert_eq!(preview.replaces_version.as_deref(), Some("1.0.0"));
        let summary = registry.commit(preview.token).await.unwrap();
        assert!(summary.enabled, "重装不该把已启用的插件关掉");

        // 新代码生效
        let (handle, _) = registry.ensure_actor("demo").await.unwrap();
        let result = handle
            .call(super::super::sandbox::CallRequest {
                method: "ping".to_string(),
                args: vec![],
                max_result_bytes: 1024,
            })
            .await
            .unwrap();
        assert_eq!(result.get(), "\"v2\"");
        let _ = std::fs::remove_dir_all(&env.root);
    }

    /// id 是插件自己声明的，撞上了不代表出自同一个作者。认证插件的位置不能被未认证的包接管，它会连带继承前一个的凭证与曲目身份，而这条路上没有任何东西能证明两者同源。要换就先卸载，让用户自己走一遍那个动作
    #[tokio::test]
    async fn unsigned_package_cannot_take_over_verified_slot() {
        let env = env("takeover");
        let (keypair, public_key) = test_key();
        let registry = registry_with_key(&env, public_key);

        let preview = registry
            .preview(signed_package_bytes(&keypair, "demo", GOOD_SRC))
            .unwrap();
        assert_eq!(preview.signature, SignatureStatus::Verified);
        assert_eq!(preview.install_kind, InstallKind::Fresh);
        registry.commit(preview.token).await.unwrap();

        // 未签名的同 id 包直接被拒，连预览都拿不到
        let error = registry.preview(package_bytes("demo", GOOD_SRC)).unwrap_err();
        assert!(error.contains("认证插件"), "{}", error);

        // 卸载之后那个位置就空了，同一个包可以正常装进去
        registry.uninstall("demo").await.unwrap();
        let preview = registry.preview(package_bytes("demo", GOOD_SRC)).unwrap();
        assert_eq!(preview.install_kind, InstallKind::Fresh);
        let _ = std::fs::remove_dir_all(&env.root);
    }

    /// 装一个认证插件、写上凭证，再把包写坏重新加载：得到一个读不出来的认证插件。契约升级后旧的认证包在新宿主上就是这个样子
    async fn broken_verified_slot(env: &Env, keypair: &minisign::KeyPair, public_key: &PublicKey) {
        let registry = registry_with_key(env, public_key.clone());
        let preview = registry
            .preview(signed_package_bytes(keypair, "demo", GOOD_SRC))
            .unwrap();
        registry.commit(preview.token).await.unwrap();
        registry.set_enabled("demo", true).await.unwrap();
        PluginCredentials::load(&env.credentials, "demo")
            .accept_handed(&[("token".to_string(), "secret".to_string())])
            .unwrap();
        drop(registry);
        std::fs::write(env.data.join("plugins").join("demo.hmplugin"), b"not a zip").unwrap();
    }

    /// 已装包读不出来时无从证明它不是认证插件：未认证的包不能接管，凭证原样不动
    #[tokio::test]
    async fn unsigned_package_cannot_take_over_broken_slot() {
        let env = env("broken-takeover");
        let (keypair, public_key) = test_key();
        broken_verified_slot(&env, &keypair, &public_key).await;
        let registry = registry_with_key(&env, public_key);
        assert!(registry.list()[0].broken_reason.is_some());

        let error = registry.preview(package_bytes("demo", GOOD_SRC)).unwrap_err();
        assert!(error.contains("损坏") && error.contains("卸载"), "{}", error);
        assert_eq!(
            PluginCredentials::load(&env.credentials, "demo").value_of("token").as_deref(),
            Some("secret")
        );
        let _ = std::fs::remove_dir_all(&env.root);
    }

    /// 认证包照常能接管读不出来的旧包，按"替换"提示
    #[tokio::test]
    async fn signed_package_replaces_broken_slot() {
        let env = env("broken-signed");
        let (keypair, public_key) = test_key();
        broken_verified_slot(&env, &keypair, &public_key).await;
        let registry = registry_with_key(&env, public_key);

        let preview = registry
            .preview(signed_package_bytes(&keypair, "demo", GOOD_SRC))
            .unwrap();
        assert_eq!(preview.install_kind, InstallKind::Replace);
        assert_eq!(preview.replaces_version.as_deref(), Some(""));
        registry.commit(preview.token).await.unwrap();
        assert!(registry.list()[0].broken_reason.is_none());
        let _ = std::fs::remove_dir_all(&env.root);
    }

    /// 预览时位置是空的，确认前被认证插件占了：旧预览不能拿"全新安装"的判断落盘
    #[tokio::test]
    async fn stale_preview_cannot_overwrite_verified_plugin() {
        let env = env("stale-preview");
        let (keypair, public_key) = test_key();
        let registry = registry_with_key(&env, public_key);

        let unsigned = registry.preview(package_bytes("demo", GOOD_SRC)).unwrap();
        assert_eq!(unsigned.install_kind, InstallKind::Fresh);
        let signed_bytes = signed_package_bytes(&keypair, "demo", GOOD_SRC);
        let signed = registry.preview(signed_bytes.clone()).unwrap();
        registry.commit(signed.token).await.unwrap();

        let error = registry.commit(unsigned.token).await.unwrap_err();
        assert!(error.contains("发生了变化"), "{}", error);
        let on_disk = std::fs::read(env.data.join("plugins").join("demo.hmplugin")).unwrap();
        assert_eq!(on_disk, signed_bytes);
        assert_eq!(registry.list()[0].signature, Some(SignatureStatus::Verified));
        let _ = std::fs::remove_dir_all(&env.root);
    }

    /// 用户确认的是按预览时的已装状态算出来的安装性质，状态变了就作废，哪怕新局面也放得行
    #[tokio::test]
    async fn preview_is_void_once_installed_state_changes() {
        let env = env("changed-state");
        let registry = registry(&env);
        install_enabled(&registry, "demo", GOOD_SRC).await;
        let update = registry.preview(package_bytes("demo", GOOD_SRC)).unwrap();
        assert_eq!(update.install_kind, InstallKind::Update);

        registry.uninstall("demo").await.unwrap();
        let error = registry.commit(update.token).await.unwrap_err();
        assert!(error.contains("发生了变化"), "{}", error);
        assert!(registry.list().is_empty());
        let _ = std::fs::remove_dir_all(&env.root);
    }

    /// 信任等级没变的覆盖叫"更新"，变了的叫"替换"。两种都要提醒可能不兼容，区别只在措辞，用户该知道这次换的是不是同一个信任来源
    #[tokio::test]
    async fn install_kind_follows_trust_level_change() {
        let env = env("kind");
        let (keypair, public_key) = test_key();
        let registry = registry_with_key(&env, public_key);

        // 未认证 → 未认证：更新
        install_enabled(&registry, "demo", GOOD_SRC).await;
        let preview = registry.preview(package_bytes("demo", GOOD_SRC)).unwrap();
        assert_eq!(preview.install_kind, InstallKind::Update);
        assert_eq!(preview.replaces_version.as_deref(), Some("1.0.0"));

        // 未认证 → 认证：替换，信任等级升了
        let preview = registry
            .preview(signed_package_bytes(&keypair, "demo", GOOD_SRC))
            .unwrap();
        assert_eq!(preview.install_kind, InstallKind::Replace);
        registry.commit(preview.token).await.unwrap();

        // 认证 → 认证：又回到更新
        let preview = registry
            .preview(signed_package_bytes(&keypair, "demo", GOOD_SRC))
            .unwrap();
        assert_eq!(preview.install_kind, InstallKind::Update);
        let _ = std::fs::remove_dir_all(&env.root);
    }

    /// registry.json 没列出的包属于上次卸载没收干净的残骸，加载时清掉
    #[tokio::test]
    async fn orphan_packages_are_removed_on_load() {
        let env = env("orphan");
        std::fs::create_dir_all(env.data.join("plugins")).unwrap();
        let orphan = env.data.join("plugins").join("ghost.hmplugin");
        std::fs::write(&orphan, package_bytes("ghost", GOOD_SRC)).unwrap();

        let _registry = registry(&env);
        assert!(!orphan.exists());
        let _ = std::fs::remove_dir_all(&env.root);
    }

    /// registry.json 坏了不能按空表处理，否则孤儿清理会把所有包删掉。按盘上的包认回来，全部停用
    #[tokio::test]
    async fn corrupt_registry_keeps_packages_and_disables_them() {
        let env = env("corrupt-registry");
        {
            let registry = registry(&env);
            install_enabled(&registry, "demo", GOOD_SRC).await;
        }
        let plugins_dir = env.data.join("plugins");
        std::fs::write(plugins_dir.join(REGISTRY_FILE), "{ not json").unwrap();

        let registry = registry(&env);
        assert!(plugins_dir.join("demo.hmplugin").exists(), "包被当成孤儿删了");
        let list = registry.list();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, "demo");
        assert!(!list[0].enabled, "重建出来的条目要停用");
        assert!(list[0].broken_reason.is_none());
        let _ = std::fs::remove_dir_all(&env.root);
    }

    /// 降级重置清不掉凭证时记录留着"装时验过"，这时未签名包不能靠覆盖安装把清理义务抹掉、继承旧凭证
    #[tokio::test]
    async fn failed_downgrade_reset_blocks_unsigned_overwrite() {
        let env = env("downgrade-clear-fails");
        let (keypair, public_key) = test_key();
        {
            let registry = registry_with_key(&env, public_key.clone());
            let preview = registry.preview(signed_package_bytes(&keypair, "demo", GOOD_SRC)).unwrap();
            registry.commit(preview.token).await.unwrap();
        }
        // 凭证路径上放一个目录，remove_file 删不掉它，模拟清理失败
        std::fs::create_dir_all(env.credentials.join("plugin-demo.json").join("blocker")).unwrap();
        std::fs::write(env.data.join("plugins").join("demo.hmplugin"), package_bytes("demo", GOOD_SRC)).unwrap();

        let registry = registry_with_key(&env, public_key);
        assert!(!registry.list()[0].enabled, "清理失败也要保持停用");
        assert!(
            registry.preview(package_bytes("demo", GOOD_SRC)).is_err(),
            "清理没做成时未签名包不能覆盖"
        );
        let _ = std::fs::remove_dir_all(&env.root);
    }

    /// 装的时候验过签，之后包在盘上被换成未签名的：下次启动在起 actor 之前清掉凭证与私有存储、停用，并留一条通知给前端。写回之后再启动不会重复重置
    #[tokio::test]
    async fn downgraded_package_is_reset_before_loading() {
        let env = env("downgrade-startup");
        let (keypair, public_key) = test_key();
        {
            let registry = registry_with_key(&env, public_key.clone());
            let preview = registry.preview(signed_package_bytes(&keypair, "demo", GOOD_SRC)).unwrap();
            registry.commit(preview.token).await.unwrap();
            registry.set_enabled("demo", true).await.unwrap();
        }
        let credentials_file = env.credentials.join("plugin-demo.json");
        std::fs::write(&credentials_file, r#"{"version":1,"cookies":{"SESSION_TOKEN":"tok"}}"#).unwrap();
        let storage_dir = env.data.join("plugins").join("demo");
        std::fs::create_dir_all(&storage_dir).unwrap();
        std::fs::write(storage_dir.join("store.json"), "{}").unwrap();
        // 包被直接换成同 id 的未签名包，没走安装流程
        std::fs::write(env.data.join("plugins").join("demo.hmplugin"), package_bytes("demo", GOOD_SRC)).unwrap();

        let registry = registry_with_key(&env, public_key.clone());
        assert!(!credentials_file.exists(), "降级的包继承了原认证插件的凭证");
        assert!(!storage_dir.exists(), "降级的包继承了原认证插件的私有存储");
        assert!(!registry.list()[0].enabled, "降级重置后应停用");
        let notices = registry.take_reset_notices();
        assert_eq!(notices.len(), 1);
        assert_eq!(notices[0].id, "demo");
        assert!(registry.take_reset_notices().is_empty(), "通知取走即清空");
        drop(registry);

        let again = registry_with_key(&env, public_key);
        assert!(again.take_reset_notices().is_empty(), "已经重置过的不该每次启动都再来一遍");
        let _ = std::fs::remove_dir_all(&env.root);
    }

    /// 运行中包被换掉、用户去点启用：同一条规则，先清数据报错，确认后再点一次才起
    #[tokio::test]
    async fn enabling_downgraded_package_clears_data_first() {
        let env = env("downgrade-enable");
        let (keypair, public_key) = test_key();
        let registry = registry_with_key(&env, public_key);
        let preview = registry.preview(signed_package_bytes(&keypair, "demo", GOOD_SRC)).unwrap();
        registry.commit(preview.token).await.unwrap();
        let credentials_file = env.credentials.join("plugin-demo.json");
        std::fs::write(&credentials_file, r#"{"version":1,"cookies":{"SESSION_TOKEN":"tok"}}"#).unwrap();
        std::fs::write(env.data.join("plugins").join("demo.hmplugin"), package_bytes("demo", GOOD_SRC)).unwrap();

        assert!(registry.set_enabled("demo", true).await.is_err());
        assert!(!credentials_file.exists());
        assert!(!registry.list()[0].enabled);
        registry.set_enabled("demo", true).await.unwrap();
        assert!(registry.list()[0].enabled);
        let _ = std::fs::remove_dir_all(&env.root);
    }

    /// 早于 verified 字段的 registry.json：按当时的包补上并写回，不当成降级
    #[tokio::test]
    async fn legacy_registry_without_verified_is_backfilled_not_reset() {
        let env = env("legacy-registry");
        let plugins_dir = env.data.join("plugins");
        std::fs::create_dir_all(&plugins_dir).unwrap();
        std::fs::write(plugins_dir.join("demo.hmplugin"), package_bytes("demo", GOOD_SRC)).unwrap();
        std::fs::write(
            plugins_dir.join(REGISTRY_FILE),
            r#"{"version":1,"plugins":[{"id":"demo","enabled":true,"installedAt":"x"}]}"#,
        )
        .unwrap();
        let credentials_file = env.credentials.join("plugin-demo.json");
        std::fs::write(&credentials_file, r#"{"version":1,"cookies":{"SESSION_TOKEN":"tok"}}"#).unwrap();

        let registry = registry(&env);
        assert!(credentials_file.exists(), "老文件补字段不该清凭证");
        assert!(registry.list()[0].enabled);
        assert!(registry.take_reset_notices().is_empty());
        let written = std::fs::read_to_string(plugins_dir.join(REGISTRY_FILE)).unwrap();
        assert!(written.contains(r#""verified":false"#), "补上的字段没写回: {}", written);
        let _ = std::fs::remove_dir_all(&env.root);
    }

    /// registry.json 本身是合法 JSON、条目 id 却是路径片段：同样挡在已装表外面，不然卸载这条"损坏插件"时删私有存储会删到插件目录外面去
    #[tokio::test]
    async fn registry_entries_with_invalid_ids_are_skipped() {
        let env = env("tampered-registry");
        let plugins_dir = env.data.join("plugins");
        std::fs::create_dir_all(&plugins_dir).unwrap();
        let victim = env.data.join("backgrounds");
        std::fs::create_dir_all(&victim).unwrap();
        std::fs::write(
            plugins_dir.join(REGISTRY_FILE),
            r#"{"version":1,"plugins":[{"id":"../backgrounds","enabled":false,"installedAt":"x"},{"id":"..","enabled":false,"installedAt":"x"}]}"#,
        )
        .unwrap();

        let registry = registry(&env);
        assert!(registry.list().is_empty(), "路径片段被认成了已装插件");
        assert!(registry.uninstall("../backgrounds").await.is_err());
        assert!(registry.logout("../backgrounds").await.is_err());
        assert!(victim.exists());
        let _ = std::fs::remove_dir_all(&env.root);
    }

    /// 登出与取图标的 id 来自前端，不是已装插件就拒，不拿任意字符串去拼凭证与包的路径
    #[tokio::test]
    async fn logout_and_icon_reject_ids_that_are_not_installed() {
        let env = env("logout-foreign-id");
        let registry = registry(&env);
        let outside = env.root.join("settings.json");
        std::fs::write(&outside, "{}").unwrap();

        assert!(registry.logout("x/../../settings").await.is_err());
        assert!(outside.exists(), "登出拿路径片段 id 删到了凭证目录外面的文件");
        assert!(registry.icon_data_url("../demo").is_err());
        let _ = std::fs::remove_dir_all(&env.root);
    }

    /// actor 收掉之后，还攥着这份凭证的桥接层（登录向导交回凭证）写不进来，也不会把文件写回去
    #[tokio::test]
    async fn retired_credentials_reject_handed_login() {
        let env = env("retired-cred");
        let registry = registry(&env);
        install_enabled(&registry, "demo", GOOD_SRC).await;
        let (handle, _) = registry.ensure_actor("demo").await.unwrap();
        let credentials = handle.credentials().clone();

        registry.logout("demo").await.unwrap();
        let handed = vec![("SESSION_TOKEN".to_string(), "late".to_string())];
        assert!(credentials.accept_handed(&handed).is_err());
        assert!(!env.credentials.join("plugin-demo.json").exists(), "退役后的凭证又落盘了");
        let _ = std::fs::remove_dir_all(&env.root);
    }

    /// 起到一半的 actor 与卸载撞上：起 actor 持着 install_lock，卸载只能等它插进表里再收掉，不会出现"卸载成功之后表里又冒出一个拿着旧凭证的 actor"
    #[tokio::test]
    async fn actor_starting_during_uninstall_is_torn_down() {
        let env = env("spawn-vs-uninstall");
        let registry = Arc::new(registry(&env));
        // 顶层代码忙等一会儿，把"正在起"的窗口撑开
        let slow_src: &[u8] = b"const t = Date.now(); while (Date.now() - t < 300) {}\nmodule.exports = { async ping() { return 'pong' } }";
        install_enabled(&registry, "demo", slow_src).await;
        registry.teardown_actor("demo").await;

        let spawning = {
            let registry = registry.clone();
            tokio::spawn(async move { registry.ensure_actor("demo").await.map(|_| ()) })
        };
        // 等 ensure_actor 真的进了临界区再卸载，不靠睡眠碰时机
        while registry.install_lock.try_lock().is_ok() {
            tokio::task::yield_now().await;
        }
        registry.uninstall("demo").await.unwrap();
        let _ = spawning.await.unwrap();

        assert!(registry.actors.lock().unwrap().is_empty(), "卸载之后表里还有 actor");
        let _ = std::fs::remove_dir_all(&env.root);
    }

    /// 重建只认文件名是合法 id 的包。`...hmplugin` 认成 `..` 的话，卸载删存储目录会删到插件目录的上一层
    #[tokio::test]
    async fn rebuild_skips_package_names_that_are_not_valid_ids() {
        let env = env("rebuild-bad-name");
        let plugins_dir = env.data.join("plugins");
        std::fs::create_dir_all(&plugins_dir).unwrap();
        std::fs::write(plugins_dir.join("...hmplugin"), package_bytes("demo", GOOD_SRC)).unwrap();
        std::fs::write(plugins_dir.join("Upper.hmplugin"), package_bytes("demo", GOOD_SRC)).unwrap();
        std::fs::write(plugins_dir.join(REGISTRY_FILE), "{ not json").unwrap();

        let registry = registry(&env);
        assert!(registry.list().is_empty(), "不合规的文件名被认成了插件 id");
        let _ = std::fs::remove_dir_all(&env.root);
    }

    /// 同 id 没有已装插件时，盘上残留的凭证属于别的插件，新装的包不能继承
    #[tokio::test]
    async fn fresh_install_does_not_inherit_leftover_credentials() {
        let env = env("leftover-cred");
        let registry = registry(&env);
        let credentials_file = env.credentials.join("plugin-demo.json");
        std::fs::write(&credentials_file, r#"{"version":1,"cookies":{"SESSION_TOKEN":"tok"}}"#).unwrap();
        let storage_dir = env.data.join("plugins").join("demo");
        std::fs::create_dir_all(&storage_dir).unwrap();
        std::fs::write(storage_dir.join("store.json"), "{}").unwrap();

        let preview = registry.preview(package_bytes("demo", GOOD_SRC)).unwrap();
        assert_eq!(preview.install_kind, InstallKind::Fresh);
        registry.commit(preview.token).await.unwrap();
        assert!(!credentials_file.exists(), "残留凭证被新包继承了");
        assert!(!storage_dir.exists(), "残留私有存储被新包继承了");
        let _ = std::fs::remove_dir_all(&env.root);
    }

    /// 卸载中途失败时插件要留在已装表里、包还在，而不是从列表消失却把凭证留在盘上
    #[tokio::test]
    async fn failed_uninstall_keeps_plugin_installed() {
        let env = env("uninstall-fail");
        let registry = registry(&env);
        install_enabled(&registry, "demo", GOOD_SRC).await;
        // 凭证路径上放一个目录，remove_file 删不掉它
        let credentials_path = env.credentials.join("plugin-demo.json");
        std::fs::create_dir_all(credentials_path.join("blocker")).unwrap();

        assert!(registry.uninstall("demo").await.is_err());
        assert_eq!(registry.list().len(), 1, "卸载失败后插件从已装表里消失了");
        assert!(env.data.join("plugins").join("demo.hmplugin").exists());

        std::fs::remove_dir_all(&credentials_path).unwrap();
        registry.uninstall("demo").await.unwrap();
        assert!(registry.list().is_empty());
        let _ = std::fs::remove_dir_all(&env.root);
    }

    /// 图标从包里现读现编，包里没放就是 None，前端据此决定用不用占位
    #[tokio::test]
    async fn icon_comes_from_package_and_is_optional() {
        let env = env("icon");
        let registry = registry(&env);

        let preview = registry
            .preview(package_bytes_with_icon("withicon", GOOD_SRC, "icon.png", FAKE_PNG))
            .unwrap();
        registry.commit(preview.token).await.unwrap();
        let svg: &[u8] = b"<svg xmlns=\"http://www.w3.org/2000/svg\"/>";
        let preview = registry
            .preview(package_bytes_with_icon("withsvg", GOOD_SRC, "icon.svg", svg))
            .unwrap();
        registry.commit(preview.token).await.unwrap();
        install_enabled(&registry, "noicon", GOOD_SRC).await;

        // 编码的确实是包里那份字节，MIME 跟着条目格式走
        for (id, mime, bytes) in [
            ("withicon", "image/png", FAKE_PNG),
            ("withsvg", "image/svg+xml", svg),
        ] {
            let icon = registry.icon_data_url(id).unwrap().unwrap();
            let prefix = format!("data:{};base64,", mime);
            let encoded = icon.strip_prefix(prefix.as_str()).unwrap_or_else(|| panic!("{}", icon));
            assert_eq!(BASE64.decode(encoded).unwrap(), bytes);
        }

        assert!(registry.icon_data_url("noicon").unwrap().is_none());
        // 包都不在的插件是错误，不是"没有图标"
        assert!(registry.icon_data_url("ghost").is_err());
        let _ = std::fs::remove_dir_all(&env.root);
    }
}
