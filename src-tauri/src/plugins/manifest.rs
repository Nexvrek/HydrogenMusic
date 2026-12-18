// 插件 manifest 解析与校验
//
// manifest 是插件的元数据真源，也是签名对象：签名签的就是这个文件的原始字节，包内其余文件靠 files 段的 sha256 被间接覆盖。所以这里的校验是整条信任链的入口，宁可拒绝也不放宽：未知字段直接拒（deny_unknown_fields），免得将来加字段时老版本静默忽略掉带安全语义的新声明。

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

/// 包体上限。私发的单文件插件，4 MB 足够放下 bundle 加图标
pub const MAX_PACKAGE_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_MANIFEST_BYTES: usize = 64 * 1024;
pub const MAX_INDEX_JS_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_ICON_BYTES: usize = 256 * 1024;

/// 包内固定条目名。其余条目一律不读不解不签，夹带文件天然无效
pub const ENTRY_MANIFEST: &str = "manifest.json";
pub const ENTRY_SIGNATURE: &str = "manifest.json.minisig";
pub const ENTRY_INDEX: &str = "index.js";
/// 图标二选一：PNG 或 SVG，同时放两个按包不合法拒收（显示哪个会变成猜）。SVG 只经 `<img>` 以 data URL 显示：这种加载方式下 SVG 里的脚本不执行、外部资源不加载，所以不对内容做过滤；换成内联插进 DOM 就破了这个前提
pub const ENTRY_ICON_PNG: &str = "icon.png";
pub const ENTRY_ICON_SVG: &str = "icon.svg";

/// 当前支持的 manifest 契约级别范围。
///
/// 2 级新增：推荐分区带 kind 与歌手/专辑内容、search 带类型参数。
/// 3 级新增：`trackDetail` 能力位与 `getTracksByIds`（数据刷新按 id 查曲目详情）。
/// 4 级新增：必填 `pageSize` 与 `getArtistTracksPage`，专辑曲目允许缺失占位。
/// 5 级新增：可选 `defaultQuality`（宿主按插件记音质，没选过时用它）；登录是插件驱动的向导（`authFlowStart`/`authFlowNext`），`auth` 段是 `{ credentialNames, cookieValues }`。旧的 `auth.modes` 与扫码/账密三个方法不受支持，所以带 auth 段的插件必须是 5 级（老插件的登录方法宿主不认）。
/// 6 级新增：`resolveStream`，取流时插件能说清"这首放不了、为什么"（比如账号没有播放权限）。宿主对 6 级插件只调它，不再调 `getStreamUrl`。
/// 7 级新增：`getPlaylistDetail`（归 playlist 能力组），按 id 取歌单的展示信息。推荐首页轮播指向歌单时只给 id，这个歌单既不在用户歌单列表里也没在推荐里出现过，宿主拿不到详情头部。
/// 8 级新增：`host.http` 的 `digests` 与 `{{digest:NAME}}` 占位符，宿主对含 cookie 占位符的模板展开后算摘要。有的平台把登录凭证写进请求参数、再对整串参数签名，占位符等签名算完才替换的话签名对不上，插件又拿不到明文。
/// 老级别的插件仍能装（宿主支持集合只增不减），只是对应功能没有。
///
/// 级别是给宿主用的兼容标签，不是字段准入闸门：`Capabilities` 是 `deny_unknown_fields`，老宿主碰到新能力位本来就解析不了，提级别的实际作用是把那个错误说成"播放器该升级了"，而不是一句让人回头去查插件哪写错了的未知字段错误
pub const MIN_SCHEMA_VERSION: u32 = 1;
pub const MAX_SCHEMA_VERSION: u32 = 8;
/// `resolveStream` 从这一级开始
pub const RESOLVE_STREAM_SCHEMA_VERSION: u32 = 6;
/// `getPlaylistDetail` 从这一级开始
pub const PLAYLIST_DETAIL_SCHEMA_VERSION: u32 = 7;
/// 登录向导契约从这一级开始，带 auth 段的插件不能低于它
pub const AUTH_FLOW_SCHEMA_VERSION: u32 = 5;

/// 插件 id 保留字，避免占用本地曲目、宿主命名空间与品牌身份
pub const RESERVED_PLUGIN_IDS: &[&str] = &[
    "local",
    "all",
    "plugin",
    "plugins",
    "system",
    "host",
    "hydrogen",
    "hydrogenmusic",
];

const MAX_ID_LEN: usize = 64;
const MAX_DISPLAY_NAME_CHARS: usize = 32;
const MAX_DESCRIPTION_CHARS: usize = 120;
const MAX_AUTHOR_CHARS: usize = 64;
const MAX_VERSION_LEN: usize = 64;
const MAX_HOSTS: usize = 32;
const MAX_HOST_LEN: usize = 253;
const MAX_QUALITIES: usize = 16;
const MAX_QUALITY_LEN: usize = 32;
const MAX_COOKIE_NAMES: usize = 16;
const MAX_COOKIE_NAME_LEN: usize = 64;
const MAX_PAGE_SIZE: u32 = 1000;

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Manifest {
    pub schema_version: u32,
    pub id: String,
    pub display_name: String,
    pub description: String,
    pub author: String,
    pub version: String,
    /// 除 manifest 自身外每个条目的 sha256，验签后逐个比对。由打包工具生成，禁止手写
    pub files: BTreeMap<String, String>,
    /// 出网域名白名单，host.http 强制精确匹配
    pub hosts: Vec<String>,
    pub capabilities: Capabilities,
    /// 整段省略 = 不支持认证，UI 不渲染登录入口也不渲染个性化区块
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth: Option<Auth>,
    /// 音质档位。档位名与数量都由插件定，宿主照着列、不认识任何档位名
    pub qualities: Vec<String>,
    /// v5 起可选：用户没为这个插件选过音质时用哪一档，必须是 qualities 里的一项。不声明取 qualities 第一档（见 `default_quality`）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_quality: Option<String>,
    /// v4 起必填。老插件反序列化为 None，宿主保留旧歌单 500 且不开放完整歌手歌曲。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page_size: Option<u32>,
}

/// 能力声明。未声明的能力 UI 不渲染，对应契约字段在桥接层也不 export
#[derive(Debug, Clone, Copy, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields, rename_all = "camelCase", default)]
pub struct Capabilities {
    pub search: bool,
    pub playlist: bool,
    pub collect: bool,
    pub album_artist_detail: bool,
    pub online_mv: bool,
    pub lyric: bool,
    pub recommend_public: bool,
    /// 需认证
    pub recommend_personal: bool,
    /// 一次性导入云喜欢，只读，没有写回对偶
    pub like_import: bool,
    /// 按 id 批量查曲目详情。数据刷新拿它更新本地已有曲目的展示信息与可用性，不声明就是这个插件的曲目刷不了（跳过并汇报，不影响别的插件）
    pub track_detail: bool,
}

/// 登录段。整段在即"这插件需要登录"，登录流程怎么走、有几步全由插件的向导决定，manifest 里不声明登录方式
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Auth {
    /// 允许插件在向导 done 步交回的凭证名。有的平台把登录结果放在响应体里而不是 Set-Cookie，插件只能把它交给宿主保管；不在表内的名字整次拒收
    #[serde(default)]
    pub credential_names: Vec<String>,
    /// 允许在 http 占位符 {{cookie:NAME}} 里引用的 cookie 名。不在表内的引用直接拒绝发请求
    #[serde(default)]
    pub cookie_values: Vec<String>,
}

/// 宽松探针：识别来自未来的契约级别，以及还带着旧登录段的老插件。这两类都要给出"该升级哪一边"的准确说法，而不是一句未知字段错误
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SchemaProbe {
    #[serde(default)]
    schema_version: Option<u32>,
    #[serde(default)]
    auth: Option<serde_json::Value>,
}

impl Manifest {
    /// 解析并校验。任一项不合规即拒绝，错误文案要指明是哪项，便于打包工具当场改
    pub fn parse(bytes: &[u8]) -> Result<Self, String> {
        if bytes.len() > MAX_MANIFEST_BYTES {
            return Err(format!(
                "manifest.json 超出上限（{} 字节 > {} 字节）",
                bytes.len(),
                MAX_MANIFEST_BYTES
            ));
        }
        if let Ok(probe) = serde_json::from_slice::<SchemaProbe>(bytes) {
            if let Some(schema_version) = probe.schema_version {
                if schema_version > MAX_SCHEMA_VERSION {
                    return Err(format!(
                        "此插件需要更新版本的播放器：插件声明契约级别 {}，本版本最高支持 {}",
                        schema_version, MAX_SCHEMA_VERSION
                    ));
                }
                if schema_version < AUTH_FLOW_SCHEMA_VERSION && probe.auth.is_some() {
                    return Err(format!(
                        "此插件的登录方式已不受支持，需要更新插件：登录从契约级别 {} 起改为插件驱动的向导",
                        AUTH_FLOW_SCHEMA_VERSION
                    ));
                }
            }
        }
        let manifest: Manifest =
            serde_json::from_slice(bytes).map_err(|e| format!("manifest.json 解析失败: {}", e))?;
        manifest.validate()?;
        Ok(manifest)
    }

    fn validate(&self) -> Result<(), String> {
        if self.schema_version < MIN_SCHEMA_VERSION || self.schema_version > MAX_SCHEMA_VERSION {
            return Err(format!(
                "不支持的 schemaVersion {}（本版本支持 {} 到 {}）",
                self.schema_version, MIN_SCHEMA_VERSION, MAX_SCHEMA_VERSION
            ));
        }
        validate_id(&self.id)?;
        bounded_text("displayName", &self.display_name, MAX_DISPLAY_NAME_CHARS)?;
        bounded_text("description", &self.description, MAX_DESCRIPTION_CHARS)?;
        bounded_text("author", &self.author, MAX_AUTHOR_CHARS)?;
        validate_version(&self.version)?;
        // 搜索是插件的底线能力：其余功能都可以没有，但一个连歌都找不出来的插件装进来做什么用都说不清。这条在解析期拒掉，不留到运行时才发现方法不存在
        if !self.capabilities.search {
            return Err("capabilities.search 必须为 true：搜索是插件的基础能力".to_string());
        }
        // 同理的第二条底线：任何一首歌都有创作者和专辑，点进去看不了的话，曲目列表里的歌手名、专辑名、以及推荐首页的歌手/专辑两栏全是死链接
        if !self.capabilities.album_artist_detail {
            return Err(
                "capabilities.albumArtistDetail 必须为 true：歌手与专辑详情是插件的基础能力"
                    .to_string(),
            );
        }
        validate_files(&self.files)?;
        validate_hosts(&self.hosts)?;
        validate_qualities(&self.qualities)?;
        if let Some(quality) = &self.default_quality {
            if self.schema_version < 5 {
                return Err("defaultQuality 只属于 schemaVersion 5 及以上".to_string());
            }
            if !self.qualities.contains(quality) {
                return Err(format!("defaultQuality \"{}\" 不在 qualities 里", quality));
            }
        }
        match self.page_size {
            Some(page_size) if self.schema_version >= 4 && (1..=MAX_PAGE_SIZE).contains(&page_size) => {}
            Some(_) if self.schema_version < 4 => {
                return Err("pageSize 只属于 schemaVersion 4 及以上".to_string())
            }
            Some(_) => return Err(format!("pageSize 必须在 1 到 {} 之间", MAX_PAGE_SIZE)),
            None if self.schema_version >= 4 => return Err("schemaVersion 4 必须声明 pageSize".to_string()),
            None => {}
        }
        if let Some(auth) = &self.auth {
            // 探针已经拦过一次；这里是解析路径的正式校验，两处口径一致
            if self.schema_version < AUTH_FLOW_SCHEMA_VERSION {
                return Err(format!(
                    "auth 段只属于 schemaVersion {} 及以上",
                    AUTH_FLOW_SCHEMA_VERSION
                ));
            }
            validate_cookie_names("auth.credentialNames", &auth.credential_names)?;
            validate_cookie_names("auth.cookieValues", &auth.cookie_values)?;
        }
        Ok(())
    }

    /// 没选过音质时用的档位。qualities 解析期保证非空，所以总有一档
    pub fn default_quality(&self) -> &str {
        match &self.default_quality {
            Some(quality) => quality,
            None => &self.qualities[0],
        }
    }

    /// manifest 声明了认证段才允许调用认证组方法
    pub fn supports_auth(&self) -> bool {
        self.auth.is_some()
    }

    /// 向导 done 步允许交回的凭证名。免登录插件为空
    pub fn credential_names(&self) -> &[String] {
        match &self.auth {
            Some(auth) => &auth.credential_names,
            None => &[],
        }
    }
}

/// id 同时是文件名片段（data/plugins/<id>.hmplugin）和曲目 source 前缀，字符集收得很死：小写字母数字连字符。这样路径注入和大小写歧义都不存在
pub fn validate_id(id: &str) -> Result<(), String> {
    if id.is_empty() || id.len() > MAX_ID_LEN {
        return Err(format!("id 长度必须在 1 到 {} 之间", MAX_ID_LEN));
    }
    if !id
        .bytes()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    {
        return Err("id 只允许小写字母、数字和连字符".to_string());
    }
    if id.starts_with('-') || id.ends_with('-') {
        return Err("id 不能以连字符开头或结尾".to_string());
    }
    if RESERVED_PLUGIN_IDS.contains(&id) {
        return Err(format!("id \"{}\" 是保留字，不能作为插件 id", id));
    }
    Ok(())
}

fn bounded_text(field: &str, value: &str, max_chars: usize) -> Result<(), String> {
    let count = value.chars().count();
    if count == 0 {
        return Err(format!("{} 不能为空", field));
    }
    if count > max_chars {
        return Err(format!("{} 超过 {} 字", field, max_chars));
    }
    if value.chars().any(|c| c.is_control()) {
        return Err(format!("{} 不能包含控制字符", field));
    }
    Ok(())
}

/// SemVer 主次修订三段，可带预发布和构建元数据。重装时靠它比对版本给提示
fn validate_version(version: &str) -> Result<(), String> {
    if version.is_empty() || version.len() > MAX_VERSION_LEN {
        return Err("version 长度非法".to_string());
    }
    // 先剥构建元数据再剥预发布：构建段里允许出现连字符，顺序反了会把它当预发布分隔符
    let without_build = version.split('+').next().unwrap_or(version);
    let core = without_build.split('-').next().unwrap_or(without_build);
    let parts: Vec<&str> = core.split('.').collect();
    if parts.len() != 3 {
        return Err(format!("version \"{}\" 不是 SemVer 三段式", version));
    }
    for part in parts {
        if part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
            return Err(format!("version \"{}\" 的数字段非法", version));
        }
        if part.len() > 1 && part.starts_with('0') {
            return Err(format!("version \"{}\" 的数字段不允许前导零", version));
        }
    }
    if !version
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'+'))
    {
        return Err(format!("version \"{}\" 含非法字符", version));
    }
    Ok(())
}

/// files 的键只允许包内受检的那几个条目。允许任意键的话，打包工具可以给一个我们根本不读的文件签 hash，读者却以为整包都被签名覆盖了
fn validate_files(files: &BTreeMap<String, String>) -> Result<(), String> {
    if !files.contains_key(ENTRY_INDEX) {
        return Err(format!("files 缺少 {} 的 sha256", ENTRY_INDEX));
    }
    if files.contains_key(ENTRY_ICON_PNG) && files.contains_key(ENTRY_ICON_SVG) {
        return Err(format!(
            "files 同时声明了 {} 和 {}，图标只能二选一",
            ENTRY_ICON_PNG, ENTRY_ICON_SVG
        ));
    }
    for (name, digest) in files {
        if name != ENTRY_INDEX && name != ENTRY_ICON_PNG && name != ENTRY_ICON_SVG {
            return Err(format!(
                "files 出现未知条目 \"{}\"，只允许 {}、{}、{}",
                name, ENTRY_INDEX, ENTRY_ICON_PNG, ENTRY_ICON_SVG
            ));
        }
        let hex = digest
            .strip_prefix("sha256:")
            .ok_or_else(|| format!("files[\"{}\"] 必须是 sha256: 前缀", name))?;
        if hex.len() != 64 || !hex.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        {
            return Err(format!("files[\"{}\"] 不是 64 位小写十六进制", name));
        }
    }
    Ok(())
}

/// 域名精确匹配，不支持子域通配。这里就把形态卡死：纯 host，不带 scheme、端口和路径
fn validate_hosts(hosts: &[String]) -> Result<(), String> {
    if hosts.len() > MAX_HOSTS {
        return Err(format!("hosts 最多 {} 条", MAX_HOSTS));
    }
    for host in hosts {
        if host.is_empty() || host.len() > MAX_HOST_LEN {
            return Err(format!("hosts 条目 \"{}\" 长度非法", host));
        }
        // 通配符单独拦一道并给准确的错误文案。字符集白名单本来也排除得掉，但那条路给出的是"不能带 scheme、端口或路径"，对着 *.example.com 完全答非所问。更要紧的是这条防护不能只靠字符集副产物：万一哪天为了 punycode 之类放宽了字符集，通配符会跟着溜进来
        if host.bytes().any(|b| matches!(b, b'*' | b'?')) {
            return Err(format!(
                "hosts 条目 \"{}\" 含通配符，域名权限必须逐条写全",
                host
            ));
        }
        if host.bytes().any(|b| b.is_ascii_uppercase()) {
            return Err(format!("hosts 条目 \"{}\" 必须全小写", host));
        }
        if !host
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'-'))
        {
            return Err(format!(
                "hosts 条目 \"{}\" 只能是域名，不能带 scheme、端口或路径",
                host
            ));
        }
        if host.starts_with('.') || host.ends_with('.') || host.contains("..") {
            return Err(format!("hosts 条目 \"{}\" 域名格式非法", host));
        }
        if !host.contains('.') && host != "localhost" {
            return Err(format!("hosts 条目 \"{}\" 不是完整域名", host));
        }
    }
    let mut seen = hosts.to_vec();
    seen.sort();
    seen.dedup();
    if seen.len() != hosts.len() {
        return Err("hosts 存在重复条目".to_string());
    }
    Ok(())
}

fn validate_qualities(qualities: &[String]) -> Result<(), String> {
    if qualities.is_empty() {
        return Err("qualities 至少要声明一档".to_string());
    }
    if qualities.len() > MAX_QUALITIES {
        return Err(format!("qualities 最多 {} 档", MAX_QUALITIES));
    }
    for quality in qualities {
        if quality.is_empty() || quality.len() > MAX_QUALITY_LEN {
            return Err(format!("qualities 条目 \"{}\" 长度非法", quality));
        }
        if !quality
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        {
            return Err(format!("qualities 条目 \"{}\" 含非法字符", quality));
        }
    }
    Ok(())
}

/// cookie 名按 RFC 6265 的 token 字符集收敛，顺带挡掉带分号或等号的注入形态。field 只用于错误文案，指明是哪一张表
fn validate_cookie_names(field: &str, names: &[String]) -> Result<(), String> {
    if names.len() > MAX_COOKIE_NAMES {
        return Err(format!("{} 最多 {} 条", field, MAX_COOKIE_NAMES));
    }
    for name in names {
        if !is_cookie_name(name) {
            return Err(format!("{} 条目 \"{}\" 长度或字符非法", field, name));
        }
    }
    Ok(())
}

/// cookie 名形态：1 到 64 字节，只含字母数字与 `-_.`。凭证交回时 bridge 用同一口径
pub fn is_cookie_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= MAX_COOKIE_NAME_LEN
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base_json() -> serde_json::Value {
        serde_json::json!({
            "schemaVersion": 1,
            "id": "demo",
            "displayName": "示例插件",
            "description": "用账号登录",
            "author": "Nexvrek",
            "version": "1.0.0",
            "files": { "index.js": format!("sha256:{}", "a".repeat(64)) },
            "hosts": ["example.com", "api.example.com"],
            // search 与 albumArtistDetail 是两条底线能力，解析期必须为 true
            "capabilities": { "search": true, "albumArtistDetail": true, "playlist": true },
            "qualities": ["standard", "exhigh", "lossless"]
        })
    }

    /// 带登录段的插件：登录向导契约要求 5 级
    fn auth_json() -> serde_json::Value {
        let mut value = base_json();
        value["schemaVersion"] = serde_json::json!(5);
        value["pageSize"] = serde_json::json!(500);
        value["auth"] = serde_json::json!({
            "credentialNames": ["musickey"],
            "cookieValues": ["csrf"]
        });
        value
    }

    fn parse(value: serde_json::Value) -> Result<Manifest, String> {
        Manifest::parse(serde_json::to_vec(&value).unwrap().as_slice())
    }

    #[test]
    fn accepts_well_formed_manifest() {
        let manifest = parse(auth_json()).unwrap();
        assert_eq!(manifest.id, "demo");
        assert!(manifest.supports_auth());
        let auth = manifest.auth.as_ref().unwrap();
        assert_eq!(auth.credential_names, vec!["musickey".to_string()]);
        assert_eq!(auth.cookie_values, vec!["csrf".to_string()]);
        assert_eq!(manifest.credential_names(), ["musickey".to_string()]);
        // 未声明的能力默认关闭，不是"声明了 false"
        assert!(manifest.capabilities.search);
        assert!(!manifest.capabilities.online_mv);
    }

    #[test]
    fn rejects_unknown_fields() {
        let mut value = base_json();
        value["extraPower"] = serde_json::json!(true);
        let err = parse(value).unwrap_err();
        assert!(err.contains("解析失败"), "{}", err);
    }

    #[test]
    fn future_schema_with_unknown_field_uses_upgrade_message() {
        let mut value = base_json();
        value["schemaVersion"] = serde_json::json!(MAX_SCHEMA_VERSION + 1);
        value["futurePower"] = serde_json::json!(true);
        let err = parse(value).unwrap_err();
        assert!(err.contains("需要更新版本的播放器"), "{}", err);
        assert!(err.contains(&format!("级别 {}", MAX_SCHEMA_VERSION + 1)), "{}", err);
        assert!(!err.contains("解析失败"), "{}", err);
    }

    #[test]
    fn future_schema_without_unknown_field_uses_upgrade_message() {
        let mut value = base_json();
        value["schemaVersion"] = serde_json::json!(MAX_SCHEMA_VERSION + 1);
        let err = parse(value).unwrap_err();
        assert!(err.contains("需要更新版本的播放器"), "{}", err);
        assert!(err.contains(&format!("级别 {}", MAX_SCHEMA_VERSION + 1)), "{}", err);
    }

    /// 支持集合只增不减：宿主支持 2 级时，1 级的老插件仍然装得上
    #[test]
    fn accepts_every_supported_schema_level() {
        for level in MIN_SCHEMA_VERSION..=MAX_SCHEMA_VERSION {
            let mut value = base_json();
            value["schemaVersion"] = serde_json::json!(level);
            if level >= 4 {
                value["pageSize"] = serde_json::json!(500);
            }
            assert!(parse(value).is_ok(), "级别 {} 应当可用", level);
        }
    }

    #[test]
    fn schema_v4_requires_bounded_page_size() {
        for page_size in [1, 500, MAX_PAGE_SIZE] {
            let mut value = base_json();
            value["schemaVersion"] = serde_json::json!(4);
            value["pageSize"] = serde_json::json!(page_size);
            assert!(parse(value).is_ok(), "pageSize {} 应当可用", page_size);
        }

        let mut missing = base_json();
        missing["schemaVersion"] = serde_json::json!(4);
        assert!(parse(missing).unwrap_err().contains("pageSize"));

        for page_size in [0, MAX_PAGE_SIZE + 1] {
            let mut value = base_json();
            value["schemaVersion"] = serde_json::json!(4);
            value["pageSize"] = serde_json::json!(page_size);
            assert!(parse(value).unwrap_err().contains("pageSize"));
        }
    }

    #[test]
    fn old_schema_rejects_v4_page_size_field() {
        let mut value = base_json();
        value["schemaVersion"] = serde_json::json!(3);
        value["pageSize"] = serde_json::json!(500);
        assert!(parse(value).unwrap_err().contains("schemaVersion 4"));
    }

    #[test]
    fn rejects_without_album_artist_detail() {
        let mut value = base_json();
        value["capabilities"]["albumArtistDetail"] = serde_json::json!(false);
        let err = parse(value).unwrap_err();
        assert!(err.contains("albumArtistDetail"), "{}", err);

        // 不声明与声明 false 是同一件事：未声明的能力默认关闭
        let mut missing = base_json();
        missing["capabilities"]
            .as_object_mut()
            .unwrap()
            .remove("albumArtistDetail");
        assert!(parse(missing).is_err());
    }

    #[test]
    fn rejects_schema_below_supported_range() {
        let mut value = base_json();
        value["schemaVersion"] = serde_json::json!(0);
        let err = parse(value).unwrap_err();
        assert!(err.contains("不支持的 schemaVersion"), "{}", err);
        assert!(
            err.contains(&format!("{} 到 {}", MIN_SCHEMA_VERSION, MAX_SCHEMA_VERSION)),
            "{}",
            err
        );
    }

    #[test]
    fn missing_schema_keeps_parse_error() {
        let mut value = base_json();
        value.as_object_mut().unwrap().remove("schemaVersion");
        let err = parse(value).unwrap_err();
        assert!(err.contains("解析失败"), "{}", err);
    }

    #[test]
    fn wrong_schema_type_keeps_parse_error() {
        let mut value = base_json();
        value["schemaVersion"] = serde_json::json!("1");
        let err = parse(value).unwrap_err();
        assert!(err.contains("解析失败"), "{}", err);
    }

    #[test]
    fn invalid_json_keeps_parse_error() {
        let err = Manifest::parse(b"not json").unwrap_err();
        assert!(err.contains("解析失败"), "{}", err);
    }

    #[test]
    fn rejects_unknown_capability_key() {
        let mut value = base_json();
        value["capabilities"]["writeCloudLike"] = serde_json::json!(true);
        assert!(parse(value).is_err());
    }

    #[test]
    fn rejects_missing_required_field() {
        let mut value = base_json();
        value.as_object_mut().unwrap().remove("qualities");
        assert!(parse(value).is_err());
    }

    #[test]
    fn rejects_illegal_ids() {
        for bad in ["../evil", "MixedCase", "has space", "", &"a".repeat(65), "-lead", "trail-"] {
            let mut value = base_json();
            value["id"] = serde_json::json!(bad);
            assert!(parse(value).is_err(), "id \"{}\" 应该被拒绝", bad);
        }
    }

    #[test]
    fn rejects_reserved_id() {
        for id in RESERVED_PLUGIN_IDS {
            let mut value = base_json();
            value["id"] = serde_json::json!(id);
            let err = parse(value).unwrap_err();
            assert!(err.contains("保留字"), "id {}: {}", id, err);
        }
    }

    /// 老插件带着旧登录段（modes）：说清楚是插件要升级，而不是一句未知字段
    #[test]
    fn old_auth_section_asks_for_plugin_update() {
        let mut value = base_json();
        value["schemaVersion"] = serde_json::json!(4);
        value["pageSize"] = serde_json::json!(500);
        value["auth"] = serde_json::json!({ "modes": ["qr", "password"], "cookieValues": [] });
        let err = parse(value).unwrap_err();
        assert!(err.contains("需要更新插件"), "{}", err);
    }

    /// 5 级插件写了旧字段 modes：deny_unknown_fields 照样拒
    #[test]
    fn rejects_modes_field_at_new_level() {
        let mut value = auth_json();
        value["auth"]["modes"] = serde_json::json!(["qr"]);
        assert!(parse(value).is_err());
    }

    #[test]
    fn rejects_malformed_credential_names() {
        let mut value = auth_json();
        value["auth"]["credentialNames"] = serde_json::json!(["a=b"]);
        let err = parse(value).unwrap_err();
        assert!(err.contains("credentialNames"), "{}", err);
    }

    /// 其余能力都可以没有，搜索不行：一个连歌都找不出来的插件装进来做什么用都说不清
    #[test]
    fn rejects_manifest_without_search() {
        let mut value = base_json();
        value["capabilities"] = serde_json::json!({ "albumArtistDetail": true, "playlist": true });
        let error = parse(value).unwrap_err();
        assert!(error.contains("search"), "{}", error);

        // 两条底线能力齐了就是合法的最小插件，其余一个都不用声明
        let mut minimal = base_json();
        minimal["capabilities"] = serde_json::json!({ "search": true, "albumArtistDetail": true });
        assert!(parse(minimal).is_ok());
    }

    /// 登录段两张表都可以省略：只靠 Set-Cookie 登录、不引用占位符的插件就是这样
    #[test]
    fn auth_tables_default_to_empty() {
        let mut value = auth_json();
        value["auth"] = serde_json::json!({});
        let manifest = parse(value).unwrap();
        assert!(manifest.supports_auth());
        assert!(manifest.credential_names().is_empty());
    }

    #[test]
    fn auth_section_is_optional() {
        let manifest = parse(base_json()).unwrap();
        assert!(!manifest.supports_auth());
        assert!(manifest.auth.is_none());
        assert!(manifest.credential_names().is_empty());
    }

    #[test]
    fn rejects_files_with_unknown_entry() {
        let mut value = base_json();
        value["files"]["evil.js"] = serde_json::json!(format!("sha256:{}", "b".repeat(64)));
        let err = parse(value).unwrap_err();
        assert!(err.contains("未知条目"), "{}", err);
    }

    #[test]
    fn files_accept_either_icon_but_not_both() {
        let digest = serde_json::json!(format!("sha256:{}", "c".repeat(64)));
        for entry in ["icon.png", "icon.svg"] {
            let mut value = base_json();
            value["files"][entry] = digest.clone();
            assert!(parse(value).is_ok(), "{} 应当被接受", entry);
        }
        let mut value = base_json();
        value["files"]["icon.png"] = digest.clone();
        value["files"]["icon.svg"] = digest;
        let err = parse(value).unwrap_err();
        assert!(err.contains("二选一"), "{}", err);
    }

    #[test]
    fn rejects_files_without_index() {
        let mut value = base_json();
        value["files"] = serde_json::json!({ "icon.png": format!("sha256:{}", "c".repeat(64)) });
        assert!(parse(value).is_err());
    }

    #[test]
    fn rejects_malformed_digest() {
        for bad in [
            "a".repeat(64),
            format!("sha256:{}", "A".repeat(64)),
            format!("sha256:{}", "a".repeat(63)),
            format!("md5:{}", "a".repeat(64)),
        ] {
            let mut value = base_json();
            value["files"]["index.js"] = serde_json::json!(bad);
            assert!(parse(value).is_err(), "digest \"{}\" 应该被拒绝", bad);
        }
    }

    #[test]
    fn rejects_non_host_entries() {
        for bad in [
            "https://example.com",
            "example.com:443",
            "example.com/api",
            "Example.com",
            "..example.com",
            "localhostx",
        ] {
            let mut value = base_json();
            value["hosts"] = serde_json::json!([bad]);
            assert!(parse(value).is_err(), "host \"{}\" 应该被拒绝", bad);
        }
    }

    /// 通配符一律拒绝，这条不能只靠字符集白名单顺带排除。
    ///
    /// 理由是双重的：匹配是精确比对，`*.example.com` 这种声明运行时一个 host 都命中不了，留着它只会在权限清单里制造"我申请了一整片"的错觉骗过用户的眼睛；而一旦将来有人给匹配逻辑加了通配支持，这些早就躺在 manifest 里的声明会突然生效。在解析期拒死，两种情况都不成立
    #[test]
    fn rejects_wildcard_hosts() {
        for bad in [
            "*",
            "*.com",
            "*.example.com",
            "*api.example.com",
            "*api.*example.com",
            "example.com.*",
            "api.*.com",
            "?.example.com",
        ] {
            let mut value = base_json();
            value["hosts"] = serde_json::json!([bad]);
            let error = parse(value).unwrap_err();
            assert!(
                error.contains("通配"),
                "host \"{}\" 应当因通配符被拒，实际错误是：{}",
                bad,
                error
            );
        }
    }

    #[test]
    fn rejects_duplicate_hosts() {
        let mut value = base_json();
        value["hosts"] = serde_json::json!(["example.com", "example.com"]);
        assert!(parse(value).is_err());
    }

    #[test]
    fn version_must_be_semver() {
        for good in ["1.0.0", "0.1.2", "1.2.3-beta.1", "1.2.3+build5", "1.2.3-rc.1+meta"] {
            let mut value = base_json();
            value["version"] = serde_json::json!(good);
            assert!(parse(value).is_ok(), "version \"{}\" 应该被接受", good);
        }
        for bad in ["1.0", "v1.0.0", "1.0.0.0", "01.0.0", "1.a.0", ""] {
            let mut value = base_json();
            value["version"] = serde_json::json!(bad);
            assert!(parse(value).is_err(), "version \"{}\" 应该被拒绝", bad);
        }
    }

    #[test]
    fn rejects_oversized_manifest() {
        let mut value = base_json();
        value["description"] = serde_json::json!("x".repeat(MAX_MANIFEST_BYTES));
        let bytes = serde_json::to_vec(&value).unwrap();
        let err = Manifest::parse(&bytes).unwrap_err();
        assert!(err.contains("超出上限"), "{}", err);
    }

    #[test]
    fn rejects_empty_qualities() {
        let mut value = base_json();
        value["qualities"] = serde_json::json!([]);
        assert!(parse(value).is_err());
    }

    fn v5_json() -> serde_json::Value {
        let mut value = base_json();
        value["schemaVersion"] = serde_json::json!(5);
        value["pageSize"] = serde_json::json!(500);
        value
    }

    #[test]
    fn default_quality_falls_back_to_first_entry() {
        let manifest = parse(v5_json()).unwrap();
        assert_eq!(manifest.default_quality(), "standard");
    }

    #[test]
    fn declared_default_quality_is_used() {
        let mut value = v5_json();
        value["defaultQuality"] = serde_json::json!("exhigh");
        assert_eq!(parse(value).unwrap().default_quality(), "exhigh");
    }

    #[test]
    fn rejects_default_quality_outside_qualities() {
        let mut value = v5_json();
        value["defaultQuality"] = serde_json::json!("hires");
        assert!(parse(value).unwrap_err().contains("defaultQuality"));
    }

    #[test]
    fn old_schema_rejects_default_quality_field() {
        let mut value = base_json();
        value["defaultQuality"] = serde_json::json!("exhigh");
        assert!(parse(value).unwrap_err().contains("schemaVersion 5"));
    }

    #[test]
    fn rejects_cookie_name_injection() {
        let mut value = auth_json();
        value["auth"]["cookieValues"] = serde_json::json!(["a=b; c"]);
        assert!(parse(value).is_err());
    }
}
