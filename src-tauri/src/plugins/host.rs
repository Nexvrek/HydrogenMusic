// 宿主能力到 QuickJS 的绑定胶水
//
// 全项目只有这个文件出现 Func::from，rquickjs 的类型不往外漏。
//
// 边界上只跑字符串：插件调用的参数、返回值、以及 host.http 的请求响应，一律 JSON.stringify 过桥再 JSON.parse 回来。这样不用手写 rquickjs Value 与 serde_json::Value 的双向转换器，也就没有"某个类型映射漏了个边角"的 bug 面。
// QuickJS 的 JSON 是 C 实现的，这点开销跟一次网络请求比可以忽略。
//
// 同步能力（crypto/storage/log）直接抛 JS 异常；异步的 host.http 走 {ok,value|error} 信封，由 prelude 拆开再抛。两种形态对插件作者是一样的，差异被 prelude 吃掉了。

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use rquickjs::prelude::{Func, Opt, Promised};
use rquickjs::{Ctx, Exception, Object};

use super::hostapi::crypto;
use super::hostapi::http::{log_text, HttpError, HttpRequest, HttpResponse, PluginHttp, MAX_REQUEST_BYTES};
use super::hostapi::storage::PluginStorage;

/// host.log 单条上限，与前端日志入口的 sanitize 对齐
const MAX_LOG_CHARS: usize = 2_000;
/// 一次调用里插件能触发的日志（host.log 与 host.http 的进出记录）最多写多少条。单条已经截短，条数不设限的话插件循环几十万次就是几十万次同步写文件
const MAX_LOG_LINES_PER_CALL: usize = 200;
/// 同一个插件同时在途的 host.http 个数。推荐页并发取五六个分区够用，再多就是在攒内存
const MAX_HTTP_IN_FLIGHT: usize = 16;

/// 宿主替插件准备的能力。计数器与日志预算由 actor 持有、跨上下文重建保留：超时后换上下文时旧的请求任务可能还挂着，新上下文另开一桶名额的话，它们就不算数了
pub struct HostDeps {
    pub plugin_id: String,
    pub http: Arc<PluginHttp>,
    pub storage: Arc<PluginStorage>,
    pub http_in_flight: Arc<AtomicUsize>,
    pub log_budget: Arc<LogBudget>,
}

/// 插件能触发的日志的条数预算。每次调用开始时重置，用完之后的只计数，调用结束记一条摘要
pub struct LogBudget {
    remaining: AtomicUsize,
    suppressed: AtomicUsize,
}

impl LogBudget {
    pub fn new() -> Self {
        Self {
            remaining: AtomicUsize::new(MAX_LOG_LINES_PER_CALL),
            suppressed: AtomicUsize::new(0),
        }
    }

    /// 重置预算，返回上一段被省略的条数
    pub fn reset(&self) -> usize {
        self.remaining.store(MAX_LOG_LINES_PER_CALL, Ordering::Relaxed);
        self.suppressed.swap(0, Ordering::Relaxed)
    }

    fn try_spend(&self) -> bool {
        let spent = self
            .remaining
            .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |left| left.checked_sub(1))
            .is_ok();
        if !spent {
            self.suppressed.fetch_add(1, Ordering::Relaxed);
        }
        spent
    }
}

/// eval 插件源码之前调用。装好 host.*，建立 module.exports 契约，装上调用分发器
pub fn bootstrap(ctx: &Ctx<'_>, deps: &HostDeps) -> rquickjs::Result<()> {
    install_raw(ctx, deps)?;
    // 上限只在 Rust 这边定义一处，注进 prelude
    let prelude = PRELUDE_JS.replace("__MAX_REQUEST_CHARS__", &MAX_REQUEST_BYTES.to_string());
    ctx.eval::<(), _>(prelude)?;
    Ok(())
}

/// 分发器名字。sandbox 调用它来执行插件方法
pub const INVOKE_FN: &str = "__invoke";

const PRELUDE_JS: &str = r#"
(() => {
  // 原始异步入口只在这个闭包里可见，装好包装后就从全局摘掉
  const rawHttp = globalThis.__hostHttpRaw;
  delete globalThis.__hostHttpRaw;
  // 插件能改全局的 JSON，这里先把原版拿住，准入判断不能被它换掉
  const stringify = JSON.stringify;
  const parse = JSON.parse;
  // 每次 rawHttp 都会把请求复制成一份 Rust 字符串，这份内存不算进 QuickJS 的 64 MB。超大的请求在这里就拦下，连复制都不发生。同时在途的个数不在这里数：await 能被插件改 Promise 原型弄得提前返回，JS 这边以为请求结束了，Rust 那边的任务其实还挂着，所以在途令牌在 Rust 的原始入口里拿、跟着真实任务走
  const MAX_REQUEST_CHARS = __MAX_REQUEST_CHARS__;

  globalThis.host.http = async (request) => {
    const json = stringify(request || {});
    if (typeof json !== 'string' || json.length > MAX_REQUEST_CHARS) {
      throw new Error('请求超过 ' + MAX_REQUEST_CHARS + ' 字符上限');
    }
    const envelope = parse(await rawHttp(json));
    if (!envelope.ok) {
      // 失败类别挂在 code 上（现在只有 'timeout'），插件据此区分"没等到"和真失败
      const error = new Error(envelope.error);
      if (envelope.code) { error.code = envelope.code; }
      throw error;
    }
    return envelope.value;
  };

  // 插件用 CommonJS 风格导出，宿主不提供模块解析器，index.js 必须是单文件 bundle
  globalThis.module = { exports: {} };

  globalThis.__invoke = async (method, argsJson) => {
    const exported = globalThis.module.exports;
    const fn = exported ? exported[method] : undefined;
    if (typeof fn !== 'function') { throw new Error('插件没有导出方法 ' + method); }
    const result = await fn.apply(null, JSON.parse(argsJson));
    // undefined 没有 JSON 表示，统一成 null，免得返回值变成空字符串
    return JSON.stringify(result === undefined ? null : result);
  };
})();
"#;

fn install_raw(ctx: &Ctx<'_>, deps: &HostDeps) -> rquickjs::Result<()> {
    let host = Object::new(ctx.clone())?;
    host.set("crypto", build_crypto(ctx)?)?;
    host.set("storage", build_storage(ctx, deps)?)?;

    let plugin_id = deps.plugin_id.clone();
    let log_budget = deps.log_budget.clone();
    host.set(
        "log",
        Func::from(move |message: String| {
            if !log_budget.try_spend() {
                return;
            }
            let text: String = message
                .chars()
                .map(|c| if c.is_control() { ' ' } else { c })
                .take(MAX_LOG_CHARS)
                .collect();
            crate::dbg_log!("[plugin:{}] {}", plugin_id, text);
        }),
    )?;

    ctx.globals().set("host", host)?;

    let http = deps.http.clone();
    let in_flight = deps.http_in_flight.clone();
    let log_budget = deps.log_budget.clone();
    ctx.globals().set(
        "__hostHttpRaw",
        Func::from(move |ctx: Ctx<'_>, json: String| {
            // 准入在 JS 调用的当下同步判。拿不到令牌就当场抛错，请求串随之丢掉，连 Promise 和调度任务都不建；拿到的令牌跟着任务走，任务结束或被丢弃才归还
            let permit = HttpPermit::acquire(&in_flight, json.len())
                .map_err(|message| Exception::throw_message(&ctx, &message))?;
            let http = http.clone();
            let log_budget = log_budget.clone();
            Ok::<_, rquickjs::Error>(Promised(async move {
                let _permit = permit;
                http_envelope(&http, &json, &log_budget).await
            }))
        }),
    )?;
    Ok(())
}

/// host.http 的在途令牌。数的是 Rust 这边真实挂着的任务，不是 JS 以为还在等的 await
struct HttpPermit {
    in_flight: Arc<AtomicUsize>,
}

impl HttpPermit {
    fn acquire(in_flight: &Arc<AtomicUsize>, request_bytes: usize) -> Result<Self, String> {
        // prelude 按字符数先拦过一道，这里按字节再判一次，以 Rust 这边为准
        if request_bytes > MAX_REQUEST_BYTES {
            return Err(format!("请求超过 {} 字节上限", MAX_REQUEST_BYTES));
        }
        in_flight
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |current| {
                (current < MAX_HTTP_IN_FLIGHT).then_some(current + 1)
            })
            .map_err(|_| format!("同时进行的请求超过 {} 个", MAX_HTTP_IN_FLIGHT))?;
        Ok(Self {
            in_flight: in_flight.clone(),
        })
    }
}

impl Drop for HttpPermit {
    fn drop(&mut self) {
        self.in_flight.fetch_sub(1, Ordering::AcqRel);
    }
}

/// 异步能力用信封回传，避免在 async 闭包里构造 JS 异常。prelude 负责拆开重抛
async fn http_envelope(http: &PluginHttp, json: &str, log_budget: &LogBudget) -> String {
    let outcome = match serde_json::from_str::<HttpRequest>(json) {
        Ok(request) => send_logged(http, request, log_budget).await,
        // 参数解析失败只回给插件，不记日志：一条立即失败的调用能被插件顺序重复几万次
        Err(e) => Err(HttpError::Failed(format!("请求参数不合法: {}", e))),
    };
    let envelope = match outcome {
        Ok(response) => serde_json::json!({ "ok": true, "value": response }),
        Err(error) => serde_json::json!({ "ok": false, "error": error.to_string(), "code": error.code() }),
    };
    envelope.to_string()
}

/// 每个请求进出各留一条日志，包一层是为了让白名单拒绝、scheme 拒绝、重定向拒绝、响应超限这些提前 return 的路径也被覆盖到，不用每处手写。条数算进这次调用的日志预算：URL 写错这类在本地立即失败的请求，插件能顺序发几万次，在途上限管不住它。
///
/// 记的是替换前的 url 模板：替换后的那份可能带着 cookie 明文，模板里只有 `{{cookie:NAME}}` 占位符，既够定位又不泄漏凭证。插件给的文字一律截短
async fn send_logged(http: &PluginHttp, request: HttpRequest, log_budget: &LogBudget) -> Result<HttpResponse, HttpError> {
    let started = std::time::Instant::now();
    let method = log_text(request.method.as_deref().unwrap_or("GET")).to_ascii_uppercase();
    let url_template = log_text(&request.url);
    // 插件自己把超时切短的请求，超时就是它预期中的结局（长轮询没等到），不算故障
    let expects_timeout = request.timeout_ms.is_some();

    let result = http.send(request).await;
    let rejected_cookies = http.take_rejected_cookies();

    // 拒收汇总与下面的进出记录各算一条
    if rejected_cookies > 0 && log_budget.try_spend() {
        crate::err_log!("[plugin:{}] 凭证总量超过上限，拒收了 {} 条 Set-Cookie", http.plugin_id(), rejected_cookies);
    }
    if !log_budget.try_spend() {
        return result;
    }
    let elapsed = started.elapsed().as_millis();
    match &result {
        Ok(response) => crate::dbg_log!(
            "[plugin:{}] {} {} → {} ({} 字节, {} ms)",
            http.plugin_id(),
            method,
            url_template,
            response.status,
            response.body.len(),
            elapsed
        ),
        Err(HttpError::Timeout) if expects_timeout => crate::dbg_log!(
            "[plugin:{}] {} {} 按插件给的超时结束 ({} ms)",
            http.plugin_id(),
            method,
            url_template,
            elapsed
        ),
        // 请求失败是要排查的故障，用错误级绕过调试开关始终落盘
        Err(error) => crate::err_log!(
            "[plugin:{}] {} {} 失败: {} ({} ms)",
            http.plugin_id(),
            method,
            url_template,
            log_text(&error.to_string()),
            elapsed
        ),
    }
    result
}

fn build_crypto<'js>(ctx: &Ctx<'js>) -> rquickjs::Result<Object<'js>> {
    let object = Object::new(ctx.clone())?;
    object.set(
        "aesEncrypt",
        Func::from(
            |ctx: Ctx<'_>, data: String, key: String, mode: String, iv: Opt<String>| {
                crypto::aes_encrypt(&data, &key, &mode, iv.0.as_deref())
                    .map_err(|e| Exception::throw_message(&ctx, &e))
            },
        ),
    )?;
    object.set(
        "rsaEncrypt",
        Func::from(
            |ctx: Ctx<'_>, data: String, exponent_hex: String, modulus_hex: String| {
                crypto::rsa_encrypt(&data, &exponent_hex, &modulus_hex)
                    .map_err(|e| Exception::throw_message(&ctx, &e))
            },
        ),
    )?;
    object.set("md5", Func::from(|data: String| crypto::md5_hex(&data)))?;
    object.set("sha1", Func::from(|data: String| crypto::sha1_hex(&data)))?;
    object.set("sha256", Func::from(|data: String| crypto::sha256_hex(&data)))?;
    object.set(
        "hmacSha256",
        Func::from(|data: String, key: String| crypto::hmac_sha256_hex(&data, &key)),
    )?;
    object.set(
        "base64Encode",
        Func::from(|data: String| crypto::base64_encode(&data)),
    )?;
    object.set(
        "base64Decode",
        Func::from(|ctx: Ctx<'_>, data: String| {
            crypto::base64_decode(&data).map_err(|e| Exception::throw_message(&ctx, &e))
        }),
    )?;
    object.set(
        "randomHex",
        Func::from(|ctx: Ctx<'_>, bytes: u32| {
            crypto::random_hex(bytes).map_err(|e| Exception::throw_message(&ctx, &e))
        }),
    )?;
    Ok(object)
}

fn build_storage<'js>(ctx: &Ctx<'js>, deps: &HostDeps) -> rquickjs::Result<Object<'js>> {
    let object = Object::new(ctx.clone())?;

    let store = deps.storage.clone();
    object.set("get", Func::from(move |key: String| store.get(&key)))?;

    let store = deps.storage.clone();
    object.set(
        "set",
        Func::from(move |ctx: Ctx<'_>, key: String, value: String| {
            store
                .set(&key, &value)
                .map_err(|e| Exception::throw_message(&ctx, &e))
        }),
    )?;

    let store = deps.storage.clone();
    object.set(
        "remove",
        Func::from(move |ctx: Ctx<'_>, key: String| {
            store
                .remove(&key)
                .map_err(|e| Exception::throw_message(&ctx, &e))
        }),
    )?;
    Ok(object)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugins::credentials::PluginCredentials;
    use rquickjs::{AsyncContext, AsyncRuntime};

    /// 未准入的请求在原始入口当场抛错，不返回 Promise：返回 Promise 就意味着已经建了一个调度任务，被拒的调用照样按次数在宿主这边排任务。只看 prelude 包装之后的结果分不出这两种，所以直接摸原始入口
    #[tokio::test]
    async fn rejected_http_admission_throws_without_scheduling() {
        let root = std::env::temp_dir().join(format!("hm-host-admission-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let credentials = Arc::new(PluginCredentials::load(&root, "demo"));
        let deps = HostDeps {
            plugin_id: "demo".to_string(),
            http: Arc::new(
                PluginHttp::new("demo", vec!["127.0.0.1".to_string()], vec![], credentials).unwrap(),
            ),
            storage: Arc::new(PluginStorage::load(&root, "demo")),
            http_in_flight: Arc::new(AtomicUsize::new(0)),
            log_budget: Arc::new(LogBudget::new()),
        };
        let runtime = AsyncRuntime::new().unwrap();
        let context = AsyncContext::full(&runtime).await.unwrap();
        let outcome: String = context
            .async_with(async |ctx| {
                install_raw(&ctx, &deps).unwrap();
                let script = format!(
                    "(() => {{ try {{ __hostHttpRaw('x'.repeat({})); return 'returned' }} catch (e) {{ return 'threw: ' + e.message }} }})()",
                    MAX_REQUEST_BYTES + 1
                );
                ctx.eval::<String, _>(script).unwrap()
            })
            .await;
        assert!(outcome.starts_with("threw"), "{}", outcome);
        assert_eq!(deps.http_in_flight.load(Ordering::Relaxed), 0);
        let _ = std::fs::remove_dir_all(&root);
    }

    /// URL 写错这类在本地立即失败的请求，插件能顺序发几万次，在途上限管不住；它们的错误日志也算进同一份预算
    #[tokio::test]
    async fn failing_http_requests_spend_the_log_budget() {
        let root = std::env::temp_dir().join(format!("hm-host-httplog-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let credentials = Arc::new(PluginCredentials::load(&root, "demo"));
        let http = PluginHttp::new("demo", vec!["127.0.0.1".to_string()], vec![], credentials).unwrap();
        let budget = LogBudget::new();
        for _ in 0..(MAX_LOG_LINES_PER_CALL + 50) {
            let envelope = http_envelope(&http, r#"{"url":"not a url"}"#, &budget).await;
            assert!(envelope.contains("\"ok\":false"), "{}", envelope);
        }
        assert_eq!(budget.reset(), 50);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn log_budget_counts_what_it_drops() {
        let budget = LogBudget::new();
        for _ in 0..MAX_LOG_LINES_PER_CALL {
            assert!(budget.try_spend());
        }
        assert!(!budget.try_spend());
        assert!(!budget.try_spend());
        assert_eq!(budget.reset(), 2);
        assert!(budget.try_spend());
    }
}
