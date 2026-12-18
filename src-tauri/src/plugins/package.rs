// 插件包（.hmplugin）解析
//
// 包就是个 zip，只按固定条目名在内存里读四项，其余条目一律不碰。不解压到磁盘，所以 zip slip（条目名带 ../ 写到目录外）这类问题结构上不存在。
//
// zip bomb 走两道闸：先看条目头里声明的解压后大小，超限直接拒；再用 take(limit+1) 实读，读出来比上限多说明头里的数字在撒谎，一样拒。只查头部会被伪造的头骗过去，只实读则要先把炸弹解到内存里，两道一起才拦得住。

use std::io::{Cursor, Read};

use zip::result::ZipError;
use zip::ZipArchive;

use super::manifest::{
    Manifest, ENTRY_ICON_PNG, ENTRY_ICON_SVG, ENTRY_INDEX, ENTRY_MANIFEST, ENTRY_SIGNATURE,
    MAX_ICON_BYTES, MAX_INDEX_JS_BYTES, MAX_MANIFEST_BYTES, MAX_PACKAGE_BYTES,
};

const PNG_MAGIC: &[u8] = &[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IconFormat {
    Png,
    Svg,
}

impl IconFormat {
    /// 包内条目名，也是 manifest files 段里的键
    pub fn entry(self) -> &'static str {
        match self {
            IconFormat::Png => ENTRY_ICON_PNG,
            IconFormat::Svg => ENTRY_ICON_SVG,
        }
    }

    pub fn mime(self) -> &'static str {
        match self {
            IconFormat::Png => "image/png",
            IconFormat::Svg => "image/svg+xml",
        }
    }
}

pub struct PluginIcon {
    pub format: IconFormat,
    pub bytes: Vec<u8>,
}

pub struct PluginPackage {
    /// manifest.json 的原始字节。签名验的就是这一串，不能拿反序列化再序列化的结果代替
    pub manifest_bytes: Vec<u8>,
    pub manifest: Manifest,
    /// manifest.json.minisig 的文本内容，缺失即非认证插件
    pub signature: Option<String>,
    pub index_js: String,
    pub icon: Option<PluginIcon>,
}

/// 手写 Debug 只打摘要：derive 出来的会把整个 index.js 和 manifest 字节倒进日志，一个 2 MB 的 bundle 能把 debug.log 冲垮，排查时也没人想看那一坨
impl std::fmt::Debug for PluginPackage {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PluginPackage")
            .field("id", &self.manifest.id)
            .field("version", &self.manifest.version)
            .field("signed", &self.signature.is_some())
            .field("index_js_bytes", &self.index_js.len())
            .field(
                "icon",
                &self.icon.as_ref().map(|i| (i.format.entry(), i.bytes.len())),
            )
            .finish()
    }
}

impl PluginPackage {
    pub fn parse(bytes: &[u8]) -> Result<Self, String> {
        if bytes.len() > MAX_PACKAGE_BYTES {
            return Err(format!(
                "插件包超出上限（{} 字节 > {} 字节）",
                bytes.len(),
                MAX_PACKAGE_BYTES
            ));
        }
        let mut archive = ZipArchive::new(Cursor::new(bytes))
            .map_err(|e| format!("插件包不是有效的 zip: {}", e))?;

        let manifest_bytes = read_entry(&mut archive, ENTRY_MANIFEST, MAX_MANIFEST_BYTES)?
            .ok_or_else(|| format!("插件包缺少 {}", ENTRY_MANIFEST))?;
        let manifest = Manifest::parse(&manifest_bytes)?;

        let index_bytes = read_entry(&mut archive, ENTRY_INDEX, MAX_INDEX_JS_BYTES)?
            .ok_or_else(|| format!("插件包缺少 {}", ENTRY_INDEX))?;
        let index_js = String::from_utf8(index_bytes)
            .map_err(|_| format!("{} 不是合法的 UTF-8 文本", ENTRY_INDEX))?;

        let signature = match read_entry(&mut archive, ENTRY_SIGNATURE, MAX_MANIFEST_BYTES)? {
            Some(raw) => Some(
                String::from_utf8(raw)
                    .map_err(|_| format!("{} 不是合法的 UTF-8 文本", ENTRY_SIGNATURE))?,
            ),
            None => None,
        };

        let png = read_entry(&mut archive, ENTRY_ICON_PNG, MAX_ICON_BYTES)?;
        let svg = read_entry(&mut archive, ENTRY_ICON_SVG, MAX_ICON_BYTES)?;
        let icon = match (png, svg) {
            (Some(_), Some(_)) => {
                return Err(format!(
                    "插件包同时带了 {} 和 {}，图标只能二选一",
                    ENTRY_ICON_PNG, ENTRY_ICON_SVG
                ))
            }
            (Some(bytes), None) => {
                if !bytes.starts_with(PNG_MAGIC) {
                    return Err(format!("{} 不是 PNG 文件", ENTRY_ICON_PNG));
                }
                Some(PluginIcon { format: IconFormat::Png, bytes })
            }
            (None, Some(bytes)) => {
                // 只认形态：UTF-8 文本且有 <svg 根标签。内容不过滤，理由见 ENTRY_ICON_PNG 旁的说明
                let is_svg = std::str::from_utf8(&bytes).is_ok_and(|text| text.contains("<svg"));
                if !is_svg {
                    return Err(format!("{} 不是 SVG 文件", ENTRY_ICON_SVG));
                }
                Some(PluginIcon { format: IconFormat::Svg, bytes })
            }
            (None, None) => None,
        };

        Ok(Self {
            manifest_bytes,
            manifest,
            signature,
            index_js,
            icon,
        })
    }
}

fn read_entry<R: Read + std::io::Seek>(
    archive: &mut ZipArchive<R>,
    name: &str,
    limit: usize,
) -> Result<Option<Vec<u8>>, String> {
    let entry = match archive.by_name(name) {
        Ok(entry) => entry,
        Err(ZipError::FileNotFound) => return Ok(None),
        Err(e) => return Err(format!("读取 {} 失败: {}", name, e)),
    };
    // 第一道：条目头声明的解压后大小
    if entry.size() > limit as u64 {
        return Err(format!(
            "{} 超出上限（声明 {} 字节 > {} 字节）",
            name,
            entry.size(),
            limit
        ));
    }
    // 第二道：实读封顶，读满 limit+1 就说明头里的数字是假的
    let mut buffer = Vec::new();
    entry
        .take(limit as u64 + 1)
        .read_to_end(&mut buffer)
        .map_err(|e| format!("解压 {} 失败: {}", name, e))?;
    if buffer.len() > limit {
        return Err(format!(
            "{} 超出上限（实际解压超过 {} 字节，条目头声明的大小不实）",
            name, limit
        ));
    }
    Ok(Some(buffer))
}

#[cfg(test)]
pub(crate) mod fixture {
    use std::io::Write;

    use zip::write::SimpleFileOptions;
    use zip::{CompressionMethod, ZipWriter};

    /// 内存里现造插件包，测试专用。entries 按给定顺序原样写入，不做任何校验
    pub fn build_package(entries: &[(&str, &[u8])]) -> Vec<u8> {
        write_package(entries, CompressionMethod::Deflated)
    }

    /// 只存不压，对齐 scripts/pack-plugin.mjs 的产出形态
    pub fn build_stored_package(entries: &[(&str, &[u8])]) -> Vec<u8> {
        write_package(entries, CompressionMethod::Stored)
    }

    fn write_package(entries: &[(&str, &[u8])], method: CompressionMethod) -> Vec<u8> {
        let mut writer = ZipWriter::new(std::io::Cursor::new(Vec::new()));
        let options = SimpleFileOptions::default().compression_method(method);
        for (name, content) in entries {
            writer.start_file(*name, options).unwrap();
            writer.write_all(content).unwrap();
        }
        writer.finish().unwrap().into_inner()
    }

    pub fn manifest_json(id: &str, index_sha256: &str) -> Vec<u8> {
        manifest_json_for_schema(id, index_sha256, 1)
    }

    pub fn manifest_json_for_schema(id: &str, index_sha256: &str, schema_version: u32) -> Vec<u8> {
        let mut manifest = serde_json::json!({
            "schemaVersion": schema_version,
            "id": id,
            "displayName": "测试插件",
            "description": "仅用于测试",
            "author": "test",
            "version": "1.0.0",
            "files": { "index.js": format!("sha256:{}", index_sha256) },
            "hosts": ["example.com"],
            "capabilities": { "search": true, "albumArtistDetail": true },
            "qualities": ["standard"]
        });
        if schema_version >= 4 {
            manifest["pageSize"] = serde_json::json!(500);
        }
        serde_json::to_vec(&manifest).unwrap()
    }

    pub fn sha256_hex(bytes: &[u8]) -> String {
        use sha2::{Digest, Sha256};
        let mut hasher = Sha256::new();
        hasher.update(bytes);
        format!("{:x}", hasher.finalize())
    }
}

#[cfg(test)]
mod tests {
    use super::fixture::*;
    use super::*;

    const INDEX_SRC: &[u8] = b"module.exports = { async getStreamUrl() { return null } }";

    fn good_package() -> Vec<u8> {
        let manifest = manifest_json("demo", &sha256_hex(INDEX_SRC));
        build_package(&[("manifest.json", &manifest), ("index.js", INDEX_SRC)])
    }

    /// scripts/pack-plugin.mjs 的手写 zip writer 只存不压，本侧必须读得动 stored 条目。两边格式对不上的话，签出来的包客户端一个都装不了，而且要到实机才暴露
    #[test]
    fn parses_stored_package_like_the_packer_emits() {
        let manifest = manifest_json("demo", &sha256_hex(INDEX_SRC));
        let bytes = build_stored_package(&[("manifest.json", &manifest), ("index.js", INDEX_SRC)]);
        let package = PluginPackage::parse(&bytes).unwrap();
        assert_eq!(package.manifest.id, "demo");
        assert_eq!(package.index_js.as_bytes(), INDEX_SRC);
    }

    #[test]
    fn parses_minimal_package() {
        let package = PluginPackage::parse(&good_package()).unwrap();
        assert_eq!(package.manifest.id, "demo");
        assert_eq!(package.index_js.as_bytes(), INDEX_SRC);
        assert!(package.signature.is_none());
        assert!(package.icon.is_none());
    }

    #[test]
    fn v4_fixture_includes_page_size() {
        let manifest = manifest_json_for_schema("demo", &sha256_hex(INDEX_SRC), 4);
        let bytes = build_stored_package(&[("manifest.json", &manifest), ("index.js", INDEX_SRC)]);
        let package = PluginPackage::parse(&bytes).unwrap();
        assert_eq!(package.manifest.schema_version, 4);
        assert_eq!(package.manifest.page_size, Some(500));
    }

    #[test]
    fn ignores_unknown_entries() {
        let manifest = manifest_json("demo", &sha256_hex(INDEX_SRC));
        let bytes = build_package(&[
            ("manifest.json", &manifest),
            ("index.js", INDEX_SRC),
            ("evil.js", b"globalThis.pwned = true"),
            ("nested/whatever.txt", b"ignored"),
        ]);
        let package = PluginPackage::parse(&bytes).unwrap();
        // 夹带的条目既不读也不进结构体，插件跑不到它
        assert_eq!(package.index_js.as_bytes(), INDEX_SRC);
    }

    #[test]
    fn rejects_missing_index() {
        let manifest = manifest_json("demo", &sha256_hex(INDEX_SRC));
        let bytes = build_package(&[("manifest.json", &manifest)]);
        let err = PluginPackage::parse(&bytes).unwrap_err();
        assert!(err.contains("index.js"), "{}", err);
    }

    #[test]
    fn rejects_missing_manifest() {
        let bytes = build_package(&[("index.js", INDEX_SRC)]);
        let err = PluginPackage::parse(&bytes).unwrap_err();
        assert!(err.contains("manifest.json"), "{}", err);
    }

    #[test]
    fn rejects_oversized_index() {
        let big = vec![b'x'; MAX_INDEX_JS_BYTES + 1];
        let manifest = manifest_json("demo", &sha256_hex(&big));
        let bytes = build_package(&[("manifest.json", &manifest), ("index.js", &big)]);
        let err = PluginPackage::parse(&bytes).unwrap_err();
        assert!(err.contains("index.js") && err.contains("超出上限"), "{}", err);
    }

    #[test]
    fn rejects_oversized_package() {
        let bytes = vec![0u8; MAX_PACKAGE_BYTES + 1];
        let err = PluginPackage::parse(&bytes).unwrap_err();
        assert!(err.contains("插件包超出上限"), "{}", err);
    }

    #[test]
    fn rejects_non_zip() {
        let err = PluginPackage::parse(b"this is not a zip file at all").unwrap_err();
        assert!(err.contains("zip"), "{}", err);
    }

    #[test]
    fn svg_icon_is_read_with_its_format() {
        let manifest = manifest_json("demo", &sha256_hex(INDEX_SRC));
        let svg: &[u8] = b"<svg xmlns=\"http://www.w3.org/2000/svg\"><circle r=\"1\"/></svg>";
        let bytes = build_package(&[
            ("manifest.json", &manifest),
            ("index.js", INDEX_SRC),
            ("icon.svg", svg),
        ]);
        let icon = PluginPackage::parse(&bytes).unwrap().icon.unwrap();
        assert_eq!(icon.format, IconFormat::Svg);
        assert_eq!(icon.bytes, svg);
    }

    #[test]
    fn rejects_non_svg_icon_svg() {
        let manifest = manifest_json("demo", &sha256_hex(INDEX_SRC));
        let bytes = build_package(&[
            ("manifest.json", &manifest),
            ("index.js", INDEX_SRC),
            ("icon.svg", &[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]),
        ]);
        let err = PluginPackage::parse(&bytes).unwrap_err();
        assert!(err.contains("SVG"), "{}", err);
    }

    #[test]
    fn rejects_both_icons() {
        let manifest = manifest_json("demo", &sha256_hex(INDEX_SRC));
        let bytes = build_package(&[
            ("manifest.json", &manifest),
            ("index.js", INDEX_SRC),
            ("icon.png", &[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]),
            ("icon.svg", b"<svg/>"),
        ]);
        let err = PluginPackage::parse(&bytes).unwrap_err();
        assert!(err.contains("二选一"), "{}", err);
    }

    #[test]
    fn rejects_non_png_icon() {
        let manifest = manifest_json("demo", &sha256_hex(INDEX_SRC));
        let bytes = build_package(&[
            ("manifest.json", &manifest),
            ("index.js", INDEX_SRC),
            ("icon.png", b"<svg>not a png</svg>"),
        ]);
        let err = PluginPackage::parse(&bytes).unwrap_err();
        assert!(err.contains("PNG"), "{}", err);
    }

    #[test]
    fn rejects_non_utf8_index() {
        let raw: &[u8] = &[0xff, 0xfe, 0x00, 0x01];
        let manifest = manifest_json("demo", &sha256_hex(raw));
        let bytes = build_package(&[("manifest.json", &manifest), ("index.js", raw)]);
        let err = PluginPackage::parse(&bytes).unwrap_err();
        assert!(err.contains("UTF-8"), "{}", err);
    }

    /// 高压缩比炸弹：头里的声明大小是真的，就该在第一道闸被拦下，不用真解出来
    #[test]
    fn rejects_zip_bomb_by_declared_size() {
        let bomb = vec![0u8; MAX_INDEX_JS_BYTES * 2];
        let manifest = manifest_json("demo", &sha256_hex(&bomb));
        let bytes = build_package(&[("manifest.json", &manifest), ("index.js", &bomb)]);
        // 全零数据压缩率极高，包体本身远小于 4 MB 上限，只能靠条目上限拦
        assert!(bytes.len() < MAX_PACKAGE_BYTES);
        let err = PluginPackage::parse(&bytes).unwrap_err();
        assert!(err.contains("超出上限"), "{}", err);
    }
}
