//! 卸载时可勾选的五类用户数据。删除本身由 windows/nsis-hooks.nsh 按 `/DELxxx=1` 参数执行，这张表只负责展示与事后校验，字段名与目录名必须和 hook 一致，下面的测试解析 hook 文件逐项比对。
//! 前端不另抄一份，经 setup_bootstrap 拿这里的数据。

use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Category {
    pub id: &'static str,
    pub label: &'static str,
    pub desc: &'static str,
    /// hook 里的参数名（不带斜杠与 =1）
    pub flag: &'static str,
    /// app data 根（%APPDATA%\com.nexvrek.hydrogenmusic）下的分区目录名
    pub dirs: &'static [&'static str],
}

pub const APP_DATA_DIR_NAME: &str = "com.nexvrek.hydrogenmusic";

pub const CATEGORIES: &[Category] = &[
    Category {
        id: "config",
        label: "设置项",
        desc: "播放器设置，以及记录安装目录的注册表项",
        flag: "DELCONFIG",
        dirs: &["config"],
    },
    Category {
        id: "downloads",
        label: "下载内容",
        desc: "仅限于默认下载目录的文件",
        flag: "DELDOWNLOADS",
        dirs: &["downloads"],
    },
    Category {
        id: "data",
        label: "个性化配置",
        desc: "音乐库缓存、MV 映射、自定义曲绘、BPM 数据、歌单与喜欢、已安装的插件",
        flag: "DELDATA",
        dirs: &["data"],
    },
    Category {
        id: "credentials",
        label: "账号凭证",
        desc: "各插件保存的登录凭证",
        flag: "DELCREDENTIALS",
        dirs: &["credentials"],
    },
    Category {
        id: "cache",
        label: "缓存与日志",
        desc: "缓存、会话记录、调试日志，以及 WebView 的网页缓存与站点数据",
        flag: "DELCACHE",
        dirs: &["cache", "session", "logs"],
    },
];

pub fn by_id(id: &str) -> Option<&'static Category> {
    CATEGORIES.iter().find(|category| category.id == id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    /// 从 hook 里抠出每个 /DELxxx= 之后紧跟的 RMDir /r "$R1\<dir>" 列表，以及 DELCACHE 是否顺带清 LOCALAPPDATA
    fn parse_hook(text: &str) -> (BTreeMap<String, Vec<String>>, bool) {
        let mut map: BTreeMap<String, Vec<String>> = BTreeMap::new();
        let mut current: Option<String> = None;
        let mut cache_clears_local = false;
        for line in text.lines() {
            let line = line.trim();
            if let Some(rest) = line.strip_prefix("${GetOptions} $CMDLINE \"/") {
                if let Some(flag) = rest.split('=').next() {
                    current = Some(flag.to_string());
                    map.entry(flag.to_string()).or_default();
                }
                continue;
            }
            if let Some(flag) = &current {
                if let Some(rest) = line.strip_prefix("RMDir /r \"$R1\\") {
                    if let Some(dir) = rest.strip_suffix('"') {
                        map.get_mut(flag).unwrap().push(dir.to_string());
                    }
                }
                if flag == "DELCACHE" && line.contains("RMDir /r \"$LOCALAPPDATA\\") {
                    cache_clears_local = true;
                }
            }
        }
        (map, cache_clears_local)
    }

    #[test]
    fn categories_match_nsis_hook() {
        let hook = std::env::var("CARGO_MANIFEST_DIR").unwrap();
        let hook = std::path::Path::new(&hook).join("../windows/nsis-hooks.nsh");
        let text = std::fs::read_to_string(&hook).expect("read nsis-hooks.nsh");
        let (parsed, cache_clears_local) = parse_hook(&text);
        for category in CATEGORIES {
            let dirs = parsed
                .get(category.flag)
                .unwrap_or_else(|| panic!("hook 里没有 /{}=", category.flag));
            assert_eq!(
                dirs,
                &category.dirs.iter().map(|d| d.to_string()).collect::<Vec<_>>(),
                "{} 的目录与 hook 不一致",
                category.flag
            );
        }
        assert_eq!(parsed.len(), CATEGORIES.len(), "hook 里的参数数量与表不一致");
        assert!(cache_clears_local, "DELCACHE 应顺带清 LOCALAPPDATA 下的 WebView 目录");
    }

    #[test]
    fn ids_are_unique_and_lookup_works() {
        let mut ids: Vec<_> = CATEGORIES.iter().map(|c| c.id).collect();
        ids.sort();
        ids.dedup();
        assert_eq!(ids.len(), CATEGORIES.len());
        assert_eq!(by_id("cache").map(|c| c.flag), Some("DELCACHE"));
        assert!(by_id("nope").is_none());
    }
}
