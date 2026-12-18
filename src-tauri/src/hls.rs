// HLS 清单解析。只认 RFC 8216 里定义的标签，不认识任何具体站点。
//
// 为什么本体自己解析，而不是把 m3u8 直接丢给 ffmpeg：离线 MV 只用画面（播放时全程静音，音频永远来自歌曲本身），而现代 HLS 普遍把音视频拆成各自独立的流。我们要的那条视频流本身就是一串 fMP4 分片，init 加分片按序拼起来就是一个合法的 mp4，转封装这一步根本不存在。真正需要外部工具的只剩 TS 分片那种老形态。
//
// 所以这个模块的产出只有两样：这份清单里有哪些画面变体（让用户照分辨率挑），以及选定之后要按顺序取哪些字节。

use reqwest::Url;

/// 主清单里的一条变体流。同一个视频的不同清晰度各是一条
#[derive(Debug, Clone, PartialEq)]
pub struct HlsVariant {
    pub url: String,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub fps: Option<f64>,
    /// 码率。清单不给时长时靠它和时长估体积
    pub bandwidth: Option<u64>,
    pub codecs: Option<String>,
}

/// 一个分片，或者 init segment
#[derive(Debug, Clone, PartialEq)]
pub struct HlsSegment {
    pub url: String,
    /// 字节范围 (起点, 长度)。整个流装在单个文件里时靠它切分
    pub byte_range: Option<(u64, u64)>,
}

/// 分片的容器格式，决定下完之后能不能直接拿去用
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SegmentFormat {
    /// fMP4：init 加分片按序拼接就是合法 mp4，不需要转封装
    FragmentedMp4,
    /// MPEG-TS：拼起来是 TS 流，浏览器不认这个容器，得转封装才能用
    MpegTs,
    /// 认不出来，交给下载完之后的校验去判
    Unknown,
}

#[derive(Debug, Default, PartialEq)]
pub struct HlsPlaylist {
    /// 主清单解出来的变体。这是媒体清单时为空
    pub variants: Vec<HlsVariant>,
    /// fMP4 的 init segment，拼接时必须排在最前面
    pub init: Option<HlsSegment>,
    pub segments: Vec<HlsSegment>,
    /// 各分片时长累加。HLS 的时长在清单里就有，不用下下来再解容器
    pub duration_secs: Option<f64>,
    /// 分片被加密了。我们不做解密，认出来是为了给用户一句准话，而不是下一堆解不开的字节让导入那关去失败
    pub encrypted: bool,
    /// 没有 ENDLIST 就是还在直播，没有"下完"这回事
    pub live: bool,
}

impl HlsPlaylist {
    /// 有变体就是主清单，得再取一层才能拿到分片
    pub fn is_master(&self) -> bool {
        !self.variants.is_empty()
    }

    /// 分片格式。有 init segment 基本就是 fMP4，那个 box 结构是它独有的；没有的话看分片后缀
    pub fn segment_format(&self) -> SegmentFormat {
        if self.init.is_some() {
            return SegmentFormat::FragmentedMp4;
        }
        let Some(first) = self.segments.first() else {
            return SegmentFormat::Unknown;
        };
        let path = first
            .url
            .split(['?', '#'])
            .next()
            .unwrap_or_default()
            .to_ascii_lowercase();
        if path.ends_with(".ts") || path.ends_with(".mpegts") {
            SegmentFormat::MpegTs
        } else if path.ends_with(".mp4") || path.ends_with(".m4s") {
            SegmentFormat::FragmentedMp4
        } else {
            SegmentFormat::Unknown
        }
    }

    /// 按下载顺序列出要取的片段，init 排在最前
    pub fn download_order(&self) -> Vec<&HlsSegment> {
        self.init.iter().chain(self.segments.iter()).collect()
    }
}

/// 视频编码的前缀。认这个是为了把纯音频变体挑出去，编码名是 RFC 6381 定的标准写法，跟是哪个站没关系
const VIDEO_CODEC_PREFIXES: &[&str] = &["avc1", "avc3", "hvc1", "hev1", "vp08", "vp09", "av01"];

impl HlsVariant {
    /// 这条变体带不带画面。CODECS 没写就当带（判断不了不武断丢弃，与嗅探那边同一口径）
    pub fn has_video(&self) -> bool {
        let Some(codecs) = &self.codecs else {
            return true;
        };
        if codecs.trim().is_empty() {
            return true;
        }
        codecs.split(',').any(|codec| {
            let codec = codec.trim().to_ascii_lowercase();
            VIDEO_CODEC_PREFIXES
                .iter()
                .any(|prefix| codec.starts_with(prefix))
        })
    }
}

/// 一份清单最多接受多少段。正片再长也到不了这个量级，超了基本是拿到了直播清单，或者是份构造出来的东西
const MAX_SEGMENTS: usize = 20_000;
/// 主清单最多接受多少档变体。真实的主清单十来档，带多组音轨的也就几十
const MAX_VARIANTS: usize = 200;
/// 拼绝对地址的总工作量，按每次拼接的长度上界累计。短的相对路径拼上长的基地址会被放大，所以按展开后的长度算
const MAX_EXPANDED_URL_BYTES: usize = 32 * 1024 * 1024;
/// 一个标签最多多少个属性。RFC 8216 里属性最多的 STREAM-INF 也就十来个
const MAX_ATTRIBUTES: usize = 64;

#[derive(Debug, PartialEq)]
pub enum ParseError {
    /// 没有 `#EXTM3U` 头，调用方当"这不是 HLS"处理
    NotHls,
    /// 超出解析预算，带着给用户看的原因
    TooLarge(String),
}

impl std::fmt::Display for ParseError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ParseError::NotHls => write!(f, "这不是一份 HLS 清单"),
            ParseError::TooLarge(reason) => write!(f, "{}", reason),
        }
    }
}

/// 解析一份清单。
///
/// 清单来自任意网页，条数和地址长度都由对方说了算，所以上限要在攒进列表之前判，等整份解析完再数就已经把内存分配出去了
pub fn parse(text: &str, base: &Url) -> Result<HlsPlaylist, ParseError> {
    if !text.trim_start().starts_with("#EXTM3U") {
        return Err(ParseError::NotHls);
    }
    let mut url_budget = MAX_EXPANDED_URL_BYTES;
    let mut playlist = HlsPlaylist {
        live: true,
        ..Default::default()
    };
    // 这三个是"下一条 URI 行"的待用状态，读到 URI 行就消费掉
    let mut pending_variant: Option<HlsVariant> = None;
    let mut pending_range: Option<(u64, u64)> = None;
    let mut pending_duration: Option<f64> = None;
    let mut total_duration = 0.0f64;
    let mut has_duration = false;
    // BYTERANGE 省略起点时接着上一个分片的末尾往下排
    let mut range_cursor: u64 = 0;

    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }

        if let Some(rest) = line.strip_prefix("#EXT-X-STREAM-INF:") {
            pending_variant = Some(variant_from_attributes(&parse_attributes(rest)?));
            continue;
        }
        if let Some(rest) = line.strip_prefix("#EXT-X-MAP:") {
            let attributes = parse_attributes(rest)?;
            if let Some(uri) = attribute(&attributes, "URI") {
                if let Some(absolute) = expand_uri(base, &uri, &mut url_budget)? {
                    let range = attribute(&attributes, "BYTERANGE")
                        .and_then(|value| parse_byte_range(&value, 0));
                    if let Some((offset, length)) = range {
                        range_cursor = offset + length;
                    }
                    playlist.init = Some(HlsSegment {
                        url: absolute.to_string(),
                        byte_range: range,
                    });
                }
            }
            continue;
        }
        if let Some(rest) = line.strip_prefix("#EXT-X-BYTERANGE:") {
            pending_range = parse_byte_range(rest, range_cursor);
            if let Some((offset, length)) = pending_range {
                range_cursor = offset + length;
            }
            continue;
        }
        if let Some(rest) = line.strip_prefix("#EXTINF:") {
            pending_duration = rest
                .split(',')
                .next()
                .and_then(|value| value.trim().parse::<f64>().ok());
            continue;
        }
        if let Some(rest) = line.strip_prefix("#EXT-X-KEY:") {
            // METHOD=NONE 是显式声明"这段不加密"，不算加密
            let method = attribute(&parse_attributes(rest)?, "METHOD").unwrap_or_default();
            if !method.eq_ignore_ascii_case("NONE") && !method.is_empty() {
                playlist.encrypted = true;
            }
            continue;
        }
        if line.starts_with("#EXT-X-ENDLIST") {
            playlist.live = false;
            continue;
        }
        if line.starts_with('#') {
            continue;
        }

        // 到这儿就是一行 URI，它属于上面攒着的那些标签
        if pending_variant.is_some() && playlist.variants.len() >= MAX_VARIANTS {
            return Err(ParseError::TooLarge(format!("清单里的清晰度超过 {} 档", MAX_VARIANTS)));
        }
        if pending_variant.is_none() && playlist.segments.len() >= MAX_SEGMENTS {
            return Err(ParseError::TooLarge(format!("分片数超过 {} 段", MAX_SEGMENTS)));
        }
        let Some(absolute) = expand_uri(base, line, &mut url_budget)? else {
            pending_variant = None;
            pending_range = None;
            pending_duration = None;
            continue;
        };
        if let Some(mut variant) = pending_variant.take() {
            variant.url = absolute.to_string();
            playlist.variants.push(variant);
        } else {
            if let Some(duration) = pending_duration.take() {
                total_duration += duration;
                has_duration = true;
            }
            playlist.segments.push(HlsSegment {
                url: absolute.to_string(),
                byte_range: pending_range.take(),
            });
        }
        pending_range = None;
        pending_duration = None;
    }

    if has_duration && total_duration > 0.0 {
        playlist.duration_secs = Some(total_duration);
    }
    Ok(playlist)
}

/// 把清单里的一个 URI 拼成绝对地址，拼不成返回 None。
///
/// 每拼一次都扣展开额度，先按上界扣、再按实际长度补差，拼没拼成、结果留不留都扣：拼接本身就要把整个基地址复制一遍，反复出现的覆盖型标签（MAP 只留最后一个）和拼不成的行都不会让最终列表变长，工作量却实打实发生了：一份 5.7 MB 的清单能靠重复 MAP 展开出 18 GB
fn expand_uri(base: &Url, uri: &str, budget: &mut usize) -> Result<Option<Url>, ParseError> {
    let too_long = || ParseError::TooLarge("清单里的地址合计过长".to_string());
    // 拼出来的地址一般不会长过"基地址加三倍 URI"：每个字节最多转义成 %XX
    let bound = base.as_str().len() + 3 * uri.len();
    *budget = budget.checked_sub(bound).ok_or_else(too_long)?;
    let Ok(absolute) = base.join(uri) else {
        return Ok(None);
    };
    let excess = absolute.as_str().len().saturating_sub(bound);
    *budget = budget.checked_sub(excess).ok_or_else(too_long)?;
    Ok(Some(absolute))
}

fn variant_from_attributes(attributes: &[(String, String)]) -> HlsVariant {
    let (width, height) = attribute(attributes, "RESOLUTION")
        .and_then(|value| parse_resolution(&value))
        .map_or((None, None), |(w, h)| (Some(w), Some(h)));
    HlsVariant {
        url: String::new(),
        width,
        height,
        fps: attribute(attributes, "FRAME-RATE").and_then(|v| v.parse::<f64>().ok()),
        // 平均码率更接近实际体积，没有就用峰值
        bandwidth: attribute(attributes, "AVERAGE-BANDWIDTH")
            .or_else(|| attribute(attributes, "BANDWIDTH"))
            .and_then(|v| v.parse::<u64>().ok()),
        codecs: attribute(attributes, "CODECS"),
    }
}

fn attribute(attributes: &[(String, String)], name: &str) -> Option<String> {
    attributes
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case(name))
        .map(|(_, value)| value.clone())
}

/// 拆 `KEY=VALUE,KEY="V,V"` 这种属性列表。
///
/// 不能直接按逗号切：CODECS 的值里本来就有逗号（`CODECS="avc1.640020,mp4a.40.2"`），切了就把一条属性劈成两半，后半截还会被当成新的属性名。属性个数在入表之前判：一行 `A=,A=,…` 几百万项，每项两个 String，段数与地址预算都碰不到它
fn parse_attributes(text: &str) -> Result<Vec<(String, String)>, ParseError> {
    let mut out: Vec<(String, String)> = Vec::new();
    let mut key = String::new();
    let mut value = String::new();
    let mut in_value = false;
    let mut in_quotes = false;

    for ch in text.chars() {
        match ch {
            // 引号只用来界定范围，不进值里
            '"' => in_quotes = !in_quotes,
            '=' if !in_value && !in_quotes => in_value = true,
            ',' if !in_quotes => {
                if out.len() >= MAX_ATTRIBUTES {
                    return Err(ParseError::TooLarge(format!("一个标签的属性超过 {} 个", MAX_ATTRIBUTES)));
                }
                push_attribute(&mut out, &mut key, &mut value, &mut in_value);
            }
            _ => {
                if in_value {
                    value.push(ch);
                } else {
                    key.push(ch);
                }
            }
        }
    }
    if out.len() >= MAX_ATTRIBUTES {
        return Err(ParseError::TooLarge(format!("一个标签的属性超过 {} 个", MAX_ATTRIBUTES)));
    }
    push_attribute(&mut out, &mut key, &mut value, &mut in_value);
    Ok(out)
}

fn push_attribute(
    out: &mut Vec<(String, String)>,
    key: &mut String,
    value: &mut String,
    in_value: &mut bool,
) {
    let name = key.trim().to_string();
    if !name.is_empty() {
        out.push((name, value.trim().to_string()));
    }
    key.clear();
    value.clear();
    *in_value = false;
}

/// `1920x1080` 拆成两个数
fn parse_resolution(value: &str) -> Option<(u32, u32)> {
    let mut parts = value.split(['x', 'X']);
    let width = parts.next()?.trim().parse::<u32>().ok()?;
    let height = parts.next()?.trim().parse::<u32>().ok()?;
    (width > 0 && height > 0).then_some((width, height))
}

/// `<长度>@<起点>`，起点可以省略。省略时接着上一个分片的末尾往下排，这是 RFC 8216 的规定，照着 0 算会把整个流读成同一段
fn parse_byte_range(value: &str, cursor: u64) -> Option<(u64, u64)> {
    let value = value.trim().trim_matches('"');
    let mut parts = value.split('@');
    let length = parts.next()?.trim().parse::<u64>().ok()?;
    if length == 0 {
        return None;
    }
    let offset = match parts.next() {
        Some(text) => text.trim().parse::<u64>().ok()?,
        None => cursor,
    };
    Some((offset, length))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base() -> Url {
        Url::parse("https://cdn.example.com/video/master.m3u8").unwrap()
    }

    #[test]
    fn rejects_text_that_is_not_a_playlist() {
        assert_eq!(parse("<html><body>not a playlist", &base()), Err(ParseError::NotHls));
    }

    #[test]
    fn segment_count_is_limited_while_parsing() {
        let mut text = String::from("#EXTM3U\n");
        for _ in 0..MAX_SEGMENTS {
            text.push_str("x.m4s\n");
        }
        assert_eq!(parse(&text, &base()).expect("上限以内照常解析").segments.len(), MAX_SEGMENTS);

        text.push_str("x.m4s\n#EXT-X-ENDLIST\n");
        assert!(matches!(parse(&text, &base()), Err(ParseError::TooLarge(_))));
    }

    #[test]
    fn variant_count_is_limited_while_parsing() {
        let mut text = String::from("#EXTM3U\n");
        for i in 0..=MAX_VARIANTS {
            text.push_str(&format!("#EXT-X-STREAM-INF:BANDWIDTH={}\nv{}.m3u8\n", i + 1, i));
        }
        assert!(matches!(parse(&text, &base()), Err(ParseError::TooLarge(_))));
    }

    /// 一行 `A=,A=,…` 没有分片也没有变体，段数和地址预算都碰不到它，属性个数要单独判
    #[test]
    fn attribute_count_is_limited_while_parsing() {
        let text = format!("#EXTM3U\n#EXT-X-KEY:METHOD=NONE,{}\n", "A=,".repeat(MAX_ATTRIBUTES * 4));
        assert!(matches!(parse(&text, &base()), Err(ParseError::TooLarge(_))));

        let fine = format!("#EXTM3U\n#EXT-X-KEY:METHOD=NONE{}\n#EXTINF:6,\na.m4s\n", ",A=".repeat(MAX_ATTRIBUTES - 1));
        assert!(parse(&fine, &base()).is_ok());
    }

    /// MAP 只留最后一个，最终列表不增长；拼不成的行直接跳过。两者每拼一次照样要复制一遍基地址，都要扣展开额度
    #[test]
    fn repeated_map_and_failed_joins_spend_the_expansion_budget() {
        let base = Url::parse(&format!("https://cdn.example.com/{}/master.m3u8", "a".repeat(65_536)))
            .unwrap();
        let maps = format!("#EXTM3U\n{}#EXTINF:1,\ns.m4s\n#EXT-X-ENDLIST\n", "#EXT-X-MAP:URI=\"i\"\n".repeat(1_000));
        assert!(matches!(parse(&maps, &base), Err(ParseError::TooLarge(_))));

        let broken = format!("#EXTM3U\n{}#EXT-X-ENDLIST\n", "http://[\n".repeat(1_000));
        assert!(matches!(parse(&broken, &base), Err(ParseError::TooLarge(_))));
    }

    #[test]
    fn expanded_url_bytes_are_limited() {
        // 每行只有一个字符，但要拼上 4 KB 的基地址：按清单文本的大小算看不出这份放大
        let base = Url::parse(&format!("https://cdn.example.com/{}/master.m3u8", "d".repeat(4000)))
            .unwrap();
        let mut text = String::from("#EXTM3U\n");
        for _ in 0..MAX_SEGMENTS {
            text.push_str("x\n");
        }
        assert!(text.len() < 64 * 1024);
        assert!(matches!(parse(&text, &base), Err(ParseError::TooLarge(_))));
    }

    #[test]
    fn reads_variants_with_resolution_and_frame_rate() {
        let text = "#EXTM3U\n\
            #EXT-X-STREAM-INF:BANDWIDTH=8001098,AVERAGE-BANDWIDTH=7968416,CODECS=\"avc1.64002a,mp4a.40.2\",RESOLUTION=1920x1080,FRAME-RATE=60.000\n\
            v9/prog_index.m3u8\n\
            #EXT-X-STREAM-INF:BANDWIDTH=902298,CODECS=\"avc1.64001e\",RESOLUTION=640x360,FRAME-RATE=30.000\n\
            v3/prog_index.m3u8\n";
        let playlist = parse(text, &base()).expect("解析");
        assert!(playlist.is_master());
        assert_eq!(playlist.variants.len(), 2);

        let best = &playlist.variants[0];
        assert_eq!(best.url, "https://cdn.example.com/video/v9/prog_index.m3u8");
        assert_eq!((best.width, best.height), (Some(1920), Some(1080)));
        assert_eq!(best.fps, Some(60.0));
        // 有平均码率就用它，那个比峰值更接近实际体积
        assert_eq!(best.bandwidth, Some(7968416));

        // 没有 AVERAGE-BANDWIDTH 时回落到 BANDWIDTH
        assert_eq!(playlist.variants[1].bandwidth, Some(902298));
    }

    #[test]
    fn codecs_value_keeps_its_own_commas() {
        // 按逗号裸切的话这条属性会被劈成两半，后半截还会被当成新属性名
        let attributes = parse_attributes("CODECS=\"avc1.64002a,mp4a.40.2\",RESOLUTION=1920x1080").unwrap();
        assert_eq!(attribute(&attributes, "CODECS").as_deref(), Some("avc1.64002a,mp4a.40.2"));
        assert_eq!(attribute(&attributes, "RESOLUTION").as_deref(), Some("1920x1080"));
    }

    #[test]
    fn attribute_value_may_contain_equals_signs() {
        // 签名参数里的 base64 padding 就是等号，第一个等号之后全算值
        let attributes = parse_attributes("URI=\"https://x.com/a.m3u8?sig=YWJj==\",METHOD=NONE").unwrap();
        assert_eq!(
            attribute(&attributes, "URI").as_deref(),
            Some("https://x.com/a.m3u8?sig=YWJj==")
        );
        assert_eq!(attribute(&attributes, "METHOD").as_deref(), Some("NONE"));
    }

    #[test]
    fn reads_fragmented_mp4_segments_with_init() {
        let text = "#EXTM3U\n\
            #EXT-X-PLAYLIST-TYPE:VOD\n\
            #EXT-X-MAP:URI=\"init.mp4\"\n\
            #EXTINF:6.00000,\n\
            seg1.m4s\n\
            #EXTINF:4.50000,\n\
            seg2.m4s\n\
            #EXT-X-ENDLIST\n";
        let playlist = parse(text, &base()).expect("解析");
        assert!(!playlist.is_master());
        assert!(!playlist.live);
        assert_eq!(playlist.segment_format(), SegmentFormat::FragmentedMp4);
        assert_eq!(playlist.segments.len(), 2);
        assert_eq!(playlist.duration_secs, Some(10.5));

        // init 必须排在最前，不然拼出来的文件没有 moov
        let order = playlist.download_order();
        assert_eq!(order.len(), 3);
        assert_eq!(order[0].url, "https://cdn.example.com/video/init.mp4");
        assert_eq!(order[1].url, "https://cdn.example.com/video/seg1.m4s");
    }

    #[test]
    fn byte_range_offset_defaults_to_end_of_previous_segment() {
        // 实测 Apple 的 fMP4 示例就是这个形态：整个流装在一个 mp4 里，靠字节范围切分。省略起点时照 0 算会把每一段都读成从头开始
        let text = "#EXTM3U\n\
            #EXT-X-MAP:URI=\"main.mp4\",BYTERANGE=\"719@0\"\n\
            #EXTINF:6.00000,\n\
            #EXT-X-BYTERANGE:1508000@719\n\
            main.mp4\n\
            #EXTINF:6.00000,\n\
            #EXT-X-BYTERANGE:1510244\n\
            main.mp4\n\
            #EXT-X-ENDLIST\n";
        let playlist = parse(text, &base()).expect("解析");
        assert_eq!(playlist.init.as_ref().unwrap().byte_range, Some((0, 719)));
        assert_eq!(playlist.segments[0].byte_range, Some((719, 1508000)));
        // 719 + 1508000 = 1508719，第二段接着这里
        assert_eq!(playlist.segments[1].byte_range, Some((1508719, 1510244)));
    }

    #[test]
    fn detects_mpeg_ts_segments() {
        let text = "#EXTM3U\n\
            #EXTINF:9.97667,\n\
            fileSequence0.ts\n\
            #EXT-X-ENDLIST\n";
        let playlist = parse(text, &base()).expect("解析");
        assert_eq!(playlist.segment_format(), SegmentFormat::MpegTs);
    }

    #[test]
    fn encryption_is_detected_but_method_none_is_not() {
        let encrypted = "#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"k.bin\"\n#EXTINF:6,\na.m4s\n";
        assert!(parse(encrypted, &base()).expect("解析").encrypted);

        let plain = "#EXTM3U\n#EXT-X-KEY:METHOD=NONE\n#EXTINF:6,\na.m4s\n";
        assert!(!parse(plain, &base()).expect("解析").encrypted);
    }

    #[test]
    fn missing_endlist_means_live() {
        let text = "#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\na.m4s\n";
        assert!(parse(text, &base()).expect("解析").live);
    }

    #[test]
    fn audio_only_variant_is_recognised() {
        // 拆分流的音频变体只有音频编码，拿它当画面素材是没意义的
        let audio = HlsVariant {
            url: String::new(),
            width: None,
            height: None,
            fps: None,
            bandwidth: None,
            codecs: Some("mp4a.40.2".to_string()),
        };
        assert!(!audio.has_video());

        let video = HlsVariant {
            codecs: Some("avc1.64002a,mp4a.40.2".to_string()),
            ..audio.clone()
        };
        assert!(video.has_video());

        // 没写 CODECS 判断不了，保留（与嗅探那边"判断不了不丢弃"同一口径）
        let unknown = HlsVariant {
            codecs: None,
            ..audio.clone()
        };
        assert!(unknown.has_video());
    }

    #[test]
    fn relative_and_absolute_segment_urls_both_work() {
        let text = "#EXTM3U\n\
            #EXTINF:6,\n\
            ../other/a.m4s\n\
            #EXTINF:6,\n\
            https://other.example.com/b.m4s\n";
        let playlist = parse(text, &base()).expect("解析");
        assert_eq!(playlist.segments[0].url, "https://cdn.example.com/other/a.m4s");
        assert_eq!(playlist.segments[1].url, "https://other.example.com/b.m4s");
    }
}
