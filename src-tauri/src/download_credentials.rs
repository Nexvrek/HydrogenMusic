// 按域名配置的外链下载凭证。
//
// 与插件凭证（plugins/credentials.rs）是两回事，有意做了三处不同：
//
// 这是用户给自己配的，不是不可信代码申请的权限。所以域名匹配放宽到"相等或子域"，要求用户把 www. 和 api. 之类逐个列全不现实。插件那边是精确匹配，因为那是权限边界。
// 存的是任意请求头而不只是 cookie。Cookie、Bearer token、Referer 伪装、自定义鉴权头在协议层面本来就都是请求头，分类型建模只会让"下一种鉴权方式"进不来。
// 值有去无回。前端只拿得到"哪个域配了哪些头名"，读取值的路径根本不存在，所以 AppSettings 那套全量镜像给前端的管道绝对不能用来存它。
//
// 跨域重定向时这些头必须丢掉，那一层在 commands/external_video.rs 里做。

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use reqwest::Url;
use serde::{Deserialize, Serialize};

use crate::err_log;
use crate::paths::atomic_write;

const CREDENTIAL_FILE: &str = "external-download.json";

/// 整个文件的上限。正常就几个域各几条头，超了说明被当存储用了
const MAX_FILE_BYTES: usize = 64 * 1024;
/// 单域的头条数上限
const MAX_HEADERS_PER_DOMAIN: usize = 32;
/// 单条头值的长度上限。cookie 串可以很长，给宽一点
const MAX_HEADER_VALUE_BYTES: usize = 8 * 1024;
const MAX_DOMAIN_BYTES: usize = 253;

/// 这几个头决定请求本身怎么发，不是凭证；让用户改会把请求结构弄坏
const FORBIDDEN_HEADERS: &[&str] = &["host", "content-length", "transfer-encoding", "connection"];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct HeaderEntry {
    pub name: String,
    pub value: String,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct CredentialFile {
    version: u32,
    domains: BTreeMap<String, Vec<HeaderEntry>>,
}

/// 给前端看的元数据：有哪些域、每个域配了哪些头名。没有值
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CredentialSummary {
    pub domain: String,
    pub header_names: Vec<String>,
}

pub struct DownloadCredentials {
    path: PathBuf,
    domains: Mutex<BTreeMap<String, Vec<HeaderEntry>>>,
}

impl DownloadCredentials {
    pub fn load(credentials_dir: &Path) -> Self {
        let path = credentials_dir.join(CREDENTIAL_FILE);
        let domains = match std::fs::read_to_string(&path) {
            Ok(text) => match serde_json::from_str::<CredentialFile>(&text) {
                Ok(file) => file.domains,
                Err(e) => {
                    // 坏掉的凭证文件没有可挽救的内容，用户重配一遍就是了，记一笔从空开始
                    err_log!("[download-cred] 凭证文件解析失败，按未配置处理: {}", e);
                    BTreeMap::new()
                }
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => BTreeMap::new(),
            Err(e) => {
                err_log!("[download-cred] 凭证文件读取失败，按未配置处理: {}", e);
                BTreeMap::new()
            }
        };
        Self {
            path,
            domains: Mutex::new(domains),
        }
    }

    pub fn summaries(&self) -> Vec<CredentialSummary> {
        let Ok(domains) = self.domains.lock() else {
            return Vec::new();
        };
        domains
            .iter()
            .map(|(domain, headers)| CredentialSummary {
                domain: domain.clone(),
                header_names: headers.iter().map(|h| h.name.clone()).collect(),
            })
            .collect()
    }

    /// 取该 URL 该带的头。匹配的是 host 本身或它的父域，多个域同时命中时更具体的那个（域名更长）优先，同名头只保留一份
    pub fn headers_for(&self, url: &Url) -> Vec<HeaderEntry> {
        let Some(host) = url.host_str() else {
            return Vec::new();
        };
        let host = host.to_ascii_lowercase();
        let Ok(domains) = self.domains.lock() else {
            return Vec::new();
        };
        let mut matched: Vec<(&String, &Vec<HeaderEntry>)> = domains
            .iter()
            .filter(|(domain, _)| domain_matches(domain, &host))
            .collect();
        matched.sort_by_key(|(domain, _)| std::cmp::Reverse(domain.len()));

        let mut seen: Vec<String> = Vec::new();
        let mut result: Vec<HeaderEntry> = Vec::new();
        for (_, headers) in matched {
            for header in headers {
                let lower = header.name.to_ascii_lowercase();
                if seen.contains(&lower) {
                    continue;
                }
                seen.push(lower);
                result.push(header.clone());
            }
        }
        result
    }

    /// 这个地址命中了哪条配置。多个域同时覆盖时给更具体的那个。往浏览器里塞 cookie 时要按这个域来设，才能覆盖到它的子域
    pub fn matched_domain(&self, url: &Url) -> Option<String> {
        let host = url.host_str()?.to_ascii_lowercase();
        let domains = self.domains.lock().ok()?;
        domains
            .keys()
            .filter(|domain| domain_matches(domain, &host))
            .max_by_key(|domain| domain.len())
            .cloned()
    }

    /// 写入一个域的全部头（整域替换，不是追加）。空列表等同删除
    pub fn set(&self, domain: &str, headers: Vec<HeaderEntry>) -> Result<(), String> {
        let domain = normalize_domain(domain)?;
        let headers = validate_headers(headers)?;
        let mut domains = self
            .domains
            .lock()
            .map_err(|_| "凭证锁不可用".to_string())?;
        let previous = if headers.is_empty() {
            domains.remove(&domain)
        } else {
            domains.insert(domain.clone(), headers)
        };
        // 先改内存再落盘，写失败必须回滚，不然本次会话会按一份没存住的配置发请求
        if let Err(e) = persist(&self.path, &domains) {
            match previous {
                Some(old) => {
                    domains.insert(domain, old);
                }
                None => {
                    domains.remove(&domain);
                }
            }
            return Err(e);
        }
        Ok(())
    }

    pub fn remove(&self, domain: &str) -> Result<(), String> {
        self.set(domain, Vec::new())
    }
}

/// 前端能看到的只有"哪个域配了哪些头名"。没有任何 command 返回头的值，这是刻意的：值一旦能读回来，截图、日志、错误文案都成了泄漏面
#[tauri::command]
pub fn list_download_credentials(
    credentials: tauri::State<'_, DownloadCredentials>,
) -> Vec<CredentialSummary> {
    credentials.summaries()
}

/// 整域替换，不是追加。空列表等同删除
#[tauri::command]
pub fn set_download_credential(
    domain: String,
    headers: Vec<HeaderEntry>,
    credentials: tauri::State<'_, DownloadCredentials>,
) -> Result<(), String> {
    credentials.set(&domain, headers)
}

#[tauri::command]
pub fn delete_download_credential(
    domain: String,
    credentials: tauri::State<'_, DownloadCredentials>,
) -> Result<(), String> {
    credentials.remove(&domain)
}

fn persist(path: &Path, domains: &BTreeMap<String, Vec<HeaderEntry>>) -> Result<(), String> {
    if domains.is_empty() {
        return match std::fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(format!("删除凭证文件失败: {}", e)),
        };
    }
    let file = CredentialFile {
        version: 1,
        domains: domains.clone(),
    };
    let text = serde_json::to_string(&file).map_err(|e| format!("凭证序列化失败: {}", e))?;
    if text.len() > MAX_FILE_BYTES {
        return Err(format!(
            "凭证总量超过上限（{} 字节）",
            MAX_FILE_BYTES
        ));
    }
    atomic_write(path, &text)
}

/// 配置的域是否覆盖这个 host。相等，或者 host 是它的子域
fn domain_matches(configured: &str, host: &str) -> bool {
    if host == configured {
        return true;
    }
    host.len() > configured.len()
        && host.ends_with(configured)
        && host.as_bytes()[host.len() - configured.len() - 1] == b'.'
}

/// 用户可能直接粘一整条 URL 进来，取出 host 就行，不必逼他手动删掉前缀
fn normalize_domain(input: &str) -> Result<String, String> {
    let trimmed = input.trim().trim_end_matches('.');
    if trimmed.is_empty() {
        return Err("域名不能为空".to_string());
    }
    let candidate = if trimmed.contains("://") {
        Url::parse(trimmed)
            .map_err(|e| format!("域名解析失败: {}", e))?
            .host_str()
            .ok_or_else(|| "这个地址里没有域名".to_string())?
            .to_string()
    } else {
        // 顺手容忍 "example.com/path" 与 "example.com:443" 这两种粘法
        trimmed
            .split(['/', ':'])
            .next()
            .unwrap_or_default()
            .to_string()
    };
    let candidate = candidate.trim().to_ascii_lowercase();
    if candidate.is_empty() {
        return Err("域名不能为空".to_string());
    }
    if candidate.len() > MAX_DOMAIN_BYTES {
        return Err("域名过长".to_string());
    }
    if candidate
        .chars()
        .any(|c| !(c.is_ascii_alphanumeric() || c == '.' || c == '-'))
    {
        return Err("域名只能包含字母、数字、点和连字符".to_string());
    }
    Ok(candidate)
}

fn validate_headers(headers: Vec<HeaderEntry>) -> Result<Vec<HeaderEntry>, String> {
    if headers.len() > MAX_HEADERS_PER_DOMAIN {
        return Err(format!("单个域最多配置 {} 条请求头", MAX_HEADERS_PER_DOMAIN));
    }
    let mut result: Vec<HeaderEntry> = Vec::new();
    for header in headers {
        let name = header.name.trim().to_string();
        let value = header.value.trim().to_string();
        if name.is_empty() {
            return Err("请求头名称不能为空".to_string());
        }
        if !name.bytes().all(is_header_token_byte) {
            return Err(format!("请求头名称 {} 含有非法字符", name));
        }
        let lower = name.to_ascii_lowercase();
        if FORBIDDEN_HEADERS.contains(&lower.as_str()) {
            return Err(format!("{} 决定请求本身怎么发，不能在这里改", name));
        }
        if result.iter().any(|h| h.name.to_ascii_lowercase() == lower) {
            return Err(format!("请求头 {} 重复", name));
        }
        if value.is_empty() {
            return Err(format!("请求头 {} 的值不能为空", name));
        }
        if value.len() > MAX_HEADER_VALUE_BYTES {
            return Err(format!("请求头 {} 的值过长", name));
        }
        // 控制字符会被解释成头分隔，是经典的头注入
        if value.bytes().any(|b| b < 0x20 || b == 0x7f) {
            return Err(format!("请求头 {} 的值含有控制字符", name));
        }
        result.push(HeaderEntry { name, value });
    }
    Ok(result)
}

/// RFC 7230 的 token 字符集
fn is_header_token_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric()
        || matches!(
            b,
            b'!' | b'#' | b'$' | b'%' | b'&' | b'\'' | b'*' | b'+' | b'-' | b'.' | b'^' | b'_'
                | b'`' | b'|' | b'~'
        )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "hm-download-cred-{}-{}",
            tag,
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("建临时目录");
        dir
    }

    fn header(name: &str, value: &str) -> HeaderEntry {
        HeaderEntry {
            name: name.to_string(),
            value: value.to_string(),
        }
    }

    #[test]
    fn subdomain_inherits_parent_domain_headers() {
        let store = DownloadCredentials::load(&temp_dir("sub"));
        store
            .set("example.com", vec![header("Cookie", "a=1")])
            .expect("写入");

        let matched = store.headers_for(&Url::parse("https://api.example.com/x").unwrap());
        assert_eq!(matched, vec![header("Cookie", "a=1")]);
        let exact = store.headers_for(&Url::parse("https://example.com/x").unwrap());
        assert_eq!(exact, vec![header("Cookie", "a=1")]);
    }

    #[test]
    fn similar_host_is_not_a_subdomain() {
        let store = DownloadCredentials::load(&temp_dir("similar"));
        store
            .set("example.com", vec![header("Cookie", "a=1")])
            .expect("写入");

        // notexample.com 以 example.com 结尾，但它不是子域，凭证绝不能发过去
        assert!(store
            .headers_for(&Url::parse("https://notexample.com/x").unwrap())
            .is_empty());
        assert!(store
            .headers_for(&Url::parse("https://example.com.evil.net/x").unwrap())
            .is_empty());
    }

    #[test]
    fn more_specific_domain_wins_on_conflict() {
        let store = DownloadCredentials::load(&temp_dir("specific"));
        store
            .set("example.com", vec![header("Cookie", "parent")])
            .expect("写入父域");
        store
            .set("api.example.com", vec![header("Cookie", "child")])
            .expect("写入子域");

        let matched = store.headers_for(&Url::parse("https://api.example.com/x").unwrap());
        assert_eq!(matched, vec![header("Cookie", "child")]);
    }

    #[test]
    fn summaries_expose_names_but_never_values() {
        let store = DownloadCredentials::load(&temp_dir("summary"));
        store
            .set(
                "example.com",
                vec![header("Cookie", "secret-value"), header("Referer", "https://example.com")],
            )
            .expect("写入");

        let summaries = store.summaries();
        assert_eq!(summaries.len(), 1);
        assert_eq!(summaries[0].domain, "example.com");
        assert_eq!(summaries[0].header_names, vec!["Cookie", "Referer"]);
        // 整个 summary 序列化之后也不该出现值
        let json = serde_json::to_string(&summaries).expect("序列化");
        assert!(!json.contains("secret-value"));
    }

    #[test]
    fn header_injection_is_rejected() {
        let store = DownloadCredentials::load(&temp_dir("inject"));
        assert!(store
            .set("example.com", vec![header("Cookie", "a=1\r\nX-Evil: 1")])
            .is_err());
        assert!(store
            .set("example.com", vec![header("Cookie: x", "a=1")])
            .is_err());
        assert!(store
            .set("example.com", vec![header("Host", "evil.com")])
            .is_err());
        // 一条都不该留下
        assert!(store.summaries().is_empty());
    }

    #[test]
    fn domain_input_is_normalized() {
        let store = DownloadCredentials::load(&temp_dir("normalize"));
        store
            .set("  HTTPS://Example.COM/path?q=1  ", vec![header("Cookie", "a=1")])
            .expect("写入");
        assert_eq!(store.summaries()[0].domain, "example.com");

        store
            .set("Other.COM:8080", vec![header("Cookie", "b=2")])
            .expect("写入带端口的");
        assert!(store.summaries().iter().any(|s| s.domain == "other.com"));
    }

    #[test]
    fn set_then_reload_round_trips() {
        let dir = temp_dir("reload");
        {
            let store = DownloadCredentials::load(&dir);
            store
                .set("example.com", vec![header("Authorization", "Bearer x")])
                .expect("写入");
        }
        let reopened = DownloadCredentials::load(&dir);
        assert_eq!(
            reopened.headers_for(&Url::parse("https://example.com/").unwrap()),
            vec![header("Authorization", "Bearer x")]
        );
    }

    #[test]
    fn remove_deletes_file_when_last_domain_goes() {
        let dir = temp_dir("remove");
        let store = DownloadCredentials::load(&dir);
        store
            .set("example.com", vec![header("Cookie", "a=1")])
            .expect("写入");
        assert!(dir.join(CREDENTIAL_FILE).exists());

        store.remove("example.com").expect("删除");
        assert!(store.summaries().is_empty());
        assert!(!dir.join(CREDENTIAL_FILE).exists());
    }
}
