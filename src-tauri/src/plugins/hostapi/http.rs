// host.http：插件唯一的出网口
//
// 三条红线都在这个文件里：
//
// 域名权限精确匹配。不支持子域通配，manifest 写了哪个 host 就只能连哪个。
//    scheme 强制 https，只有测试构建额外给 127.0.0.1 和 localhost 放行 http（本地回环 mock server 需要，生产构建不生效）。
//
// 重定向每一跳都重新校验：只在发起前查一次白名单的话，白名单里的域回一个 302 指向任意地址，请求照样带着 cookie 打过去了。
//    所以用 redirect::Policy::custom，闭包里捕获这个插件的 hosts，出白名单立刻 error。
//
// Set-Cookie 不回给插件。响应头要过滤掉，否则"凭证不出 Rust"当场破功：插件读一次登录响应就把 token 拿到手了，后面爱发哪儿发哪儿。
//    cookie 的去处只有一个，就是宿主自己的凭证库（credentials.rs 截留）。
//    插件想用 cookie 值只能写 {{cookie:NAME}} 占位符，还得 NAME 在 manifest 白名单里。
//
// 响应体上限 8 MB，逐块累加，超了立刻断连接返错。不截断给半个 body：半个 JSON 解析出来是垃圾，插件拿到会当成"平台返回了奇怪的东西"，排查方向全歪。
//
// 契约级别 5 起提供的四个通用手段（都不认识任何平台，只是 HTTP 本身的能力）：
// responseEncoding: 'base64'：响应体按 base64 交回，二进制（比如二维码图片）也能拿
// followRedirects: false：3xx 原样交回，插件自己读 location。那一跳的 Set-Cookie 照样截留
// timeoutMs：只能比宿主上限短。长轮询这类"挂着等"的接口靠它切短，超时单独成类（code=timeout）
// 占位符派生值 {{cookie:NAME|time33:SEED}}：宿主对 cookie 值算 time33 再替换，插件拿到的只是哈希结果，明文照样不出 Rust
//
// 契约级别 8 起：digests 声明若干摘要（算法 + 输入模板），输入模板里可以写 {{cookie:NAME}}，宿主展开后算摘要，请求里用 {{digest:NAME}} 引用结果。有的平台把登录凭证写进请求参数、再对整串参数签名，签名得在替换之后算，插件拿不到明文就算不出来。插件看到的只有摘要，明文照样不出 Rust

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use reqwest::redirect::Policy;
use reqwest::{Client, Method, Url};
use serde::{Deserialize, Serialize};

use crate::plugins::credentials::PluginCredentials;

/// 单次响应体上限
pub const MAX_RESPONSE_BYTES: usize = 8 * 1024 * 1024;
/// 一条请求的 URL、请求头、正文合计上限（占位符替换之后算）。真实的平台请求几 KB 到几十 KB，插件交进来的请求 JSON 也按这个数把关（host.rs 与 prelude），宿主替插件承担的内存要有边界
pub const MAX_REQUEST_BYTES: usize = 1024 * 1024;
/// 单次请求超时。比沙箱那 15 秒调用预算略短，让 HTTP 层先超时给出可读错误
const REQUEST_TIMEOUT: Duration = Duration::from_secs(12);
/// 重定向跳数上限，防止白名单内部两个域互相 302 打转
const MAX_REDIRECTS: usize = 10;
/// 一条请求里最多多少个 cookie 占位符。每个占位符都要把整个凭证值复制一遍、派生的还要整串算一遍哈希，只限输出字节管不住这份计算：派生结果只有几个字符。真实请求一两个，16 个乘上凭证库 64 KB 的上限是 1 MB 的计算量
const MAX_PLACEHOLDERS_PER_REQUEST: usize = 16;
/// 插件自带的静态 cookie 最多多少个。平台要求的客户端标识也就几个
const MAX_STATIC_COOKIES: usize = 32;
/// 日志里地址与错误文案留多少字符。这些文字都来自插件，长度不受控
const LOG_TEXT_CHARS: usize = 300;

/// 一条请求最多声明多少个摘要。真实的签名一两个；每个都要把输入模板展开一遍再整串算哈希
const MAX_DIGESTS_PER_REQUEST: usize = 4;
/// 摘要名的长度上限，名字只许字母数字下划线连字符
const MAX_DIGEST_NAME_CHARS: usize = 32;

const COOKIE_PLACEHOLDER_PREFIX: &str = "{{cookie:";
const DIGEST_PLACEHOLDER_PREFIX: &str = "{{digest:";
/// 两种占位符共用的结尾
const PLACEHOLDER_SUFFIX: &str = "}}";
/// 占位符里名字与派生方式的分隔符：{{cookie:NAME|time33:SEED}}
const PLACEHOLDER_TRANSFORM_SEPARATOR: char = '|';
const TIME33_TRANSFORM: &str = "time33:";

/// 失败分两类：超时单独成类，插件按"还没等到"处理（比如长轮询切短后的正常结局）；其余一律是真失败，带可读原因
#[derive(Debug)]
pub enum HttpError {
    Timeout,
    Failed(String),
}

impl HttpError {
    /// 交给 JS 的错误类别码，JS 侧挂在 error.code 上
    pub fn code(&self) -> Option<&'static str> {
        match self {
            HttpError::Timeout => Some("timeout"),
            HttpError::Failed(_) => None,
        }
    }
}

impl std::fmt::Display for HttpError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            HttpError::Timeout => write!(f, "请求超时"),
            HttpError::Failed(message) => write!(f, "{}", message),
        }
    }
}

impl From<String> for HttpError {
    fn from(message: String) -> Self {
        HttpError::Failed(message)
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ResponseEncoding {
    /// 响应体必须是合法 UTF-8，原样交回
    #[default]
    Text,
    /// 任意字节，base64 编码后交回
    Base64,
}

fn follow_redirects_default() -> bool {
    true
}

/// 摘要算法，输出一律小写十六进制
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DigestAlgorithm {
    Md5,
    Sha1,
    Sha256,
}

/// 一个摘要：输入模板里的 {{cookie:NAME}} 先换成真实值，再对整串算摘要
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DigestSpec {
    pub algorithm: DigestAlgorithm,
    pub input: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct HttpRequest {
    pub url: String,
    #[serde(default)]
    pub method: Option<String>,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    #[serde(default)]
    pub body: Option<String>,
    /// 带登录态。未登录或非认证场景传 false，走另一个不挂 cookie 的 client
    #[serde(default)]
    pub with_credentials: bool,
    /// 插件自带的静态 cookie，比如平台要求的客户端标识（os/appver 这类协议常量）。
    /// 这些值本来就写死在插件源码里，不是凭证，让它显式声明比逼它去手写 Cookie 头干净。
    /// 与凭证库同名时凭证库赢：插件没法用这个通道覆盖或伪造登录态
    #[serde(default)]
    pub cookies: BTreeMap<String, String>,
    /// 响应体怎么交回，默认 text
    #[serde(default)]
    pub response_encoding: ResponseEncoding,
    /// false 时不跟随重定向，3xx 原样交回（目标在响应头 location 里）
    #[serde(default = "follow_redirects_default")]
    pub follow_redirects: bool,
    /// 本次请求的超时毫秒数，1 到宿主上限之间；不给就用宿主上限
    #[serde(default)]
    pub timeout_ms: Option<u64>,
    /// 摘要名 → 怎么算（契约级别 8）。url、请求头、正文里用 {{digest:NAME}} 引用
    #[serde(default)]
    pub digests: BTreeMap<String, DigestSpec>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpResponse {
    pub status: u16,
    pub headers: BTreeMap<String, String>,
    pub body: String,
}

pub struct PluginHttp {
    plugin_id: String,
    hosts: Arc<Vec<String>>,
    /// manifest 的 auth.cookieValues，占位符只能引用这里面的名字
    cookie_names: Vec<String>,
    credentials: Arc<PluginCredentials>,
    /// 带不带凭证 × 跟不跟随重定向，四种组合各一个 client。重定向策略与 cookie store 都是 client 级配置，没法按请求切换
    with_cookies: Client,
    without_cookies: Client,
    with_cookies_no_redirect: Client,
    without_cookies_no_redirect: Client,
}

impl PluginHttp {
    pub fn new(
        plugin_id: &str,
        hosts: Vec<String>,
        cookie_names: Vec<String>,
        credentials: Arc<PluginCredentials>,
    ) -> Result<Self, String> {
        let hosts = Arc::new(hosts.into_iter().map(|h| h.to_ascii_lowercase()).collect());
        let build = |follow: bool, cookies: bool| -> Result<Client, String> {
            let builder = build_client(&hosts, follow);
            let builder = if cookies {
                builder.cookie_provider(credentials.clone())
            } else {
                builder
            };
            builder
                .build()
                .map_err(|e| format!("创建 HTTP 客户端失败: {}", e))
        };
        Ok(Self {
            plugin_id: plugin_id.to_string(),
            with_cookies: build(true, true)?,
            without_cookies: build(true, false)?,
            with_cookies_no_redirect: build(false, true)?,
            without_cookies_no_redirect: build(false, false)?,
            hosts,
            cookie_names,
            credentials,
        })
    }

    fn client_for(&self, request: &HttpRequest) -> &Client {
        match (request.with_credentials, request.follow_redirects) {
            (true, true) => &self.with_cookies,
            (false, true) => &self.without_cookies,
            (true, false) => &self.with_cookies_no_redirect,
            (false, false) => &self.without_cookies_no_redirect,
        }
    }

    /// 发一个请求。日志不在这里写：请求进出的日志条数要算进插件那次调用的日志预算，由宿主胶水层（host.rs）统一记
    pub async fn send(&self, request: HttpRequest) -> Result<HttpResponse, HttpError> {
        let timeout = match request.timeout_ms {
            None => None,
            Some(ms) if ms >= 1 && u128::from(ms) <= REQUEST_TIMEOUT.as_millis() => {
                Some(Duration::from_millis(ms))
            }
            Some(ms) => {
                return Err(HttpError::Failed(format!(
                    "timeoutMs 必须在 1 到 {} 之间，收到 {}",
                    REQUEST_TIMEOUT.as_millis(),
                    ms
                )))
            }
        };
        // 协议与白名单按替换占位符之前的地址判：占位符写在域名里的话，替换后再判，被拒的错误文案会把真实 cookie 值带回插件（错误本来就交给插件看）
        let template = Url::parse(&neutralize_placeholders(&request.url))
            .map_err(|e| format!("URL 非法: {}", e))?;
        check_scheme(&template)?;
        if !host_allowed(&self.hosts, &template) {
            return Err(HttpError::Failed(format!(
                "域名 {} 不在插件声明的白名单内",
                template.host_str().unwrap_or("(无)")
            )));
        }
        let mut budget = RequestBudget::new();
        let digests = self.compute_digests(&request.digests, &mut budget)?;
        let url_text = self.substitute(&request.url, &digests, &mut budget)?;
        // 替换后的文案同样不能带值，解析错误只报类别
        let url = Url::parse(&url_text).map_err(|_| "URL 在替换 cookie 占位符后非法".to_string())?;
        // 占位符只能落在路径、查询里。值里带 @ / 之类的字符能把域名改掉，改了就不发
        if url.scheme() != template.scheme()
            || url.host_str() != template.host_str()
            || url.port_or_known_default() != template.port_or_known_default()
        {
            return Err(HttpError::Failed("cookie 占位符不能改变请求的协议、域名或端口".to_string()));
        }

        let method_text = request.method.as_deref().unwrap_or("GET").to_ascii_uppercase();
        let method = match method_text.as_str() {
            "GET" => Method::GET,
            "POST" => Method::POST,
            other => {
                return Err(HttpError::Failed(format!(
                    "不支持的请求方法 {}",
                    other.chars().take(16).collect::<String>()
                )))
            }
        };
        if request.cookies.len() > MAX_STATIC_COOKIES {
            return Err(HttpError::Failed(format!(
                "静态 cookie 超过 {} 个",
                MAX_STATIC_COOKIES
            )));
        }

        let mut builder = self.client_for(&request).request(method, url);
        if let Some(timeout) = timeout {
            builder = builder.timeout(timeout);
        }
        for (name, value) in &request.headers {
            if name.eq_ignore_ascii_case("cookie") {
                // 想带 cookie 只能走 withCredentials，手写 Cookie 头等于绕开凭证托管
                return Err(HttpError::Failed(
                    "不允许手动设置 Cookie 请求头，请用 withCredentials".to_string(),
                ));
            }
            budget.spend_bytes(name.len())?;
            builder = builder.header(name, self.substitute(value, &digests, &mut budget)?);
        }
        if let Some(body) = &request.body {
            builder = builder.body(self.substitute(body, &digests, &mut budget)?);
        }
        // reqwest 只在请求没有 Cookie 头时才去 cookie store 取，所以一旦插件带了静态 cookie，两边就得由我们自己合并，不能让它把凭证挤掉
        if !request.cookies.is_empty() {
            if let Some(header) = self.merged_cookie_header(&request)? {
                budget.spend_bytes(header.len())?;
                builder = builder.header(reqwest::header::COOKIE, header);
            }
        }

        let mut response = builder
            .send()
            .await
            .map_err(|e| classify_reqwest_error("请求失败", &e))?;

        let status = response.status().as_u16();
        let headers = collect_headers(response.headers());

        let mut body_bytes: Vec<u8> = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|e| classify_reqwest_error("读取响应失败", &e))?
        {
            if body_bytes.len() + chunk.len() > MAX_RESPONSE_BYTES {
                // 直接 drop response 断开连接，不把半个 body 交出去
                return Err(HttpError::Failed(format!(
                    "响应体超过 {} 字节上限",
                    MAX_RESPONSE_BYTES
                )));
            }
            body_bytes.extend_from_slice(&chunk);
        }

        // 请求收尾统一落盘，set_cookies 那条路径上不做文件 IO
        if request.with_credentials {
            self.credentials.persist_if_dirty()?;
        }

        let body = match request.response_encoding {
            ResponseEncoding::Text => String::from_utf8(body_bytes).map_err(|_| {
                "响应体不是合法的 UTF-8 文本（二进制内容请用 responseEncoding: 'base64'）".to_string()
            })?,
            ResponseEncoding::Base64 => {
                use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
                BASE64.encode(body_bytes)
            }
        };
        Ok(HttpResponse {
            status,
            headers,
            body,
        })
    }

    /// 合并插件静态 cookie 与凭证库。同名一律凭证库赢，插件覆盖不了登录态。插件自己那份名字必须是 token 字符集、值里不能有分号逗号换行，带了这些能注入出额外条目，整条请求拒掉
    fn merged_cookie_header(&self, request: &HttpRequest) -> Result<Option<String>, String> {
        // 按名字合并，后放进来的覆盖先放的：凭证库最后放，所以同名凭证库赢
        let mut merged: BTreeMap<String, String> = BTreeMap::new();
        for (name, value) in &request.cookies {
            let name_ok = !name.is_empty()
                && name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'));
            let value_ok = !value.bytes().any(|b| matches!(b, b';' | b',' | b'\r' | b'\n'));
            // 形态非法的整条请求拒掉，让插件当场看到错误。丢掉这一条照发的话插件以为带上了，还得为每一条记日志，那是插件能随意放大的写日志入口
            if !(name_ok && value_ok) {
                return Err(format!("静态 cookie {} 的名字或值形态非法", log_text(name)));
            }
            merged.insert(name.clone(), value.clone());
        }
        if request.with_credentials {
            merged.extend(self.credentials.snapshot());
        }
        if merged.is_empty() {
            return Ok(None);
        }
        Ok(Some(
            merged
                .into_iter()
                .map(|(name, value)| format!("{}={}", name, value))
                .collect::<Vec<_>>()
                .join("; "),
        ))
    }

    /// 上次取走之后，凭证库因为总量超限拒收了多少条 Set-Cookie。拒收发生在 reqwest 的回调里，那里不写日志，由宿主按调用的日志预算记
    pub fn take_rejected_cookies(&self) -> usize {
        self.credentials.take_rejected()
    }

    /// 把 {{cookie:NAME}} 换成真实值，{{cookie:NAME|time33:SEED}} 换成该值的 time33 哈希，{{digest:NAME}} 换成 digests 里算好的摘要。
    /// cookie 的 NAME 必须在 manifest 白名单里，且凭证库里确实有值；摘要的 NAME 必须在这条请求的 digests 里声明过。缺一都直接失败不发请求。
    /// 错误文案只带 NAME 不带值，日志同样遵守脱敏
    ///
    /// budget 是这一整条请求剩下的额度，摘要输入、URL、各请求头、正文共用一份，每追加一段扣字节、每碰到一个占位符扣一个名额。不设的话一个 64 KB 的凭证值乘上十万个占位符，同步循环里就能分配出好几个 GB 或算几十亿次哈希，这份内存与计算算在 Rust 头上，QuickJS 的 64 MB 配额管不着，中断回调与外层超时也插不进来
    fn substitute(
        &self,
        text: &str,
        digests: &BTreeMap<String, String>,
        budget: &mut RequestBudget,
    ) -> Result<String, String> {
        let mut output = String::with_capacity(text.len().min(budget.bytes));
        let mut rest = text;
        while let Some((start, kind)) = next_placeholder(rest) {
            budget.spend_bytes(start)?;
            // 名额在碰凭证之前扣，超了的那个连值都不取
            budget.spend_placeholder()?;
            output.push_str(&rest[..start]);
            let after = &rest[start + kind.prefix().len()..];
            let Some(end) = after.find(PLACEHOLDER_SUFFIX) else {
                return Err(format!("{} 占位符没有闭合", kind.label()));
            };
            let piece = match kind {
                PlaceholderKind::Cookie => self.cookie_piece(&after[..end])?,
                PlaceholderKind::Digest => digests
                    .get(&after[..end])
                    .cloned()
                    .ok_or_else(|| format!("摘要 \"{}\" 没有在 digests 里声明", log_text(&after[..end])))?,
            };
            budget.spend_bytes(piece.len())?;
            output.push_str(&piece);
            rest = &after[end + PLACEHOLDER_SUFFIX.len()..];
        }
        budget.spend_bytes(rest.len())?;
        output.push_str(rest);
        Ok(output)
    }

    /// 一个 cookie 占位符里面的部分（NAME 或 NAME|派生方式）换成要填进去的值
    fn cookie_piece(&self, inner: &str) -> Result<String, String> {
        let (name, transform) = match inner.split_once(PLACEHOLDER_TRANSFORM_SEPARATOR) {
            Some((name, transform)) => (name, Some(transform)),
            None => (inner, None),
        };
        if !self.cookie_names.iter().any(|allowed| allowed == name) {
            return Err(format!(
                "cookie \"{}\" 不在 manifest 的 auth.cookieValues 白名单内",
                log_text(name)
            ));
        }
        let value = self
            .credentials
            .value_of(name)
            .ok_or_else(|| format!("cookie \"{}\" 当前没有值，需要重新登录", name))?;
        match transform {
            None => Ok(value),
            Some(transform) => derive_cookie_value(&value, transform),
        }
    }

    /// 按 digests 的声明算出每个摘要（契约级别 8）。输入模板里只展开 cookie 占位符，不许再引用摘要：摘要互相引用要定求值顺序、还能绕成环，真实的签名用不着。展开后的输入不发出去，但同样扣这条请求的字节与占位符额度，不然把凭证值在输入里重复几万遍，就能让宿主分配与哈希远超请求上限的数据
    fn compute_digests(
        &self,
        specs: &BTreeMap<String, DigestSpec>,
        budget: &mut RequestBudget,
    ) -> Result<BTreeMap<String, String>, String> {
        if specs.len() > MAX_DIGESTS_PER_REQUEST {
            return Err(format!("一条请求里的摘要超过 {} 个", MAX_DIGESTS_PER_REQUEST));
        }
        let none = BTreeMap::new();
        let mut digests = BTreeMap::new();
        for (name, spec) in specs {
            let name_ok = !name.is_empty()
                && name.len() <= MAX_DIGEST_NAME_CHARS
                && name.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'));
            if !name_ok {
                return Err(format!("摘要名 \"{}\" 不合法，只能是 1 到 {} 个字母数字下划线连字符", log_text(name), MAX_DIGEST_NAME_CHARS));
            }
            if spec.input.contains(DIGEST_PLACEHOLDER_PREFIX) {
                return Err(format!("摘要 \"{}\" 的输入里不能再引用摘要", name));
            }
            let input = self.substitute(&spec.input, &none, budget)?;
            let value = match spec.algorithm {
                DigestAlgorithm::Md5 => super::crypto::md5_hex(&input),
                DigestAlgorithm::Sha1 => super::crypto::sha1_hex(&input),
                DigestAlgorithm::Sha256 => super::crypto::sha256_hex(&input),
            };
            digests.insert(name.clone(), value);
        }
        Ok(digests)
    }

    pub fn plugin_id(&self) -> &str {
        &self.plugin_id
    }
}

/// 一条请求在 Rust 这边还能用多少：替换占位符之后的总字节数，以及占位符个数
struct RequestBudget {
    bytes: usize,
    placeholders: usize,
}

impl RequestBudget {
    fn new() -> Self {
        Self {
            bytes: MAX_REQUEST_BYTES,
            placeholders: MAX_PLACEHOLDERS_PER_REQUEST,
        }
    }

    fn spend_bytes(&mut self, bytes: usize) -> Result<(), String> {
        self.bytes = self.bytes.checked_sub(bytes).ok_or_else(|| {
            format!("请求（替换 cookie 占位符之后）超过 {} 字节上限", MAX_REQUEST_BYTES)
        })?;
        Ok(())
    }

    fn spend_placeholder(&mut self) -> Result<(), String> {
        self.placeholders = self.placeholders.checked_sub(1).ok_or_else(|| {
            format!("一条请求里的 cookie 占位符超过 {} 个", MAX_PLACEHOLDERS_PER_REQUEST)
        })?;
        Ok(())
    }
}

/// 进日志的插件文字截到上限
pub fn log_text(text: &str) -> String {
    text.chars().take(LOG_TEXT_CHARS).collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PlaceholderKind {
    Cookie,
    Digest,
}

impl PlaceholderKind {
    fn prefix(self) -> &'static str {
        match self {
            PlaceholderKind::Cookie => COOKIE_PLACEHOLDER_PREFIX,
            PlaceholderKind::Digest => DIGEST_PLACEHOLDER_PREFIX,
        }
    }

    fn label(self) -> &'static str {
        match self {
            PlaceholderKind::Cookie => "cookie",
            PlaceholderKind::Digest => "摘要",
        }
    }
}

/// 下一个占位符的位置与种类，两种里取靠前的那个
fn next_placeholder(text: &str) -> Option<(usize, PlaceholderKind)> {
    let cookie = text.find(COOKIE_PLACEHOLDER_PREFIX).map(|at| (at, PlaceholderKind::Cookie));
    let digest = text.find(DIGEST_PLACEHOLDER_PREFIX).map(|at| (at, PlaceholderKind::Digest));
    match (cookie, digest) {
        (Some(c), Some(d)) => Some(if c.0 < d.0 { c } else { d }),
        (found, None) | (None, found) => found,
    }
}

/// 把每个占位符换成一个中性字符，得到"替换前"的地址，用来在碰真实值之前判协议与域名。没闭合的占位符原样留着，交给 substitute 报错
fn neutralize_placeholders(text: &str) -> String {
    let mut output = String::with_capacity(text.len());
    let mut rest = text;
    while let Some((start, kind)) = next_placeholder(rest) {
        let after = &rest[start + kind.prefix().len()..];
        let Some(end) = after.find(PLACEHOLDER_SUFFIX) else {
            break;
        };
        output.push_str(&rest[..start]);
        output.push('0');
        rest = &after[end + PLACEHOLDER_SUFFIX.len()..];
    }
    output.push_str(rest);
    output
}

/// 占位符的派生方式。现在只有 time33 一种：不少平台的请求参数是对某个 cookie 做这种哈希，插件拿不到明文就算不出来，由宿主代算。派生结果是单向的，不构成凭证外泄
fn derive_cookie_value(value: &str, transform: &str) -> Result<String, String> {
    let Some(seed) = transform.strip_prefix(TIME33_TRANSFORM) else {
        return Err(format!("未知的占位符派生方式 \"{}\"", transform));
    };
    let seed: u32 = seed
        .parse()
        .map_err(|_| format!("time33 的初值 \"{}\" 不是非负整数", seed))?;
    Ok(time33(value, seed).to_string())
}

/// time33（DJB 族）：h = h * 33 + 字符码，按 UTF-16 码元逐个累加，32 位回绕，最后取低 31 位。与网页端常见的 `h += (h << 5) + c; return h & 0x7fffffff` 逐位一致
fn time33(text: &str, seed: u32) -> u32 {
    let hash = text
        .encode_utf16()
        .fold(seed, |h, unit| h.wrapping_mul(33).wrapping_add(u32::from(unit)));
    hash & 0x7fff_ffff
}

fn build_client(hosts: &Arc<Vec<String>>, follow_redirects: bool) -> reqwest::ClientBuilder {
    if !follow_redirects {
        // 不跟随就不存在"跳到白名单外"：3xx 原样交给插件，下一跳要不要去由它再发请求，那个新请求照样过白名单
        return Client::builder().redirect(Policy::none()).timeout(REQUEST_TIMEOUT);
    }
    let redirect_hosts = hosts.clone();
    let policy = Policy::custom(move |attempt| {
        if attempt.previous().len() >= MAX_REDIRECTS {
            return attempt.error(RedirectRejected::TooMany);
        }
        let url = attempt.url();
        if check_scheme(url).is_err() {
            return attempt.error(RedirectRejected::Scheme);
        }
        if !host_allowed(&redirect_hosts, url) {
            // 白名单内的域回 302 指向外部，是"看起来只连了白名单"的经典绕过
            return attempt.error(RedirectRejected::OutsideAllowlist);
        }
        attempt.follow()
    });
    Client::builder().redirect(policy).timeout(REQUEST_TIMEOUT)
}

#[derive(Debug)]
enum RedirectRejected {
    OutsideAllowlist,
    Scheme,
    TooMany,
}

impl std::fmt::Display for RedirectRejected {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            RedirectRejected::OutsideAllowlist => write!(f, "重定向目标不在域名权限内"),
            RedirectRejected::Scheme => write!(f, "重定向目标的协议不被允许"),
            RedirectRejected::TooMany => write!(f, "重定向次数过多"),
        }
    }
}

impl std::error::Error for RedirectRejected {}

fn host_allowed(hosts: &[String], url: &Url) -> bool {
    let Some(host) = url.host_str() else {
        return false;
    };
    let host = host.to_ascii_lowercase();
    hosts.contains(&host)
}

/// https 强制。只有测试构建额外放行本地回环的 http（127.0.0.1 / localhost），给单测里的本地 mock server 用，生产构建一律 https
fn check_scheme(url: &Url) -> Result<(), String> {
    match url.scheme() {
        "https" => Ok(()),
        #[cfg(test)]
        "http" if matches!(url.host_str(), Some("127.0.0.1") | Some("localhost")) => Ok(()),
        other => Err(format!("协议 {} 不被允许，只能用 https", other)),
    }
}

/// 交给插件的响应头。set-cookie 必须剥掉，那是凭证不是数据
fn collect_headers(headers: &reqwest::header::HeaderMap) -> BTreeMap<String, String> {
    let mut result = BTreeMap::new();
    for (name, value) in headers {
        let lower = name.as_str().to_ascii_lowercase();
        if lower == "set-cookie" || lower == "set-cookie2" {
            continue;
        }
        if let Ok(text) = value.to_str() {
            result.insert(lower, text.to_string());
        }
    }
    result
}

/// 超时单独成类，其余带阶段前缀交回
fn classify_reqwest_error(stage: &str, error: &reqwest::Error) -> HttpError {
    if error.is_timeout() {
        HttpError::Timeout
    } else {
        HttpError::Failed(format!("{}: {}", stage, sanitize_reqwest_error(error)))
    }
}

/// reqwest 的错误 Display 会把完整 URL 带上，里面可能有替换后的 cookie 值。只保留错误类别，具体 URL 不进错误文案也不进日志
fn sanitize_reqwest_error(error: &reqwest::Error) -> String {
    if error.is_timeout() {
        "请求超时".to_string()
    } else if error.is_connect() {
        "连接失败".to_string()
    } else if error.is_redirect() {
        // 自定义策略拒绝重定向时，真正的原因挂在 source 上
        error
            .source()
            .map(|s| s.to_string())
            .unwrap_or_else(|| "重定向被拒绝".to_string())
    } else if error.is_decode() {
        "响应解码失败".to_string()
    } else if error.is_body() {
        "读取响应体失败".to_string()
    } else {
        "网络错误".to_string()
    }
}

use std::error::Error as _;

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;
    use std::sync::Mutex;

    /// 收到的请求原文，供断言"到底发出去了什么"
    #[derive(Default)]
    struct Recorded {
        requests: Mutex<Vec<String>>,
    }

    /// 极简 HTTP 服务器：按顺序吐出预置响应，同时把收到的请求原文记下来。不依赖外网，重定向逃逸这类场景全靠本地两个端口就能造出来
    fn spawn_server(responses: Vec<String>) -> (u16, Arc<Recorded>) {
        spawn_server_bytes(responses.into_iter().map(String::into_bytes).collect())
    }

    fn spawn_server_bytes(responses: Vec<Vec<u8>>) -> (u16, Arc<Recorded>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let recorded = Arc::new(Recorded::default());
        let sink = recorded.clone();
        std::thread::spawn(move || {
            for (index, mut stream) in listener.incoming().flatten().enumerate() {
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut raw = String::new();
                let mut content_length = 0usize;
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap_or(0) == 0 {
                        break;
                    }
                    if let Some(value) = line
                        .to_ascii_lowercase()
                        .strip_prefix("content-length:")
                    {
                        content_length = value.trim().parse().unwrap_or(0);
                    }
                    let done = line == "\r\n" || line == "\n";
                    raw.push_str(&line);
                    if done {
                        break;
                    }
                }
                if content_length > 0 {
                    let mut body = vec![0u8; content_length];
                    if reader.read_exact(&mut body).is_ok() {
                        raw.push_str(&String::from_utf8_lossy(&body));
                    }
                }
                sink.requests.lock().unwrap().push(raw);
                let response = responses
                    .get(index)
                    .cloned()
                    .unwrap_or_else(|| text_response("fallback").into_bytes());
                let _ = stream.write_all(&response);
                let _ = stream.flush();
                if index + 1 >= responses.len() {
                    break;
                }
            }
        });
        (port, recorded)
    }

    fn text_response(body: &str) -> String {
        format!(
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        )
    }

    fn temp_credentials(tag: &str) -> (std::path::PathBuf, Arc<PluginCredentials>) {
        let dir = std::env::temp_dir().join(format!(
            "hydrogen-plugin-http-{}-{}",
            tag,
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let creds = Arc::new(PluginCredentials::load(&dir, "demo"));
        (dir, creds)
    }

    fn http(
        hosts: &[&str],
        cookie_names: &[&str],
        creds: Arc<PluginCredentials>,
    ) -> PluginHttp {
        PluginHttp::new(
            "demo",
            hosts.iter().map(|h| h.to_string()).collect(),
            cookie_names.iter().map(|c| c.to_string()).collect(),
            creds,
        )
        .unwrap()
    }

    fn request(url: &str) -> HttpRequest {
        HttpRequest {
            url: url.to_string(),
            method: None,
            headers: BTreeMap::new(),
            body: None,
            with_credentials: false,
            cookies: BTreeMap::new(),
            response_encoding: ResponseEncoding::Text,
            follow_redirects: true,
            timeout_ms: None,
            digests: BTreeMap::new(),
        }
    }

    /// 凭证库里种一个 cookie：走一次带 Set-Cookie 的响应，与真实登录的截留路径相同
    fn seed_cookie(client: &PluginHttp, name: &str, value: &str) {
        let seed = format!(
            "HTTP/1.1 200 OK\r\nSet-Cookie: {}={}\r\nContent-Length: 1\r\nConnection: close\r\n\r\nz",
            name, value
        );
        let (seed_port, _) = spawn_server(vec![seed]);
        let mut seed_req = request(&format!("http://127.0.0.1:{}/seed", seed_port));
        seed_req.with_credentials = true;
        block_on(client.send(seed_req)).unwrap();
    }

    fn digest(algorithm: DigestAlgorithm, input: &str) -> DigestSpec {
        DigestSpec {
            algorithm,
            input: input.to_string(),
        }
    }

    fn block_on<F: std::future::Future>(future: F) -> F::Output {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(future)
    }

    #[test]
    fn allows_whitelisted_host() {
        let (dir, creds) = temp_credentials("allow");
        let (port, _) = spawn_server(vec![text_response("hello")]);
        let client = http(&["127.0.0.1"], &[], creds);
        let response =
            block_on(client.send(request(&format!("http://127.0.0.1:{}/api", port)))).unwrap();
        assert_eq!(response.status, 200);
        assert_eq!(response.body, "hello");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_host_outside_allowlist() {
        let (dir, creds) = temp_credentials("deny");
        let client = http(&["api.example.com"], &[], creds);
        let err = block_on(client.send(request("https://evil.example.com/steal"))).unwrap_err().to_string();
        assert!(err.contains("白名单"), "{}", err);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 子域不算命中：声明 api.example.com 不等于放行 evil.api.example.com.attacker.com，也不等于放行 interface.api.example.com
    #[test]
    fn subdomains_are_not_implicitly_allowed() {
        let (dir, creds) = temp_credentials("subdomain");
        let client = http(&["api.example.com"], &[], creds);
        for url in [
            "https://interface.api.example.com/api",
            "https://api.example.com.attacker.com/api",
        ] {
            assert!(block_on(client.send(request(url))).is_err(), "{}", url);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_plain_http_for_remote_host() {
        let (dir, creds) = temp_credentials("scheme");
        let client = http(&["api.example.com"], &[], creds);
        let err = block_on(client.send(request("http://api.example.com/api"))).unwrap_err().to_string();
        assert!(err.contains("https"), "{}", err);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 白名单里的域回 302 指向另一个端口（host 字符串不同即出白名单）必须被拦，否则整个域名权限形同虚设
    #[test]
    fn redirect_outside_allowlist_is_blocked() {
        let (dir, creds) = temp_credentials("redirect");
        let (target_port, target_log) = spawn_server(vec![text_response("secret")]);
        let redirect = format!(
            "HTTP/1.1 302 Found\r\nLocation: http://localhost:{}/steal\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            target_port
        );
        let (entry_port, _) = spawn_server(vec![redirect]);

        // 只放行 127.0.0.1，重定向目标写的是 localhost，host 字符串不同即出白名单
        let client = http(&["127.0.0.1"], &[], creds);
        let err = block_on(client.send(request(&format!(
            "http://127.0.0.1:{}/start",
            entry_port
        ))))
        .unwrap_err().to_string();
        assert!(err.contains("重定向"), "{}", err);
        // 目标服务器根本不该收到请求
        assert!(target_log.requests.lock().unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 同一白名单内的重定向照常跟随，别把正常流程也拦了
    #[test]
    fn redirect_inside_allowlist_is_followed() {
        let (dir, creds) = temp_credentials("redirect-ok");
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        let redirect = format!(
            "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{}/final\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            port
        );
        let listener = TcpListener::bind(format!("127.0.0.1:{}", port)).unwrap();
        let responses = [redirect, text_response("arrived")];
        std::thread::spawn(move || {
            for (index, mut stream) in listener.incoming().flatten().enumerate() {
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap_or(0) == 0 {
                        break;
                    }
                    if line == "\r\n" {
                        break;
                    }
                }
                let _ = stream.write_all(responses[index.min(1)].as_bytes());
                let _ = stream.flush();
                if index >= 1 {
                    break;
                }
            }
        });
        let client = http(&["127.0.0.1"], &[], creds);
        let response =
            block_on(client.send(request(&format!("http://127.0.0.1:{}/start", port)))).unwrap();
        assert_eq!(response.body, "arrived");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Set-Cookie 进凭证库，但绝不出现在给插件的响应头里
    #[test]
    fn set_cookie_is_captured_but_never_exposed() {
        let (dir, creds) = temp_credentials("setcookie");
        let response = "HTTP/1.1 200 OK\r\nSet-Cookie: SESSION_TOKEN=secret-token; Path=/\r\nX-Trace: keep-me\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok";
        let (port, _) = spawn_server(vec![response.to_string()]);
        let client = http(&["127.0.0.1"], &[], creds.clone());
        let mut req = request(&format!("http://127.0.0.1:{}/login", port));
        req.with_credentials = true;
        let result = block_on(client.send(req)).unwrap();

        assert!(!result.headers.contains_key("set-cookie"), "凭证泄漏到插件手里了");
        assert_eq!(result.headers.get("x-trace").map(String::as_str), Some("keep-me"));
        // 宿主自己收下了
        assert_eq!(creds.value_of("SESSION_TOKEN").as_deref(), Some("secret-token"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn credentials_are_attached_only_when_requested() {
        let (dir, creds) = temp_credentials("attach");
        let (port, log) = spawn_server(vec![text_response("a"), text_response("b")]);
        let client = http(&["127.0.0.1"], &[], creds.clone());
        let url = format!("http://127.0.0.1:{}/x", port);

        let mut with = request(&url);
        with.with_credentials = true;
        // 先塞一个 cookie 进库
        let set = "HTTP/1.1 200 OK\r\nSet-Cookie: SESSION_TOKEN=tok\r\nContent-Length: 1\r\nConnection: close\r\n\r\nz";
        let (seed_port, _) = spawn_server(vec![set.to_string()]);
        let mut seed = request(&format!("http://127.0.0.1:{}/seed", seed_port));
        seed.with_credentials = true;
        block_on(client.send(seed)).unwrap();

        block_on(client.send(with)).unwrap();
        block_on(client.send(request(&url))).unwrap();

        let requests = log.requests.lock().unwrap();
        assert!(requests[0].to_ascii_lowercase().contains("cookie: session_token=tok"));
        assert!(!requests[1].to_ascii_lowercase().contains("cookie:"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 占位符在 url、header、body 三处都要替换：有的平台把 csrf token 挂在 query 上
    #[test]
    fn placeholder_is_substituted_in_url_header_and_body() {
        let (dir, creds) = temp_credentials("placeholder");
        let seed = "HTTP/1.1 200 OK\r\nSet-Cookie: csrf=CSRFVAL\r\nContent-Length: 1\r\nConnection: close\r\n\r\nz";
        let (seed_port, _) = spawn_server(vec![seed.to_string()]);
        let client = http(&["127.0.0.1"], &["csrf"], creds.clone());
        let mut seed_req = request(&format!("http://127.0.0.1:{}/seed", seed_port));
        seed_req.with_credentials = true;
        block_on(client.send(seed_req)).unwrap();

        let (port, log) = spawn_server(vec![text_response("done")]);
        let mut req = request(&format!(
            "http://127.0.0.1:{}/api?csrf_token={{{{cookie:csrf}}}}",
            port
        ));
        req.method = Some("POST".to_string());
        req.headers
            .insert("X-Token".to_string(), "t-{{cookie:csrf}}".to_string());
        req.body = Some("params={{cookie:csrf}}".to_string());
        block_on(client.send(req)).unwrap();

        let requests = log.requests.lock().unwrap();
        let raw = &requests[0];
        assert!(raw.contains("csrf_token=CSRFVAL"), "url 未替换: {}", raw);
        assert!(raw.contains("t-CSRFVAL"), "header 未替换: {}", raw);
        assert!(raw.contains("params=CSRFVAL"), "body 未替换: {}", raw);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 占位符展开有总字节预算：小请求靠重复占位符放大成 GB 级内存会在展开途中被拒，请求不发出去
    #[test]
    fn placeholder_expansion_is_bounded() {
        let (dir, creds) = temp_credentials("placeholder-budget");
        let value = "v".repeat(60_000);
        let seed = format!(
            "HTTP/1.1 200 OK\r\nSet-Cookie: csrf={}\r\nContent-Length: 1\r\nConnection: close\r\n\r\nz",
            value
        );
        let (seed_port, _) = spawn_server(vec![seed]);
        let client = http(&["127.0.0.1"], &["csrf"], creds);
        let mut seed_req = request(&format!("http://127.0.0.1:{}/seed", seed_port));
        seed_req.with_credentials = true;
        block_on(client.send(seed_req)).unwrap();

        let (port, log) = spawn_server(vec![text_response("never")]);
        let mut req = request(&format!("http://127.0.0.1:{}/api", port));
        req.method = Some("POST".to_string());
        // 个数在上限以内，16 个 × 60 KB 再加 100 KB 正文，超过 1 MB 预算
        req.body = Some(format!(
            "{}{}",
            "{{cookie:csrf}}".repeat(MAX_PLACEHOLDERS_PER_REQUEST),
            "x".repeat(100_000)
        ));
        let err = block_on(client.send(req)).unwrap_err().to_string();

        assert!(err.contains("替换 cookie 占位符之后"), "{}", err);
        assert!(log.requests.lock().unwrap().is_empty(), "超预算的请求不该发出去");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 派生占位符的输出只有几个字符，字节预算管不住它的计算量：每个都要把整个凭证值复制一遍再算一遍哈希。个数单独设上限，URL、请求头、正文合计
    #[test]
    fn placeholder_count_is_bounded() {
        let (dir, creds) = temp_credentials("placeholder-count");
        let seed = "HTTP/1.1 200 OK\r\nSet-Cookie: csrf=abc\r\nContent-Length: 1\r\nConnection: close\r\n\r\nz";
        let (seed_port, _) = spawn_server(vec![seed.to_string()]);
        let client = http(&["127.0.0.1"], &["csrf"], creds);
        let mut seed_req = request(&format!("http://127.0.0.1:{}/seed", seed_port));
        seed_req.with_credentials = true;
        block_on(client.send(seed_req)).unwrap();

        let (port, log) = spawn_server(vec![text_response("never")]);
        let mut req = request(&format!(
            "http://127.0.0.1:{}/api?t={{{{cookie:csrf|time33:0}}}}",
            port
        ));
        req.method = Some("POST".to_string());
        req.body = Some("{{cookie:csrf|time33:1}}".repeat(MAX_PLACEHOLDERS_PER_REQUEST));
        let err = block_on(client.send(req)).unwrap_err().to_string();

        assert!(err.contains("占位符超过"), "{}", err);
        assert!(log.requests.lock().unwrap().is_empty(), "超上限的请求不该发出去");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn static_cookie_count_is_bounded() {
        let (dir, creds) = temp_credentials("static-cookie-count");
        let client = http(&["127.0.0.1"], &[], creds);
        let mut req = request("http://127.0.0.1:1/api");
        for i in 0..=MAX_STATIC_COOKIES {
            req.cookies.insert(format!("c{}", i), "1".to_string());
        }
        let err = block_on(client.send(req)).unwrap_err().to_string();
        assert!(err.contains("静态 cookie 超过"), "{}", err);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 占位符写进域名：白名单按替换前的地址判，被拒的错误文案里不能出现真实值（错误会交给插件）
    #[test]
    fn placeholder_in_host_does_not_leak_value_through_error() {
        let (dir, creds) = temp_credentials("placeholder-host");
        let seed = "HTTP/1.1 200 OK\r\nSet-Cookie: csrf=abcdef0123456789\r\nContent-Length: 1\r\nConnection: close\r\n\r\nz";
        let (seed_port, _) = spawn_server(vec![seed.to_string()]);
        let client = http(&["127.0.0.1"], &["csrf"], creds);
        let mut seed_req = request(&format!("http://127.0.0.1:{}/seed", seed_port));
        seed_req.with_credentials = true;
        block_on(client.send(seed_req)).unwrap();

        let err = block_on(client.send(request("https://{{cookie:csrf}}.invalid/")))
            .unwrap_err()
            .to_string();
        assert!(!err.contains("abcdef0123456789"), "错误文案把 cookie 值带回了插件: {}", err);
        assert!(err.contains("白名单"), "{}", err);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 引用没在 manifest 白名单里的 cookie 名：直接失败，请求根本不发出去
    #[test]
    fn placeholder_outside_manifest_whitelist_is_rejected() {
        let (dir, creds) = temp_credentials("placeholder-deny");
        let (port, log) = spawn_server(vec![text_response("never")]);
        let client = http(&["127.0.0.1"], &["csrf"], creds);
        let err = block_on(client.send(request(&format!(
            "http://127.0.0.1:{}/api?t={{{{cookie:SESSION_TOKEN}}}}",
            port
        ))))
        .unwrap_err().to_string();

        assert!(err.contains("SESSION_TOKEN") && err.contains("白名单"), "{}", err);
        assert!(log.requests.lock().unwrap().is_empty(), "拒绝的请求不该发出去");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn placeholder_without_value_fails_loudly() {
        let (dir, creds) = temp_credentials("placeholder-empty");
        let client = http(&["127.0.0.1"], &["csrf"], creds);
        let err = block_on(client.send(request(
            "http://127.0.0.1:1/api?t={{cookie:csrf}}",
        )))
        .unwrap_err().to_string();
        assert!(err.contains("重新登录"), "{}", err);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 平台要求的客户端标识常量（os/appver 这类）走 cookies 字段，不用手写 Cookie 头
    #[test]
    fn static_cookies_are_sent() {
        let (dir, creds) = temp_credentials("static-cookies");
        let (port, log) = spawn_server(vec![text_response("ok")]);
        let client = http(&["127.0.0.1"], &[], creds);
        let mut req = request(&format!("http://127.0.0.1:{}/api", port));
        req.cookies.insert("os".to_string(), "pc".to_string());
        req.cookies.insert("appver".to_string(), "9.0.95".to_string());
        block_on(client.send(req)).unwrap();

        let raw = log.requests.lock().unwrap()[0].to_ascii_lowercase();
        assert!(raw.contains("os=pc"), "{}", raw);
        assert!(raw.contains("appver=9.0.95"), "{}", raw);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 插件想用静态 cookie 覆盖登录态：凭证库赢，覆盖不了
    #[test]
    fn stored_credentials_win_over_plugin_supplied_cookies() {
        let (dir, creds) = temp_credentials("cookie-precedence");
        let seed = "HTTP/1.1 200 OK\r\nSet-Cookie: SESSION_TOKEN=real-token\r\nContent-Length: 1\r\nConnection: close\r\n\r\nz";
        let (seed_port, _) = spawn_server(vec![seed.to_string()]);
        let client = http(&["127.0.0.1"], &[], creds);
        let mut seed_req = request(&format!("http://127.0.0.1:{}/seed", seed_port));
        seed_req.with_credentials = true;
        block_on(client.send(seed_req)).unwrap();

        let (port, log) = spawn_server(vec![text_response("ok")]);
        let mut req = request(&format!("http://127.0.0.1:{}/api", port));
        req.with_credentials = true;
        req.cookies.insert("SESSION_TOKEN".to_string(), "forged".to_string());
        req.cookies.insert("os".to_string(), "pc".to_string());
        block_on(client.send(req)).unwrap();

        let raw = log.requests.lock().unwrap()[0].clone();
        assert!(raw.contains("SESSION_TOKEN=real-token"), "{}", raw);
        assert!(!raw.contains("forged"), "插件伪造的凭证被发出去了: {}", raw);
        assert!(raw.contains("os=pc"), "{}", raw);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 形态非法的静态 cookie 整条请求拒掉不发：带分号的值能伪造出额外的 cookie 条目，丢掉一条照发的话插件以为带上了
    #[test]
    fn malformed_static_cookies_reject_the_request() {
        let (dir, creds) = temp_credentials("cookie-malformed");
        let (port, log) = spawn_server(vec![text_response("ok")]);
        let client = http(&["127.0.0.1"], &[], creds);
        for (name, value) in [("evil", "a; SESSION_TOKEN=forged"), ("bad name", "1")] {
            let mut req = request(&format!("http://127.0.0.1:{}/api", port));
            req.cookies.insert("ok".to_string(), "1".to_string());
            req.cookies.insert(name.to_string(), value.to_string());
            let err = block_on(client.send(req)).unwrap_err().to_string();
            assert!(err.contains("形态非法"), "{}", err);
            assert!(!err.contains("forged"), "错误文案只带名字: {}", err);
        }
        assert!(log.requests.lock().unwrap().is_empty(), "非法的请求不该发出去");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn manual_cookie_header_is_rejected() {
        let (dir, creds) = temp_credentials("manual-cookie");
        let client = http(&["127.0.0.1"], &[], creds);
        let mut req = request("http://127.0.0.1:1/api");
        req.headers
            .insert("Cookie".to_string(), "SESSION_TOKEN=forged".to_string());
        let err = block_on(client.send(req)).unwrap_err().to_string();
        assert!(err.contains("Cookie"), "{}", err);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn oversized_response_is_rejected_not_truncated() {
        let (dir, creds) = temp_credentials("oversize");
        let big = "x".repeat(MAX_RESPONSE_BYTES + 1024);
        let (port, _) = spawn_server(vec![text_response(&big)]);
        let client = http(&["127.0.0.1"], &[], creds);
        let err =
            block_on(client.send(request(&format!("http://127.0.0.1:{}/big", port)))).unwrap_err().to_string();
        assert!(err.contains("上限"), "{}", err);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn non_utf8_response_is_rejected() {
        let (dir, creds) = temp_credentials("non-utf8");
        let mut response = b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\n".to_vec();
        response.extend_from_slice(&[0xff, 0xfe, 0x00, 0x01]);
        let (port, _) = spawn_server_bytes(vec![response]);
        let client = http(&["127.0.0.1"], &[], creds);
        let err =
            block_on(client.send(request(&format!("http://127.0.0.1:{}/binary", port)))).unwrap_err().to_string();
        assert!(err.contains("UTF-8"), "{}", err);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 二维码图片这类二进制：text 模式拒，base64 模式原样编码交回
    #[test]
    fn base64_encoding_returns_binary_body() {
        let (dir, creds) = temp_credentials("base64");
        let mut response = b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\n".to_vec();
        response.extend_from_slice(&[0x89, 0x50, 0x4e, 0x47]);
        let (port, _) = spawn_server_bytes(vec![response]);
        let client = http(&["127.0.0.1"], &[], creds);
        let mut req = request(&format!("http://127.0.0.1:{}/qr.png", port));
        req.response_encoding = ResponseEncoding::Base64;
        let result = block_on(client.send(req)).unwrap();
        assert_eq!(result.body, "iVBORw==");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 不跟随：3xx 原样交回、location 可读、跳转目标没被请求，那一跳的 Set-Cookie 照样进凭证库
    #[test]
    fn redirect_not_followed_when_asked() {
        let (dir, creds) = temp_credentials("no-follow");
        let (target_port, target_log) = spawn_server(vec![text_response("never")]);
        let redirect = format!(
            "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{}/cb?code=abc\r\nSet-Cookie: skey=hop-cookie\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            target_port
        );
        let (entry_port, _) = spawn_server(vec![redirect]);
        let client = http(&["127.0.0.1"], &[], creds.clone());
        let mut req = request(&format!("http://127.0.0.1:{}/authorize", entry_port));
        req.follow_redirects = false;
        req.with_credentials = true;
        let result = block_on(client.send(req)).unwrap();

        assert_eq!(result.status, 302);
        assert!(result.headers["location"].ends_with("/cb?code=abc"));
        assert!(!result.headers.contains_key("set-cookie"));
        assert_eq!(creds.value_of("skey").as_deref(), Some("hop-cookie"));
        assert!(target_log.requests.lock().unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 插件切短的超时单独成类（code=timeout），不和真失败混在一起
    #[test]
    fn short_timeout_is_classified() {
        let (dir, creds) = temp_credentials("timeout");
        // 接了连接但一直不回：模拟长轮询挂着等
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            let held: Vec<_> = listener.incoming().take(1).flatten().collect();
            std::thread::sleep(Duration::from_secs(3));
            drop(held);
        });
        let client = http(&["127.0.0.1"], &[], creds);
        let mut req = request(&format!("http://127.0.0.1:{}/poll", port));
        req.timeout_ms = Some(200);
        let err = block_on(client.send(req)).unwrap_err();
        assert!(matches!(err, HttpError::Timeout), "{}", err);
        assert_eq!(err.code(), Some("timeout"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 超时只能往短了调：0 和超过宿主上限的都拒，请求不发
    #[test]
    fn timeout_outside_range_is_rejected() {
        let (dir, creds) = temp_credentials("timeout-range");
        let (port, log) = spawn_server(vec![text_response("never")]);
        let client = http(&["127.0.0.1"], &[], creds);
        for ms in [0, REQUEST_TIMEOUT.as_millis() as u64 + 1] {
            let mut req = request(&format!("http://127.0.0.1:{}/api", port));
            req.timeout_ms = Some(ms);
            let err = block_on(client.send(req)).unwrap_err();
            assert!(err.code().is_none());
            assert!(err.to_string().contains("timeoutMs"), "{}", err);
        }
        assert!(log.requests.lock().unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 期望值是用网页端写法 `h += (h << 5) + c; return h & 0x7fffffff` 在 node 里跑出来的，钉住"宿主代算的和平台前端算的逐位一致"（长串那条覆盖 32 位回绕）
    #[test]
    fn time33_matches_web_implementation() {
        assert_eq!(time33("abc", 0), 108966);
        assert_eq!(time33("abc", 5381), 193485963);
        let long = "Q_H_L_63k3NAbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_*".repeat(3);
        assert_eq!(time33(&long, 0), 1700837259);
        assert_eq!(time33(&long, 5381), 1390016080);
    }

    #[test]
    fn derived_placeholder_sends_hash_not_value() {
        let (dir, creds) = temp_credentials("time33");
        let seed = "HTTP/1.1 200 OK\r\nSet-Cookie: qrsig=abc\r\nContent-Length: 1\r\nConnection: close\r\n\r\nz";
        let (seed_port, _) = spawn_server(vec![seed.to_string()]);
        let client = http(&["127.0.0.1"], &["qrsig"], creds);
        let mut seed_req = request(&format!("http://127.0.0.1:{}/seed", seed_port));
        seed_req.with_credentials = true;
        block_on(client.send(seed_req)).unwrap();

        let (port, log) = spawn_server(vec![text_response("ok")]);
        block_on(client.send(request(&format!(
            "http://127.0.0.1:{}/poll?token={{{{cookie:qrsig|time33:0}}}}",
            port
        ))))
        .unwrap();
        let raw = log.requests.lock().unwrap()[0].clone();
        assert!(raw.contains("token=108966"), "{}", raw);
        assert!(!raw.contains("abc"), "明文被发出去了: {}", raw);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn derived_placeholder_keeps_whitelist_and_rejects_unknown_transform() {
        let (dir, creds) = temp_credentials("time33-deny");
        let client = http(&["127.0.0.1"], &["qrsig"], creds);
        let err = block_on(client.send(request("http://127.0.0.1:1/a?t={{cookie:skey|time33:5381}}")))
            .unwrap_err()
            .to_string();
        assert!(err.contains("白名单"), "{}", err);
        assert!(derive_cookie_value("abc", "md5:1").unwrap_err().contains("派生方式"));
        assert!(derive_cookie_value("abc", "time33:-1").is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 签名把凭证算在里面的场景：输入模板里的 cookie 占位符先换成真实值再算摘要，请求里三处引用都换成摘要，明文只出现在本来就写了 cookie 占位符的地方。期望值由 Node 自带的 crypto 独立算出（md5/sha1/sha256 of "salt-SECRET-123-salt"），不是这份代码自己跑出来的
    #[test]
    fn digest_placeholder_hashes_expanded_template() {
        let (dir, creds) = temp_credentials("digest");
        let client = http(&["127.0.0.1"], &["token"], creds);
        seed_cookie(&client, "token", "SECRET-123");

        let (port, log) = spawn_server(vec![text_response("ok")]);
        let mut req = request(&format!(
            "http://127.0.0.1:{}/api?token={{{{cookie:token}}}}&signature={{{{digest:sig}}}}",
            port
        ));
        req.method = Some("POST".to_string());
        req.digests.insert("sig".to_string(), digest(DigestAlgorithm::Md5, "salt-{{cookie:token}}-salt"));
        req.digests.insert("s1".to_string(), digest(DigestAlgorithm::Sha1, "salt-{{cookie:token}}-salt"));
        req.digests.insert("s256".to_string(), digest(DigestAlgorithm::Sha256, "salt-{{cookie:token}}-salt"));
        req.headers.insert("X-Sign".to_string(), "{{digest:s1}}".to_string());
        req.body = Some("{\"sign\":\"{{digest:s256}}\"}".to_string());
        block_on(client.send(req)).unwrap();

        let raw = log.requests.lock().unwrap()[0].clone();
        assert!(raw.contains("token=SECRET-123"), "{}", raw);
        assert!(raw.contains("signature=b60fe9c3213bcbffdd030e91b6882f95"), "url 里的摘要不对: {}", raw);
        assert!(raw.to_ascii_lowercase().contains("x-sign: cf20e7dbcbf07bf2ba8bfd0d47bd71915fde54fe"), "header 里的摘要不对: {}", raw);
        assert!(raw.contains("\"sign\":\"98248cd390a95eb9eb79f75165dac565fb7e9ee3aad8fce7e7decb3e378a5306\""), "正文里的摘要不对: {}", raw);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 引用没声明的摘要、摘要名不合法、输入里再套摘要、个数超限，都是插件写错，直接失败不发请求
    #[test]
    fn digest_misuse_is_rejected_before_sending() {
        let (dir, creds) = temp_credentials("digest-misuse");
        let client = http(&["127.0.0.1"], &["token"], creds);
        seed_cookie(&client, "token", "SECRET");
        let (port, log) = spawn_server(vec![text_response("never")]);
        let url = format!("http://127.0.0.1:{}/api?s={{{{digest:sig}}}}", port);

        let err = block_on(client.send(request(&url))).unwrap_err().to_string();
        assert!(err.contains("没有在 digests 里声明"), "{}", err);

        let mut bad_name = request(&url);
        bad_name.digests.insert("s g".to_string(), digest(DigestAlgorithm::Md5, "x"));
        let err = block_on(client.send(bad_name)).unwrap_err().to_string();
        assert!(err.contains("摘要名"), "{}", err);

        let mut nested = request(&url);
        nested.digests.insert("a".to_string(), digest(DigestAlgorithm::Md5, "x"));
        nested.digests.insert("sig".to_string(), digest(DigestAlgorithm::Md5, "{{digest:a}}"));
        let err = block_on(client.send(nested)).unwrap_err().to_string();
        assert!(err.contains("不能再引用摘要"), "{}", err);

        let mut too_many = request(&url);
        for i in 0..=MAX_DIGESTS_PER_REQUEST {
            too_many.digests.insert(format!("d{}", i), digest(DigestAlgorithm::Md5, "x"));
        }
        let err = block_on(client.send(too_many)).unwrap_err().to_string();
        assert!(err.contains("摘要超过"), "{}", err);

        assert!(log.requests.lock().unwrap().is_empty(), "写错的请求不该发出去");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 摘要输入里的 cookie 占位符与请求里的一样过白名单、要有值，错误文案不带值
    #[test]
    fn digest_input_keeps_cookie_rules() {
        let (dir, creds) = temp_credentials("digest-cookie");
        let client = http(&["127.0.0.1"], &["token"], creds);
        let url = "http://127.0.0.1:1/api?s={{digest:sig}}";

        let mut missing = request(url);
        missing.digests.insert("sig".to_string(), digest(DigestAlgorithm::Md5, "{{cookie:token}}"));
        let err = block_on(client.send(missing)).unwrap_err().to_string();
        assert!(err.contains("重新登录"), "{}", err);

        seed_cookie(&client, "token", "SECRET-VALUE");
        let mut outside = request(url);
        outside.digests.insert("sig".to_string(), digest(DigestAlgorithm::Md5, "{{cookie:other}}"));
        let err = block_on(client.send(outside)).unwrap_err().to_string();
        assert!(err.contains("白名单"), "{}", err);
        assert!(!err.contains("SECRET-VALUE"), "{}", err);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 展开后的输入不发出去，但与请求本身共用一份额度：输入里的占位符算名额，展开后的长度算字节。两条用例都是"输入、请求各自都在上限内，合起来超"，单给输入另开一份额度的话这里会放行
    #[test]
    fn digest_input_spends_request_budget() {
        let (dir, creds) = temp_credentials("digest-budget");
        let client = http(&["127.0.0.1"], &["token"], creds);
        seed_cookie(&client, "token", &"v".repeat(60_000));
        let (port, log) = spawn_server(vec![text_response("never")]);
        let url = format!("http://127.0.0.1:{}/api?s={{{{digest:sig}}}}", port);

        // 输入 10 个 + 请求里 1 个摘要引用 + 6 个 cookie = 17 个，超过 16
        let mut count = request(&url);
        count.method = Some("POST".to_string());
        count.digests.insert("sig".to_string(), digest(DigestAlgorithm::Md5, &"{{cookie:token}}".repeat(10)));
        count.body = Some("{{cookie:token}}".repeat(6));
        let err = block_on(client.send(count)).unwrap_err().to_string();
        assert!(err.contains("占位符超过"), "{}", err);

        // 输入展开后 480 KB，正文 600 KB，合计超过 1 MB
        let mut bytes = request(&url);
        bytes.method = Some("POST".to_string());
        bytes.digests.insert("sig".to_string(), digest(DigestAlgorithm::Md5, &"{{cookie:token}}".repeat(8)));
        bytes.body = Some("x".repeat(600_000));
        let err = block_on(client.send(bytes)).unwrap_err().to_string();
        assert!(err.contains("字节上限"), "{}", err);

        assert!(log.requests.lock().unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 摘要占位符写进域名：白名单按替换前的地址判
    #[test]
    fn digest_placeholder_in_host_is_rejected_by_allowlist() {
        let (dir, creds) = temp_credentials("digest-host");
        let client = http(&["127.0.0.1"], &["token"], creds);
        let mut req = request("https://{{digest:sig}}.invalid/");
        req.digests.insert("sig".to_string(), digest(DigestAlgorithm::Md5, "x"));
        let err = block_on(client.send(req)).unwrap_err().to_string();
        assert!(err.contains("白名单"), "{}", err);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 插件交来的 JSON：算法只认三种小写名，摘要里多写字段整条拒收
    #[test]
    fn digest_spec_parses_strictly() {
        let ok: HttpRequest = serde_json::from_str(
            r#"{"url":"https://a.example/","digests":{"sig":{"algorithm":"sha256","input":"x"}}}"#,
        )
        .unwrap();
        assert_eq!(ok.digests["sig"].algorithm, DigestAlgorithm::Sha256);
        assert!(serde_json::from_str::<HttpRequest>(
            r#"{"url":"https://a.example/","digests":{"sig":{"algorithm":"crc32","input":"x"}}}"#
        )
        .is_err());
        assert!(serde_json::from_str::<HttpRequest>(
            r#"{"url":"https://a.example/","digests":{"sig":{"algorithm":"md5","input":"x","upper":true}}}"#
        )
        .is_err());
    }

    #[test]
    fn unsupported_method_is_rejected() {
        let (dir, creds) = temp_credentials("method");
        let client = http(&["127.0.0.1"], &[], creds);
        let mut req = request("http://127.0.0.1:1/api");
        req.method = Some("DELETE".to_string());
        let err = block_on(client.send(req)).unwrap_err().to_string();
        assert!(err.contains("DELETE"), "{}", err);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
