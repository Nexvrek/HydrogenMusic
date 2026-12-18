// 外链视频嗅探：抓页面，找出里面的视频地址。
//
// 只做通用扫描，不认识任何具体平台。这是法务隔离的边界，判据是本体那条老规矩：如果这段代码知道某个具体平台叫什么、接口长什么样，它就不该在本体里。所以这里的代价是明确的：分片流 + 接口签名的站点扫不出可用地址，这不是 bug。
//
// 凭证每跳重新取（见 fetch_following_redirects）。reqwest 跟随重定向时不会自动剥掉自定义请求头，照着默认行为走会把 cookie 送给重定向目标，所以这里自己跟随。

use std::collections::HashMap;
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use reqwest::Url;
use serde::{Deserialize, Serialize};
use tauri::{Emitter, Manager};

use crate::commands::files::{choose_available_path, read_download_dir, sanitize_download_filename};
use crate::download_credentials::DownloadCredentials;
use crate::hls;
use crate::paths::AppPaths;
use crate::settings::SettingsState;

/// 页面体积上限。扫的是 HTML 文本，正常页面几百 KB，给到 8 MB 已经很宽
const MAX_HTML_BYTES: usize = 8 * 1024 * 1024;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_REDIRECTS: usize = 10;
/// 单次嗅探最多返回多少候选。页面里同一个视频常有几十种清晰度变体，给用户看不过来
const MAX_CANDIDATES: usize = 40;
/// 扫静态页面时拼绝对地址的总工作量，按每次拼接的长度上界累计。与 HLS 清单的展开额度同一个量级
const MAX_SCAN_JOIN_BYTES: usize = 32 * 1024 * 1024;

/// 不带 UA 的请求会被相当多的站直接 403（实测 w3schools 就是），不设等于功能废掉一半。应用内嵌的本来就是 Chromium，报一个对应的 UA 不算伪装；要改的话在高级选项里给那个域配一条 User-Agent 就会覆盖掉这个默认值
const DEFAULT_USER_AGENT: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

/// 认得的视频后缀。m3u8 是分片清单，要走合流；其余是单文件直链。m4s 是 MPEG-DASH 的标准分片后缀（任何用 DASH 的站都这么命名），收它属于支持标准格式，不是针对哪个站
const VIDEO_EXTENSIONS: &[(&str, CandidateKind)] = &[
    (".mp4", CandidateKind::File),
    (".webm", CandidateKind::File),
    (".mkv", CandidateKind::File),
    (".mov", CandidateKind::File),
    (".m4v", CandidateKind::File),
    (".m4s", CandidateKind::File),
    (".m3u8", CandidateKind::Hls),
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CandidateKind {
    /// 单文件直链，下下来就能用
    File,
    /// HLS 分片清单，需要合流成单文件
    Hls,
}

// 带了 f64 就没法 Eq（浮点没有全序），PartialEq 足够测试用
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoCandidate {
    pub url: String,
    pub kind: CandidateKind,
    /// 给用户看的短名，取路径最后一段
    pub label: String,
    /// 地址所在的域。用户不关心，不进界面，只用来写日志
    #[serde(skip)]
    pub host: String,
    /// 字节数。嗅探能从响应头拿到，静态抓取拿不到
    pub size: Option<u64>,
    /// 上面那个是算出来的不是量出来的。分片清单没有总长度，只能拿码率乘时长估，跟实际能差不少，界面上要说清楚是"约"
    pub size_estimated: bool,
    /// 画面尺寸，解容器得来，用来区分同一视频的不同档位
    pub width: Option<u32>,
    pub height: Option<u32>,
    /// 帧率。60fps 与 30fps 值得在挑之前就看见
    pub fps: Option<f64>,
    /// 时长。分片流的头里没有总时长，那就不给，别显示一个错的
    pub duration_secs: Option<f64>,
}

/// 嗅探时页面自己带的请求头，按地址存着给下载复用。
///
/// 防盗链的站要求特定的 referer、UA 甚至 cookie 才给资源，页面本来就带对了，抄下来比让用户自己去翻 F12 靠谱得多。
/// 只在 Rust 侧存：头里可能有凭证，出了这层就是把凭证送进渲染进程。
/// 签名地址本来就短命，存久了也没用，过期直接丢
pub struct SniffedHeaders {
    entries: Mutex<HashMap<String, (Instant, PageHeaders)>>,
}

/// 嗅探抄下来的一套页面头，连同它当初是跟着哪个地址抄的。出处必须跟着头一起走：展开变体、跟跳转、拉分片时请求的地址一路在变，拿"这次请求从哪开始"当出处的话，换到变体地址那一刻出处就丢了，凭证类的头会被当成同源带过去
#[derive(Clone, Default)]
struct PageHeaders {
    origin: Option<Url>,
    headers: Vec<(String, String)>,
}

impl PageHeaders {
    fn new(origin: Url, headers: Vec<(String, String)>) -> Self {
        Self {
            origin: Some(origin),
            headers,
        }
    }

    fn is_empty(&self) -> bool {
        self.headers.is_empty()
    }

    /// 发往 target 的那一份。Cookie、Authorization 只回出处那个 host 与端口，referer、UA 这类防盗链头照常带
    fn for_target(&self, target: &Url) -> Vec<(String, String)> {
        let same_origin = self.origin.as_ref().is_some_and(|origin| {
            origin.host_str() == target.host_str()
                && origin.port_or_known_default() == target.port_or_known_default()
        });
        self.headers
            .iter()
            .filter(|(name, _)| {
                same_origin || !CREDENTIAL_HEADERS.contains(&name.to_ascii_lowercase().as_str())
            })
            .cloned()
            .collect()
    }

    /// 多带一个头（分片的 Range），出处不变
    fn with_header(&self, name: &str, value: String) -> Self {
        let mut next = self.clone();
        next.headers.push((name.to_string(), value));
        next
    }
}

/// 这些头由我们自己的 HTTP 栈决定，抄过去只会打架
const HEADERS_NOT_WORTH_COPYING: &[&str] = &[
    "host",
    "content-length",
    "connection",
    "accept-encoding",
    "range",
    "if-range",
    "sec-fetch-dest",
    "sec-fetch-mode",
    "sec-fetch-site",
];

impl SniffedHeaders {
    pub fn new() -> Self {
        Self {
            entries: Mutex::new(HashMap::new()),
        }
    }

    /// 嗅探到一条请求时记下它带的头，出处就是这条请求的地址
    fn remember(&self, url: &str, headers: Vec<(String, String)>) {
        let Ok(origin) = Url::parse(url) else {
            return;
        };
        let kept: Vec<(String, String)> = headers
            .into_iter()
            .filter(|(name, _)| {
                let lower = name.to_ascii_lowercase();
                !HEADERS_NOT_WORTH_COPYING.contains(&lower.as_str())
            })
            .collect();
        self.remember_page_headers(url, PageHeaders::new(origin, kept));
    }

    /// 让另一个地址（展开出来的变体）沿用同一套头，出处保持不变
    fn remember_page_headers(&self, url: &str, headers: PageHeaders) {
        if headers.is_empty() {
            return;
        }
        if let Ok(mut entries) = self.entries.lock() {
            // 顺手清掉过期的，省得这张表只进不出
            entries.retain(|_, (at, _)| at.elapsed() < SNIFFED_HEADER_TTL);
            // 过期时间管不住条数：连着解析很多页时，挤掉最早记下的
            while entries.len() >= MAX_SNIFFED_HEADER_ENTRIES && !entries.contains_key(url) {
                let Some(oldest) = entries
                    .iter()
                    .min_by_key(|(_, (at, _))| *at)
                    .map(|(key, _)| key.clone())
                else {
                    break;
                };
                entries.remove(&oldest);
            }
            entries.insert(url.to_string(), (Instant::now(), headers));
        }
    }

    fn take(&self, url: &str) -> PageHeaders {
        let Ok(entries) = self.entries.lock() else {
            return PageHeaders::default();
        };
        match entries.get(url) {
            Some((at, headers)) if at.elapsed() < SNIFFED_HEADER_TTL => headers.clone(),
            _ => PageHeaders::default(),
        }
    }
}

/// 页面头里代表身份的几个。页面是对自己那个 host 带的它们，只能回到同一个 host
const CREDENTIAL_HEADERS: &[&str] = &["cookie", "authorization", "proxy-authorization"];

/// 页面请求头的保留时长。签名地址本身就活不长，留久了没意义
const SNIFFED_HEADER_TTL: Duration = Duration::from_secs(20 * 60);
/// 最多同时记着多少个地址的页面头。一次解析最多留 MAX_CANDIDATES 个候选，这个数够连着解析好几页
const MAX_SNIFFED_HEADER_ENTRIES: usize = 256;

/// 按响应类型判断这是不是我们要的东西。
///
/// 纯音频直接丢掉：离线 MV 只用画面（播放时全程静音），给用户一条音轨毫无意义。
/// 判据是"这个响应有没有画面"，对任何站一视同仁，不认识具体平台。
/// 类型说不清的（application/octet-stream 之类）退回看后缀，仍然认不出就不收
fn classify_sniffed(content_type: &str, url: &Url) -> Option<CandidateKind> {
    let main = content_type
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    if main.starts_with("audio/") {
        return None;
    }
    classify_by_content_type(&main).or_else(|| classify_by_extension(url))
}

/// 把 `a=1; b=2` 这样的 Cookie 头拆成键值对。这是 HTTP 的标准格式，跟是哪个站没关系
fn parse_cookie_header(value: &str) -> Vec<(String, String)> {
    value
        .split(';')
        .filter_map(|pair| {
            let mut parts = pair.splitn(2, '=');
            let name = parts.next()?.trim();
            let value = parts.next()?.trim();
            if name.is_empty() || value.is_empty() {
                return None;
            }
            Some((name.to_string(), value.to_string()))
        })
        .collect()
}

/// 这次嗅探该不该带登录态、带哪个域的。
///
/// 只取这个地址自己匹配到的那条配置：给 example.com 配的凭证，访问 evil.com 时一个字节都不会带过去。域名匹配复用凭证库那套（相等或子域），跨域丢弃已有测试钉住
fn cookie_injection_for(
    url: &Url,
    credentials: &DownloadCredentials,
) -> Option<crate::platform::CookieInjection> {
    let domain = credentials.matched_domain(url)?;
    let pairs: Vec<(String, String)> = credentials
        .headers_for(url)
        .iter()
        .filter(|header| header.name.eq_ignore_ascii_case("cookie"))
        .flat_map(|header| parse_cookie_header(&header.value))
        .collect();
    if pairs.is_empty() {
        return None;
    }
    Some(crate::platform::CookieInjection { domain, pairs })
}

/// 探测画面用的抓取量。ISO BMFF 的 moov 在开头时，轨道信息全在前面这一小段里
const PROBE_HEAD_BYTES: u64 = 256 * 1024;

/// 取文件头解容器，拿到"有没有画面 + 多大 + 多长"。
///
/// `Content-Type` 靠不住：CDN 经常按统一配置回 `video/mp4` 或 `application/octet-stream`，跟里面装的是什么无关。所以直接读容器结构。
///
/// 解析的是 ISO BMFF（mp4/m4s/mov 这一系列）的标准结构，不认识任何站点。返回 None = 没法判断（不是这个容器、moov 不在开头、请求失败），这时候不丢弃：宁可多列一条让用户自己看，也不能把可用的东西判死
async fn probe_media_head(
    url: &Url,
    credentials: &DownloadCredentials,
    page_headers: &PageHeaders,
) -> Option<ContainerInfo> {
    let client = client().ok()?;
    let mut request = client
        .get(url.clone())
        .header(reqwest::header::RANGE, format!("bytes=0-{}", PROBE_HEAD_BYTES - 1));
    for (name, value) in page_headers.for_target(url) {
        request = request.header(name, value);
    }
    for header in credentials.headers_for(url) {
        request = request.header(&header.name, &header.value);
    }
    let response = request.send().await.ok()?;
    if !response.status().is_success() {
        return None;
    }
    let head = read_head(response, PROBE_HEAD_BYTES).await?;
    probe_container(&head)
}

/// 最多读 limit 字节就停。Range 只是请求意图：服务端不理它、回 200 加整个视频的话，照 bytes() 读会把整个文件收进内存，而这时用户还只是在看候选列表
async fn read_head(mut response: reqwest::Response, limit: u64) -> Option<Vec<u8>> {
    let limit = limit as usize;
    let mut head: Vec<u8> = Vec::new();
    while head.len() < limit {
        let Some(chunk) = response.chunk().await.ok()? else {
            break;
        };
        let room = limit - head.len();
        head.extend_from_slice(&chunk[..chunk.len().min(room)]);
    }
    Some(head)
}

/// 从容器头里解出来的东西。给用户看的分辨率、帧率、时长都来自这里
#[derive(Debug, Default, PartialEq)]
struct ContainerInfo {
    /// 每条轨道的 handler type（vide / soun / …）
    handlers: Vec<[u8; 4]>,
    /// 视频轨的像素尺寸与帧率
    width: Option<u32>,
    height: Option<u32>,
    fps: Option<f64>,
    /// 总时长。分片流的 init segment 里这个字段通常是 0，那就当没有
    duration_secs: Option<f64>,
    /// 下面三个只用来写日志和补数：帧率是 timescale / sample_delta 算的，算不出来时得知道是哪一头缺了，不然只能靠猜
    timescale: Option<u32>,
    sample_delta: Option<u32>,
    video_track_id: Option<u32>,
}

impl ContainerInfo {
    fn has_video(&self) -> bool {
        self.handlers.iter().any(|k| k == b"vide")
    }
}

/// 单条轨道解出来的东西。帧率要靠时间刻度和每帧时长两个字段凑
#[derive(Debug, Default)]
struct TrackInfo {
    id: Option<u32>,
    handler: Option<[u8; 4]>,
    width: Option<u32>,
    height: Option<u32>,
    /// mdhd 的时间刻度：每秒多少个单位
    timescale: Option<u32>,
    /// 一帧占多少个时间单位。普通 mp4 记在 stts，分片流记在 trex
    sample_delta: Option<u32>,
}

impl TrackInfo {
    fn is_video(&self) -> bool {
        self.handler.as_ref() == Some(b"vide")
    }

    fn fps(&self) -> Option<f64> {
        compute_fps(self.timescale, self.sample_delta)
    }
}

/// 解析容器头。认不出 moov、或者一条轨道都没有时返回 None，调用方据此当"判断不了"处理
fn probe_container(data: &[u8]) -> Option<ContainerInfo> {
    let boxes = iter_boxes(data);
    if boxes.is_empty() {
        return None;
    }
    let moov = boxes
        .iter()
        .find(|(box_type, _)| box_type == b"moov")
        .map(|(_, body)| *body)?;
    let mut info = parse_moov(moov);
    if info.handlers.is_empty() {
        return None;
    }

    // 分片流的 trex 常把每帧时长填 0（实际值放在各分片里），这时候去第一个 moof 取。取不到就不显示帧率，不猜
    if info.sample_delta.unwrap_or(0) == 0 {
        if let Some(delta) = find_fragment_sample_duration(&boxes, info.video_track_id) {
            info.sample_delta = Some(delta);
            info.fps = compute_fps(info.timescale, Some(delta));
        }
    }
    Some(info)
}

/// 从分片头里找每帧时长。tfhd 的默认值优先，没有就取 trun 里第一个样本的时长
fn find_fragment_sample_duration(
    boxes: &[([u8; 4], &[u8])],
    video_track_id: Option<u32>,
) -> Option<u32> {
    for (box_type, moof) in boxes {
        if box_type != b"moof" {
            continue;
        }
        for (traf_type, traf) in iter_boxes(moof) {
            if &traf_type != b"traf" {
                continue;
            }
            let mut track_id = None;
            let mut from_tfhd = None;
            let mut from_trun = None;
            for (sub_type, sub) in iter_boxes(traf) {
                match &sub_type {
                    b"tfhd" => {
                        track_id = read_u32(sub, 4);
                        from_tfhd = parse_tfhd_default_duration(sub);
                    }
                    b"trun" => from_trun = parse_trun_first_duration(sub),
                    _ => {}
                }
            }
            // 多轨分片里别把音轨的帧长当成画面的
            if let (Some(want), Some(got)) = (video_track_id, track_id) {
                if want != got {
                    continue;
                }
            }
            if let Some(duration) = from_tfhd.or(from_trun).filter(|d| *d > 0) {
                return Some(duration);
            }
        }
    }
    None
}

/// tfhd 的可选字段按 flags 顺序排布，要挨个跳过才能定位到默认时长。0x01 base-data-offset(8) / 0x02 sample-description-index(4) / 0x08 才是默认时长
fn parse_tfhd_default_duration(body: &[u8]) -> Option<u32> {
    let flags = read_u24(body, 1)?;
    if flags & 0x000008 == 0 {
        return None;
    }
    let mut offset = 8usize; // 版本+flags+track_ID
    if flags & 0x000001 != 0 {
        offset += 8;
    }
    if flags & 0x000002 != 0 {
        offset += 4;
    }
    read_u32(body, offset)
}

/// trun 的逐样本字段同样由 flags 决定有没有。0x01 data-offset(4) / 0x04 first-sample-flags(4)，之后每个样本先是 0x100 的时长
fn parse_trun_first_duration(body: &[u8]) -> Option<u32> {
    let flags = read_u24(body, 1)?;
    if flags & 0x000100 == 0 {
        return None;
    }
    let sample_count = read_u32(body, 4)?;
    if sample_count == 0 {
        return None;
    }
    let mut offset = 8usize;
    if flags & 0x000001 != 0 {
        offset += 4;
    }
    if flags & 0x000004 != 0 {
        offset += 4;
    }
    read_u32(body, offset)
}

fn read_u24(data: &[u8], offset: usize) -> Option<u32> {
    let slice = data.get(offset..offset + 3)?;
    Some(u32::from_be_bytes([0, slice[0], slice[1], slice[2]]))
}

/// 帧率 = 时间刻度 / 每帧时长。算出离谱的值说明字段对不上，宁可不显示
fn compute_fps(timescale: Option<u32>, sample_delta: Option<u32>) -> Option<f64> {
    let timescale = timescale? as f64;
    let delta = sample_delta? as f64;
    if timescale <= 0.0 || delta <= 0.0 {
        return None;
    }
    let fps = timescale / delta;
    (1.0..=480.0).contains(&fps).then_some(fps)
}

fn parse_moov(body: &[u8]) -> ContainerInfo {
    let mut info = ContainerInfo::default();
    let mut tracks: Vec<TrackInfo> = Vec::new();
    // 分片流的每帧时长在 mvex > trex 里，按 track_ID 对回各自的轨道
    let mut default_durations: HashMap<u32, u32> = HashMap::new();

    for (box_type, inner) in iter_boxes(body) {
        match &box_type {
            b"mvhd" => info.duration_secs = parse_movie_duration(inner),
            b"trak" => tracks.push(parse_trak(inner)),
            b"mvex" => {
                for (sub_type, sub) in iter_boxes(inner) {
                    if &sub_type == b"trex" {
                        if let (Some(track_id), Some(duration)) =
                            (read_u32(sub, 4), read_u32(sub, 12))
                        {
                            default_durations.insert(track_id, duration);
                        }
                    }
                }
            }
            _ => {}
        }
    }

    for track in &mut tracks {
        if track.sample_delta.is_none() {
            if let Some(id) = track.id {
                track.sample_delta = default_durations.get(&id).copied();
            }
        }
    }

    for track in &tracks {
        if let Some(handler) = track.handler {
            info.handlers.push(handler);
        }
    }
    if let Some(video) = tracks.iter().find(|t| t.is_video()) {
        info.width = video.width;
        info.height = video.height;
        info.fps = video.fps();
        info.timescale = video.timescale;
        info.sample_delta = video.sample_delta;
        info.video_track_id = video.id;
    }
    info
}

fn parse_trak(body: &[u8]) -> TrackInfo {
    let mut track = TrackInfo::default();
    for (box_type, inner) in iter_boxes(body) {
        match &box_type {
            b"tkhd" => {
                track.id = parse_track_id(inner);
                if let Some((w, h)) = parse_track_dimensions(inner) {
                    // 音轨的 tkhd 里宽高是 0，只有真有画面的那条才记
                    if w > 0 && h > 0 {
                        track.width = Some(w);
                        track.height = Some(h);
                    }
                }
            }
            b"mdia" => {
                for (sub_type, sub) in iter_boxes(inner) {
                    match &sub_type {
                        b"hdlr" => {
                            if sub.len() >= 12 {
                                if let Ok(kind) = sub[8..12].try_into() {
                                    track.handler = Some(kind);
                                }
                            }
                        }
                        b"mdhd" => track.timescale = parse_media_timescale(sub),
                        b"minf" => {
                            for (minf_type, minf) in iter_boxes(sub) {
                                if &minf_type != b"stbl" {
                                    continue;
                                }
                                for (stbl_type, stbl) in iter_boxes(minf) {
                                    if &stbl_type == b"stts" {
                                        track.sample_delta = parse_first_sample_delta(stbl);
                                    }
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }
    track
}

/// 把一层 box 拆成 (类型, 内容)。ISO BMFF 的每个 box 是 [4 字节长度][4 字节类型][内容]，长度含头本身；长度为 1 表示后面跟 8 字节的真实长度，为 0 表示一直到文件尾
fn iter_boxes(data: &[u8]) -> Vec<([u8; 4], &[u8])> {
    let mut out = Vec::new();
    let mut offset = 0usize;
    while offset + 8 <= data.len() {
        let Some(size) = read_u32(data, offset) else {
            break;
        };
        let Ok(box_type): Result<[u8; 4], _> = data[offset + 4..offset + 8].try_into() else {
            break;
        };
        let (header_len, box_size) = match size as u64 {
            1 => {
                let Some(slice) = data.get(offset + 8..offset + 16) else {
                    break;
                };
                let Ok(bytes): Result<[u8; 8], _> = slice.try_into() else {
                    break;
                };
                (16usize, u64::from_be_bytes(bytes))
            }
            0 => (8usize, (data.len() - offset) as u64),
            n => (8usize, n),
        };
        // 长度字段比头还小，再往下走会原地打转
        if box_size < header_len as u64 {
            break;
        }
        let body_start = offset + header_len;
        let body_end = ((offset as u64 + box_size) as usize).min(data.len());
        if body_start > body_end {
            break;
        }
        out.push((box_type, &data[body_start..body_end]));
        let next = offset as u64 + box_size;
        if next <= offset as u64 {
            break;
        }
        offset = next as usize;
    }
    out
}

fn read_u32(data: &[u8], offset: usize) -> Option<u32> {
    let slice = data.get(offset..offset + 4)?;
    Some(u32::from_be_bytes(slice.try_into().ok()?))
}

/// mvhd 里的总时长。
/// version 0：[1 版本][3 flags][4 创建][4 修改][4 时间刻度][4 时长]
/// version 1：创建/修改/时长都是 8 字节，时间刻度跟着后移
/// 时长为 0 表示这份头里没有总时长（分片流的 init segment 就是这样），当没有
fn parse_movie_duration(body: &[u8]) -> Option<f64> {
    let version = *body.first()?;
    let (timescale, duration) = if version == 1 {
        (
            read_u32(body, 20)? as f64,
            u64::from_be_bytes(body.get(24..32)?.try_into().ok()?) as f64,
        )
    } else {
        (read_u32(body, 12)? as f64, read_u32(body, 16)? as f64)
    };
    if timescale <= 0.0 || duration <= 0.0 {
        return None;
    }
    Some(duration / timescale)
}

/// mdhd 的时间刻度，字段排布与 mvhd 同构
fn parse_media_timescale(body: &[u8]) -> Option<u32> {
    let version = *body.first()?;
    let timescale = if version == 1 {
        read_u32(body, 20)?
    } else {
        read_u32(body, 12)?
    };
    (timescale > 0).then_some(timescale)
}

/// stts 第一条的每样本时长。恒定帧率只有一条；变帧率取第一条当代表值
fn parse_first_sample_delta(body: &[u8]) -> Option<u32> {
    let entry_count = read_u32(body, 4)?;
    if entry_count == 0 {
        return None;
    }
    let delta = read_u32(body, 12)?;
    (delta > 0).then_some(delta)
}

/// tkhd 里的 track_ID。version 1 的创建/修改是 8 字节，字段后移 8
fn parse_track_id(body: &[u8]) -> Option<u32> {
    let version = *body.first()?;
    read_u32(body, if version == 1 { 20 } else { 12 })
}

/// tkhd 里的画面尺寸。宽高是 16.16 定点数，取高 16 位就是像素。version 1 的创建/修改/时长各占 8 字节，字段整体后移 12 字节
fn parse_track_dimensions(body: &[u8]) -> Option<(u32, u32)> {
    let version = *body.first()?;
    let base = if version == 1 { 88 } else { 76 };
    Some((read_u32(body, base)? >> 16, read_u32(body, base + 4)? >> 16))
}

// ── HLS ──
//
// m3u8 是一份清单，不是视频本身。主清单列的是同一个视频的各档清晰度，每档再指向一份分片清单。这里把变体摊平成并列的候选，用户照分辨率挑就行，跟挑单文件直链是同一个操作。
//
// 分片清单里写着时长，所以 HLS 反而比裸分片多一样东西可显示。

/// 取一份清单的文本。返回最终地址是因为清单里的相对路径要按它拼，跟完重定向之后的地址才是对的
async fn fetch_playlist_text(
    url: &Url,
    credentials: &DownloadCredentials,
    page_headers: &PageHeaders,
) -> Option<(Url, String)> {
    let response = send_following_redirects(url, credentials, page_headers)
        .await
        .ok()?;
    let final_url = response.url().clone();
    let body = read_body_capped(response).await.ok()?;
    Some((final_url, String::from_utf8_lossy(&body).into_owned()))
}

/// 各档清晰度的时长必然一样（HLS 要求变体是同一内容的不同呈现），所以取第一档问一次就够，不必把每一档的分片清单都拉一遍
async fn first_variant_duration(
    playlist: &hls::HlsPlaylist,
    credentials: &DownloadCredentials,
    page_headers: &PageHeaders,
) -> Option<f64> {
    let first = playlist.variants.iter().find(|v| v.has_video())?;
    let url = Url::parse(&first.url).ok()?;
    let (final_url, text) = fetch_playlist_text(&url, credentials, page_headers).await?;
    hls::parse(&text, &final_url).ok()?.duration_secs
}

/// 展开一个 m3u8 候选。主清单摊成各档清晰度，已经是分片清单的补上时长。
///
/// 取不到或解不出就原样留着那一条：判断不了不代表不能用，与嗅探那边同一口径
async fn expand_hls_candidate(
    candidate: &VideoCandidate,
    credentials: &DownloadCredentials,
    page_headers: &PageHeaders,
) -> Vec<VideoCandidate> {
    let Ok(url) = Url::parse(&candidate.url) else {
        return vec![candidate.clone()];
    };
    let Some((final_url, text)) = fetch_playlist_text(&url, credentials, page_headers).await else {
        crate::dbg_log!("[sniffer] 清单 {} 取不到，保留原候选", candidate.label);
        return vec![candidate.clone()];
    };
    let playlist = match hls::parse(&text, &final_url) {
        Ok(playlist) => playlist,
        Err(hls::ParseError::NotHls) => {
            crate::dbg_log!("[sniffer] {} 不是 HLS 清单，保留原候选", candidate.label);
            return vec![candidate.clone()];
        }
        // 不展开，原样留着；用户真去下载时，下载那条路会按同一个上限给出明确的原因
        Err(error) => {
            crate::err_log!("[sniffer] 清单 {} 超出解析上限，不展开: {}", candidate.label, error);
            return vec![candidate.clone()];
        }
    };

    if !playlist.is_master() {
        let mut single = candidate.clone();
        single.duration_secs = playlist.duration_secs;
        crate::dbg_log!(
            "[sniffer] 分片清单 {}: {} 段 格式 {:?} 时长 {:?} 加密 {} 直播 {}",
            candidate.label,
            playlist.segments.len(),
            playlist.segment_format(),
            playlist.duration_secs,
            playlist.encrypted,
            playlist.live
        );
        return vec![single];
    }

    let duration = first_variant_duration(&playlist, credentials, page_headers).await;
    crate::dbg_log!(
        "[sniffer] 主清单 {}: {} 档变体，时长 {:?}",
        candidate.label,
        playlist.variants.len(),
        duration
    );

    let mut out: Vec<VideoCandidate> = Vec::new();
    for variant in &playlist.variants {
        // 拆分流里音频单独成档，拿它当画面素材没有意义
        if !variant.has_video() {
            continue;
        }
        let Ok(variant_url) = Url::parse(&variant.url) else {
            continue;
        };
        let mut expanded = make_candidate(variant_url, CandidateKind::Hls);
        expanded.width = variant.width;
        expanded.height = variant.height;
        expanded.fps = variant.fps;
        expanded.duration_secs = duration;
        // 码率乘时长只是估算，标出来免得界面把它显示成量到的确切体积
        if let (Some(bandwidth), Some(secs)) = (variant.bandwidth, duration) {
            expanded.size = Some((bandwidth as f64 * secs / 8.0) as u64);
            expanded.size_estimated = true;
        }
        // 同一档常被不同音轨组各引用一次，清单里会重复出现
        if out.iter().any(|c| c.url == expanded.url) {
            continue;
        }
        out.push(expanded);
    }
    if out.is_empty() {
        return vec![candidate.clone()];
    }
    disambiguate_labels(&mut out);
    out
}

/// 变体清单普遍叫 index.m3u8 / prog_index.m3u8 这种模板名，几档摆在一起就是一模一样的几行。真正区分它们的是上一级目录（gear1、v9 这类），撞名了就带上它。没撞就别把路径塞给用户看，本来一个文件名就够认
fn disambiguate_labels(candidates: &mut [VideoCandidate]) {
    let mut counts: HashMap<String, usize> = HashMap::new();
    for candidate in candidates.iter() {
        *counts.entry(candidate.label.clone()).or_default() += 1;
    }
    for candidate in candidates.iter_mut() {
        if counts.get(&candidate.label).copied().unwrap_or(0) < 2 {
            continue;
        }
        if let Some(parent) = parent_path_segment(&candidate.url) {
            candidate.label = format!("{}/{}", parent, candidate.label);
        }
    }
}

/// 地址里倒数第二段。根目录下的文件没有这一段，那就没得补
fn parent_path_segment(url: &str) -> Option<String> {
    let parsed = Url::parse(url).ok()?;
    let segments: Vec<&str> = parsed.path_segments()?.filter(|s| !s.is_empty()).collect();
    if segments.len() < 2 {
        return None;
    }
    Some(segments[segments.len() - 2].to_string())
}

/// 把候选列表里的 m3u8 就地展开，其余原样保留。展开之后的总数同样受 MAX_CANDIDATES 管，一份清单摊出几百档也只留前面这些
async fn expand_hls_in_place(
    candidates: Vec<VideoCandidate>,
    credentials: &DownloadCredentials,
    sniffed: Option<&SniffedHeaders>,
) -> Vec<VideoCandidate> {
    let mut out: Vec<VideoCandidate> = Vec::new();
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    for candidate in candidates {
        if out.len() >= MAX_CANDIDATES {
            break;
        }
        if candidate.kind != CandidateKind::Hls {
            if seen.insert(candidate.url.clone()) {
                out.push(candidate);
            }
            continue;
        }
        let page_headers = sniffed
            .map(|s| s.take(&candidate.url))
            .unwrap_or_default();
        for expanded in expand_hls_candidate(&candidate, credentials, &page_headers).await {
            if out.len() >= MAX_CANDIDATES {
                break;
            }
            if !seen.insert(expanded.url.clone()) {
                continue;
            }
            // 展开出来的变体地址要继承原清单那套请求头，下载时防盗链还得用。出处跟着头一起存，变体落在别的 host 上时凭证类的头发请求那一刻自然摘掉
            if let Some(sniffed) = sniffed {
                if expanded.url != candidate.url {
                    sniffed.remember_page_headers(&expanded.url, page_headers.clone());
                }
            }
            out.push(expanded);
        }
    }
    out
}

/// 抓一个地址，返回里面能用的视频候选。地址本身就是视频直链时直接返回它，不去抓 HTML
#[tauri::command]
pub async fn probe_video_sources(
    url: String,
    credentials: tauri::State<'_, DownloadCredentials>,
) -> Result<Vec<VideoCandidate>, String> {
    let parsed = Url::parse(url.trim()).map_err(|e| format!("地址无法解析: {}", e))?;
    check_scheme(&parsed)?;

    // 直链直接收下。这条分支让"用户自己拿到了真实地址"这种最可靠的用法不必走抓页面
    if let Some(kind) = classify_by_extension(&parsed) {
        let direct = vec![make_candidate(parsed, kind)];
        return Ok(expand_hls_in_place(direct, &credentials, None).await);
    }

    let (final_url, content_type, body) = fetch_following_redirects(&parsed, &credentials).await?;

    // 有些直链没有后缀，只能靠响应头认
    if let Some(kind) = classify_by_content_type(&content_type) {
        let direct = vec![make_candidate(final_url, kind)];
        return Ok(expand_hls_in_place(direct, &credentials, None).await);
    }

    let html = String::from_utf8_lossy(&body);
    let found = scan_media_urls(&html, &final_url);
    if found.is_empty() {
        return Err("这个页面里没找到可直接下载的视频地址".to_string());
    }
    Ok(expand_hls_in_place(found, &credentials, None).await)
}

/// https 强制。放行回环的 http 是给本地测试用的，出不了本机不构成明文风险
fn check_scheme(url: &Url) -> Result<(), String> {
    match url.scheme() {
        "https" => Ok(()),
        "http" if matches!(url.host_str(), Some("127.0.0.1") | Some("localhost")) => Ok(()),
        other => Err(format!("只支持 https，这个地址是 {}", other)),
    }
}

fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        // 自己跟随重定向，所以这里必须关掉自动跟随
        .redirect(reqwest::redirect::Policy::none())
        .user_agent(DEFAULT_USER_AGENT)
        .connect_timeout(Duration::from_secs(10))
        .timeout(REQUEST_TIMEOUT)
        .build()
        .map_err(|e| format!("建立连接失败: {}", e))
}

/// 手动跟随重定向，返回最终响应（body 还没读）。
/// 每一跳都重新校验协议、并按当前这一跳的域取凭证，跳到没配凭证的域自然就不带了，这正是要的效果。
/// 交给 reqwest 自动跟随的话，自定义头会原样带到重定向目标去
async fn send_following_redirects(
    start: &Url,
    credentials: &DownloadCredentials,
    page_headers: &PageHeaders,
) -> Result<reqwest::Response, String> {
    let client = client()?;
    let mut current = start.clone();

    for _ in 0..=MAX_REDIRECTS {
        check_scheme(&current)?;
        let mut request = client.get(current.clone());
        // 先铺页面自己带的那套（referer、UA 这些防盗链要看的，凭证类的只回出处），再让用户显式配置的凭证覆盖同名头，他是特意填的，优先级更高
        for (name, value) in page_headers.for_target(&current) {
            request = request.header(name, value);
        }
        for header in credentials.headers_for(&current) {
            request = request.header(&header.name, &header.value);
        }
        let response = request.send().await.map_err(sanitize_error)?;
        let status = response.status();

        if status.is_redirection() {
            let location = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|v| v.to_str().ok())
                .ok_or_else(|| "服务器要求跳转却没给目标地址".to_string())?;
            current = current
                .join(location)
                .map_err(|e| format!("跳转目标无法解析: {}", e))?;
            continue;
        }

        if !status.is_success() {
            return Err(describe_status(status));
        }
        return Ok(response);
    }
    Err("跳转次数过多".to_string())
}

async fn fetch_following_redirects(
    start: &Url,
    credentials: &DownloadCredentials,
) -> Result<(Url, String, Vec<u8>), String> {
    let response = send_following_redirects(start, credentials, &PageHeaders::default()).await?;
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_ascii_lowercase();
    let final_url = response.url().clone();
    let body = read_body_capped(response).await?;
    Ok((final_url, content_type, body))
}

/// 逐块累加并在超限处断开。不截断成半个页面，那会扫出残缺地址
async fn read_body_capped(mut response: reqwest::Response) -> Result<Vec<u8>, String> {
    let mut body: Vec<u8> = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(sanitize_error)? {
        if body.len() + chunk.len() > MAX_HTML_BYTES {
            return Err("页面过大，放弃扫描".to_string());
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

fn classify_by_extension(url: &Url) -> Option<CandidateKind> {
    let path = url.path().to_ascii_lowercase();
    VIDEO_EXTENSIONS
        .iter()
        .find(|(ext, _)| path.ends_with(ext))
        .map(|(_, kind)| *kind)
}

fn classify_by_content_type(content_type: &str) -> Option<CandidateKind> {
    let value = content_type.split(';').next().unwrap_or_default().trim();
    match value {
        "application/vnd.apple.mpegurl" | "application/x-mpegurl" | "audio/mpegurl" => {
            Some(CandidateKind::Hls)
        }
        v if v.starts_with("video/") => Some(CandidateKind::File),
        _ => None,
    }
}

fn make_candidate(url: Url, kind: CandidateKind) -> VideoCandidate {
    make_candidate_sized(url, kind, None)
}

fn make_candidate_sized(url: Url, kind: CandidateKind, size: Option<u64>) -> VideoCandidate {
    let label = url
        .path_segments()
        .and_then(|mut segments| segments.next_back())
        .filter(|s| !s.is_empty())
        .unwrap_or("视频")
        .to_string();
    let host = url.host_str().unwrap_or_default().to_string();
    VideoCandidate {
        url: url.to_string(),
        kind,
        label,
        host,
        size,
        size_estimated: false,
        width: None,
        height: None,
        fps: None,
        duration_secs: None,
    }
}

/// 从页面文本里扫出视频地址。
///
/// 故意不引 HTML 解析库：真实页面里的播放地址大量藏在 inline script 的 JSON 里，DOM 解析反而看不到；而我们要的只是"长得像视频地址的字符串"，扫引号包裹的片段更直接。代价是不带引号的属性写法（`<video src=a.mp4>`）扫不到，那种写法极少见。
fn scan_media_urls(html: &str, base: &Url) -> Vec<VideoCandidate> {
    let mut result: Vec<VideoCandidate> = Vec::new();
    let mut join_budget = MAX_SCAN_JOIN_BYTES;
    for raw in quoted_segments(html) {
        if result.len() >= MAX_CANDIDATES {
            break;
        }
        let unescaped = unescape_web_text(raw);
        let Some(kind) = extension_of(&unescaped) else {
            continue;
        };
        // 每拼一次都扣，拼没拼成、是不是重复都算：页面能把同一个短地址写一百万遍，候选数始终是 1，拼接却做了一百万次。上界是基地址长度加三倍片段长度（每个字节最多转义成 %XX），与 hls::expand_uri 同一个算法
        let Some(left) = join_budget.checked_sub(base.as_str().len() + 3 * unescaped.len()) else {
            crate::err_log!("[extmv] 页面里的地址拼接超过工作量上限，停止扫描，已找到 {} 个候选", result.len());
            break;
        };
        join_budget = left;
        // 相对地址要按页面最终地址（跟完重定向之后那个）来拼，不能用用户输入的原始地址
        let Ok(absolute) = base.join(&unescaped) else {
            continue;
        };
        if check_scheme(&absolute).is_err() {
            continue;
        }
        let candidate = make_candidate(absolute, kind);
        if result.iter().any(|c| c.url == candidate.url) {
            continue;
        }
        result.push(candidate);
    }
    result
}

/// 切出所有被单引号或双引号包起来的片段。逐个交出片段，不先攒成列表：一个 8 MB 的页面能有几百万个引号片段，而候选攒够 40 个就不用往下扫了
fn quoted_segments(text: &str) -> impl Iterator<Item = &str> {
    let bytes = text.as_bytes();
    let mut index = 0usize;
    std::iter::from_fn(move || {
        while index < bytes.len() {
            let quote = bytes[index];
            if quote != b'"' && quote != b'\'' {
                index += 1;
                continue;
            }
            let start = index + 1;
            let mut end = start;
            while end < bytes.len() && bytes[end] != quote {
                end += 1;
            }
            if end >= bytes.len() {
                index = bytes.len();
                return None;
            }
            index = end + 1;
            if end > start {
                if let Some(segment) = text.get(start..end) {
                    return Some(segment);
                }
            }
        }
        None
    })
}

/// 还原页面里两种常见的转义写法：JSON 的 `\/` 与 `\u002f`、HTML 实体 `&amp;`。不还原的话，JSON 里的地址一个都认不出来
fn unescape_web_text(raw: &str) -> String {
    let mut text = raw.replace("\\/", "/");
    if text.contains("\\u") || text.contains("\\U") {
        text = text.replace("\\u002F", "/").replace("\\u002f", "/");
    }
    if text.contains("&amp;") {
        text = text.replace("&amp;", "&");
    }
    text
}

/// 去掉 query 与 fragment 之后看后缀
fn extension_of(candidate: &str) -> Option<CandidateKind> {
    let path = candidate
        .split(['?', '#'])
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    VIDEO_EXTENSIONS
        .iter()
        .find(|(ext, _)| path.ends_with(ext))
        .map(|(_, kind)| *kind)
}

fn describe_status(status: reqwest::StatusCode) -> String {
    match status.as_u16() {
        401 => "对方要求登录，可以在高级选项里为这个域配置凭证".to_string(),
        // 403 最常见的原因是防盗链（缺 referer 之类），不一定是没登录，别把用户往配凭证上带偏
        403 => "对方拒绝了这次请求，常见原因是缺少来源页要求的请求头".to_string(),
        404 => "页面不存在".to_string(),
        429 => "请求太频繁，对方限流了".to_string(),
        code if (500..600).contains(&code) => format!("对方服务器出错（{}）", code),
        code => format!("请求失败（{}）", code),
    }
}

/// reqwest 的错误 Display 会带完整 URL，而 URL 里可能有凭证。只保留错误类别
fn sanitize_error(error: reqwest::Error) -> String {
    if error.is_timeout() {
        "请求超时".to_string()
    } else if error.is_connect() {
        "连接失败".to_string()
    } else if error.is_body() || error.is_decode() {
        "读取响应失败".to_string()
    } else {
        "网络错误".to_string()
    }
}

// ── 页面自跑嗅探 ──
//
// 页面能把视频播给用户，说明地址一定被某个请求拿到了。与其自己复刻各家的签名算法（那等于把平台代码请回本体），不如开一个隐藏 WebView 让页面自己跑，我们听它发了什么。宿主全程不知道对面是哪个站，加什么站都不用改这里。

/// 嗅探窗口的 label。故意不写进任何 capability：它加载的是第三方页面，一旦有权限就等于把 command 面开放给任意网站。capabilities/*.json 的 windows 是显式列举的，新 label 天然没有任何权限，新增 capability 时别手滑把它加进去
const SNIFFER_LABEL: &str = "video-sniffer";
/// 解析用的浏览器 profile 目录名（在 cache 分区下）。登录态与浏览数据都落在这儿，不自动清：每次解析都要重新登一遍太折腾人，什么时候清是用户自己的决定，入口在面板的高级选项里
const SNIFFER_PROFILE_DIR: &str = "sniffer-profile";
/// 留给页面把自己的请求发完的时间。太短抓不到晚发的流，太长干等
const SNIFF_DURATION: Duration = Duration::from_secs(8);
/// 挂好嗅探再导航之间的缓冲。with_webview 是异步派发的，不等一下会错过开头的请求
const SNIFF_ATTACH_GRACE: Duration = Duration::from_millis(400);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SniffResult {
    /// 总共拦到多少个请求。用来分辨"页面没发媒体请求"和"嗅探根本没挂上"
    pub total_requests: usize,
    pub candidates: Vec<VideoCandidate>,
}

/// 一眼就不是视频的。样本里滤掉它们，剩下的才有的看
const NON_MEDIA_EXTENSIONS: &[&str] = &[
    ".js", ".css", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".ico", ".woff", ".woff2",
    ".ttf", ".html", ".json",
];

fn looks_like_static_asset(url: &Url) -> bool {
    let path = url.path().to_ascii_lowercase();
    NON_MEDIA_EXTENSIONS.iter().any(|ext| path.ends_with(ext))
}

/// 用隐藏 WebView 加载页面并听它发出的请求，挑出其中的媒体地址
#[tauri::command]
pub async fn sniff_page_for_video(
    app: tauri::AppHandle,
    url: String,
    paths: tauri::State<'_, AppPaths>,
    sniffed: tauri::State<'_, SniffedHeaders>,
    credentials: tauri::State<'_, DownloadCredentials>,
) -> Result<SniffResult, String> {
    let parsed = Url::parse(url.trim()).map_err(|e| format!("地址无法解析: {}", e))?;
    check_scheme(&parsed)?;

    // 同时只允许一个嗅探。上一次没关干净就先收掉，不然 label 冲突建不出来
    if let Some(existing) = app.get_webview_window(SNIFFER_LABEL) {
        let _ = existing.close();
        tokio::time::sleep(Duration::from_millis(200)).await;
    }

    let sink: crate::platform::SniffSink = Default::default();
    // 独立 profile：第三方页面碰不到主 WebView 存的东西（播放器自己的登录态在那儿）
    let profile_dir = paths.cache.join(SNIFFER_PROFILE_DIR);

    // 先停在空白页，挂好嗅探再导航过去，否则页面早期发的请求就漏了
    let window = tauri::WebviewWindowBuilder::new(
        &app,
        SNIFFER_LABEL,
        tauri::WebviewUrl::External(
            Url::parse("about:blank").map_err(|e| format!("内部地址异常: {}", e))?,
        ),
    )
    .visible(false)
    .data_directory(profile_dir)
    .build()
    .map_err(|e| format!("创建解析窗口失败: {}", e))?;

    // 登录态按地址匹配到的那条配置注入，页面随后就以登录身份自己去选清晰度。匹配不上（没给这个域配过）就不带，保持匿名
    let injection = cookie_injection_for(&parsed, &credentials);
    if let Some(ref injection) = injection {
        crate::dbg_log!(
            "[sniffer] 带 {} 的登录态解析，{} 条 cookie",
            injection.domain,
            injection.pairs.len()
        );
    }
    let attached = crate::platform::attach_resource_sniffer(&window, sink.clone(), injection);
    tokio::time::sleep(SNIFF_ATTACH_GRACE).await;
    if let Err(e) = attached {
        let _ = window.close();
        return Err(e);
    }

    window
        .navigate(parsed)
        .map_err(|e| format!("打开页面失败: {}", e))?;
    tokio::time::sleep(SNIFF_DURATION).await;

    // 整份拿走，不复制：页面在关窗前还发的请求落进已经空了的槽，随槽一起丢
    let log = sink
        .lock()
        .map(|mut slot| std::mem::take(&mut *slot))
        .unwrap_or_default();
    let _ = window.close();
    if log.dropped > 0 {
        crate::err_log!(
            "[sniffer] 页面请求超过收集上限，收下 {} 个，之后的 {} 个没收",
            log.requests.len(),
            log.dropped
        );
    }
    let requests = log.requests;

    let mut candidates: Vec<VideoCandidate> = Vec::new();
    for request in &requests {
        if candidates.len() >= MAX_CANDIDATES {
            break;
        }
        let Ok(request_url) = Url::parse(&request.url) else {
            continue;
        };
        let Some(kind) = classify_sniffed(&request.content_type, &request_url) else {
            continue;
        };
        let candidate = make_candidate_sized(request_url, kind, request.content_length);
        if candidates.iter().any(|c| c.url == candidate.url) {
            continue;
        }
        sniffed.remember(&candidate.url, request.headers.clone());
        candidates.push(candidate);
    }

    // m3u8 拦到的是清单不是视频，先摊成各档清晰度。展开出来的变体，分辨率帧率时长全来自清单本身
    let candidates = expand_hls_in_place(candidates, &credentials, Some(sniffed.inner())).await;

    // 逐个取文件头解容器，只有音轨的直接丢。Content-Type 在 CDN 上不可信，得看里面真的有没有画面。判断不了的一律保留，不武断丢弃
    let mut kept: Vec<VideoCandidate> = Vec::new();
    for candidate in candidates {
        // 清单候选的信息在上一步就齐了，而且它是文本不是 mp4 盒子，解容器解不出东西
        if candidate.kind == CandidateKind::Hls {
            kept.push(candidate);
            continue;
        }
        let Ok(candidate_url) = Url::parse(&candidate.url) else {
            continue;
        };
        let page_headers = sniffed.take(&candidate.url);
        let mut candidate = candidate;
        match probe_media_head(&candidate_url, &credentials, &page_headers).await {
            Some(info) if !info.has_video() => {
                crate::dbg_log!("[sniffer] 丢弃无画面的候选: {}", candidate.label);
                continue;
            }
            Some(info) => {
                crate::dbg_log!(
                    "[sniffer] 容器 {}: 轨道 {:?} 尺寸 {:?}x{:?} timescale {:?} 帧长 {:?} 帧率 {:?} 时长 {:?}",
                    candidate.label,
                    info
                        .handlers
                        .iter()
                        .map(|h| String::from_utf8_lossy(h).to_string())
                        .collect::<Vec<_>>(),
                    info.width,
                    info.height,
                    info.timescale,
                    info.sample_delta,
                    info.fps,
                    info.duration_secs
                );
                candidate.width = info.width;
                candidate.height = info.height;
                candidate.fps = info.fps;
                candidate.duration_secs = info.duration_secs;
                kept.push(candidate);
            }
            // 判断不了就留着，让用户自己看
            None => {
                crate::dbg_log!("[sniffer] 容器 {}: 解析不出轨道信息，保留候选", candidate.label);
                kept.push(candidate);
            }
        }
    }
    let candidates = kept;

    // 请求头留在 Rust 侧，只把数量记进日志。头里可能有注入的 cookie，原样返给前端等于把凭证送进渲染进程，那是“凭证只在 Rust”明令禁止的。下载要复用这些头的话，得在 Rust 侧按 URL 存一份短期映射，不走前端
    let header_counts: usize = requests
        .iter()
        .filter(|r| candidates.iter().any(|c| c.url == r.url))
        .map(|r| r.headers.len())
        .max()
        .unwrap_or(0);
    crate::dbg_log!(
        "[sniffer] 拦到 {} 个请求，命中 {} 个媒体候选，候选请求最多带 {} 个头",
        requests.len(),
        candidates.len(),
        header_counts
    );

    // 一个候选都没有时，把剔掉静态资源后剩下的地址样本记进日志，用来判断是筛选规则太窄还是页面真没发流。只进日志不上界面：用户看了也做不了什么，地址里还常带签名
    if candidates.is_empty() {
        let mut sample_urls: Vec<String> = Vec::new();
        for request in &requests {
            if sample_urls.len() >= MAX_SNIFF_LOG_SAMPLES {
                break;
            }
            let Ok(request_url) = Url::parse(&request.url) else {
                continue;
            };
            if looks_like_static_asset(&request_url) {
                continue;
            }
            // 流地址的签名参数能有几百字符，截断了才看得下去
            let text: String = request.url.chars().take(SNIFF_LOG_URL_CHARS).collect();
            if !sample_urls.contains(&text) {
                sample_urls.push(text);
            }
        }
        for url in &sample_urls {
            crate::dbg_log!("[sniffer] 未命中候选的请求样本 {}", url);
        }
    }

    Ok(SniffResult {
        total_requests: requests.len(),
        candidates,
    })
}

/// 没找到候选时往日志里记多少条请求样本、每条留多长
const MAX_SNIFF_LOG_SAMPLES: usize = 25;
const SNIFF_LOG_URL_CHARS: usize = 200;

// ── 下载 ──
//
// 不复用 download_song：那条路绑死了插件的 DownloadRequest 结构，它的单槽闸门与歌曲下载共用（一个大视频会把所有歌曲下载堵住），而且它不带请求头。复用的是净化文件名与选可用路径这两个安全关键的函数，重写一遍才是真危险。
//
// 产物也不进 download_manifest.json：那份清单是歌曲下载的删除授权真源，视频的归属由 mv.json 记着，混进去会让下载列表里冒出用户没下过的条目。

/// 视频比歌曲大一个量级，上限单独给
const MAX_VIDEO_BYTES: u64 = 4 * 1024 * 1024 * 1024;
const PROGRESS_INTERVAL: Duration = Duration::from_millis(150);

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DownloadProgress {
    task_id: u64,
    received_bytes: u64,
    total_bytes: Option<u64>,
}

pub struct ExternalVideoDownloads {
    /// 单槽：视频大、带宽就那么多，两个并行只会都慢。排队时前端有进度可看
    gate: tokio::sync::Semaphore,
    cancels: Mutex<HashMap<u64, Arc<AtomicBool>>>,
}

impl ExternalVideoDownloads {
    pub fn new() -> Self {
        Self {
            gate: tokio::sync::Semaphore::new(1),
            cancels: Mutex::new(HashMap::new()),
        }
    }

    fn register(&self, task_id: u64) -> Arc<AtomicBool> {
        let flag = Arc::new(AtomicBool::new(false));
        if let Ok(mut cancels) = self.cancels.lock() {
            cancels.insert(task_id, flag.clone());
        }
        flag
    }

    fn unregister(&self, task_id: u64) {
        if let Ok(mut cancels) = self.cancels.lock() {
            cancels.remove(&task_id);
        }
    }
}

/// 取消一个在途下载。没命中就是它已经结束了，no-op
#[tauri::command]
pub fn cancel_external_video(task_id: u64, downloads: tauri::State<'_, ExternalVideoDownloads>) {
    if let Ok(cancels) = downloads.cancels.lock() {
        if let Some(flag) = cancels.get(&task_id) {
            flag.store(true, Ordering::Release);
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalVideoRequest {
    pub task_id: u64,
    pub url: String,
    /// 建议文件名，一般是曲目标题。净化与重名去重都在 Rust 侧做
    pub filename: String,
    /// 这条候选是单文件还是分片清单。值是嗅探时本机判的，前端原样带回来而已；真要下的时候还会按内容再确认一次，认错了会报错不会下出一堆废字节。老前端不带这个字段时按单文件走，兼容旧请求
    #[serde(default = "default_candidate_kind")]
    pub kind: CandidateKind,
}

fn default_candidate_kind() -> CandidateKind {
    CandidateKind::File
}

/// 清掉解析器留下的浏览数据（cookie、缓存这些）。
/// 用户配的凭证不在这里、不受影响，下次解析仍会按配置重新注入登录态。
/// 解析窗口还开着时文件被占用会失败，如实上报，不假装清干净了
#[tauri::command]
pub fn clear_sniffer_profile(paths: tauri::State<'_, AppPaths>) -> Result<(), String> {
    let dir = paths.cache.join(SNIFFER_PROFILE_DIR);
    match std::fs::remove_dir_all(&dir) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("清除失败: {}", e)),
    }
}

/// 把一个视频地址下到下载目录，返回落地的绝对路径。调用方拿到路径后走 offlineMvImport 的既有校验链路，本函数不碰 MV 数据
#[tauri::command]
pub async fn download_external_video(
    app: tauri::AppHandle,
    request: ExternalVideoRequest,
    paths: tauri::State<'_, AppPaths>,
    settings: tauri::State<'_, SettingsState>,
    credentials: tauri::State<'_, DownloadCredentials>,
    downloads: tauri::State<'_, ExternalVideoDownloads>,
    sniffed: tauri::State<'_, SniffedHeaders>,
) -> Result<String, String> {
    let ExternalVideoRequest {
        task_id,
        url,
        filename,
        kind,
    } = request;
    let parsed = Url::parse(url.trim()).map_err(|e| format!("地址无法解析: {}", e))?;
    check_scheme(&parsed)?;

    let extension = match kind {
        // 分片拼起来是个 mp4，别拿清单的后缀给产物命名
        CandidateKind::Hls => "mp4".to_string(),
        CandidateKind::File => extension_from_url(&parsed),
    };
    let safe_name = sanitize_download_filename(&format!("{} - MV.{}", filename, extension))?;
    let dir = PathBuf::from(read_download_dir(&settings, &paths));
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建下载目录失败: {}", e))?;

    let file_path = choose_available_path(&dir, &safe_name);
    // 纵深防御：净化后拼出的路径必须仍在下载目录内
    if file_path.parent() != Some(dir.as_path()) {
        return Err(format!("非法文件名: {}", safe_name));
    }
    // 沿用歌曲下载的临时名格式，启动时的残留清理能一并覆盖到
    let part_path = dir.join(format!(".hydrogenmusic-extmv-{}.part", task_id));
    let _ = std::fs::remove_file(&part_path);

    let _permit = downloads
        .gate
        .acquire()
        .await
        .map_err(|_| "下载队列已关闭".to_string())?;
    let cancel = downloads.register(task_id);

    // 这个地址是嗅探来的话，页面当时带的头一并抄上：防盗链要的 referer 就在里面
    let page_headers = sniffed.take(parsed.as_str());
    let result = match kind {
        CandidateKind::Hls => {
            download_hls_to_file(
                &app,
                task_id,
                &parsed,
                &credentials,
                &part_path,
                &file_path,
                &cancel,
                &page_headers,
            )
            .await
        }
        CandidateKind::File => {
            download_to_file(
                &app,
                task_id,
                &parsed,
                &credentials,
                &part_path,
                &file_path,
                &cancel,
                &page_headers,
            )
            .await
        }
    };

    downloads.unregister(task_id);
    if result.is_err() {
        let _ = std::fs::remove_file(&part_path);
    }
    result
}

async fn download_to_file(
    app: &tauri::AppHandle,
    task_id: u64,
    url: &Url,
    credentials: &DownloadCredentials,
    part_path: &std::path::Path,
    file_path: &std::path::Path,
    cancel: &Arc<AtomicBool>,
    page_headers: &PageHeaders,
) -> Result<String, String> {
    let mut response = send_following_redirects(url, credentials, page_headers).await?;
    if cancel.load(Ordering::Acquire) {
        return Err(CANCELED.to_string());
    }

    // 声明式准入：对面报了多大就先判一次，别下到一半才发现超限。报不报是它的自由，所以底下还有一道按实际写入量的兜底
    let total_bytes = response.content_length();
    check_declared_size(0, total_bytes)?;

    let mut file = std::fs::File::create(part_path).map_err(|e| format!("创建文件失败: {}", e))?;
    let mut written: u64 = 0;
    let mut last_emit = Instant::now() - PROGRESS_INTERVAL;

    while let Some(chunk) = response.chunk().await.map_err(sanitize_error)? {
        if cancel.load(Ordering::Acquire) {
            return Err(CANCELED.to_string());
        }
        written += chunk.len() as u64;
        if written > MAX_VIDEO_BYTES {
            return Err("视频过大，已超过上限".to_string());
        }
        file.write_all(&chunk)
            .map_err(|e| format!("写入文件失败: {}", e))?;
        if last_emit.elapsed() >= PROGRESS_INTERVAL {
            emit_progress(app, task_id, written, total_bytes);
            last_emit = Instant::now();
        }
    }
    file.flush().map_err(|e| format!("写入文件失败: {}", e))?;
    drop(file);
    // 收尾必发一帧，不然进度条会停在最后一次节流的位置
    emit_progress(app, task_id, written, total_bytes.or(Some(written)));

    if written == 0 {
        return Err("对方没有返回任何内容".to_string());
    }
    std::fs::rename(part_path, file_path).map_err(|e| format!("写入文件失败: {}", e))?;
    Ok(file_path.to_string_lossy().to_string())
}

/// 分片清单的下载：按清单顺序把每一段取回来接在一起。
///
/// fMP4 的 init 加分片拼起来就是一个合法 mp4，转封装这一步压根不存在，因为离线 MV 只要画面（播放时全程静音），拆分流里那条纯视频轨正好就是我们要的东西。TS 分片是另一回事，那个容器浏览器不认、必须转封装，现在不支持：明确报错，不下一堆最终播不了的字节让导入那关去失败
#[allow(clippy::too_many_arguments)]
async fn download_hls_to_file(
    app: &tauri::AppHandle,
    task_id: u64,
    url: &Url,
    credentials: &DownloadCredentials,
    part_path: &std::path::Path,
    file_path: &std::path::Path,
    cancel: &Arc<AtomicBool>,
    page_headers: &PageHeaders,
) -> Result<String, String> {
    let playlist = fetch_media_playlist(url, credentials, page_headers).await?;
    check_downloadable(&playlist)?;

    let order = playlist.download_order();
    crate::dbg_log!(
        "[extmv] 开始拼 {} 段分片，格式 {:?}，清单时长 {:?}",
        order.len(),
        playlist.segment_format(),
        playlist.duration_secs
    );

    let mut file = std::fs::File::create(part_path).map_err(|e| format!("创建文件失败: {}", e))?;
    let mut written: u64 = 0;
    let mut last_emit = Instant::now() - PROGRESS_INTERVAL;

    for (done, segment) in order.iter().enumerate() {
        if cancel.load(Ordering::Acquire) {
            return Err(CANCELED.to_string());
        }
        let segment_url =
            Url::parse(&segment.url).map_err(|e| format!("分片地址无法解析: {}", e))?;
        check_scheme(&segment_url)?;

        // Range 混在请求头里一起递进去：那些头最后都是原样挂到请求上的，单独开一条通道只是多一个参数
        let headers = match segment.byte_range {
            Some((offset, length)) => page_headers.with_header("Range", range_header_value(offset, length)),
            None => page_headers.clone(),
        };
        let mut response = send_following_redirects(&segment_url, credentials, &headers).await?;
        // 对方声明的这一段已经放不进剩下的额度，读正文之前就停，不先收几个 GB 再撞上限
        check_declared_size(written, response.content_length())?;

        while let Some(chunk) = response.chunk().await.map_err(sanitize_error)? {
            if cancel.load(Ordering::Acquire) {
                return Err(CANCELED.to_string());
            }
            written += chunk.len() as u64;
            if written > MAX_VIDEO_BYTES {
                return Err("视频过大，已超过上限".to_string());
            }
            file.write_all(&chunk)
                .map_err(|e| format!("写入文件失败: {}", e))?;
            if last_emit.elapsed() >= PROGRESS_INTERVAL {
                emit_progress(app, task_id, written, estimate_total(written, done, order.len()));
                last_emit = Instant::now();
            }
        }
    }

    file.flush().map_err(|e| format!("写入文件失败: {}", e))?;
    drop(file);
    emit_progress(app, task_id, written, Some(written));

    if written == 0 {
        return Err("对方没有返回任何内容".to_string());
    }
    std::fs::rename(part_path, file_path).map_err(|e| format!("写入文件失败: {}", e))?;
    Ok(file_path.to_string_lossy().to_string())
}

/// 按对方声明的大小先判放不放得下：已经写了 written 字节，这一份声明 declared 字节。没声明或声明不实的，由读正文时的实际字节计数兜底；单文件与分片清单两条路都走这里
fn check_declared_size(written: u64, declared: Option<u64>) -> Result<(), String> {
    match declared {
        Some(size) if written.saturating_add(size) > MAX_VIDEO_BYTES => {
            Err(format!("视频过大：{} 字节，超过上限", written.saturating_add(size)))
        }
        _ => Ok(()),
    }
}

/// HTTP 的 Range 两端都是闭的，末位要减一。多给一个字节就跟下一段重叠，拼出来的文件从那里开始整个错位。长度为 0 的段在清单解析那边就被挡掉了
fn range_header_value(offset: u64, length: u64) -> String {
    format!("bytes={}-{}", offset, offset + length - 1)
}

/// 这份清单能不能下。下不了的原因要说具体：用户看了得知道是这条源没戏，还是换个清晰度就行。抽成纯判断是为了能单独测，不依赖联网路径
fn check_downloadable(playlist: &hls::HlsPlaylist) -> Result<(), String> {
    if playlist.encrypted {
        return Err("这个流是加密的，暂时下不了".to_string());
    }
    if playlist.live {
        return Err("这是直播流，没有完整的内容可以下载".to_string());
    }
    if playlist.segment_format() == hls::SegmentFormat::MpegTs {
        return Err("这个流是 TS 分片，要转封装才能用，暂时不支持".to_string());
    }
    // 段数上限在解析时就判过了，超了的清单走不到这里
    if playlist.download_order().is_empty() {
        return Err("这份清单里一段内容都没有".to_string());
    }
    Ok(())
}

/// 取到分片清单。给的是主清单就自己往下走一层，挑画面最大的那档，正常流程里用户挑的已经是某一档了，这条分支是给"直接贴主清单地址"兜底的
async fn fetch_media_playlist(
    url: &Url,
    credentials: &DownloadCredentials,
    page_headers: &PageHeaders,
) -> Result<hls::HlsPlaylist, String> {
    let (final_url, text) = fetch_playlist_text(url, credentials, page_headers)
        .await
        .ok_or_else(|| "取不到分片清单".to_string())?;
    let playlist = hls::parse(&text, &final_url).map_err(|e| e.to_string())?;
    if !playlist.is_master() {
        return Ok(playlist);
    }

    let best = playlist
        .variants
        .iter()
        .filter(|v| v.has_video())
        .max_by_key(|v| {
            let pixels = u64::from(v.width.unwrap_or(0)) * u64::from(v.height.unwrap_or(0));
            (pixels, v.bandwidth.unwrap_or(0))
        })
        .ok_or_else(|| "这份清单里没有带画面的流".to_string())?;
    let best_url = Url::parse(&best.url).map_err(|e| format!("清单地址无法解析: {}", e))?;
    let (final_url, text) = fetch_playlist_text(&best_url, credentials, page_headers)
        .await
        .ok_or_else(|| "取不到分片清单".to_string())?;
    let inner = hls::parse(&text, &final_url).map_err(|e| e.to_string())?;
    if inner.is_master() {
        // 主清单套主清单，再跟下去就不知道要跟几层了
        return Err("这份清单套得太深，认不出分片".to_string());
    }
    Ok(inner)
}

/// 分片清单没有总长度，拿已经下完那几段的平均值推一个，好让进度条有刻度。只用来显示，不参与任何判断，一段都没下完时不给数，别拿 0 去算
fn estimate_total(written: u64, done_segments: usize, total_segments: usize) -> Option<u64> {
    if done_segments == 0 || total_segments == 0 {
        return None;
    }
    Some(written / done_segments as u64 * total_segments as u64)
}

fn emit_progress(app: &tauri::AppHandle, task_id: u64, received: u64, total: Option<u64>) {
    let _ = app.emit(
        "external-video-progress",
        DownloadProgress {
            task_id,
            received_bytes: received,
            total_bytes: total,
        },
    );
}

/// 取消不是失败，前端按这个标记把它和真错误分开
pub const CANCELED: &str = "EXTERNAL_VIDEO_CANCELED";

/// 从地址推扩展名。取不到就按 mp4 算，反正导入时还要全流扫描，格式不对那关过不了
fn extension_from_url(url: &Url) -> String {
    let path = url.path().to_ascii_lowercase();
    for (ext, _) in VIDEO_EXTENSIONS {
        if path.ends_with(ext) {
            return ext.trim_start_matches('.').to_string();
        }
    }
    "mp4".to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base() -> Url {
        Url::parse("https://example.com/watch/page").unwrap()
    }

    #[test]
    fn finds_video_and_source_tags() {
        let html = r#"<video src="/media/a.mp4"></video><source src='https://cdn.example.com/b.webm'>"#;
        let found = scan_media_urls(html, &base());
        assert_eq!(
            found.iter().map(|c| c.url.as_str()).collect::<Vec<_>>(),
            vec![
                "https://example.com/media/a.mp4",
                "https://cdn.example.com/b.webm"
            ]
        );
        assert!(found.iter().all(|c| c.kind == CandidateKind::File));
    }

    #[test]
    fn finds_urls_escaped_inside_json() {
        // 播放地址藏在 inline script 的 JSON 里是最常见的形态，DOM 解析反而看不到
        let html = r#"<script>window.__DATA__={"playUrl":"https:\/\/cdn.example.com\/c.m3u8"}</script>"#;
        let found = scan_media_urls(html, &base());
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].url, "https://cdn.example.com/c.m3u8");
        assert_eq!(found[0].kind, CandidateKind::Hls);
    }

    #[test]
    fn resolves_relative_against_final_url_and_keeps_query() {
        let html = r#"<video src="../v/d.mp4?token=1&amp;sign=2">"#;
        let found = scan_media_urls(html, &base());
        assert_eq!(found[0].url, "https://example.com/v/d.mp4?token=1&sign=2");
        assert_eq!(found[0].label, "d.mp4");
    }

    #[test]
    fn skips_non_video_and_non_https() {
        let html = r#"<img src="/x.png"><a href="page.html"><video src="http://evil.com/e.mp4">"#;
        assert!(scan_media_urls(html, &base()).is_empty());
    }

    #[test]
    fn deduplicates_repeated_urls() {
        let html = r#"<video src="/a.mp4"><source src="/a.mp4"><source src="https://example.com/a.mp4">"#;
        let found = scan_media_urls(html, &base());
        assert_eq!(found.len(), 1);
    }

    #[test]
    fn direct_link_is_classified_without_fetching() {
        assert_eq!(
            classify_by_extension(&Url::parse("https://x.com/a.MP4?q=1").unwrap()),
            Some(CandidateKind::File)
        );
        assert_eq!(
            classify_by_extension(&Url::parse("https://x.com/list.m3u8").unwrap()),
            Some(CandidateKind::Hls)
        );
        assert_eq!(
            classify_by_extension(&Url::parse("https://x.com/watch").unwrap()),
            None
        );
    }

    #[test]
    fn content_type_classification() {
        assert_eq!(
            classify_by_content_type("video/mp4"),
            Some(CandidateKind::File)
        );
        assert_eq!(
            classify_by_content_type("application/vnd.apple.mpegurl; charset=utf-8"),
            Some(CandidateKind::Hls)
        );
        assert_eq!(classify_by_content_type("text/html; charset=utf-8"), None);
    }

    #[test]
    fn scheme_guard_rejects_plain_http_but_allows_loopback() {
        assert!(check_scheme(&Url::parse("https://a.com/").unwrap()).is_ok());
        assert!(check_scheme(&Url::parse("http://127.0.0.1:8080/").unwrap()).is_ok());
        assert!(check_scheme(&Url::parse("http://a.com/").unwrap()).is_err());
        assert!(check_scheme(&Url::parse("file:///c:/a.mp4").unwrap()).is_err());
    }

    #[test]
    fn candidate_cap_is_enforced() {
        let mut html = String::new();
        for i in 0..(MAX_CANDIDATES + 20) {
            html.push_str(&format!(r#"<source src="/v{}.mp4">"#, i));
        }
        assert_eq!(scan_media_urls(&html, &base()).len(), MAX_CANDIDATES);
    }

    /// 单文件与分片清单都按声明的大小先判，分片要加上已经写了的
    #[test]
    fn declared_size_is_checked_against_what_is_left() {
        assert!(check_declared_size(0, Some(MAX_VIDEO_BYTES)).is_ok());
        assert!(check_declared_size(0, Some(MAX_VIDEO_BYTES + 1)).is_err());
        assert!(check_declared_size(MAX_VIDEO_BYTES - 10, Some(11)).is_err());
        assert!(check_declared_size(MAX_VIDEO_BYTES - 10, Some(10)).is_ok());
        // 没声明的交给读正文时的实际计数
        assert!(check_declared_size(MAX_VIDEO_BYTES, None).is_ok());
    }

    /// 同一个短地址写几百遍，候选数始终是 1，每一遍却都要拼一次长基地址。拼接工作量用完就停，后面的地址不再看
    #[test]
    fn repeated_candidates_spend_the_join_budget() {
        let long_base = Url::parse(&format!("https://example.com/{}/page", "a".repeat(65_536))).unwrap();
        let html = format!("{}\"y.mp4\"", "\"x.mp4\"".repeat(600));
        let found = scan_media_urls(&html, &long_base);
        assert_eq!(found.len(), 1, "额度用完之后还在往下拼");
        assert!(found[0].url.ends_with("/x.mp4"));
    }

    // ── 容器解析：判断一个资源里到底有没有画面 ──

    fn make_box(box_type: &[u8; 4], body: &[u8]) -> Vec<u8> {
        let mut out = ((8 + body.len()) as u32).to_be_bytes().to_vec();
        out.extend_from_slice(box_type);
        out.extend_from_slice(body);
        out
    }

    /// hdlr 内容：1 字节版本 + 3 字节 flags + 4 字节预留 + 4 字节 handler type + 12 字节保留
    fn make_hdlr(handler: &[u8; 4]) -> Vec<u8> {
        let mut body = vec![0u8; 8];
        body.extend_from_slice(handler);
        body.extend_from_slice(&[0u8; 12]);
        make_box(b"hdlr", &body)
    }

    /// moov > trak > mdia > hdlr 的嵌套，真实文件就是这个形状
    fn make_moov(handlers: &[&[u8; 4]]) -> Vec<u8> {
        let mut moov_body = Vec::new();
        for handler in handlers {
            let mdia = make_box(b"mdia", &make_hdlr(handler));
            moov_body.extend_from_slice(&make_box(b"trak", &mdia));
        }
        make_box(b"moov", &moov_body)
    }

    fn has_video(data: &[u8]) -> Option<bool> {
        probe_container(data).map(|info| info.has_video())
    }

    #[test]
    fn audio_only_container_is_detected() {
        // 纯音轨：这正是分片流里那条音频，列给用户没有任何意义
        assert_eq!(has_video(&make_moov(&[b"soun"])), Some(false));
    }

    #[test]
    fn video_track_is_detected() {
        assert_eq!(has_video(&make_moov(&[b"vide"])), Some(true));
        // 音视频都有的普通 mp4 照样算有画面
        assert_eq!(has_video(&make_moov(&[b"soun", b"vide"])), Some(true));
    }

    #[test]
    fn ftyp_before_moov_is_skipped() {
        // 真实文件开头是 ftyp，解析器得跳过它继续往后走
        let mut data = make_box(b"ftyp", b"isom\0\0\x02\0isomiso2");
        data.extend_from_slice(&make_moov(&[b"vide"]));
        assert_eq!(has_video(&data), Some(true));
    }

    #[test]
    fn undecidable_input_yields_none_so_nothing_gets_dropped() {
        // 判断不了的一律返回 None，调用方据此保留候选：宁可多列一条让用户自己看，也不能把可用的东西判死
        assert_eq!(has_video(b""), None);
        assert_eq!(has_video(b"\x1a\x45\xdf\xa3 webm-ish garbage"), None);
        // 是 BMFF 但前段里没有轨道信息（moov 在文件尾的普通 mp4 就是这样）
        assert_eq!(has_video(&make_box(b"ftyp", b"isom")), None);
    }

    /// mdhd：[1 版本][3 flags][4 创建][4 修改][4 时间刻度][4 时长]
    fn make_mdhd(timescale: u32) -> Vec<u8> {
        let mut body = vec![0u8; 12];
        body.extend_from_slice(&timescale.to_be_bytes());
        body.extend_from_slice(&[0u8; 8]);
        make_box(b"mdhd", &body)
    }

    /// stts：[1 版本][3 flags][4 条目数][4 样本数][4 每样本时长]
    fn make_stts(sample_delta: u32) -> Vec<u8> {
        let mut body = vec![0u8; 4];
        body.extend_from_slice(&1u32.to_be_bytes());
        body.extend_from_slice(&100u32.to_be_bytes());
        body.extend_from_slice(&sample_delta.to_be_bytes());
        make_box(b"stts", &body)
    }

    /// tkhd：track_ID 在 12，宽高在 76/80（16.16 定点）
    fn make_tkhd(track_id: u32, width: u32, height: u32) -> Vec<u8> {
        let mut body = vec![0u8; 84];
        body[12..16].copy_from_slice(&track_id.to_be_bytes());
        body[76..80].copy_from_slice(&(width << 16).to_be_bytes());
        body[80..84].copy_from_slice(&(height << 16).to_be_bytes());
        make_box(b"tkhd", &body)
    }

    /// trex：[1 版本][3 flags][4 track_ID][4 描述索引][4 每帧时长]
    fn make_mvex(track_id: u32, default_duration: u32) -> Vec<u8> {
        let mut body = vec![0u8; 4];
        body.extend_from_slice(&track_id.to_be_bytes());
        body.extend_from_slice(&1u32.to_be_bytes());
        body.extend_from_slice(&default_duration.to_be_bytes());
        body.extend_from_slice(&[0u8; 8]);
        make_box(b"mvex", &make_box(b"trex", &body))
    }

    /// 一条完整视频轨：tkhd 给尺寸，mdia 里 hdlr 给类型、mdhd 给刻度、stts 给每帧时长
    fn make_video_trak(
        track_id: u32,
        timescale: u32,
        sample_delta: Option<u32>,
    ) -> Vec<u8> {
        let mut mdia_body = make_hdlr(b"vide");
        mdia_body.extend_from_slice(&make_mdhd(timescale));
        if let Some(delta) = sample_delta {
            let stbl = make_box(b"stbl", &make_stts(delta));
            mdia_body.extend_from_slice(&make_box(b"minf", &stbl));
        }
        let mut trak_body = make_tkhd(track_id, 1920, 1080);
        trak_body.extend_from_slice(&make_box(b"mdia", &mdia_body));
        make_box(b"trak", &trak_body)
    }

    #[test]
    fn fps_comes_from_stts_for_plain_mp4() {
        // 30000 / 1001 = 29.97，这是最常见的 NTSC 帧率
        let moov = make_box(b"moov", &make_video_trak(1, 30000, Some(1001)));
        let info = probe_container(&moov).expect("解析");
        assert_eq!(info.width, Some(1920));
        assert_eq!(info.height, Some(1080));
        let fps = info.fps.expect("帧率");
        assert!((fps - 29.97).abs() < 0.01, "{}", fps);
    }

    #[test]
    fn fps_falls_back_to_trex_for_fragmented_streams() {
        // 分片流的 init segment 里 stts 是空的，每帧时长只在 mvex > trex，不认这条路的话分片流永远显示不出帧率
        let mut moov_body = make_video_trak(1, 16000, None);
        moov_body.extend_from_slice(&make_mvex(1, 640));
        let info = probe_container(&make_box(b"moov", &moov_body)).expect("解析");
        let fps = info.fps.expect("帧率");
        assert!((fps - 25.0).abs() < 0.01, "{}", fps);
    }

    /// tfhd：[1 版本][3 flags][4 track_ID]，可选字段按 flags 顺序排。这里置上 0x000008（默认时长存在）与 0x000002（描述索引存在，占 4 字节要跳过）
    fn make_tfhd(track_id: u32, default_duration: u32) -> Vec<u8> {
        let mut body = vec![0u8];
        body.extend_from_slice(&[0x00, 0x00, 0x0a]);
        body.extend_from_slice(&track_id.to_be_bytes());
        body.extend_from_slice(&7u32.to_be_bytes()); // 描述索引，占位待跳过
        body.extend_from_slice(&default_duration.to_be_bytes());
        make_box(b"tfhd", &body)
    }

    /// trun：置 0x000100（逐样本时长存在）与 0x000001（data offset 存在，占 4 字节）
    fn make_trun(first_duration: u32) -> Vec<u8> {
        let mut body = vec![0u8];
        body.extend_from_slice(&[0x00, 0x01, 0x01]);
        body.extend_from_slice(&3u32.to_be_bytes()); // 样本数
        body.extend_from_slice(&0u32.to_be_bytes()); // data offset，占位待跳过
        body.extend_from_slice(&first_duration.to_be_bytes());
        make_box(b"trun", &body)
    }

    fn make_moof(traf_inner: Vec<u8>) -> Vec<u8> {
        make_box(b"moof", &make_box(b"traf", &traf_inner))
    }

    #[test]
    fn fps_falls_back_to_fragment_when_trex_says_zero() {
        // 实测 B 站的 init segment 就是这样：trex 把每帧时长填 0，真值在第一个分片的 tfhd 里。不认这条路，分片流永远显示不出帧率
        let mut moov_body = make_video_trak(1, 16000, None);
        moov_body.extend_from_slice(&make_mvex(1, 0));
        let mut data = make_box(b"moov", &moov_body);
        data.extend_from_slice(&make_moof(make_tfhd(1, 640)));

        let info = probe_container(&data).expect("解析");
        let fps = info.fps.expect("帧率");
        assert!((fps - 25.0).abs() < 0.01, "{}", fps);
    }

    #[test]
    fn fps_reads_trun_when_tfhd_has_no_default() {
        let mut moov_body = make_video_trak(1, 30000, None);
        moov_body.extend_from_slice(&make_mvex(1, 0));
        let mut data = make_box(b"moov", &moov_body);
        data.extend_from_slice(&make_moof(make_trun(1001)));

        let fps = probe_container(&data).expect("解析").fps.expect("帧率");
        assert!((fps - 29.97).abs() < 0.01, "{}", fps);
    }

    #[test]
    fn fragment_of_another_track_is_not_used_for_video_fps() {
        // 分片属于音轨时不能拿它的帧长当画面帧率
        let mut moov_body = make_video_trak(1, 16000, None);
        moov_body.extend_from_slice(&make_mvex(1, 0));
        let mut data = make_box(b"moov", &moov_body);
        data.extend_from_slice(&make_moof(make_tfhd(2, 1024)));

        assert_eq!(probe_container(&data).expect("解析").fps, None);
    }

    #[test]
    fn nonsense_fps_is_dropped_rather_than_shown() {
        // 字段对不上会算出离谱的值，宁可不显示也别给用户一个错的
        let moov = make_box(b"moov", &make_video_trak(1, 90000, Some(1)));
        let info = probe_container(&moov).expect("解析");
        assert_eq!(info.fps, None);
    }

    #[test]
    fn audio_track_dimensions_do_not_leak_into_video_fields() {
        // 音轨的 tkhd 宽高是 0，不能把它当成画面尺寸
        let mut moov_body = make_box(b"trak", &{
            let mut body = make_tkhd(2, 0, 0);
            body.extend_from_slice(&make_box(b"mdia", &make_hdlr(b"soun")));
            body
        });
        moov_body.extend_from_slice(&make_video_trak(1, 30000, Some(1000)));
        let info = probe_container(&make_box(b"moov", &moov_body)).expect("解析");
        assert!(info.has_video());
        assert_eq!(info.width, Some(1920));
    }

    #[test]
    fn malformed_box_size_does_not_hang() {
        // 长度字段小于头本身，继续往下走会原地打转
        let mut data = 2u32.to_be_bytes().to_vec();
        data.extend_from_slice(b"moov");
        data.extend_from_slice(&[0u8; 32]);
        assert_eq!(has_video(&data), None);
    }

    // ── 下面几条起本地 HTTP 服务。凭证有没有真发出去、跨域有没有真丢掉，只有看服务端收到的请求原文才作数，读自己的代码不算数 ──

    use crate::download_credentials::HeaderEntry;
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;
    use std::sync::{Arc, Mutex};

    #[derive(Default)]
    struct Recorded {
        requests: Mutex<Vec<String>>,
    }

    /// 极简 HTTP 服务：按顺序吐预置响应，同时把收到的请求原文记下来
    fn spawn_server(responses: Vec<String>) -> (u16, Arc<Recorded>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let recorded = Arc::new(Recorded::default());
        let sink = recorded.clone();
        std::thread::spawn(move || {
            for (index, mut stream) in listener.incoming().flatten().enumerate() {
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut raw = String::new();
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap_or(0) == 0 {
                        break;
                    }
                    let done = line == "\r\n" || line == "\n";
                    raw.push_str(&line);
                    if done {
                        break;
                    }
                }
                sink.requests.lock().unwrap().push(raw);
                let response = responses
                    .get(index)
                    .cloned()
                    .unwrap_or_else(|| html_response("fallback"));
                let _ = stream.write_all(response.as_bytes());
                let _ = stream.flush();
                if index + 1 >= responses.len() {
                    break;
                }
            }
        });
        (port, recorded)
    }

    fn html_response(body: &str) -> String {
        format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        )
    }

    fn block_on<F: std::future::Future>(future: F) -> F::Output {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(future)
    }

    fn temp_credentials(tag: &str) -> DownloadCredentials {
        let dir = std::env::temp_dir().join(format!(
            "hm-extvideo-{}-{}",
            tag,
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        DownloadCredentials::load(&dir)
    }

    fn recorded_text(log: &Arc<Recorded>) -> String {
        log.requests.lock().unwrap().join("\n").to_ascii_lowercase()
    }

    fn playlist_response(body: &str) -> String {
        format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/vnd.apple.mpegurl\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        )
    }

    /// 一份分片清单，展开主清单时会被取来问时长
    const MEDIA_PLAYLIST: &str =
        "#EXTM3U\n#EXT-X-MAP:URI=\"init.mp4\"\n#EXTINF:6,\na.m4s\n#EXTINF:4,\nb.m4s\n#EXT-X-ENDLIST\n";

    fn hls_candidate(port: u16) -> VideoCandidate {
        let url = Url::parse(&format!("http://127.0.0.1:{}/master.m3u8", port)).unwrap();
        make_candidate(url, CandidateKind::Hls)
    }

    #[test]
    fn master_playlist_expands_into_one_candidate_per_quality() {
        let master = "#EXTM3U\n\
            #EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=8000000,CODECS=\"avc1.64002a,mp4a.40.2\",RESOLUTION=1920x1080,FRAME-RATE=60.000\n\
            v9/index.m3u8\n\
            #EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=900000,CODECS=\"avc1.64001e\",RESOLUTION=640x360,FRAME-RATE=30.000\n\
            v3/index.m3u8\n";
        let (port, _log) = spawn_server(vec![
            playlist_response(master),
            playlist_response(MEDIA_PLAYLIST),
        ]);
        let credentials = temp_credentials("hls-expand");

        let expanded = block_on(expand_hls_candidate(
            &hls_candidate(port),
            &credentials,
            &PageHeaders::default(),
        ));

        // 一档清晰度一条候选，用户照分辨率挑，跟挑单文件直链是同一个操作
        assert_eq!(expanded.len(), 2);
        let best = &expanded[0];
        assert_eq!((best.width, best.height), (Some(1920), Some(1080)));
        assert_eq!(best.fps, Some(60.0));
        // 时长来自分片清单，各档一样是 HLS 的协议保证，所以只问了第一档
        assert_eq!(best.duration_secs, Some(10.0));
        // 8000000 bit/s × 10s ÷ 8 = 10 MB
        assert_eq!(best.size, Some(10_000_000));
        assert!(best.size_estimated, "估出来的体积必须标记，界面要显示成「约」");
    }

    #[test]
    fn same_named_variants_get_their_folder_back() {
        // 实测 Apple 那条老示例就是这样：四档清晰度全叫 prog_index.m3u8，摆在一起是一模一样的四行，能区分它们的 gear1/gear2 在上一级目录里
        let master = "#EXTM3U\n\
            #EXT-X-STREAM-INF:BANDWIDTH=232370,CODECS=\"avc1.4d4015\"\n\
            gear1/prog_index.m3u8\n\
            #EXT-X-STREAM-INF:BANDWIDTH=991714,CODECS=\"avc1.4d401e\"\n\
            gear3/prog_index.m3u8\n";
        let (port, _log) = spawn_server(vec![
            playlist_response(master),
            playlist_response(MEDIA_PLAYLIST),
        ]);
        let credentials = temp_credentials("hls-label");

        let expanded = block_on(expand_hls_candidate(
            &hls_candidate(port),
            &credentials,
            &PageHeaders::default(),
        ));

        let labels: Vec<&str> = expanded.iter().map(|c| c.label.as_str()).collect();
        assert_eq!(labels, vec!["gear1/prog_index.m3u8", "gear3/prog_index.m3u8"]);
    }

    #[test]
    fn distinct_names_are_left_alone() {
        // 名字本来就不一样就别往上翻目录，一个文件名够认了
        let master = "#EXTM3U\n\
            #EXT-X-STREAM-INF:BANDWIDTH=232370,CODECS=\"avc1.4d4015\",RESOLUTION=640x360\n\
            low.m3u8\n\
            #EXT-X-STREAM-INF:BANDWIDTH=991714,CODECS=\"avc1.4d401e\",RESOLUTION=1920x1080\n\
            high.m3u8\n";
        let (port, _log) = spawn_server(vec![
            playlist_response(master),
            playlist_response(MEDIA_PLAYLIST),
        ]);
        let credentials = temp_credentials("hls-label-ok");

        let expanded = block_on(expand_hls_candidate(
            &hls_candidate(port),
            &credentials,
            &PageHeaders::default(),
        ));

        let labels: Vec<&str> = expanded.iter().map(|c| c.label.as_str()).collect();
        assert_eq!(labels, vec!["low.m3u8", "high.m3u8"]);
    }

    #[test]
    fn audio_only_variant_never_becomes_a_candidate() {
        // 拆分流里音频单独成档。离线 MV 只用画面，给用户一条音轨毫无意义
        let master = "#EXTM3U\n\
            #EXT-X-STREAM-INF:BANDWIDTH=8000000,CODECS=\"avc1.64002a\",RESOLUTION=1920x1080\n\
            v/index.m3u8\n\
            #EXT-X-STREAM-INF:BANDWIDTH=128000,CODECS=\"mp4a.40.2\"\n\
            a/index.m3u8\n";
        let (port, _log) = spawn_server(vec![
            playlist_response(master),
            playlist_response(MEDIA_PLAYLIST),
        ]);
        let credentials = temp_credentials("hls-audio");

        let expanded = block_on(expand_hls_candidate(
            &hls_candidate(port),
            &credentials,
            &PageHeaders::default(),
        ));

        assert_eq!(expanded.len(), 1);
        assert!(expanded[0].url.contains("/v/"), "{}", expanded[0].url);
    }

    #[test]
    fn unreachable_playlist_keeps_the_original_candidate() {
        // 展开失败不等于这条候选没用，判断不了就原样留着（与容器探测那边同一口径）
        let (port, _log) = spawn_server(vec!["HTTP/1.1 500 Server Error\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string()]);
        let credentials = temp_credentials("hls-fail");
        let original = hls_candidate(port);

        let expanded = block_on(expand_hls_candidate(&original, &credentials, &PageHeaders::default()));

        assert_eq!(expanded.len(), 1);
        assert_eq!(expanded[0].url, original.url);
    }

    #[test]
    fn downloading_a_master_playlist_picks_the_largest_picture() {
        // 小的排在前面，确保挑的是画面最大那档而不是撞上的第一档
        let master = "#EXTM3U\n\
            #EXT-X-STREAM-INF:BANDWIDTH=900000,CODECS=\"avc1.64001e\",RESOLUTION=640x360\n\
            small/index.m3u8\n\
            #EXT-X-STREAM-INF:BANDWIDTH=8000000,CODECS=\"avc1.64002a\",RESOLUTION=1920x1080\n\
            big/index.m3u8\n";
        let (port, log) = spawn_server(vec![
            playlist_response(master),
            playlist_response(MEDIA_PLAYLIST),
        ]);
        let credentials = temp_credentials("hls-pick");
        let url = Url::parse(&format!("http://127.0.0.1:{}/master.m3u8", port)).unwrap();

        let playlist = block_on(fetch_media_playlist(&url, &credentials, &PageHeaders::default())).unwrap();

        assert_eq!(playlist.segments.len(), 2);
        let raw = recorded_text(&log);
        assert!(raw.contains("/big/index.m3u8"), "{}", raw);
        assert!(!raw.contains("/small/index.m3u8"), "{}", raw);
    }

    fn media_playlist(body: &str) -> hls::HlsPlaylist {
        let base = Url::parse("https://cdn.example.com/x/index.m3u8").unwrap();
        hls::parse(body, &base).expect("解析")
    }

    #[test]
    fn ts_segments_are_refused_with_a_reason_that_says_why() {
        // TS 容器浏览器不认，下回来也是播不了的字节。明确挡住，避免拖到导入那关才失败
        let ts = media_playlist("#EXTM3U\n#EXTINF:9,\na.ts\n#EXT-X-ENDLIST\n");
        let error = check_downloadable(&ts).unwrap_err();
        assert!(error.contains("TS"), "{}", error);

        // 同样的结构换成 fMP4 就放行：init 加分片拼起来就是合法 mp4
        let fmp4 = media_playlist(MEDIA_PLAYLIST);
        assert!(check_downloadable(&fmp4).is_ok());
    }

    #[test]
    fn encrypted_or_live_playlists_are_refused() {
        let encrypted = media_playlist(
            "#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"k\"\n#EXT-X-MAP:URI=\"i.mp4\"\n#EXTINF:9,\na.m4s\n#EXT-X-ENDLIST\n",
        );
        assert!(check_downloadable(&encrypted).unwrap_err().contains("加密"));

        // 没有 ENDLIST 就是还在直播，没有"下完"这回事
        let live = media_playlist("#EXTM3U\n#EXT-X-MAP:URI=\"i.mp4\"\n#EXTINF:9,\na.m4s\n");
        assert!(check_downloadable(&live).unwrap_err().contains("直播"));
    }

    #[test]
    fn byte_range_header_is_inclusive_on_both_ends() {
        // 实测数字：721 起取 5874288 字节，末位 5875008，下一段正好从 5875009 开始。末位不减一就会和下一段重叠一个字节，拼出来的文件从那里整个错位
        assert_eq!(range_header_value(721, 5874288), "bytes=721-5875008");
    }

    #[test]
    fn progress_total_is_only_estimated_after_a_segment_lands() {
        // 一段都没下完时没有推算依据，不能拿 0 去算
        assert_eq!(estimate_total(0, 0, 10), None);
        // 下完 2 段共 200 字节，10 段就推成 1000
        assert_eq!(estimate_total(200, 2, 10), Some(1000));
    }

    #[test]
    fn configured_headers_ride_along() {
        let (port, log) = spawn_server(vec![html_response(r#"<video src="/a.mp4">"#)]);
        let credentials = temp_credentials("headers");
        credentials
            .set(
                "127.0.0.1",
                vec![HeaderEntry {
                    name: "Cookie".to_string(),
                    value: "SESS=1".to_string(),
                }],
            )
            .unwrap();

        let url = Url::parse(&format!("http://127.0.0.1:{}/page", port)).unwrap();
        block_on(fetch_following_redirects(&url, &credentials)).unwrap();

        assert!(recorded_text(&log).contains("cookie: sess=1"));
    }

    #[test]
    fn user_agent_from_credentials_overrides_the_default() {
        let (port, log) = spawn_server(vec![html_response("<p>hi</p>")]);
        let credentials = temp_credentials("ua");
        credentials
            .set(
                "127.0.0.1",
                vec![HeaderEntry {
                    name: "User-Agent".to_string(),
                    value: "MyAgent/1".to_string(),
                }],
            )
            .unwrap();

        let url = Url::parse(&format!("http://127.0.0.1:{}/page", port)).unwrap();
        let _ = block_on(fetch_following_redirects(&url, &credentials));

        let raw = recorded_text(&log);
        assert!(raw.contains("user-agent: myagent/1"), "{}", raw);
        // 默认 UA 必须被顶掉而不是两条并存，不然对面看到的是哪个全凭实现细节
        assert!(!raw.contains("chrome/120"), "默认 UA 没被覆盖: {}", raw);
    }

    #[test]
    fn credentials_are_dropped_after_cross_host_redirect() {
        let (target_port, target_log) = spawn_server(vec![html_response(r#"<video src="/v.mp4">"#)]);
        // localhost 与 127.0.0.1 指向同一台机器，但 host 字符串不同，对域名匹配来说就是两个域，正好拿来造跨域跳转
        let redirect = format!(
            "HTTP/1.1 302 Found\r\nLocation: http://localhost:{}/final\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            target_port
        );
        let (entry_port, entry_log) = spawn_server(vec![redirect]);

        let credentials = temp_credentials("redirect");
        credentials
            .set(
                "127.0.0.1",
                vec![HeaderEntry {
                    name: "Cookie".to_string(),
                    value: "SECRET=x".to_string(),
                }],
            )
            .unwrap();

        let url = Url::parse(&format!("http://127.0.0.1:{}/start", entry_port)).unwrap();
        let _ = block_on(fetch_following_redirects(&url, &credentials));

        assert!(
            recorded_text(&entry_log).contains("secret=x"),
            "第一跳该带凭证"
        );
        assert!(
            !recorded_text(&target_log).contains("secret=x"),
            "跨到别的 host 之后绝不能把凭证带过去"
        );
    }

    /// 嗅探抄下来的页面头同理：Cookie 只回原 host，跳到别处只带防盗链那几个
    #[test]
    fn sniffed_cookie_is_dropped_after_cross_host_redirect() {
        let (target_port, target_log) = spawn_server(vec![html_response("ok")]);
        let redirect = format!(
            "HTTP/1.1 302 Found\r\nLocation: http://localhost:{}/final\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            target_port
        );
        let (entry_port, entry_log) = spawn_server(vec![redirect]);
        let credentials = temp_credentials("sniffed-redirect");
        let url = Url::parse(&format!("http://127.0.0.1:{}/start", entry_port)).unwrap();
        let page_headers = PageHeaders::new(
            url.clone(),
            vec![
                ("Cookie".to_string(), "PAGESECRET=y".to_string()),
                ("Referer".to_string(), "http://127.0.0.1/page".to_string()),
            ],
        );

        let _ = block_on(send_following_redirects(&url, &credentials, &page_headers));

        assert!(recorded_text(&entry_log).contains("pagesecret=y"), "原 host 该带页面 cookie");
        let target = recorded_text(&target_log);
        assert!(!target.contains("pagesecret=y"), "页面 cookie 被带到了别的 host");
        assert!(target.contains("referer: http://127.0.0.1/page"), "防盗链头该照常带");
    }

    /// 变体清单落在别的 host 上：请求直接从变体地址开始，出处仍是主清单，Cookie 不能带过去。拿"这次请求从哪开始"当出处的话，第一跳就会被当成同源。
    #[test]
    fn sniffed_cookie_stays_with_its_origin_when_request_starts_elsewhere() {
        let (variant_port, variant_log) = spawn_server(vec![html_response("ok")]);
        let credentials = temp_credentials("sniffed-variant");
        let origin = Url::parse("http://127.0.0.1:1/master.m3u8").unwrap();
        let page_headers = PageHeaders::new(
            origin,
            vec![("Cookie".to_string(), "PAGESECRET=y".to_string())],
        );

        let variant = Url::parse(&format!("http://localhost:{}/variant.m3u8", variant_port)).unwrap();
        let _ = block_on(send_following_redirects(&variant, &credentials, &page_headers));

        assert!(!recorded_text(&variant_log).contains("pagesecret=y"), "页面 cookie 被带到了变体所在的别的 host");
    }

    /// 服务端不理 Range、回 200 加整个大文件：只收上限那么多就停，不把整个响应读进内存
    #[test]
    fn head_read_stops_at_limit_when_range_is_ignored() {
        let body = "a".repeat(3 * 1024 * 1024);
        let (port, _) = spawn_server(vec![html_response(&body)]);
        let url = Url::parse(&format!("http://127.0.0.1:{}/v.mp4", port)).unwrap();
        let head = block_on(async {
            let response = client().unwrap().get(url).send().await.unwrap();
            read_head(response, PROBE_HEAD_BYTES).await
        })
        .unwrap();
        assert_eq!(head.len() as u64, PROBE_HEAD_BYTES);
    }

    /// 同 host 换端口也不算同源，凭证类的头不带
    #[test]
    fn page_headers_treat_other_port_as_other_origin() {
        let headers = PageHeaders::new(
            Url::parse("https://a.example/x").unwrap(),
            vec![
                ("Authorization".to_string(), "Bearer t".to_string()),
                ("Referer".to_string(), "https://a.example/".to_string()),
            ],
        );
        let names = |target: &str| -> Vec<String> {
            headers
                .for_target(&Url::parse(target).unwrap())
                .into_iter()
                .map(|(name, _)| name)
                .collect()
        };
        assert_eq!(names("https://a.example:443/y"), vec!["Authorization", "Referer"]);
        assert_eq!(names("https://a.example:8443/y"), vec!["Referer"]);
        assert_eq!(names("https://b.example/y"), vec!["Referer"]);
    }

    /// 一份主清单摊出上百档，展开后的候选总数照样只留 MAX_CANDIDATES 个
    #[test]
    fn expanded_variants_obey_the_candidate_limit() {
        let mut master = String::from("#EXTM3U\n");
        for i in 0..(MAX_CANDIDATES + 60) {
            master.push_str(&format!("#EXT-X-STREAM-INF:BANDWIDTH={}\nv{}/index.m3u8\n", i + 1, i));
        }
        let (port, _log) = spawn_server(vec![
            playlist_response(&master),
            playlist_response(MEDIA_PLAYLIST),
        ]);
        let credentials = temp_credentials("hls-cap");

        let expanded = block_on(expand_hls_in_place(vec![hls_candidate(port)], &credentials, None));

        assert_eq!(expanded.len(), MAX_CANDIDATES);
    }

    /// 过期时间之内连着记很多地址，表的条数也有上限，刚记下的那条留着
    #[test]
    fn sniffed_headers_keep_a_bounded_number_of_entries() {
        let sniffed = SniffedHeaders::new();
        let headers = || vec![("Referer".to_string(), "https://a.example/".to_string())];
        for i in 0..(MAX_SNIFFED_HEADER_ENTRIES + 10) {
            sniffed.remember(&format!("https://a.example/{}.mp4", i), headers());
        }
        assert_eq!(sniffed.entries.lock().unwrap().len(), MAX_SNIFFED_HEADER_ENTRIES);
        let newest = format!("https://a.example/{}.mp4", MAX_SNIFFED_HEADER_ENTRIES + 9);
        assert!(!sniffed.take(&newest).is_empty());
    }
}
