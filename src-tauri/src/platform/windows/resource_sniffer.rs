// 给一个 WebView 挂上资源嗅探：页面自己发出的每一个请求连同响应元信息记一笔。
//
// 这是"外链解析"那条路的核心。页面能把视频播给用户，说明地址一定被某个请求拿到了；与其自己去复刻各家的签名算法（那等于把平台代码请回本体），不如让页面自己跑，我们在旁边听它发了什么。宿主全程不需要知道对面是哪个站。
//
// 挂的是 WebResourceResponseReceived 而不是 WebResourceRequested：后者在请求阶段触发，拿不到 Content-Type 和 Content-Length，而判断"这是不是视频、有多大"全靠这两个。只读不改，不碰请求也不碰响应。
use std::sync::{Arc, Mutex};

use webview2_com::Microsoft::Web::WebView2::Win32::{
    ICoreWebView2, ICoreWebView2HttpRequestHeaders, ICoreWebView2HttpResponseHeaders,
    ICoreWebView2_2, ICoreWebView2_8,
};
use webview2_com::{take_pwstr, WebResourceResponseReceivedEventHandler};
// 这个文件统一用 windows-core 0.61（webview2-com 绑的那版），别混进项目其余地方用的 0.58，两者的 PCWSTR/PWSTR 是不同类型，混用编译期就炸
use windows_core_61::{Interface, BOOL, HSTRING, PCWSTR, PWSTR};

/// 一次嗅探最多收下多少个请求。正常的视频页 8 秒内几十到几百个，上限防的是页面拿请求洪泛撑爆主程序内存
const MAX_SNIFFED_REQUESTS: usize = 2_000;
/// 收下的请求合计占多少字节（地址、请求头、类型）。签名地址加一整套请求头一条也就几 KB
const MAX_SNIFF_BYTES: usize = 8 * 1024 * 1024;

/// 页面发出的一次请求及其响应元信息
#[derive(Debug, Clone)]
pub struct SniffedRequest {
    pub url: String,
    /// 页面自己带的请求头（referer、UA、cookie 这些）。原样复用就能把资源取回来，不必让用户再配一遍。注意里面可能有凭证，不许出 Rust
    pub headers: Vec<(String, String)>,
    /// 响应的 Content-Type，判断是不是媒体的主要依据（比后缀通用）
    pub content_type: String,
    /// 响应的 Content-Length。分块传输时没有，所以是可空的
    pub content_length: Option<u64>,
}

impl SniffedRequest {
    fn byte_size(&self) -> usize {
        self.url.len()
            + self.content_type.len()
            + self
                .headers
                .iter()
                .map(|(name, value)| name.len() + value.len())
                .sum::<usize>()
    }
}

/// 一次嗅探收下的请求。页面发多少请求由页面说了算，所以收集本身要有预算，满了之后来的只计数不收
#[derive(Default)]
pub struct SniffLog {
    pub requests: Vec<SniffedRequest>,
    bytes: usize,
    /// 预算用完之后没收的请求个数
    pub dropped: usize,
}

impl SniffLog {
    fn is_full(&self) -> bool {
        self.requests.len() >= MAX_SNIFFED_REQUESTS || self.bytes >= MAX_SNIFF_BYTES
    }

    fn record(&mut self, request: SniffedRequest) {
        let size = request.byte_size();
        if self.is_full() || self.bytes + size > MAX_SNIFF_BYTES {
            self.dropped += 1;
            return;
        }
        self.bytes += size;
        self.requests.push(request);
    }
}

/// 收集槽。跨线程共享：事件回调在 WebView 的 UI 线程上跑，读取方在别处
pub type SniffSink = Arc<Mutex<SniffLog>>;

/// 要塞进浏览器的登录态。domain 由调用方按凭证配置算好，这里不做域名判断，给谁注入是上层的安全决定，这一层只负责执行
pub struct CookieInjection {
    pub domain: String,
    pub pairs: Vec<(String, String)>,
}

/// 把嗅探挂到这个窗口的 WebView 上，顺带把登录态塞进去。with_webview 是异步派发到 WebView 所属线程的，所以挂载结果只能落日志，拿不回来
pub fn attach(
    window: &tauri::WebviewWindow,
    sink: SniffSink,
    cookies: Option<CookieInjection>,
) -> Result<(), String> {
    window
        .with_webview(move |platform_webview| {
            let controller = platform_webview.controller();
            if let Err(e) = install(controller.clone(), sink) {
                crate::err_log!("[sniffer] 资源嗅探挂载失败: {}", e);
            }
            if let Some(injection) = cookies {
                if let Err(e) = inject_cookies(controller, &injection) {
                    crate::err_log!("[sniffer] 登录态注入失败: {}", e);
                }
            }
        })
        .map_err(|e| format!("派发到 WebView 线程失败: {}", e))
}

/// 逐条写进浏览器的 cookie 存储。页面随后自己发请求时就带着登录态了，不用我们去改写任何请求
fn inject_cookies(
    controller: webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Controller,
    injection: &CookieInjection,
) -> Result<(), String> {
    let webview: ICoreWebView2 = unsafe {
        controller
            .CoreWebView2()
            .map_err(|e| format!("取 WebView 失败: {}", e))?
    };
    let webview2: ICoreWebView2_2 = webview
        .cast()
        .map_err(|e| format!("这个 WebView2 版本不支持 cookie 管理: {}", e))?;
    let manager = unsafe {
        webview2
            .CookieManager()
            .map_err(|e| format!("取 cookie 管理器失败: {}", e))?
    };
    // 域名前面带点表示连子域一起覆盖：登录态配在 example.com 上，页面向 api.example.com 发请求时也得带上，否则等于没登录
    let domain = HSTRING::from(format!(".{}", injection.domain.trim_start_matches('.')));
    let path = HSTRING::from("/");
    for (name, value) in &injection.pairs {
        let name_w = HSTRING::from(name.as_str());
        let value_w = HSTRING::from(value.as_str());
        unsafe {
            match manager.CreateCookie(
                PCWSTR(name_w.as_ptr()),
                PCWSTR(value_w.as_ptr()),
                PCWSTR(domain.as_ptr()),
                PCWSTR(path.as_ptr()),
            ) {
                Ok(cookie) => {
                    if let Err(e) = manager.AddOrUpdateCookie(&cookie) {
                        crate::err_log!("[sniffer] 写入 cookie {} 失败: {}", name, e);
                    }
                }
                Err(e) => crate::err_log!("[sniffer] 构造 cookie {} 失败: {}", name, e),
            }
        }
    }
    Ok(())
}

fn install(
    controller: webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Controller,
    sink: SniffSink,
) -> Result<(), String> {
    let webview: ICoreWebView2 = unsafe {
        controller
            .CoreWebView2()
            .map_err(|e| format!("取 WebView 失败: {}", e))?
    };

    // 窗口虽然不可见，页面里的视频照样会自动播出声。静音整个 WebView，避免后台解析时突然出声。接口拿不到就只能作罢，不为这个中断解析
    unsafe {
        match webview.cast::<ICoreWebView2_8>() {
            Ok(audio) => {
                if let Err(e) = audio.SetIsMuted(true) {
                    crate::err_log!("[sniffer] 静音失败: {}", e);
                }
            }
            Err(e) => crate::err_log!("[sniffer] 这个 WebView2 版本不支持静音: {}", e),
        }
    }

    let webview2: ICoreWebView2_2 = webview
        .cast()
        .map_err(|e| format!("这个 WebView2 版本不支持响应监听: {}", e))?;

    unsafe {
        let mut token = Default::default();
        webview2
            .add_WebResourceResponseReceived(
                &WebResourceResponseReceivedEventHandler::create(Box::new(move |_, args| {
                    let Some(args) = args else {
                        return Ok(());
                    };
                    // 满了就不再去读地址和头，读出来也收不下
                    if let Ok(mut slot) = sink.lock() {
                        if slot.is_full() {
                            slot.dropped += 1;
                            return Ok(());
                        }
                    }
                    let request = args.Request()?;
                    let mut url = PWSTR::null();
                    request.Uri(&mut url as *mut PWSTR)?;
                    let url_text = take_pwstr(url);
                    if url_text.is_empty() {
                        return Ok(());
                    }

                    let headers = request
                        .Headers()
                        .map(|collection| read_request_headers(&collection))
                        .unwrap_or_default();

                    let (content_type, content_length) = match args.Response() {
                        Ok(response) => match response.Headers() {
                            Ok(collection) => {
                                // 分段取流时 Content-Length 只是这一段的大小，整个文件多大要看 Content-Range 斜杠后面那个数
                                let total = header_value(&collection, "content-range")
                                    .and_then(|v| total_from_content_range(&v))
                                    .or_else(|| {
                                        header_value(&collection, "content-length")
                                            .and_then(|v| v.trim().parse::<u64>().ok())
                                    });
                                (
                                    header_value(&collection, "content-type").unwrap_or_default(),
                                    total,
                                )
                            }
                            Err(_) => (String::new(), None),
                        },
                        Err(_) => (String::new(), None),
                    };

                    if let Ok(mut slot) = sink.lock() {
                        slot.record(SniffedRequest {
                            url: url_text,
                            headers,
                            content_type,
                            content_length,
                        });
                    }
                    Ok(())
                })),
                &mut token,
            )
            .map_err(|e| format!("注册响应监听失败: {}", e))?;
    }
    Ok(())
}

/// `bytes 0-1023/45678901` 里的总长度。`*` 表示总长未知，那就拿不到
fn total_from_content_range(value: &str) -> Option<u64> {
    value.rsplit('/').next()?.trim().parse().ok()
}

/// 单个响应头。不存在时返回 None 而不是空串，好和"存在但为空"分开
fn header_value(headers: &ICoreWebView2HttpResponseHeaders, name: &str) -> Option<String> {
    let wide = HSTRING::from(name);
    unsafe {
        let mut exists = BOOL::default();
        headers
            .Contains(PCWSTR(wide.as_ptr()), &mut exists as *mut BOOL)
            .ok()?;
        if !exists.as_bool() {
            return None;
        }
        let mut value = PWSTR::null();
        headers
            .GetHeader(PCWSTR(wide.as_ptr()), &mut value as *mut PWSTR)
            .ok()?;
        Some(take_pwstr(value))
    }
}

fn read_request_headers(headers: &ICoreWebView2HttpRequestHeaders) -> Vec<(String, String)> {
    let mut result = Vec::new();
    unsafe {
        let Ok(iterator) = headers.GetIterator() else {
            return result;
        };
        // HasCurrentHeader / MoveNext 都是输出参数形式，结果写进 BOOL 而不是返回值。取不到就当到头，别把出错当成"还有下一条"，那会空转
        loop {
            let mut has_current = BOOL::default();
            if iterator
                .HasCurrentHeader(&mut has_current as *mut BOOL)
                .is_err()
                || !has_current.as_bool()
            {
                break;
            }
            let mut name = PWSTR::null();
            let mut value = PWSTR::null();
            if iterator
                .GetCurrentHeader(&mut name as *mut PWSTR, &mut value as *mut PWSTR)
                .is_ok()
            {
                // 两个都先接管下来，名字为空时值也得释放
                let name_text = take_pwstr(name);
                let value_text = take_pwstr(value);
                if !name_text.is_empty() {
                    result.push((name_text, value_text));
                }
            }
            let mut has_next = BOOL::default();
            if iterator.MoveNext(&mut has_next as *mut BOOL).is_err() || !has_next.as_bool() {
                break;
            }
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(url: String, header_value: String) -> SniffedRequest {
        SniffedRequest {
            url,
            headers: vec![("Referer".to_string(), header_value)],
            content_type: "video/mp4".to_string(),
            content_length: None,
        }
    }

    #[test]
    fn sniff_log_stops_at_the_request_limit() {
        let mut log = SniffLog::default();
        for i in 0..(MAX_SNIFFED_REQUESTS + 5) {
            log.record(request(format!("https://a.example/{}", i), String::new()));
        }
        assert_eq!(log.requests.len(), MAX_SNIFFED_REQUESTS);
        assert_eq!(log.dropped, 5);
        assert!(log.is_full());
    }

    #[test]
    fn sniff_log_stops_at_the_byte_limit() {
        let mut log = SniffLog::default();
        let big = "x".repeat(MAX_SNIFF_BYTES / 4);
        for i in 0..6 {
            log.record(request(format!("https://a.example/{}", i), big.clone()));
        }
        assert_eq!(log.requests.len(), 3);
        assert_eq!(log.dropped, 3);
        assert!(log.bytes <= MAX_SNIFF_BYTES);
    }
}
