// per-plugin 凭证托管
//
// 插件永远拿不到 cookie 明文：它只能让宿主"带上登录态发请求"，或者在请求里写 {{cookie:NAME}} 占位符由宿主替换（NAME 还得在 manifest 白名单里）。
//
// 这里自己实现 reqwest 的 CookieStore trait 而不用现成的 reqwest::cookie::Jar，原因是 Jar 既不能遍历也不能清空，用它实现 logout 就得靠"用过期 cookie 覆盖"的写法。自己存一个 map，登出就是清 map 加删文件，干净。
//
// 存储是扁平的 name -> value，不按域分桶。一个插件的 cookie 在它自己声明的几个 host 之间共享，这对"同一平台的多个子域"正是想要的行为。跨插件之间各存各的文件，互不可见。
// 信任范围就是 manifest 的 hosts 整张清单：插件对清单里任何一个 host 发 withCredentials 请求都会带上全部 cookie，所以清单里要是有作者自己的服务器，登录态就会发到那里。这是接受的边界，不在这里拦：安装确认框把清单连同"登录状态会随请求发往以上任一域名"一起摆给用户，信不信这些去处看作者与插件来源。
// 这里守的是清单之外：请求发出前 host 必须命中白名单，重定向每跳也重新校验，cookie 出不了这张清单。

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Mutex;

use reqwest::cookie::CookieStore;
use reqwest::header::HeaderValue;
use reqwest::Url;
use serde::{Deserialize, Serialize};

use crate::err_log;
use crate::paths::atomic_write;

/// 单个插件的凭证总量上限。正常协议就存几个 token，超了说明对面在拿 cookie 当存储用
const MAX_STORE_BYTES: usize = 64 * 1024;

#[derive(Debug, Default, Serialize, Deserialize)]
struct CredentialFile {
    version: u32,
    cookies: BTreeMap<String, String>,
}

pub struct PluginCredentials {
    path: PathBuf,
    cookies: Mutex<BTreeMap<String, String>>,
    /// set_cookies 在 reqwest 的响应处理路径上被调用，那里不做文件 IO，只标脏；落盘由 http 模块在请求收尾时统一做
    dirty: AtomicBool,
    /// actor 收掉之后置上，此后不再接受写入也不再落盘。只在持 cookies 锁时读写，于是"退役"与"落盘"互斥：要么写在退役之前（随后卸载或登出会删掉它），要么根本不写
    retired: AtomicBool,
    /// 总量超限拒收的 Set-Cookie 条数。回调里不写日志（条数由响应说了算），由宿主取走后按插件调用的日志预算记
    rejected: AtomicUsize,
}

impl PluginCredentials {
    pub fn load(credentials_dir: &Path, plugin_id: &str) -> Self {
        let path = credentials_dir.join(format!("plugin-{}.json", plugin_id));
        let cookies = match std::fs::read_to_string(&path) {
            Ok(text) => match serde_json::from_str::<CredentialFile>(&text) {
                Ok(file) => file.cookies,
                Err(e) => {
                    // 凭证文件坏了只能重新登录，没有可挽救的内容，记一笔从空开始
                    err_log!("[plugin:{}] 凭证文件解析失败，按未登录处理: {}", plugin_id, e);
                    BTreeMap::new()
                }
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => BTreeMap::new(),
            Err(e) => {
                err_log!("[plugin:{}] 凭证文件读取失败，按未登录处理: {}", plugin_id, e);
                BTreeMap::new()
            }
        };
        Self {
            path,
            cookies: Mutex::new(cookies),
            dirty: AtomicBool::new(false),
            retired: AtomicBool::new(false),
            rejected: AtomicUsize::new(0),
        }
    }

    /// 取走并清零拒收计数
    pub fn take_rejected(&self) -> usize {
        self.rejected.swap(0, Ordering::Relaxed)
    }

    /// actor 已经退出时由 registry 调用。之后还攥着这份凭证的人（比如登录向导交回凭证的桥接层）写不进来
    pub fn retire(&self) {
        let _cookies = self.cookies.lock();
        self.retired.store(true, Ordering::Relaxed);
    }

    pub fn has_any(&self) -> bool {
        self.cookies.lock().is_ok_and(|c| !c.is_empty())
    }

    /// 全部凭证键值对。只给"插件带了静态 cookie、需要两边合并"那条路径用，合并逻辑在 http 层，值不会流向插件
    pub fn snapshot(&self) -> Vec<(String, String)> {
        self.cookies
            .lock()
            .map(|cookies| cookies.iter().map(|(k, v)| (k.clone(), v.clone())).collect())
            .unwrap_or_default()
    }

    /// 取单个 cookie 值，只给 {{cookie:NAME}} 占位符替换用。调用方必须已经确认 NAME 在 manifest 的 auth.cookieValues 白名单里
    pub fn value_of(&self, name: &str) -> Option<String> {
        self.cookies.lock().ok()?.get(name).cloned()
    }

    /// 登出：内存清空 + 删文件。文件不存在视为成功，其他错误必须上抛。静默吞掉会让下次启动悄悄复活登录态
    pub fn clear(&self) -> Result<(), String> {
        if let Ok(mut cookies) = self.cookies.lock() {
            cookies.clear();
        }
        self.dirty.store(false, Ordering::Relaxed);
        match std::fs::remove_file(&self.path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(format!("删除凭证文件失败: {}", e)),
        }
    }

    /// 登录向导 done 步交回的凭证（平台把登录结果放在响应体、没走 Set-Cookie 的情况）。调用方（bridge）已按 manifest 的 credentialNames 核过名字；这里只把住值的形态与总量，然后立即落盘。任一条不合规整批拒收，不留半个登录态
    pub fn accept_handed(&self, pairs: &[(String, String)]) -> Result<(), String> {
        for (name, value) in pairs {
            // 值要能原样进 Cookie 头：带分号逗号换行的能伪造出额外条目
            if value.is_empty() || value.bytes().any(|b| matches!(b, b';' | b',' | b'\r' | b'\n')) {
                return Err(format!("凭证 {} 的值形态非法", name));
            }
        }
        {
            let mut cookies = self.cookies.lock().map_err(|_| "凭证锁不可用".to_string())?;
            if self.retired.load(Ordering::Relaxed) {
                return Err("插件已停止，这次登录结果没有保存，请重新登录".to_string());
            }
            let mut next = cookies.clone();
            for (name, value) in pairs {
                next.insert(name.clone(), value.clone());
            }
            let total: usize = next.iter().map(|(k, v)| k.len() + v.len()).sum();
            if total > MAX_STORE_BYTES {
                return Err(format!("凭证总量超过 {} 字节上限", MAX_STORE_BYTES));
            }
            *cookies = next;
        }
        self.dirty.store(true, Ordering::Relaxed);
        self.persist_if_dirty()
    }

    /// 请求收尾时调用。没有变化就什么都不做，避免每个响应都写一次盘
    pub fn persist_if_dirty(&self) -> Result<(), String> {
        if !self.dirty.swap(false, Ordering::Relaxed) {
            return Ok(());
        }
        // 持着锁写盘：退役也要拿这把锁，所以写要么发生在退役之前，要么被下面这句挡掉
        let cookies = self.cookies.lock().map_err(|_| "凭证锁不可用".to_string())?;
        if self.retired.load(Ordering::Relaxed) {
            return Ok(());
        }
        let file = CredentialFile {
            version: 1,
            cookies: cookies.clone(),
        };
        let text = serde_json::to_string(&file).map_err(|e| format!("凭证序列化失败: {}", e))?;
        atomic_write(&self.path, &text)
    }
}

impl CookieStore for PluginCredentials {
    fn set_cookies(&self, cookie_headers: &mut dyn Iterator<Item = &HeaderValue>, _url: &Url) {
        let Ok(mut cookies) = self.cookies.lock() else {
            return;
        };
        let parsed: Vec<SetCookie> = cookie_headers
            .filter_map(|header| header.to_str().ok())
            .filter_map(parse_set_cookie)
            .collect();
        // 库按名字扁平存、不分域，而服务端常在同一个响应里给一个域写值、给另一个域清同名 cookie（实测：某登录跳转先给子域写 skey，紧跟一条给父域清 skey 的过期条目）。按顺序套用会让清除吃掉刚写的值，所以同一响应里只要有写入，这个名字的清除就不作数。只清不写的响应（登出）照常删除
        let stored_names: HashSet<String> = parsed
            .iter()
            .filter_map(|cookie| match cookie {
                SetCookie::Store { name, .. } => Some(name.clone()),
                SetCookie::Remove { .. } => None,
            })
            .collect();
        let mut changed = false;
        // 总量算一次，之后随增删增量维护，不为每一条 Set-Cookie 重扫整库
        let mut total: usize = cookies.iter().map(|(k, v)| k.len() + v.len()).sum();
        for cookie in parsed {
            match cookie {
                SetCookie::Remove { name } if stored_names.contains(&name) => {}
                SetCookie::Remove { name } => {
                    if let Some(old) = cookies.remove(&name) {
                        total -= name.len() + old.len();
                        changed = true;
                    }
                }
                SetCookie::Store { name, value } => {
                    if cookies.get(&name).is_some_and(|existing| *existing == value) {
                        continue;
                    }
                    let replaced = cookies.get(&name).map_or(0, |old| name.len() + old.len());
                    let projected = total - replaced + name.len() + value.len();
                    if projected > MAX_STORE_BYTES {
                        // 超限只丢这一条，已有凭证不动，否则一次超量响应能把登录态冲掉
                        self.rejected.fetch_add(1, Ordering::Relaxed);
                        continue;
                    }
                    total = projected;
                    cookies.insert(name, value);
                    changed = true;
                }
            }
        }
        if changed {
            self.dirty.store(true, Ordering::Relaxed);
        }
    }

    fn cookies(&self, _url: &Url) -> Option<HeaderValue> {
        let cookies = self.cookies.lock().ok()?;
        if cookies.is_empty() {
            return None;
        }
        let joined = cookies
            .iter()
            .map(|(name, value)| format!("{}={}", name, value))
            .collect::<Vec<_>>()
            .join("; ");
        HeaderValue::from_str(&joined).ok()
    }
}

enum SetCookie {
    Store { name: String, value: String },
    Remove { name: String },
}

/// 解析 Set-Cookie。只认 name=value 和用来表达删除的过期属性，Domain/Path/Secure/SameSite 一律忽略：作用域已经由 manifest 声明的域名权限管住了。Expires 解析不出来时保留 cookie，服务端会自己拒掉过期凭证，这里不猜
fn parse_set_cookie(text: &str) -> Option<SetCookie> {
    let mut parts = text.split(';');
    let pair = parts.next()?.trim();
    let (name, value) = pair.split_once('=')?;
    let name = name.trim();
    let value = value.trim();
    if name.is_empty() {
        return None;
    }

    let mut expired = false;
    for attribute in parts {
        let attribute = attribute.trim();
        let (key, val) = match attribute.split_once('=') {
            Some((k, v)) => (k.trim().to_ascii_lowercase(), v.trim().to_string()),
            None => (attribute.to_ascii_lowercase(), String::new()),
        };
        match key.as_str() {
            "max-age" => {
                if val.parse::<i64>().is_ok_and(|seconds| seconds <= 0) {
                    expired = true;
                }
            }
            "expires" if is_past(&val) => expired = true,
            _ => {}
        }
    }

    if expired || value.is_empty() {
        Some(SetCookie::Remove {
            name: name.to_string(),
        })
    } else {
        Some(SetCookie::Store {
            name: name.to_string(),
            value: value.to_string(),
        })
    }
}

fn is_past(value: &str) -> bool {
    let now = chrono::Utc::now();
    if let Ok(parsed) = chrono::DateTime::parse_from_rfc2822(value) {
        return parsed < now;
    }
    // Set-Cookie 的常见写法用 GMT 而不是 +0000，rfc2822 解析器不一定收
    chrono::NaiveDateTime::parse_from_str(value, "%a, %d %b %Y %H:%M:%S GMT")
        .is_ok_and(|naive| naive.and_utc() < now)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "hydrogen-plugin-cred-{}-{}",
            tag,
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn header(text: &str) -> HeaderValue {
        HeaderValue::from_str(text).unwrap()
    }

    fn feed(store: &PluginCredentials, headers: &[&str]) {
        let values: Vec<HeaderValue> = headers.iter().map(|h| header(h)).collect();
        let url = Url::parse("https://api.example.com/api").unwrap();
        store.set_cookies(&mut values.iter(), &url);
    }

    fn cookie_header(store: &PluginCredentials) -> String {
        let url = Url::parse("https://api.example.com/api").unwrap();
        store
            .cookies(&url)
            .map(|v| v.to_str().unwrap().to_string())
            .unwrap_or_default()
    }

    /// 向导交回的凭证：进内存（后续请求带得上）、立即落盘（重启还在）
    #[test]
    fn handed_credentials_are_used_and_persisted() {
        let dir = temp_dir("handed");
        let store = PluginCredentials::load(&dir, "demo");
        store
            .accept_handed(&[
                ("qm_keyst".to_string(), "key".to_string()),
                ("uin".to_string(), "123".to_string()),
            ])
            .unwrap();
        let header = cookie_header(&store);
        assert!(header.contains("qm_keyst=key") && header.contains("uin=123"), "{}", header);
        let reloaded = PluginCredentials::load(&dir, "demo");
        assert_eq!(reloaded.value_of("qm_keyst").as_deref(), Some("key"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 一条不合规整批拒收，已有凭证不动
    #[test]
    fn malformed_handed_value_rejects_whole_batch() {
        let dir = temp_dir("handed-bad");
        let store = PluginCredentials::load(&dir, "demo");
        feed(&store, &["SESSION_TOKEN=keep"]);
        let err = store
            .accept_handed(&[
                ("good".to_string(), "ok".to_string()),
                ("evil".to_string(), "a; SESSION_TOKEN=forged".to_string()),
            ])
            .unwrap_err();
        assert!(err.contains("evil"), "{}", err);
        assert_eq!(store.value_of("good"), None);
        assert_eq!(store.value_of("SESSION_TOKEN").as_deref(), Some("keep"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn stores_and_returns_cookies() {
        let dir = temp_dir("store");
        let store = PluginCredentials::load(&dir, "demo");
        assert!(store.cookies(&Url::parse("https://api.example.com/").unwrap()).is_none());

        feed(
            &store,
            &[
                "SESSION_TOKEN=abc123; Path=/; HttpOnly; Domain=.api.example.com",
                "csrf=tok; Path=/",
            ],
        );
        let header = cookie_header(&store);
        assert!(header.contains("SESSION_TOKEN=abc123"));
        assert!(header.contains("csrf=tok"));
        assert_eq!(store.value_of("csrf").as_deref(), Some("tok"));
        assert!(store.value_of("NOT_SET").is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 服务端删 cookie 有三种写法，都要认，不然登出后本地还留着死凭证
    #[test]
    fn removes_cookie_on_expiry_signals() {
        let dir = temp_dir("expire");
        let store = PluginCredentials::load(&dir, "demo");
        feed(&store, &["a=1", "b=2", "c=3"]);

        feed(&store, &["a=1; Max-Age=0"]);
        assert!(store.value_of("a").is_none());

        feed(&store, &["b=2; Expires=Thu, 01 Jan 1970 00:00:00 GMT"]);
        assert!(store.value_of("b").is_none());

        feed(&store, &["c=; Path=/"]);
        assert!(store.value_of("c").is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 同一响应里给一个域写值、给另一个域清同名 cookie：写入算数，清除不能吃掉它。两种顺序都要成立；只清不写的响应照常删除
    #[test]
    fn same_response_store_wins_over_cross_domain_clear() {
        let dir = temp_dir("cross-domain");
        let store = PluginCredentials::load(&dir, "demo");
        feed(
            &store,
            &[
                "skey=live;Path=/;Domain=graph.example.com;Secure;",
                "skey=;Expires=Thu, 01 Jan 1970 00:00:00 GMT;Path=/;Domain=example.com;",
            ],
        );
        assert_eq!(store.value_of("skey").as_deref(), Some("live"));

        feed(
            &store,
            &[
                "p_uin=;Expires=Thu, 01 Jan 1970 00:00:00 GMT;Path=/;Domain=example.com;",
                "p_uin=o1;Path=/;Domain=graph.example.com;",
            ],
        );
        assert_eq!(store.value_of("p_uin").as_deref(), Some("o1"));

        feed(&store, &["skey=;Expires=Thu, 01 Jan 1970 00:00:00 GMT;Path=/;"]);
        assert!(store.value_of("skey").is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn future_expiry_keeps_cookie() {
        let dir = temp_dir("future");
        let store = PluginCredentials::load(&dir, "demo");
        feed(&store, &["a=1; Expires=Tue, 01 Jan 2999 00:00:00 GMT"]);
        assert_eq!(store.value_of("a").as_deref(), Some("1"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn persists_and_reloads() {
        let dir = temp_dir("persist");
        let store = PluginCredentials::load(&dir, "demo");
        feed(&store, &["SESSION_TOKEN=abc123"]);
        store.persist_if_dirty().unwrap();

        let reloaded = PluginCredentials::load(&dir, "demo");
        assert_eq!(reloaded.value_of("SESSION_TOKEN").as_deref(), Some("abc123"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 没变化就不该重复写盘，每个响应都写一次会把凭证文件磨坏
    #[test]
    fn persist_is_skipped_when_unchanged() {
        let dir = temp_dir("nodirty");
        let store = PluginCredentials::load(&dir, "demo");
        feed(&store, &["a=1"]);
        store.persist_if_dirty().unwrap();
        assert!(store.path.exists());

        // 把文件删掉当探针：同名同值再喂一次不算变化，不该有任何写入把它变回来。比对 mtime 不行，时间戳精度不够，真写了也可能看起来没变
        std::fs::remove_file(&store.path).unwrap();
        feed(&store, &["a=1"]);
        store.persist_if_dirty().unwrap();
        assert!(!store.path.exists(), "内容没变却发生了写入");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn clear_wipes_memory_and_file() {
        let dir = temp_dir("clear");
        let store = PluginCredentials::load(&dir, "demo");
        feed(&store, &["SESSION_TOKEN=abc123"]);
        store.persist_if_dirty().unwrap();
        assert!(store.path.exists());

        store.clear().unwrap();
        assert!(!store.path.exists());
        assert!(!store.has_any());
        assert!(store.cookies(&Url::parse("https://api.example.com/").unwrap()).is_none());

        // 文件已经没了，再登出一次也应该成功
        store.clear().unwrap();

        // 清空之后不许被脏标记复活成旧内容
        store.persist_if_dirty().unwrap();
        assert!(!store.path.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn oversized_cookie_is_dropped_without_losing_existing() {
        let dir = temp_dir("oversize");
        let store = PluginCredentials::load(&dir, "demo");
        feed(&store, &["SESSION_TOKEN=keepme"]);
        feed(&store, &[&format!("BLOAT={}", "x".repeat(MAX_STORE_BYTES))]);

        assert!(store.value_of("BLOAT").is_none());
        assert_eq!(store.value_of("SESSION_TOKEN").as_deref(), Some("keepme"));
        // 拒收只计数不写日志，由宿主按插件调用的日志预算取走去记
        assert_eq!(store.take_rejected(), 1);
        assert_eq!(store.take_rejected(), 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn corrupt_file_falls_back_to_empty() {
        let dir = temp_dir("corrupt");
        std::fs::write(dir.join("plugin-demo.json"), b"{not json").unwrap();
        let store = PluginCredentials::load(&dir, "demo");
        assert!(!store.has_any());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn malformed_set_cookie_is_ignored() {
        let dir = temp_dir("malformed");
        let store = PluginCredentials::load(&dir, "demo");
        feed(&store, &["no-equals-sign", "=novalue", ""]);
        assert!(!store.has_any());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
