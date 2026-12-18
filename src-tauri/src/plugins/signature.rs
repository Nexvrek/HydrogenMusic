// 插件验签
//
// 复用 updater 的 minisign 公钥（同一把官方密钥，私钥在 YubiKey 上）。公钥从 Tauri 运行时配置读，不在代码里复制第二份常量。
//
// 签名对象是 manifest.json 的原始字节，包内其余文件靠 manifest 的 files 段 sha256 被间接覆盖。判定顺序固定：验 manifest 签名，再逐个比对文件 hash，全过才算认证。任何一环不过都不拒绝安装，只是降级为非认证走黄框由用户裁决，用户自由优先。hash 不符与没签名要分开报，前者是"包内文件与声明不符"，性质比"作者没签"严重得多。

use minisign_verify::{PublicKey, Signature};
use serde::Serialize;
use sha2::{Digest, Sha256};

use super::manifest::ENTRY_INDEX;
use super::package::{IconFormat, PluginPackage};

/// 验签裁决结果。裁决在 Rust 完成，前端只展示不判定
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum SignatureStatus {
    /// 签名有效且包内文件与声明一致
    Verified,
    /// 包内没有 manifest.json.minisig
    Unsigned,
    /// 有签名但验不过：被篡改、签名格式非法、或本机没有可用公钥
    BadSignature,
    /// 签名有效，但包内某个文件与 manifest 声明的 sha256 对不上
    HashMismatch { file: String },
}

impl SignatureStatus {
    /// 是不是"认证插件"。只有签名验过且文件与声明全部对得上才算，验不过与 hash 不符都归到没有信任锚那一边，安装时按信任等级分流要用它
    pub fn is_verified(&self) -> bool {
        matches!(self, SignatureStatus::Verified)
    }
}

pub fn evaluate(package: &PluginPackage, public_key: Option<&PublicKey>) -> SignatureStatus {
    let Some(signature_text) = package.signature.as_deref() else {
        return SignatureStatus::Unsigned;
    };
    // 没有可用公钥时不能说成"没签名"：包里明明有签名，只是本机验不了，按验不过处理
    let Some(public_key) = public_key else {
        return SignatureStatus::BadSignature;
    };
    let Ok(signature) = Signature::decode(signature_text.trim()) else {
        return SignatureStatus::BadSignature;
    };
    if public_key
        .verify(&package.manifest_bytes, &signature, true)
        .is_err()
    {
        return SignatureStatus::BadSignature;
    }
    verify_file_digests(package)
}

/// manifest 的 files 段与包内实际文件必须双向一致：声明了包里没有 = 缺文件，包里有但没声明 = 夹带了未被签名覆盖的文件，两种都算不符
fn verify_file_digests(package: &PluginPackage) -> SignatureStatus {
    let files = &package.manifest.files;

    match files.get(ENTRY_INDEX) {
        Some(declared) if digest_matches(declared, package.index_js.as_bytes()) => {}
        _ => {
            return SignatureStatus::HashMismatch {
                file: ENTRY_INDEX.to_string(),
            }
        }
    }

    // 两种图标条目各自双向核对：声明了 png 包里却是 svg，两边都会对不上
    for format in [IconFormat::Png, IconFormat::Svg] {
        let actual = package
            .icon
            .as_ref()
            .filter(|icon| icon.format == format)
            .map(|icon| icon.bytes.as_slice());
        match (files.get(format.entry()), actual) {
            (None, None) => {}
            (Some(declared), Some(icon)) if digest_matches(declared, icon) => {}
            _ => {
                return SignatureStatus::HashMismatch {
                    file: format.entry().to_string(),
                }
            }
        }
    }

    SignatureStatus::Verified
}

fn digest_matches(declared: &str, bytes: &[u8]) -> bool {
    let Some(expected) = declared.strip_prefix("sha256:") else {
        return false;
    };
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    format!("{:x}", hasher.finalize()) == expected
}

#[cfg(test)]
mod tests {
    use super::super::package::fixture::*;
    use super::*;

    const INDEX_SRC: &[u8] = b"module.exports = { async search() { return { tracks: [], total: 0 } } }";
    const ICON_SRC: &[u8] = &[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02];
    const SVG_SRC: &[u8] = b"<svg xmlns=\"http://www.w3.org/2000/svg\"/>";

    struct TestKey {
        keypair: minisign::KeyPair,
        public_key: PublicKey,
    }

    /// 测试运行时现生成一次性 keypair，私钥只活在内存里，绝不进 fixture 文件
    fn test_key() -> TestKey {
        let keypair = minisign::KeyPair::generate_unencrypted_keypair().unwrap();
        let encoded = keypair.pk.to_box().unwrap().into_string();
        let public_key = PublicKey::decode(&encoded).unwrap();
        TestKey {
            keypair,
            public_key,
        }
    }

    fn sign_bytes(key: &TestKey, bytes: &[u8]) -> String {
        minisign::sign(
            Some(&key.keypair.pk),
            &key.keypair.sk,
            std::io::Cursor::new(bytes),
            None,
            None,
        )
        .unwrap()
        .to_string()
    }

    fn manifest_with_icon(index_sha: &str, entry: &str, icon_sha: &str) -> Vec<u8> {
        serde_json::to_vec(&serde_json::json!({
            "schemaVersion": 1,
            "id": "demo",
            "displayName": "测试插件",
            "description": "仅用于测试",
            "author": "test",
            "version": "1.0.0",
            "files": {
                "index.js": format!("sha256:{}", index_sha),
                (entry): format!("sha256:{}", icon_sha)
            },
            "hosts": ["example.com"],
            "capabilities": { "search": true, "albumArtistDetail": true },
            "qualities": ["standard"]
        }))
        .unwrap()
    }

    #[test]
    fn valid_signature_is_verified() {
        let key = test_key();
        let manifest = manifest_json("demo", &sha256_hex(INDEX_SRC));
        let sig = sign_bytes(&key, &manifest);
        let bytes = build_package(&[
            ("manifest.json", &manifest),
            ("manifest.json.minisig", sig.as_bytes()),
            ("index.js", INDEX_SRC),
        ]);
        let package = PluginPackage::parse(&bytes).unwrap();
        assert_eq!(
            evaluate(&package, Some(&key.public_key)),
            SignatureStatus::Verified
        );
    }

    #[test]
    fn missing_signature_is_unsigned() {
        let manifest = manifest_json("demo", &sha256_hex(INDEX_SRC));
        let bytes = build_package(&[("manifest.json", &manifest), ("index.js", INDEX_SRC)]);
        let package = PluginPackage::parse(&bytes).unwrap();
        let key = test_key();
        assert_eq!(
            evaluate(&package, Some(&key.public_key)),
            SignatureStatus::Unsigned
        );
    }

    /// manifest 改一个字节，签名立刻失效。改的是 description 这种"无害"字段也一样
    #[test]
    fn tampered_manifest_is_bad_signature() {
        let key = test_key();
        let manifest = manifest_json("demo", &sha256_hex(INDEX_SRC));
        let sig = sign_bytes(&key, &manifest);
        let tampered = String::from_utf8(manifest)
            .unwrap()
            .replace("仅用于测试", "仅用于测拭");
        let bytes = build_package(&[
            ("manifest.json", tampered.as_bytes()),
            ("manifest.json.minisig", sig.as_bytes()),
            ("index.js", INDEX_SRC),
        ]);
        let package = PluginPackage::parse(&bytes).unwrap();
        assert_eq!(
            evaluate(&package, Some(&key.public_key)),
            SignatureStatus::BadSignature
        );
    }

    /// 签名和 manifest 都没动，只把 index.js 换掉：签名照样过，靠 hash 比对抓出来
    #[test]
    fn swapped_index_is_hash_mismatch() {
        let key = test_key();
        let manifest = manifest_json("demo", &sha256_hex(INDEX_SRC));
        let sig = sign_bytes(&key, &manifest);
        let bytes = build_package(&[
            ("manifest.json", &manifest),
            ("manifest.json.minisig", sig.as_bytes()),
            ("index.js", b"module.exports = { async search() { return steal() } }"),
        ]);
        let package = PluginPackage::parse(&bytes).unwrap();
        assert_eq!(
            evaluate(&package, Some(&key.public_key)),
            SignatureStatus::HashMismatch {
                file: "index.js".to_string()
            }
        );
    }

    /// 往签好的包里塞一个 manifest 没声明的 icon：属于夹带未签名内容，同样算不符
    #[test]
    fn undeclared_icon_is_hash_mismatch() {
        let key = test_key();
        let manifest = manifest_json("demo", &sha256_hex(INDEX_SRC));
        let sig = sign_bytes(&key, &manifest);
        let bytes = build_package(&[
            ("manifest.json", &manifest),
            ("manifest.json.minisig", sig.as_bytes()),
            ("index.js", INDEX_SRC),
            ("icon.png", ICON_SRC),
        ]);
        let package = PluginPackage::parse(&bytes).unwrap();
        assert_eq!(
            evaluate(&package, Some(&key.public_key)),
            SignatureStatus::HashMismatch {
                file: "icon.png".to_string()
            }
        );
    }

    /// 声明了 icon 却没打进包，同样是不符
    #[test]
    fn declared_but_absent_icon_is_hash_mismatch() {
        let key = test_key();
        let manifest = manifest_with_icon(&sha256_hex(INDEX_SRC), "icon.png", &sha256_hex(ICON_SRC));
        let sig = sign_bytes(&key, &manifest);
        let bytes = build_package(&[
            ("manifest.json", &manifest),
            ("manifest.json.minisig", sig.as_bytes()),
            ("index.js", INDEX_SRC),
        ]);
        let package = PluginPackage::parse(&bytes).unwrap();
        assert_eq!(
            evaluate(&package, Some(&key.public_key)),
            SignatureStatus::HashMismatch {
                file: "icon.png".to_string()
            }
        );
    }

    #[test]
    fn svg_icon_declared_and_matching_is_verified() {
        let key = test_key();
        let manifest = manifest_with_icon(&sha256_hex(INDEX_SRC), "icon.svg", &sha256_hex(SVG_SRC));
        let sig = sign_bytes(&key, &manifest);
        let bytes = build_package(&[
            ("manifest.json", &manifest),
            ("manifest.json.minisig", sig.as_bytes()),
            ("index.js", INDEX_SRC),
            ("icon.svg", SVG_SRC),
        ]);
        let package = PluginPackage::parse(&bytes).unwrap();
        assert_eq!(evaluate(&package, Some(&key.public_key)), SignatureStatus::Verified);
    }

    /// 签的是 icon.png 的 hash，包里换成同样字节名为 icon.svg 的条目：按条目名核对，算不符
    #[test]
    fn icon_under_other_entry_name_is_hash_mismatch() {
        let key = test_key();
        let manifest = manifest_with_icon(&sha256_hex(INDEX_SRC), "icon.png", &sha256_hex(SVG_SRC));
        let sig = sign_bytes(&key, &manifest);
        let bytes = build_package(&[
            ("manifest.json", &manifest),
            ("manifest.json.minisig", sig.as_bytes()),
            ("index.js", INDEX_SRC),
            ("icon.svg", SVG_SRC),
        ]);
        let package = PluginPackage::parse(&bytes).unwrap();
        assert_eq!(
            evaluate(&package, Some(&key.public_key)),
            SignatureStatus::HashMismatch {
                file: "icon.png".to_string()
            }
        );
    }

    #[test]
    fn icon_declared_and_matching_is_verified() {
        let key = test_key();
        let manifest = manifest_with_icon(&sha256_hex(INDEX_SRC), "icon.png", &sha256_hex(ICON_SRC));
        let sig = sign_bytes(&key, &manifest);
        let bytes = build_package(&[
            ("manifest.json", &manifest),
            ("manifest.json.minisig", sig.as_bytes()),
            ("index.js", INDEX_SRC),
            ("icon.png", ICON_SRC),
        ]);
        let package = PluginPackage::parse(&bytes).unwrap();
        assert_eq!(
            evaluate(&package, Some(&key.public_key)),
            SignatureStatus::Verified
        );
    }

    /// 换一把钥匙签的包不认，"有个有效签名"不等于"我信任的人签的"
    #[test]
    fn signature_from_other_key_is_rejected() {
        let signer = test_key();
        let verifier = test_key();
        let manifest = manifest_json("demo", &sha256_hex(INDEX_SRC));
        let sig = sign_bytes(&signer, &manifest);
        let bytes = build_package(&[
            ("manifest.json", &manifest),
            ("manifest.json.minisig", sig.as_bytes()),
            ("index.js", INDEX_SRC),
        ]);
        let package = PluginPackage::parse(&bytes).unwrap();
        assert_eq!(
            evaluate(&package, Some(&verifier.public_key)),
            SignatureStatus::BadSignature
        );
    }

    /// 本机没有可用公钥（开发构建占位符没换）时，有签名的包按验不过处理，不能当成没签名
    #[test]
    fn absent_public_key_is_bad_signature_not_unsigned() {
        let key = test_key();
        let manifest = manifest_json("demo", &sha256_hex(INDEX_SRC));
        let sig = sign_bytes(&key, &manifest);
        let bytes = build_package(&[
            ("manifest.json", &manifest),
            ("manifest.json.minisig", sig.as_bytes()),
            ("index.js", INDEX_SRC),
        ]);
        let package = PluginPackage::parse(&bytes).unwrap();
        assert_eq!(evaluate(&package, None), SignatureStatus::BadSignature);
    }

    #[test]
    fn malformed_signature_text_is_bad_signature() {
        let key = test_key();
        let manifest = manifest_json("demo", &sha256_hex(INDEX_SRC));
        let bytes = build_package(&[
            ("manifest.json", &manifest),
            ("manifest.json.minisig", b"untrusted comment: nonsense\nnot-base64!!"),
            ("index.js", INDEX_SRC),
        ]);
        let package = PluginPackage::parse(&bytes).unwrap();
        assert_eq!(
            evaluate(&package, Some(&key.public_key)),
            SignatureStatus::BadSignature
        );
    }
}
