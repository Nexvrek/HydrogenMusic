// 插件沙箱：每个插件一个专属 OS 线程的 actor
//
// 为什么是线程而不是锁：rquickjs 的 AsyncRuntime/AsyncContext 不是 Send，没法塞进 Mutex 在多个任务之间传。既然它天生只能待在一个线程上，干脆给它一个专属线程，外面只通过 channel 说话。
// 好处是串行性由"单线程逐条取消息"天然保证，全程一把锁都不用，也就不存在"锁跨 await 持有"这类问题；跨插件并行就是各跑各的线程。
//
// 超时用双保险。interrupt handler 拦得住 while(true) 这种纯 CPU 死循环，但拦不住 await 一个永不 resolve 的 Promise（那时候引擎根本没在执行字节码）。
// 所以外面再套一层 tokio::time::timeout。实测（rquickjs 0.12.2）外层超时丢弃正在 poll 的 future 之后，context 的锁会正确释放、还能继续用；但那个悬空 Promise 和它牵着的闭包还留在堆里，反复超时会慢慢堆积，所以超时后重建 context 拿一个干净的世界。
// interrupt handler 挂在 runtime 上，换 context 不影响它，不用重新注册（已实测）。

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use rquickjs::{AsyncContext, AsyncRuntime, CatchResultExt, Function};
use serde_json::value::RawValue;
use serde_json::Value;
use tokio::sync::{mpsc, oneshot};

use super::credentials::PluginCredentials;
use super::host::{self, HostDeps, LogBudget, INVOKE_FN};
use super::hostapi::http::PluginHttp;
use super::hostapi::storage::PluginStorage;

pub const CALL_TIMEOUT: Duration = Duration::from_secs(15);
const MEMORY_LIMIT_BYTES: usize = 64 * 1024 * 1024;
const MAX_STACK_BYTES: usize = 1024 * 1024;
/// deadline 的"没有生效中的调用"哨兵值
const NO_DEADLINE: u64 = u64::MAX;
/// 插件抛出的错误文案最多留多少字符。它会进错误日志、也会交给前端，而插件能抛任意长的 message
const MAX_PLUGIN_ERROR_CHARS: usize = 2_000;

/// 插件给的错误文案截到上限。只用于插件那一侧的文字，宿主自己的错误不经过这里
fn plugin_message(error: impl std::fmt::Display) -> String {
    let text = error.to_string();
    if text.chars().count() <= MAX_PLUGIN_ERROR_CHARS {
        return text;
    }
    let mut cut: String = text.chars().take(MAX_PLUGIN_ERROR_CHARS).collect();
    cut.push('…');
    cut
}

/// 沙箱里装的全部 intrinsic。刻意不含 Proxy。Eval 必须在：不装它连插件源码都编译不了（ctx.eval 与 Module::declare 都会报 eval is not supported）。装了它插件就能 eval 字符串，这不构成能力泄漏,插件本来就在执行任意 JS，真正的边界是注入了哪些 host API 和它声明的域名权限。
type SandboxIntrinsics = (
    rquickjs::context::intrinsic::Eval,
    rquickjs::context::intrinsic::Date,
    rquickjs::context::intrinsic::RegExp,
    rquickjs::context::intrinsic::RegExpCompiler,
    rquickjs::context::intrinsic::Json,
    rquickjs::context::intrinsic::MapSet,
    rquickjs::context::intrinsic::TypedArrays,
    rquickjs::context::intrinsic::Promise,
);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SandboxError {
    /// 插件源码跑不起来：语法错误、没导出 module.exports、或者调用了不存在的方法
    Load { reason: String },
    Timeout,
    /// 插件 JS 自己抛出来的错误
    Plugin { message: String },
    /// 宿主这边出的问题，需要看日志
    Internal { message: String },
    /// 还在队列里排着就被同组更晚的调用取代了，结果已经没人要，压根没执行
    Canceled,
}

pub struct CallRequest {
    pub method: String,
    pub args: Vec<Value>,
    /// 返回值序列化之后最多多少字节。由调用方按方法定，超了按插件错误拒收，不往下传
    pub max_result_bytes: usize,
}

/// 取消票据：入队时在组内领的号。actor 取出消息时发现组里已有更晚的号，说明这次调用的结果没人要了，直接作废，连插件都不进
struct CancelTicket {
    group: String,
    seq: u64,
}

enum ActorMessage {
    Call {
        request: CallRequest,
        cancel: Option<CancelTicket>,
        reply: oneshot::Sender<Result<Box<RawValue>, SandboxError>>,
    },
    Shutdown {
        reply: oneshot::Sender<()>,
    },
}

/// 组里已经有更晚入队的调用了。锁中毒时按"没被取代"处理：宁可多跑一次，也不能误杀掉真正有人在等的那次调用
fn is_superseded(marks: &Mutex<HashMap<String, u64>>, ticket: &CancelTicket) -> bool {
    marks
        .lock()
        .map(|m| m.get(&ticket.group).is_some_and(|latest| *latest > ticket.seq))
        .unwrap_or(false)
}

pub struct ActorConfig {
    pub plugin_id: String,
    pub index_js: String,
    pub http: Arc<PluginHttp>,
    pub storage: Arc<PluginStorage>,
    pub credentials: Arc<PluginCredentials>,
    /// 生产传 CALL_TIMEOUT，测试注入极短值，免得单测真等 15 秒
    pub call_timeout: Duration,
}

#[derive(Clone)]
pub struct ActorHandle {
    tx: mpsc::UnboundedSender<ActorMessage>,
    /// 取消组 → 最新入队序号。入队端递增、actor 端比对，两边共享同一份
    cancel_marks: Arc<Mutex<HashMap<String, u64>>>,
    /// 与 actor 的 host.http 共用同一份凭证。登录向导交回的凭证要写进这一份，另建一份的话内存里的请求看不到，得等 actor 重启才生效
    credentials: Arc<PluginCredentials>,
}

/// 手写 Debug：内部是个 channel，打出来没有信息量，只标明句柄还活着
impl std::fmt::Debug for ActorHandle {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ActorHandle")
            .field("alive", &!self.tx.is_closed())
            .finish()
    }
}

impl ActorHandle {
    /// 返回值是插件给的 JSON 原文，只校验过语法与大小，不在 Rust 这边展开成 Value
    pub async fn call(&self, request: CallRequest) -> Result<Box<RawValue>, SandboxError> {
        self.send_call(request, None).await
    }

    /// 同组内只有最后一次入队的调用会真正执行，排在它前面还没轮到的同组调用直接回 Canceled。用于"高频重复发起、只有最新那次结果有意义"的场景：连点下一首时前面几十次解析流地址早已无人认领，让它们照常排队执行的话，最后停下的那首要等前面全跑完（每次都是一整趟网络往返）才轮得到。只作废还在队列里的，已经在跑的那次不打断（超时兜底）
    pub async fn call_in_group(
        &self,
        request: CallRequest,
        group: &str,
    ) -> Result<Box<RawValue>, SandboxError> {
        // 锁中毒时退化成普通调用，最坏就是回到没有这套机制时的行为
        let cancel = self.mark_enqueue(group).map(|seq| CancelTicket {
            group: group.to_string(),
            seq,
        });
        self.send_call(request, cancel).await
    }

    fn mark_enqueue(&self, group: &str) -> Option<u64> {
        let mut marks = self.cancel_marks.lock().ok()?;
        let seq = marks.entry(group.to_string()).or_insert(0);
        *seq += 1;
        Some(*seq)
    }

    async fn send_call(
        &self,
        request: CallRequest,
        cancel: Option<CancelTicket>,
    ) -> Result<Box<RawValue>, SandboxError> {
        let (reply, receiver) = oneshot::channel();
        self.tx
            .send(ActorMessage::Call {
                request,
                cancel,
                reply,
            })
            .map_err(|_| SandboxError::Internal {
                message: "插件线程已退出".to_string(),
            })?;
        match receiver.await {
            Ok(result) => result,
            // 回执通道被丢弃 = 线程在处理途中没了，不能让调用方永远等下去
            Err(_) => Err(SandboxError::Internal {
                message: "插件线程未返回结果".to_string(),
            }),
        }
    }

    pub fn credentials(&self) -> &Arc<PluginCredentials> {
        &self.credentials
    }

    /// 发停止消息并返回"已停下"的信号。走消息队列而不是 drop sender：这样它天然排在已经派发出去的调用后面，在途调用能正常拿到回执而不是落空
    pub fn shutdown(&self) -> oneshot::Receiver<()> {
        let (reply, receiver) = oneshot::channel();
        let _ = self.tx.send(ActorMessage::Shutdown { reply });
        receiver
    }
}

/// 起一个插件 actor。会等到插件源码载入完成才返回，这样启用插件时源码有问题当场就能报给用户，而不是等到第一次搜索才炸
pub async fn spawn_actor(config: ActorConfig) -> Result<(ActorHandle, JoinHandle<()>), String> {
    let (tx, rx) = mpsc::unbounded_channel();
    let (ready_tx, ready_rx) = oneshot::channel();
    let plugin_id = config.plugin_id.clone();
    let cancel_marks: Arc<Mutex<HashMap<String, u64>>> = Arc::new(Mutex::new(HashMap::new()));
    let actor_marks = cancel_marks.clone();
    let credentials = config.credentials.clone();

    let join = std::thread::Builder::new()
        .name(format!("plugin-{}", plugin_id))
        .spawn(move || actor_thread(config, rx, ready_tx, actor_marks))
        .map_err(|e| format!("创建插件线程失败: {}", e))?;

    match ready_rx.await {
        Ok(Ok(())) => {
            // 源码 eval 通过、module.exports 契约成立的那一刻。排查时这条能把"插件根本没起来"和"起来了但某个方法不对"分开
            crate::dbg_log!("[plugin:{}] 沙箱就绪", plugin_id);
            Ok((
                ActorHandle {
                    tx,
                    cancel_marks,
                    credentials,
                },
                join,
            ))
        }
        Ok(Err(reason)) => {
            // 载入失败时线程会自己排空队列后退出，这里等它收干净再把错误报上去
            let _ = join.join();
            crate::err_log!("[plugin:{}] 沙箱载入失败: {}", plugin_id, reason);
            Err(reason)
        }
        Err(_) => {
            let _ = join.join();
            crate::err_log!("[plugin:{}] 插件线程启动异常", plugin_id);
            Err("插件线程启动异常".to_string())
        }
    }
}

fn actor_thread(
    config: ActorConfig,
    mut rx: mpsc::UnboundedReceiver<ActorMessage>,
    ready: oneshot::Sender<Result<(), String>>,
    cancel_marks: Arc<Mutex<HashMap<String, u64>>>,
) {
    let runtime = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(e) => {
            let _ = ready.send(Err(format!("创建插件运行时失败: {}", e)));
            return;
        }
    };

    runtime.block_on(async move {
        let mut engine = match PluginEngine::load(&config).await {
            Ok(engine) => {
                let _ = ready.send(Ok(()));
                engine
            }
            Err(reason) => {
                let _ = ready.send(Err(reason.clone()));
                // 已经排队的调用不能永久挂起，逐条回错误再退出
                drain_with_error(&mut rx, &reason).await;
                return;
            }
        };

        while let Some(message) = rx.recv().await {
            match message {
                ActorMessage::Call {
                    request,
                    cancel,
                    reply,
                } => {
                    // 作废判定放在取出这一刻，而不是入队时：入队时后面还没发生的调用当然不存在，只有轮到自己了才知道有没有被人取代
                    if let Some(ticket) = cancel {
                        if is_superseded(&cancel_marks, &ticket) {
                            crate::dbg_log!(
                                "[plugin:{}] {} 已被同组更新的调用取代，跳过",
                                config.plugin_id,
                                request.method
                            );
                            let _ = reply.send(Err(SandboxError::Canceled));
                            continue;
                        }
                    }
                    let result = engine.handle_call(&request).await;
                    let _ = reply.send(result);
                }
                ActorMessage::Shutdown { reply } => {
                    let _ = reply.send(());
                    return;
                }
            }
        }
    });
}

async fn drain_with_error(rx: &mut mpsc::UnboundedReceiver<ActorMessage>, reason: &str) {
    rx.close();
    while let Some(message) = rx.recv().await {
        match message {
            ActorMessage::Call { reply, .. } => {
                let _ = reply.send(Err(SandboxError::Load {
                    reason: reason.to_string(),
                }));
            }
            ActorMessage::Shutdown { reply } => {
                let _ = reply.send(());
            }
        }
    }
}

struct PluginEngine {
    plugin_id: String,
    index_js: String,
    runtime: AsyncRuntime,
    context: AsyncContext,
    storage: Arc<PluginStorage>,
    credentials: Arc<PluginCredentials>,
    http: Arc<PluginHttp>,
    /// host.http 在途令牌计数，跟着 actor 走，不随上下文重建换新
    http_in_flight: Arc<AtomicUsize>,
    log_budget: Arc<LogBudget>,
    call_timeout: Duration,
    /// 从 started 起算的毫秒数，超过就中断。interrupt handler 只读它
    deadline: Arc<AtomicU64>,
    started: Instant,
}

impl PluginEngine {
    async fn load(config: &ActorConfig) -> Result<Self, String> {
        let runtime = AsyncRuntime::new().map_err(|e| format!("创建 JS 运行时失败: {}", e))?;
        runtime.set_memory_limit(MEMORY_LIMIT_BYTES).await;
        runtime.set_max_stack_size(MAX_STACK_BYTES).await;

        let deadline = Arc::new(AtomicU64::new(NO_DEADLINE));
        let started = Instant::now();
        let budget = deadline.clone();
        // 这个回调在字节码执行途中被反复调用，只许做常数时间的事：一次 Instant 比较加一次 atomic load，零 IO 零锁
        runtime
            .set_interrupt_handler(Some(Box::new(move || {
                started.elapsed().as_millis() as u64 > budget.load(Ordering::Relaxed)
            })))
            .await;

        let context = AsyncContext::custom::<SandboxIntrinsics>(&runtime)
            .await
            .map_err(|e| format!("创建 JS 上下文失败: {}", e))?;

        let engine = Self {
            plugin_id: config.plugin_id.clone(),
            index_js: config.index_js.clone(),
            runtime,
            context,
            storage: config.storage.clone(),
            credentials: config.credentials.clone(),
            http: config.http.clone(),
            http_in_flight: Arc::new(AtomicUsize::new(0)),
            log_budget: Arc::new(LogBudget::new()),
            call_timeout: config.call_timeout,
            deadline,
            started,
        };
        engine.evaluate_source().await?;
        Ok(engine)
    }

    /// 装 host.*、建 module.exports、eval 插件源码。重建 context 之后也走这条路
    async fn evaluate_source(&self) -> Result<(), String> {
        let deps = HostDeps {
            plugin_id: self.plugin_id.clone(),
            http: self.http.clone(),
            storage: self.storage.clone(),
            http_in_flight: self.http_in_flight.clone(),
            log_budget: self.log_budget.clone(),
        };
        let source = self.index_js.clone();
        // 载入本身也要受超时约束，不然一个顶层死循环能把启用操作卡死
        self.start_run();
        let outcome = tokio::time::timeout(
            self.call_timeout,
            self.context.async_with(async |ctx| {
                host::bootstrap(&ctx, &deps).map_err(|e| format!("注入宿主能力失败: {}", e))?;
                ctx.eval::<(), _>(source)
                    .catch(&ctx)
                    .map_err(|e| format!("插件源码执行失败: {}", plugin_message(e)))?;
                let exports: rquickjs::Value = ctx
                    .globals()
                    .get::<_, rquickjs::Object>("module")
                    .and_then(|module| module.get("exports"))
                    .map_err(|e| format!("读取 module.exports 失败: {}", e))?;
                if !exports.is_object() {
                    return Err("插件没有把接口挂到 module.exports 上".to_string());
                }
                Ok(())
            }),
        )
        .await;
        self.finish_run();

        match outcome {
            Ok(result) => result,
            Err(_) => Err("插件源码载入超时".to_string()),
        }
    }

    /// 一段插件代码开跑之前：设好中断时限，重置日志预算
    fn start_run(&self) {
        let limit = self.started.elapsed().as_millis() as u64 + self.call_timeout.as_millis() as u64;
        self.deadline.store(limit, Ordering::Relaxed);
        self.log_budget.reset();
    }

    /// 跑完之后：撤掉时限，被省略的日志合成一条
    fn finish_run(&self) {
        self.deadline.store(NO_DEADLINE, Ordering::Relaxed);
        let suppressed = self.log_budget.reset();
        if suppressed > 0 {
            crate::dbg_log!("[plugin:{}] 本次另有 {} 条日志超出条数上限，没有记录", self.plugin_id, suppressed);
        }
    }

    async fn handle_call(&mut self, request: &CallRequest) -> Result<Box<RawValue>, SandboxError> {
        let args_json = serde_json::to_string(&request.args).map_err(|e| SandboxError::Internal {
            message: format!("参数序列化失败: {}", e),
        })?;

        self.start_run();
        let outcome = tokio::time::timeout(
            self.call_timeout,
            self.invoke(&request.method, &args_json, request.max_result_bytes),
        )
        .await;
        self.finish_run();

        // 存储与凭证的落盘统一放在调用收尾，插件在循环里写一百次也只写一次盘
        if let Err(e) = self.storage.persist_if_dirty() {
            crate::err_log!("[plugin:{}] 私有存储落盘失败: {}", self.plugin_id, e);
        }
        if let Err(e) = self.credentials.persist_if_dirty() {
            crate::err_log!("[plugin:{}] 凭证落盘失败: {}", self.plugin_id, e);
        }

        match outcome {
            Ok(result) => result,
            Err(_) => {
                // 外层超时说明卡在一个永不落地的 Promise 上，引擎没在跑字节码所以 interrupt 拦不住。丢掉这个 context 换一个干净的，不然那个悬空 Promise 会一直挂着，反复超时会越堆越多
                crate::err_log!("[plugin:{}] 调用超时，重建上下文", self.plugin_id);
                if let Err(e) = self.rebuild_context().await {
                    return Err(SandboxError::Internal {
                        message: format!("超时后重建插件上下文失败: {}", e),
                    });
                }
                Err(SandboxError::Timeout)
            }
        }
    }

    /// 返回值只做两件事：按调用方给的上限判大小，再校验 JSON 语法。不展开成 Value：一串紧凑的 `[0,0,0,...]` 展开后的节点数是字节数的一半，Rust 这边会为它分配出几十倍于原文的内存，而这些数据 Rust 本来就用不着
    async fn invoke(
        &self,
        method: &str,
        args_json: &str,
        max_result_bytes: usize,
    ) -> Result<Box<RawValue>, SandboxError> {
        let method = method.to_string();
        let args_json = args_json.to_string();
        let raw: Result<String, SandboxError> = self
            .context
            .async_with(async |ctx| {
                let invoke: Function = ctx
                    .globals()
                    .get(INVOKE_FN)
                    .map_err(|e| SandboxError::Internal {
                        message: format!("调用分发器丢失: {}", e),
                    })?;
                let promise: rquickjs::promise::Promise = invoke
                    .call((method.as_str(), args_json.as_str()))
                    .catch(&ctx)
                    .map_err(|e| SandboxError::Plugin {
                        message: plugin_message(e),
                    })?;
                promise
                    .into_future::<String>()
                    .await
                    .catch(&ctx)
                    .map_err(|e| SandboxError::Plugin {
                        message: plugin_message(e),
                    })
            })
            .await;

        let raw = raw?;
        if raw.len() > max_result_bytes {
            return Err(SandboxError::Plugin {
                message: format!("返回值超过 {} 字节上限", max_result_bytes),
            });
        }
        RawValue::from_string(raw).map_err(|e| SandboxError::Internal {
            message: format!("插件返回值不是合法 JSON: {}", e),
        })
    }

    /// 只换 context，runtime 与挂在它上面的 interrupt handler 保留（已实测有效）
    async fn rebuild_context(&mut self) -> Result<(), String> {
        self.context = AsyncContext::custom::<SandboxIntrinsics>(&self.runtime)
            .await
            .map_err(|e| format!("重建 JS 上下文失败: {}", e))?;
        self.evaluate_source()
    .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn temp_root(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "hydrogen-plugin-sandbox-{}-{}",
            tag,
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn config(root: &std::path::Path, id: &str, source: &str, timeout_ms: u64) -> ActorConfig {
        let credentials = Arc::new(PluginCredentials::load(root, id));
        let http = Arc::new(
            PluginHttp::new(id, vec!["127.0.0.1".to_string()], vec![], credentials.clone()).unwrap(),
        );
        ActorConfig {
            plugin_id: id.to_string(),
            index_js: source.to_string(),
            http,
            storage: Arc::new(PluginStorage::load(root, id)),
            credentials,
            call_timeout: Duration::from_millis(timeout_ms),
        }
    }

    fn call(method: &str, args: Vec<Value>) -> CallRequest {
        CallRequest {
            method: method.to_string(),
            args,
            max_result_bytes: 1024 * 1024,
        }
    }

    /// 测试里按 Value 断言，生产路径不展开
    fn parsed(raw: impl AsRef<RawValue>) -> Value {
        serde_json::from_str(raw.as_ref().get()).unwrap()
    }

    /// 占住 actor 一段时间的方法。沙箱里没有定时器，只能拿计算量换时间
    const SLOW_SOURCE: &str = r#"
        module.exports = {
          async slow(tag) {
            let x = 0
            for (let i = 0; i < 4000000; i++) x += i
            return { tag, x }
          }
        }
    "#;

    /// 同时在途的 host.http 有上限：一次调用里连发一堆请求，超出的当场被拒，不会各自复制一份请求挂在排队任务上攒出 QuickJS 配额之外的内存。插件换掉全局 JSON 也绕不过去
    #[tokio::test]
    async fn host_http_admission_limits_in_flight_and_size() {
        let root = temp_root("http-admission");
        let source = r#"
            module.exports = {
              async flood() {
                const settled = []
                for (let i = 0; i < 17; i++) {
                  settled.push(host.http({ url: 'http://127.0.0.1:1/' }).then(() => 'ok', e => e.message))
                }
                return await Promise.all(settled)
              },
              async huge() {
                const real = JSON.stringify
                JSON.stringify = () => '{}'
                try {
                  await host.http({ url: 'http://127.0.0.1:1/', body: 'x'.repeat(1024 * 1024 + 1) })
                  return 'sent'
                } catch (e) {
                  return e.message
                } finally {
                  JSON.stringify = real
                }
              }
            }
        "#;
        let (handle, join) = spawn_actor(config(&root, "demo", source, 15_000))
            .await
            .unwrap();

        let flood = parsed(handle.call(call("flood", vec![])).await.unwrap());
        let rejected = flood
            .as_array()
            .unwrap()
            .iter()
            .filter(|message| message.as_str().is_some_and(|m| m.contains("同时进行的请求超过")))
            .count();
        assert_eq!(rejected, 1, "第 17 个请求应当场被拒: {}", flood);

        let huge = parsed(handle.call(call("huge", vec![])).await.unwrap());
        assert!(huge.as_str().is_some_and(|m| m.contains("字符上限")), "换掉 JSON.stringify 绕过了大小准入: {}", huge);

        let _ = handle.shutdown().await;
        join.join().unwrap();
        let _ = std::fs::remove_dir_all(&root);
    }

    /// 插件把 Promise.prototype.constructor 换成会抛的 getter，包装里的 await 会提前抛错返回，JS 以为请求结束了，Rust 那边的任务其实还挂着。在途令牌跟着 Rust 任务走，这一招骗不到名额
    #[tokio::test]
    async fn host_http_in_flight_limit_survives_early_await_exit() {
        let root = temp_root("http-early-exit");
        let source = r#"
            module.exports = {
              async trick() {
                const original = Object.getOwnPropertyDescriptor(Promise.prototype, 'constructor')
                Object.defineProperty(Promise.prototype, 'constructor', {
                  configurable: true,
                  get() { throw new Error('early') }
                })
                const early = []
                for (let i = 0; i < 16; i++) {
                  early.push(host.http({ url: 'http://127.0.0.1:1/' }))
                }
                Object.defineProperty(Promise.prototype, 'constructor', original)
                const last = await host.http({ url: 'http://127.0.0.1:1/' }).then(() => 'ok', e => e.message)
                await Promise.all(early.map(p => p.catch(e => e.message)))
                return last
              }
            }
        "#;
        let (handle, join) = spawn_actor(config(&root, "demo", source, 15_000))
            .await
            .unwrap();

        let last = parsed(handle.call(call("trick", vec![])).await.unwrap());
        assert!(
            last.as_str().is_some_and(|m| m.contains("同时进行的请求超过")),
            "提前退出的 await 把名额还了回去: {}",
            last
        );

        let _ = handle.shutdown().await;
        join.join().unwrap();
        let _ = std::fs::remove_dir_all(&root);
    }

    /// 调用超时会换一个新上下文，但旧上下文发出去的请求还挂在 Rust 那边。名额跟着 actor 走，新上下文不能另开一桶
    #[tokio::test]
    async fn host_http_in_flight_survives_context_rebuild() {
        let root = temp_root("http-rebuild");
        // 收下连接但不回话，让请求一直挂着
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            let held: Vec<_> = listener.incoming().take(16).flatten().collect();
            std::thread::sleep(Duration::from_secs(5));
            drop(held);
        });
        let source = r#"
            module.exports = {
              async hold(url) {
                for (let i = 0; i < 16; i++) host.http({ url }).catch(() => {})
                return new Promise(() => {})
              },
              async probe(url) {
                try {
                  await host.http({ url, timeoutMs: 100 })
                  return 'answered'
                } catch (e) {
                  return e.message
                }
              }
            }
        "#;
        let (handle, join) = spawn_actor(config(&root, "demo", source, 500))
            .await
            .unwrap();
        let url = Value::from(format!("http://127.0.0.1:{}/", port));

        assert_eq!(
            handle.call(call("hold", vec![url.clone()])).await.unwrap_err(),
            SandboxError::Timeout
        );
        let probe = parsed(handle.call(call("probe", vec![url])).await.unwrap());
        assert!(
            probe.as_str().is_some_and(|m| m.contains("同时进行的请求超过")),
            "重建上下文后名额被重新发了一遍: {}",
            probe
        );

        let _ = handle.shutdown().await;
        join.join().unwrap();
        let _ = std::fs::remove_dir_all(&root);
    }

    /// 返回值按调用方给的上限判，超了不往下传；插件还能换掉分发器直接交一串 JSON，判的是这串原文
    #[tokio::test]
    async fn oversized_result_is_rejected() {
        let root = temp_root("result-cap");
        let source = r#"
            module.exports = {
              async big() { return 'x'.repeat(2 * 1024 * 1024) },
              async small() { return [1, 2, 3] }
            }
        "#;
        let (handle, join) = spawn_actor(config(&root, "demo", source, 5_000))
            .await
            .unwrap();

        match handle.call(call("big", vec![])).await.unwrap_err() {
            SandboxError::Plugin { message } => assert!(message.contains("返回值超过"), "{}", message),
            other => panic!("预期 Plugin 错误，实际 {:?}", other),
        }
        // 上限以内原样交回，不经过 Value 再序列化
        assert_eq!(handle.call(call("small", vec![])).await.unwrap().get(), "[1,2,3]");

        let _ = handle.shutdown().await;
        join.join().unwrap();
        let _ = std::fs::remove_dir_all(&root);
    }

    /// 插件抛出的错误文案会进日志、也会交给前端，长度要截住
    #[tokio::test]
    async fn plugin_error_message_is_truncated() {
        let root = temp_root("error-cap");
        let source = "module.exports = { async boom() { throw new Error('x'.repeat(100000)) } }";
        let (handle, join) = spawn_actor(config(&root, "demo", source, 5_000))
            .await
            .unwrap();

        match handle.call(call("boom", vec![])).await.unwrap_err() {
            SandboxError::Plugin { message } => {
                assert!(message.chars().count() <= MAX_PLUGIN_ERROR_CHARS + 1, "{}", message.len())
            }
            other => panic!("预期 Plugin 错误，实际 {:?}", other),
        }

        let _ = handle.shutdown().await;
        join.join().unwrap();
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn later_call_in_same_group_cancels_the_queued_one() {
        let root = temp_root("cancelgroup");
        let (handle, join) = spawn_actor(config(&root, "demo", SLOW_SOURCE, 15_000))
            .await
            .unwrap();

        // 先让一次调用真正开始执行，它已经离开队列，不该被后来的取代
        let running = {
            let handle = handle.clone();
            tokio::spawn(async move {
                handle
                    .call_in_group(call("slow", vec![Value::from("running")]), "stream")
                    .await
            })
        };
        tokio::time::sleep(Duration::from_millis(50)).await;

        // 这两个都还堵在队列里，后发的把先发的顶掉
        let queued = {
            let handle = handle.clone();
            tokio::spawn(async move {
                handle
                    .call_in_group(call("slow", vec![Value::from("queued")]), "stream")
                    .await
            })
        };
        tokio::time::sleep(Duration::from_millis(10)).await;
        let latest = {
            let handle = handle.clone();
            tokio::spawn(async move {
                handle
                    .call_in_group(call("slow", vec![Value::from("latest")]), "stream")
                    .await
            })
        };

        assert_eq!(parsed(running.await.unwrap().unwrap())["tag"], "running");
        assert_eq!(queued.await.unwrap().err(), Some(SandboxError::Canceled));
        assert_eq!(parsed(latest.await.unwrap().unwrap())["tag"], "latest");

        let _ = handle.shutdown().await;
        join.join().unwrap();
        let _ = std::fs::remove_dir_all(&root);
    }

    /// 作废是调用方明确认领的语义：不报组的调用一个都不能少，否则分页拉取这种每页结果都要的场景会被顺手杀掉
    #[tokio::test]
    async fn calls_without_a_group_all_run() {
        let root = temp_root("nogroup");
        let (handle, join) = spawn_actor(config(&root, "demo", SLOW_SOURCE, 15_000))
            .await
            .unwrap();

        let mut tasks = Vec::new();
        for tag in ["a", "b", "c"] {
            let handle = handle.clone();
            tasks.push(tokio::spawn(async move {
                handle.call(call("slow", vec![Value::from(tag)])).await
            }));
        }
        for (task, tag) in tasks.into_iter().zip(["a", "b", "c"]) {
            assert_eq!(parsed(task.await.unwrap().unwrap())["tag"], tag);
        }

        let _ = handle.shutdown().await;
        join.join().unwrap();
        let _ = std::fs::remove_dir_all(&root);
    }

    /// 不同组各排各的队，拿到流地址不该把歌词那次顺带作废
    #[tokio::test]
    async fn groups_do_not_cancel_each_other() {
        let root = temp_root("twogroups");
        let (handle, join) = spawn_actor(config(&root, "demo", SLOW_SOURCE, 15_000))
            .await
            .unwrap();

        let stream = {
            let handle = handle.clone();
            tokio::spawn(async move {
                handle
                    .call_in_group(call("slow", vec![Value::from("stream")]), "stream")
                    .await
            })
        };
        let lyric = {
            let handle = handle.clone();
            tokio::spawn(async move {
                handle
                    .call_in_group(call("slow", vec![Value::from("lyric")]), "lyric")
                    .await
            })
        };

        assert_eq!(parsed(stream.await.unwrap().unwrap())["tag"], "stream");
        assert_eq!(parsed(lyric.await.unwrap().unwrap())["tag"], "lyric");

        let _ = handle.shutdown().await;
        join.join().unwrap();
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn round_trips_a_call() {
        let root = temp_root("echo");
        let source = r#"
            module.exports = {
              async echo(a, b) { return { joined: a + '|' + b, count: 2 } }
            }
        "#;
        let (handle, join) = spawn_actor(config(&root, "demo", source, 5_000))
            .await
            .unwrap();

        let result = parsed(
            handle
                .call(call("echo", vec![Value::from("x"), Value::from("y")]))
                .await
                .unwrap(),
        );
        assert_eq!(result["joined"], "x|y");
        assert_eq!(result["count"], 2);

        let _ = handle.shutdown().await;
        join.join().unwrap();
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn load_failure_is_reported_at_spawn() {
        let root = temp_root("badsource");
        let err = spawn_actor(config(&root, "demo", "this is not valid javascript {{{", 5_000))
            .await
            .unwrap_err();
        assert!(err.contains("插件源码执行失败"), "{}", err);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn missing_exports_is_load_failure() {
        let root = temp_root("noexports");
        let err = spawn_actor(config(&root, "demo", "globalThis.module = null", 5_000))
            .await
            .unwrap_err();
        assert!(err.contains("module.exports"), "{}", err);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn unknown_method_reports_plugin_error() {
        let root = temp_root("nomethod");
        let (handle, join) = spawn_actor(config(&root, "demo", "module.exports = {}", 5_000))
            .await
            .unwrap();
        let err = handle.call(call("search", vec![])).await.unwrap_err();
        match err {
            SandboxError::Plugin { message } => {
                assert!(message.contains("search"), "{}", message)
            }
            other => panic!("预期 Plugin 错误，实际 {:?}", other),
        }
        let _ = handle.shutdown().await;
        join.join().unwrap();
        let _ = std::fs::remove_dir_all(&root);
    }

    /// 纯 CPU 死循环，靠 interrupt handler 掐
    #[tokio::test]
    async fn busy_loop_is_interrupted() {
        let root = temp_root("busy");
        let source = "module.exports = { async spin() { let n = 0; while (true) { n++ } } }";
        let (handle, join) = spawn_actor(config(&root, "demo", source, 300))
            .await
            .unwrap();

        let err = handle.call(call("spin", vec![])).await.unwrap_err();
        assert!(matches!(err, SandboxError::Plugin { .. }), "{:?}", err);

        // 掐完之后 actor 还能干活
        let _ = handle.shutdown().await;
        join.join().unwrap();
        let _ = std::fs::remove_dir_all(&root);
    }

    /// 永不 resolve 的 Promise，interrupt 拦不住（引擎没在跑字节码），靠外层超时
    #[tokio::test]
    async fn hanging_promise_times_out_and_actor_recovers() {
        let root = temp_root("hang");
        let source = r#"
            module.exports = {
              async hang() { return new Promise(() => {}) },
              async ping() { return 'pong' }
            }
        "#;
        let (handle, join) = spawn_actor(config(&root, "demo", source, 300))
            .await
            .unwrap();

        assert_eq!(handle.call(call("hang", vec![])).await.unwrap_err(), SandboxError::Timeout);
        // 重建 context 之后照样能用，这是"超时不至于把插件搞死"的关键
        assert_eq!(handle.call(call("ping", vec![])).await.unwrap().get(), "\"pong\"");

        let _ = handle.shutdown().await;
        join.join().unwrap();
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn memory_limit_keeps_actor_usable() {
        let root = temp_root("memory");
        let source = r#"
            module.exports = {
              async hog() { const a = []; for (;;) { a.push({ pad: 'xxxxxxxxxxxxxxxxxxxx' }) } },
              async ping() { return 'pong' }
            }
        "#;
        let (handle, join) = spawn_actor(config(&root, "demo", source, 30_000))
            .await
            .unwrap();

        let err = handle.call(call("hog", vec![])).await.unwrap_err();
        assert!(matches!(err, SandboxError::Plugin { .. }), "{:?}", err);
        // 内存超限走 QuickJS 自己的错误路径，不需要重建，actor 直接可用
        assert_eq!(handle.call(call("ping", vec![])).await.unwrap().get(), "\"pong\"");

        let _ = handle.shutdown().await;
        join.join().unwrap();
        let _ = std::fs::remove_dir_all(&root);
    }

    /// host.crypto 在沙箱里可用，且算出来跟 Rust 侧一致
    #[tokio::test]
    async fn host_crypto_is_reachable_from_plugin() {
        let root = temp_root("crypto");
        let source = r#"
            module.exports = {
              async digest(text) { return host.crypto.md5(text) }
            }
        "#;
        let (handle, join) = spawn_actor(config(&root, "demo", source, 5_000))
            .await
            .unwrap();
        let result = handle
            .call(call("digest", vec![Value::from("")]))
            .await
            .unwrap();
        assert_eq!(parsed(result), Value::from("d41d8cd98f00b204e9800998ecf8427e"));
        let _ = handle.shutdown().await;
        join.join().unwrap();
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn host_crypto_sha1_is_reachable_from_plugin() {
        let root = temp_root("crypto-sha1");
        let source = r#"
            module.exports = {
              async digest(text) { return host.crypto.sha1(text) }
            }
        "#;
        let (handle, join) = spawn_actor(config(&root, "demo", source, 5_000))
            .await
            .unwrap();
        let result = handle
            .call(call("digest", vec![Value::from("abc")]))
            .await
            .unwrap();
        assert_eq!(parsed(result), Value::from("a9993e364706816aba3e25717850c26c9cd0d89d"));
        let _ = handle.shutdown().await;
        join.join().unwrap();
        let _ = std::fs::remove_dir_all(&root);
    }

    /// 超时类别要一路走到插件手里：JS 侧 catch 到的 error.code === 'timeout'
    #[tokio::test]
    async fn http_timeout_code_reaches_plugin() {
        let root = temp_root("http-timeout");
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            let held: Vec<_> = listener.incoming().take(1).flatten().collect();
            std::thread::sleep(Duration::from_secs(3));
            drop(held);
        });
        let source = r#"
            module.exports = {
              async poll(url) {
                try {
                  await host.http({ url, timeoutMs: 200 })
                  return 'answered'
                } catch (error) {
                  return error.code === undefined ? 'other: ' + error.message : error.code
                }
              }
            }
        "#;
        let (handle, join) = spawn_actor(config(&root, "demo", source, 5_000))
            .await
            .unwrap();
        let result = handle
            .call(call("poll", vec![Value::from(format!("http://127.0.0.1:{}/poll", port))]))
            .await
            .unwrap();
        assert_eq!(parsed(result), Value::from("timeout"));
        let _ = handle.shutdown().await;
        join.join().unwrap();
        let _ = std::fs::remove_dir_all(&root);
    }

    /// 危险能力在沙箱里必须不存在
    #[tokio::test]
    async fn dangerous_globals_are_absent_in_sandbox() {
        let root = temp_root("globals");
        let source = r#"
            module.exports = {
              async probe() {
                return ['fetch','XMLHttpRequest','WebSocket','setTimeout','setInterval','require','process','Proxy']
                  .filter(n => typeof globalThis[n] !== 'undefined')
              }
            }
        "#;
        let (handle, join) = spawn_actor(config(&root, "demo", source, 5_000))
            .await
            .unwrap();
        let present = parsed(handle.call(call("probe", vec![])).await.unwrap());
        assert_eq!(present, Value::Array(vec![]), "沙箱里出现了不该有的能力");
        let _ = handle.shutdown().await;
        join.join().unwrap();
        let _ = std::fs::remove_dir_all(&root);
    }

    /// 存储改动在调用收尾落盘，下一个 actor 读得到
    #[tokio::test]
    async fn storage_persists_after_call() {
        let root = temp_root("storagepersist");
        let source = r#"
            module.exports = { async save(v) { host.storage.set('k', v); return null } }
        "#;
        let (handle, join) = spawn_actor(config(&root, "demo", source, 5_000))
            .await
            .unwrap();
        handle
            .call(call("save", vec![Value::from("kept")]))
            .await
            .unwrap();
        let _ = handle.shutdown().await;
        join.join().unwrap();

        assert_eq!(
            PluginStorage::load(&root, "demo").get("k").as_deref(),
            Some("kept")
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    /// 两个插件各跑各的线程，一个在忙不该挡住另一个
    #[tokio::test]
    async fn plugins_do_not_block_each_other() {
        let root = temp_root("parallel");
        let busy = "module.exports = { async spin() { let n = 0; while (true) { n++ } } }";
        let quick = "module.exports = { async ping() { return 'pong' } }";
        let (busy_handle, busy_join) = spawn_actor(config(&root, "busy", busy, 2_000))
            .await
            .unwrap();
        let (quick_handle, quick_join) = spawn_actor(config(&root, "quick", quick, 2_000))
            .await
            .unwrap();

        let spinning = tokio::spawn(async move { busy_handle.call(call("spin", vec![])).await });
        // busy 那边正卡着，这边必须照常返回
        assert_eq!(quick_handle.call(call("ping", vec![])).await.unwrap().get(), "\"pong\"");

        let _ = spinning.await;
        let _ = quick_handle.shutdown().await;
        quick_join.join().unwrap();
        busy_join.join().unwrap();
        let _ = std::fs::remove_dir_all(&root);
    }
}
