// 插件宿主的 Tauri 命令面
//
// 前端能做的全部动作就这八个，粗粒度。plugin_call 是唯一的"调插件"入口，进去之前要过三道闸：
//   method 必须命中契约导出名的静态白名单（未知名字直接拒，不转发给插件）
//   该方法所属的能力组必须在 manifest 里声明过（认证组还要求有 auth 段）
//   参数是位置参数数组，这一点由 args: Vec<Value> 的签名本身保证，非数组的 payload 在 serde 反序列化阶段就被挡下来了，进不了函数体
//
// 命令逻辑写成自由函数、命令只是薄壳，是为了能在没有 Tauri 运行时的情况下单测。

use std::time::Duration;

use serde::Serialize;
use serde_json::value::RawValue;
use serde_json::Value;
use tauri::State;

use super::manifest::Manifest;
use super::registry::{InstallPreview, PluginRegistry, PluginResetNotice, PluginSummary};
use super::sandbox::CallRequest;
use super::PluginCallError;
use crate::plugins::manifest::MAX_PACKAGE_BYTES;
use crate::{dbg_log, err_log};

/// 从 URL 装包的超时。包最大 4 MB，给足余量
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(30);
/// 从 URL 装包最多跟随的重定向次数
const MAX_DOWNLOAD_REDIRECTS: usize = 10;

/// 插件返回值序列化后的大小上限。一般方法交回的是一屏或一页（最多一千首）的数据，几百 KB，给到 4 MB
const MAX_RESULT_BYTES: usize = 4 * 1024 * 1024;
/// 喜欢导入一次交回整份列表，按两万首、每首 1 KB 多留余量
const MAX_LIKED_TRACKS_RESULT_BYTES: usize = 32 * 1024 * 1024;
/// 登录向导的步骤要在 Rust 这边展开成 Value 摘凭证。上限按前端校验允许的最大一步留：二维码图片 512 KB base64，有的插件把同一张图再编进 state 一起回传（state 上限也按图片留），两份加上其余字段
const MAX_AUTH_STEP_RESULT_BYTES: usize = 2 * 1024 * 1024;

/// 调用某个契约方法需要声明的能力
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Capability {
    /// 播放与曲目转换这类必需项，任何插件都能调
    Always,
    Search,
    Playlist,
    Collect,
    AlbumArtistDetail,
    OnlineMv,
    Lyric,
    RecommendPublic,
    RecommendPersonal,
    LikeImport,
    TrackDetail,
    Auth,
}

/// 契约 v1 的全部导出名。不在这张表里的名字一律不转发给插件，免得前端某处笔误变成"让插件执行一个我们没设计过的方法"
pub const ALLOWED_METHODS: &[(&str, Capability)] = &[
    ("getStreamUrl", Capability::Always),
    ("resolveStream", Capability::Always),
    ("search", Capability::Search),
    ("authFlowStart", Capability::Auth),
    ("authFlowNext", Capability::Auth),
    ("authCheck", Capability::Auth),
    ("authLogout", Capability::Auth),
    ("getUserPlaylists", Capability::Playlist),
    ("getPlaylistTracksPage", Capability::Playlist),
    ("getPlaylistDetail", Capability::Playlist),
    ("getSubAlbums", Capability::Collect),
    ("getSubArtists", Capability::Collect),
    ("getSubscribedOnlineMvs", Capability::Collect),
    ("getAlbum", Capability::AlbumArtistDetail),
    ("getArtist", Capability::AlbumArtistDetail),
    ("getArtistTracksPage", Capability::AlbumArtistDetail),
    ("getOnlineMvPlayback", Capability::OnlineMv),
    ("getLyricRaw", Capability::Lyric),
    ("getPublicRecommend", Capability::RecommendPublic),
    ("getPersonalRecommend", Capability::RecommendPersonal),
    ("getLikedTracks", Capability::LikeImport),
    ("getTracksByIds", Capability::TrackDetail),
];

/// 纯函数，好测。manifest 说了能干什么，才允许调对应的方法
pub fn authorize(manifest: &Manifest, method: &str) -> Result<(), PluginCallError> {
    let capability = ALLOWED_METHODS
        .iter()
        .find(|(name, _)| *name == method)
        .map(|(_, capability)| *capability)
        .ok_or_else(|| PluginCallError::UnknownMethod {
            method: method.to_string(),
        })?;

    // 方法归能力组还不够：同一组的新方法不能让老级别插件凭已有能力位提前获得。
    let introduced_at = match method {
        "getArtistTracksPage" => 4,
        "resolveStream" => super::manifest::RESOLVE_STREAM_SCHEMA_VERSION,
        "getPlaylistDetail" => super::manifest::PLAYLIST_DETAIL_SCHEMA_VERSION,
        _ => super::manifest::MIN_SCHEMA_VERSION,
    };
    if manifest.schema_version < introduced_at {
        return Err(PluginCallError::CapabilityNotDeclared {
            method: method.to_string(),
        });
    }

    let declared = match capability {
        Capability::Always => true,
        Capability::Search => manifest.capabilities.search,
        Capability::Playlist => manifest.capabilities.playlist,
        Capability::Collect => manifest.capabilities.collect,
        Capability::AlbumArtistDetail => manifest.capabilities.album_artist_detail,
        Capability::OnlineMv => manifest.capabilities.online_mv,
        Capability::Lyric => manifest.capabilities.lyric,
        Capability::RecommendPublic => manifest.capabilities.recommend_public,
        Capability::RecommendPersonal => manifest.capabilities.recommend_personal,
        Capability::LikeImport => manifest.capabilities.like_import,
        Capability::TrackDetail => manifest.capabilities.track_detail,
        // 认证组看的是有没有 auth 段，不是某个布尔位
        Capability::Auth => manifest.supports_auth(),
    };

    if declared {
        Ok(())
    } else {
        Err(PluginCallError::CapabilityNotDeclared {
            method: method.to_string(),
        })
    }
}

pub async fn call_plugin(
    registry: &PluginRegistry,
    id: &str,
    method: &str,
    args: Vec<Value>,
    cancel_group: Option<&str>,
) -> Result<Box<RawValue>, PluginCallError> {
    // 调用流水是排查的起点：出问题时先看插件被要求做什么、卡在哪一步、花了多久。参数不记，里面可能有搜索词这类用户输入，方法名足够定位
    let started = std::time::Instant::now();
    let result = dispatch(registry, id, method, args, cancel_group).await;
    let elapsed = started.elapsed().as_millis();
    match &result {
        Ok(_) => dbg_log!("[plugin:{}] {} 完成（{} ms）", id, method, elapsed),
        // 作废是调度的正常结果不是故障，走调试日志。写进错误级日志的话，连点一次下一首就能刷几十条 err，把真正的故障淹掉
        Err(PluginCallError::Canceled) => {
            dbg_log!("[plugin:{}] {} 作废（{} ms）", id, method, elapsed)
        }
        Err(error) => err_log!(
            "[plugin:{}] {} 失败: {}（{} ms）",
            id,
            method,
            error.describe(),
            elapsed
        ),
    }
    result
}

async fn dispatch(
    registry: &PluginRegistry,
    id: &str,
    method: &str,
    args: Vec<Value>,
    cancel_group: Option<&str>,
) -> Result<Box<RawValue>, PluginCallError> {
    // 授权按实际要执行的那个实例的 manifest 判：先取 manifest 再拿实例的话，中间插进一次更新，旧权限（含登录凭证名单）会落到新代码上
    let (handle, manifest) = registry.ensure_actor(id).await?;
    authorize(&manifest, method)?;
    let is_auth_flow = AUTH_FLOW_METHODS.contains(&method);
    let request = CallRequest {
        method: method.to_string(),
        args,
        max_result_bytes: if is_auth_flow {
            MAX_AUTH_STEP_RESULT_BYTES
        } else if method == "getLikedTracks" {
            MAX_LIKED_TRACKS_RESULT_BYTES
        } else {
            MAX_RESULT_BYTES
        },
    };
    let raw = match cancel_group {
        Some(group) => handle.call_in_group(request, group).await,
        None => handle.call(request).await,
    }
    .map_err(PluginCallError::from)?;
    // 其余方法的返回值原样转给前端，校验在 pluginValidation
    if !is_auth_flow {
        return Ok(raw);
    }
    // 登录向导的返回值要先在这里截下凭证：它绝不能过前端（凭证不出 Rust）
    let value: Value = serde_json::from_str(raw.get()).map_err(|e| PluginCallError::Internal {
        message: format!("登录向导步骤解析失败: {}", e),
    })?;
    let (step, handed) = take_handed_credentials(manifest.credential_names(), value)?;
    if !handed.is_empty() {
        handle
            .credentials()
            .accept_handed(&handed)
            .map_err(|message| PluginCallError::Internal { message })?;
        dbg_log!("[plugin:{}] 向导交回凭证 {} 项已保管", id, handed.len());
    }
    serde_json::value::to_raw_value(&step).map_err(|e| PluginCallError::Internal {
        message: format!("登录向导步骤序列化失败: {}", e),
    })
}

/// 返回登录向导步骤的方法。只有这两个的返回值允许带 credentials
const AUTH_FLOW_METHODS: &[&str] = &["authFlowStart", "authFlowNext"];

/// 从向导步骤里摘出插件交回的凭证，返回（去掉凭证的步骤, 凭证键值对）。
///
/// 只有 `kind: "done"` 那一步可以带 credentials，名字必须全在 manifest 的 credentialNames 里；任何一条不合规整批拒收，报成插件错误（这是插件违约，不是网络问题）。步骤本身的其余形状不在这里校验，前端的 pluginValidation 负责
pub fn take_handed_credentials(
    allowed: &[String],
    mut step: Value,
) -> Result<(Value, Vec<(String, String)>), PluginCallError> {
    let violation = |message: String| PluginCallError::PluginError {
        message: format!("登录向导交回的凭证不合规：{}", message),
    };
    let Some(object) = step.as_object_mut() else {
        return Ok((step, Vec::new()));
    };
    let Some(raw) = object.remove("credentials") else {
        return Ok((step, Vec::new()));
    };
    if object.get("kind").and_then(Value::as_str) != Some("done") {
        return Err(violation("只有 done 步可以交回凭证".to_string()));
    }
    let Value::Object(entries) = raw else {
        return Err(violation("credentials 必须是对象".to_string()));
    };
    let mut pairs = Vec::with_capacity(entries.len());
    for (name, value) in entries {
        if !allowed.contains(&name) || !super::manifest::is_cookie_name(&name) {
            // 名字是插件给的，长度不受控，进日志之前截短
            return Err(violation(format!(
                "\"{}\" 不在 manifest 的 auth.credentialNames 里",
                name.chars().take(64).collect::<String>()
            )));
        }
        let Value::String(value) = value else {
            return Err(violation(format!("\"{}\" 的值必须是字符串", name)));
        };
        pairs.push((name, value));
    }
    Ok((step, pairs))
}

/// 登出：先让插件清它自己那边的 session，再停掉 actor，最后删凭证。插件抛异常不能挡住凭证清理，用户的意图已经明确了。
///
/// 三步的顺序是死的：
///   authLogout 要趁 actor 还活着调，不然没人执行
///   停 actor 必须在删文件之前，它收尾时的 persist_if_dirty 会把内存 cookie 写回盘
///   凭证的内存副本就挂在 actor 持有的那个 Arc 上，actor 不死它就还在
/// 只删文件不停 actor 的话，登录态会分裂成两半：UI 读文件说未登录，而请求走 actor 内存照样是登录身份，会员歌照放
pub async fn logout_plugin(registry: &PluginRegistry, id: &str) -> Result<(), String> {
    if let Ok(manifest) = registry.manifest_of(id) {
        if manifest.supports_auth() {
            match call_plugin(registry, id, "authLogout", vec![], None).await {
                Ok(_) => {}
                Err(e) => {
                    dbg_log!("[plugin:{}] authLogout 未成功，继续清理凭证: {:?}", id, e);
                }
            }
        }
    }
    registry.logout(id).await
}

/// 本地文件装包。先看文件大小再读，免得有人指着一个 10 GB 的文件让我们读进内存
pub fn read_package_file(path: &str) -> Result<Vec<u8>, String> {
    let metadata = std::fs::metadata(path).map_err(|e| format!("读取插件文件失败: {}", e))?;
    if !metadata.is_file() {
        return Err("选中的不是一个文件".to_string());
    }
    if metadata.len() > MAX_PACKAGE_BYTES as u64 {
        return Err(format!(
            "插件包超出上限（{} 字节 > {} 字节）",
            metadata.len(),
            MAX_PACKAGE_BYTES
        ));
    }
    std::fs::read(path).map_err(|e| format!("读取插件文件失败: {}", e))
}

/// 下载重定向逐跳校验：目标必须是 https，跳数不超过上限。初始地址只在前置检查查一次，后续每一跳都得在这里复查，否则会被重定向降级成 http
fn validate_download_redirect(url: &reqwest::Url, previous_hops: usize) -> Result<(), String> {
    if previous_hops >= MAX_DOWNLOAD_REDIRECTS {
        return Err("重定向次数过多".to_string());
    }
    if url.scheme() != "https" {
        return Err("插件下载地址重定向目标必须是 https".to_string());
    }
    Ok(())
}

/// URL 装包。强制 https（重定向每一跳也查），边下边数字节，超限立刻断开
pub async fn download_package(url: &str) -> Result<Vec<u8>, String> {
    let parsed = reqwest::Url::parse(url).map_err(|e| format!("URL 非法: {}", e))?;
    if parsed.scheme() != "https" {
        return Err("插件下载地址必须是 https".to_string());
    }
    let redirect_policy = reqwest::redirect::Policy::custom(|attempt| {
        match validate_download_redirect(attempt.url(), attempt.previous().len()) {
            Ok(()) => attempt.follow(),
            Err(message) => attempt.error(message),
        }
    });
    let client = reqwest::Client::builder()
        .redirect(redirect_policy)
        .timeout(DOWNLOAD_TIMEOUT)
        .build()
        .map_err(|e| format!("创建下载客户端失败: {}", e))?;
    let mut response = client
        .get(parsed)
        .send()
        .await
        .map_err(|_| "下载插件失败".to_string())?;
    if !response.status().is_success() {
        return Err(format!("下载插件失败，服务器返回 {}", response.status()));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "下载插件中断".to_string())?
    {
        if bytes.len() + chunk.len() > MAX_PACKAGE_BYTES {
            return Err(format!("插件包超出 {} 字节上限", MAX_PACKAGE_BYTES));
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginListResult {
    pub plugins: Vec<PluginSummary>,
}

#[tauri::command]
pub fn plugin_list(registry: State<'_, PluginRegistry>) -> PluginListResult {
    PluginListResult {
        plugins: registry.list(),
    }
}

/// 启动时因安装包签名不再通过而被清掉登录与数据的插件。取走即清空，前端每条弹一次错误通知
#[tauri::command]
pub fn plugin_take_reset_notices(registry: State<'_, PluginRegistry>) -> Vec<PluginResetNotice> {
    registry.take_reset_notices()
}

/// 插件图标，data URL 形式。包里没放图标时返回 null，由前端占位。单独一个命令而不是塞进 plugin_list：图标上限 256 KB，编成 base64 还要再涨三分之一，列表本该是个轻量结构，不该被展示资源撑大
#[tauri::command]
pub async fn plugin_icon(
    registry: State<'_, PluginRegistry>,
    id: String,
) -> Result<Option<String>, String> {
    registry.icon_data_url(&id)
}

#[tauri::command]
pub async fn plugin_preview_install_from_file(
    registry: State<'_, PluginRegistry>,
    path: String,
) -> Result<InstallPreview, String> {
    let bytes = read_package_file(&path)?;
    registry.preview(bytes)
}

#[tauri::command]
pub async fn plugin_preview_install_from_url(
    registry: State<'_, PluginRegistry>,
    url: String,
) -> Result<InstallPreview, String> {
    let bytes = download_package(&url).await?;
    registry.preview(bytes)
}

#[tauri::command]
pub async fn plugin_commit_install(
    registry: State<'_, PluginRegistry>,
    token: u64,
) -> Result<PluginSummary, String> {
    let summary = registry.commit(token).await?;
    dbg_log!("[plugin] 已安装 {} v{}", summary.id, summary.version);
    Ok(summary)
}

#[tauri::command]
pub async fn plugin_set_enabled(
    registry: State<'_, PluginRegistry>,
    id: String,
    enabled: bool,
) -> Result<(), String> {
    registry.set_enabled(&id, enabled).await.inspect_err(|e| {
        err_log!("[plugin:{}] 切换启用状态失败: {}", id, e);
    })
}

#[tauri::command]
pub async fn plugin_uninstall(
    registry: State<'_, PluginRegistry>,
    id: String,
) -> Result<(), String> {
    registry.uninstall(&id).await.inspect_err(|e| {
        err_log!("[plugin:{}] 卸载失败: {}", id, e);
    })
}

#[tauri::command]
pub async fn plugin_logout(
    registry: State<'_, PluginRegistry>,
    id: String,
) -> Result<(), String> {
    logout_plugin(&registry, &id).await.inspect_err(|e| {
        err_log!("[plugin:{}] 登出失败: {}", id, e);
    })
}

#[tauri::command]
pub async fn plugin_call(
    registry: State<'_, PluginRegistry>,
    id: String,
    method: String,
    args: Vec<Value>,
    // 传了就进同名取消组：排队期间被同组更晚的调用取代就不执行，回 Canceled。不传即不参与作废，照常执行，这是默认（作废是要调用方明确认领的语义）
    cancel_group: Option<String>,
) -> Result<Box<RawValue>, PluginCallError> {
    call_plugin(&registry, &id, &method, args, cancel_group.as_deref()).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn manifest_with(json: serde_json::Value) -> Manifest {
        Manifest::parse(&serde_json::to_vec(&json).unwrap()).unwrap()
    }

    fn base(capabilities: serde_json::Value, auth: Option<serde_json::Value>) -> Manifest {
        // search 与 albumArtistDetail 是解析期强制的底线能力，各用例只关心其余能力位，这里统一补齐，免得每个用例都抄一遍这两个字段
        let mut capabilities = capabilities;
        capabilities["search"] = serde_json::json!(true);
        capabilities["albumArtistDetail"] = serde_json::json!(true);
        let mut value = serde_json::json!({
            "schemaVersion": 1,
            "id": "demo",
            "displayName": "测试",
            "description": "测试",
            "author": "test",
            "version": "1.0.0",
            "files": { "index.js": format!("sha256:{}", "a".repeat(64)) },
            "hosts": ["example.com"],
            "capabilities": capabilities,
            "qualities": ["standard"]
        });
        if let Some(auth) = auth {
            // 登录段要求契约级别 5（登录向导）
            value["schemaVersion"] = serde_json::json!(5);
            value["pageSize"] = serde_json::json!(500);
            value["auth"] = auth;
        }
        manifest_with(value)
    }

    #[test]
    fn always_allowed_methods_need_no_capability() {
        // search 是解析期强制的底线能力，这里给上；要验的是"除它以外什么都没声明"
        let manifest = base(serde_json::json!({ "search": true }), None);
        assert!(authorize(&manifest, "getStreamUrl").is_ok());
    }

    #[test]
    fn unknown_method_is_rejected_before_reaching_plugin() {
        let manifest = base(serde_json::json!({ "search": true }), None);
        match authorize(&manifest, "dropDatabase") {
            Err(PluginCallError::UnknownMethod { method }) => assert_eq!(method, "dropDatabase"),
            other => panic!("预期 UnknownMethod，实际 {:?}", other),
        }
    }

    #[test]
    fn undeclared_capability_is_rejected() {
        let manifest = base(serde_json::json!({ "search": true }), None);
        assert!(authorize(&manifest, "search").is_ok());
        // 拿歌词组举例：albumArtistDetail 已是解析期强制的底线能力，不再存在"未声明"这种状态
        match authorize(&manifest, "getLyricRaw") {
            Err(PluginCallError::CapabilityNotDeclared { method }) => {
                assert_eq!(method, "getLyricRaw")
            }
            other => panic!("预期 CapabilityNotDeclared，实际 {:?}", other),
        }
    }

    #[test]
    fn playlist_contract_uses_paged_method() {
        let manifest = base(serde_json::json!({ "search": true, "playlist": true }), None);
        assert!(authorize(&manifest, "getPlaylistTracksPage").is_ok());
        assert!(matches!(
            authorize(&manifest, "getPlaylistTracks"),
            Err(PluginCallError::UnknownMethod { .. })
        ));
    }

    /// 没有 auth 段的插件一个认证方法都不能调，哪怕它把能力位全写 true
    #[test]
    fn auth_group_requires_auth_section() {
        let all_true = serde_json::json!({
            "search": true, "playlist": true, "collect": true, "albumArtistDetail": true,
            "onlineMv": true, "lyric": true, "recommendPublic": true,
            "recommendPersonal": true, "likeImport": true, "trackDetail": true
        });
        let without_auth = base(all_true.clone(), None);
        for method in AUTH_METHODS {
            assert!(
                matches!(
                    authorize(&without_auth, method),
                    Err(PluginCallError::CapabilityNotDeclared { .. })
                ),
                "{} 不该被放行",
                method
            );
        }

        let with_auth = base(all_true, Some(serde_json::json!({})));
        for method in AUTH_METHODS {
            assert!(authorize(&with_auth, method).is_ok(), "{} 该被放行", method);
        }
    }

    const AUTH_METHODS: [&str; 4] = ["authFlowStart", "authFlowNext", "authCheck", "authLogout"];

    /// 旧登录契约的三个方法不在宿主支持范围内，不转发
    #[test]
    fn old_auth_methods_are_unknown() {
        let with_auth = base(serde_json::json!({ "search": true }), Some(serde_json::json!({})));
        for method in ["authQrCreate", "authQrCheck", "authPassword"] {
            assert!(matches!(
                authorize(&with_auth, method),
                Err(PluginCallError::UnknownMethod { .. })
            ));
        }
    }

    fn names(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    /// done 步交回的凭证被摘下来交给宿主，前端拿到的步骤里没有它
    #[test]
    fn handed_credentials_are_stripped_from_done_step() {
        let step = serde_json::json!({
            "kind": "done",
            "credentials": { "qm_keyst": "secret", "uin": "123" }
        });
        let (rest, pairs) = take_handed_credentials(&names(&["qm_keyst", "uin"]), step).unwrap();
        assert_eq!(rest, serde_json::json!({ "kind": "done" }));
        assert_eq!(
            pairs,
            vec![
                ("qm_keyst".to_string(), "secret".to_string()),
                ("uin".to_string(), "123".to_string())
            ]
        );
    }

    #[test]
    fn steps_without_credentials_pass_through() {
        let step = serde_json::json!({ "kind": "qr", "state": "s", "title": "扫码", "qrContent": "x" });
        let (rest, pairs) = take_handed_credentials(&[], step.clone()).unwrap();
        assert_eq!(rest, step);
        assert!(pairs.is_empty());
    }

    /// 名字不在白名单、不是 done 步、值不是字符串：整批拒收，报插件错误
    #[test]
    fn invalid_handed_credentials_are_rejected() {
        let allowed = names(&["qm_keyst"]);
        for step in [
            serde_json::json!({ "kind": "done", "credentials": { "other": "x" } }),
            serde_json::json!({ "kind": "qr", "credentials": { "qm_keyst": "x" } }),
            serde_json::json!({ "kind": "done", "credentials": { "qm_keyst": 1 } }),
            serde_json::json!({ "kind": "done", "credentials": ["qm_keyst"] }),
        ] {
            assert!(
                matches!(
                    take_handed_credentials(&allowed, step.clone()),
                    Err(PluginCallError::PluginError { .. })
                ),
                "{} 不该被收下",
                step
            );
        }
    }

    /// 没声明 trackDetail 的插件（含所有 1/2 级老插件）不能被要求按 id 查曲目，数据刷新据此跳过它的曲目而不是把调用发下去等一个 UnknownMethod
    #[test]
    fn track_detail_group_requires_declaration() {
        let without = base(serde_json::json!({ "search": true }), None);
        match authorize(&without, "getTracksByIds") {
            Err(PluginCallError::CapabilityNotDeclared { method }) => {
                assert_eq!(method, "getTracksByIds")
            }
            other => panic!("预期 CapabilityNotDeclared，实际 {:?}", other),
        }

        let with = base(
            serde_json::json!({ "search": true, "trackDetail": true }),
            None,
        );
        assert!(authorize(&with, "getTracksByIds").is_ok());
    }

    #[test]
    fn artist_tracks_page_requires_schema_v4() {
        let old = base(serde_json::json!({ "search": true }), None);
        assert!(matches!(
            authorize(&old, "getArtistTracksPage"),
            Err(PluginCallError::CapabilityNotDeclared { .. })
        ));

        let value = serde_json::json!({
            "schemaVersion": 4,
            "id": "demo",
            "displayName": "测试",
            "description": "测试",
            "author": "test",
            "version": "1.0.0",
            "files": { "index.js": format!("sha256:{}", "a".repeat(64)) },
            "hosts": ["example.com"],
            "capabilities": { "search": true, "albumArtistDetail": true },
            "qualities": ["standard"],
            "pageSize": 500
        });
        let current = manifest_with(value);
        assert!(authorize(&current, "getArtistTracksPage").is_ok());
    }

    /// 取流带原因是 6 级的方法，老级别插件不能凭 Always 提前调到
    #[test]
    fn resolve_stream_requires_schema_v6() {
        let manifest_at = |level: u32| {
            manifest_with(serde_json::json!({
                "schemaVersion": level,
                "id": "demo",
                "displayName": "测试",
                "description": "测试",
                "author": "test",
                "version": "1.0.0",
                "files": { "index.js": format!("sha256:{}", "a".repeat(64)) },
                "hosts": ["example.com"],
                "capabilities": { "search": true, "albumArtistDetail": true },
                "qualities": ["standard"],
                "pageSize": 500
            }))
        };
        assert!(matches!(
            authorize(&manifest_at(5), "resolveStream"),
            Err(PluginCallError::CapabilityNotDeclared { .. })
        ));
        assert!(authorize(&manifest_at(6), "resolveStream").is_ok());
        assert!(authorize(&manifest_at(5), "getStreamUrl").is_ok());
    }

    /// 按 id 取歌单详情是 7 级的方法：老级别插件不能凭 playlist 能力位提前调到，7 级也得声明了 playlist 才行
    #[test]
    fn playlist_detail_requires_schema_v7_and_playlist_capability() {
        let manifest_at = |level: u32, playlist: bool| {
            manifest_with(serde_json::json!({
                "schemaVersion": level,
                "id": "demo",
                "displayName": "测试",
                "description": "测试",
                "author": "test",
                "version": "1.0.0",
                "files": { "index.js": format!("sha256:{}", "a".repeat(64)) },
                "hosts": ["example.com"],
                "capabilities": { "search": true, "albumArtistDetail": true, "playlist": playlist },
                "qualities": ["standard"],
                "pageSize": 500
            }))
        };
        assert!(matches!(
            authorize(&manifest_at(6, true), "getPlaylistDetail"),
            Err(PluginCallError::CapabilityNotDeclared { .. })
        ));
        assert!(matches!(
            authorize(&manifest_at(7, false), "getPlaylistDetail"),
            Err(PluginCallError::CapabilityNotDeclared { .. })
        ));
        assert!(authorize(&manifest_at(7, true), "getPlaylistDetail").is_ok());
    }

    #[test]
    fn every_allowed_method_name_is_unique() {
        let mut names: Vec<&str> = ALLOWED_METHODS.iter().map(|(name, _)| *name).collect();
        let total = names.len();
        names.sort_unstable();
        names.dedup();
        assert_eq!(names.len(), total, "契约导出名有重复");
    }

    #[test]
    fn rejects_oversized_or_missing_package_file() {
        let missing = read_package_file("Z:/definitely/not/here.hmplugin").unwrap_err();
        assert!(missing.contains("读取插件文件失败"), "{}", missing);

        let dir = std::env::temp_dir();
        let err = read_package_file(dir.to_str().unwrap()).unwrap_err();
        assert!(err.contains("不是一个文件"), "{}", err);
    }

    #[tokio::test]
    async fn download_requires_https() {
        let err = download_package("http://example.com/a.hmplugin")
            .await
            .unwrap_err();
        assert!(err.contains("https"), "{}", err);
    }

    #[test]
    fn download_redirect_only_allows_https() {
        let https = reqwest::Url::parse("https://cdn.example.com/pkg.hmplugin").unwrap();
        assert!(validate_download_redirect(&https, 0).is_ok());

        // https -> http 降级重定向必须拒绝
        let downgrade = reqwest::Url::parse("http://cdn.example.com/pkg.hmplugin").unwrap();
        let err = validate_download_redirect(&downgrade, 0).unwrap_err();
        assert!(err.contains("https"), "{}", err);

        let other_scheme = reqwest::Url::parse("ftp://cdn.example.com/pkg.hmplugin").unwrap();
        assert!(validate_download_redirect(&other_scheme, 0).is_err());
    }

    #[test]
    fn download_redirect_rejects_too_many_hops() {
        let target = reqwest::Url::parse("https://cdn.example.com/pkg.hmplugin").unwrap();
        assert!(validate_download_redirect(&target, MAX_DOWNLOAD_REDIRECTS - 1).is_ok());
        let err = validate_download_redirect(&target, MAX_DOWNLOAD_REDIRECTS).unwrap_err();
        assert_eq!(err, "重定向次数过多");
    }
}
