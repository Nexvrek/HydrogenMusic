// host.crypto：注入沙箱的加密原语
//
// 沙箱里没有 WebCrypto 也没有 npm，插件要算 AES/RSA 只能喊宿主。这里只提供原语，协议怎么拼是插件自己的事：像"固定密钥 AES 一次、随机密钥 AES 二次、RSA 加密那个随机密钥"这类多步编排全在插件 JS 里，宿主不认识任何平台的协议名。
//
// RSA 是无 padding 的教科书 RSA，只做 modpow。这不是通用安全 RSA，是给"平台协议就这么定的"场景用的；真要做安全加密的场合别用它。

use aes::cipher::{block_padding::Pkcs7, BlockEncryptMut, KeyInit, KeyIvInit};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use hmac::{Hmac, Mac};
use md5::Md5;
use num_bigint::BigUint;
use rand::Rng;
use sha1::Sha1;
use sha2::{Digest, Sha256};

/// randomHex 一次最多要这么多字节，够任何协议用了，挡住"要 1 GB 随机数"这种请求
const MAX_RANDOM_BYTES: u32 = 256;
/// 模数位数上限，挡住拿超大整数做 modpow 卡死沙箱线程的输入
const MAX_RSA_MODULUS_BITS: u64 = 8192;

/// AES 加密，返回 base64。key 与 iv 取字符串的 UTF-8 字节，长度必须正好是 16/24/32
pub fn aes_encrypt(data: &str, key: &str, mode: &str, iv: Option<&str>) -> Result<String, String> {
    let key = key.as_bytes();
    let ciphertext = match mode {
        "cbc" => {
            let iv = iv.ok_or("cbc 模式必须提供 iv")?.as_bytes();
            if iv.len() != 16 {
                return Err(format!("iv 必须是 16 字节，收到 {}", iv.len()));
            }
            match key.len() {
                16 => cbc::Encryptor::<aes::Aes128>::new(key.into(), iv.into())
                    .encrypt_padded_vec_mut::<Pkcs7>(data.as_bytes()),
                24 => cbc::Encryptor::<aes::Aes192>::new(key.into(), iv.into())
                    .encrypt_padded_vec_mut::<Pkcs7>(data.as_bytes()),
                32 => cbc::Encryptor::<aes::Aes256>::new(key.into(), iv.into())
                    .encrypt_padded_vec_mut::<Pkcs7>(data.as_bytes()),
                other => return Err(format!("key 必须是 16/24/32 字节，收到 {}", other)),
            }
        }
        "ecb" => match key.len() {
            16 => ecb::Encryptor::<aes::Aes128>::new(key.into())
                .encrypt_padded_vec_mut::<Pkcs7>(data.as_bytes()),
            24 => ecb::Encryptor::<aes::Aes192>::new(key.into())
                .encrypt_padded_vec_mut::<Pkcs7>(data.as_bytes()),
            32 => ecb::Encryptor::<aes::Aes256>::new(key.into())
                .encrypt_padded_vec_mut::<Pkcs7>(data.as_bytes()),
            other => return Err(format!("key 必须是 16/24/32 字节，收到 {}", other)),
        },
        other => return Err(format!("不支持的 AES 模式 \"{}\"，只有 cbc 和 ecb", other)),
    };
    Ok(BASE64.encode(ciphertext))
}

/// 教科书 RSA：把 data 的 UTF-8 字节当大端整数做 modpow，输出定宽小写十六进制。宽度按模数的实际字节数定，不看 modulus_hex 写了几个前导零
pub fn rsa_encrypt(data: &str, exponent_hex: &str, modulus_hex: &str) -> Result<String, String> {
    let exponent_bytes =
        hex::decode(strip_hex(exponent_hex)).map_err(|_| "exponent 不是合法十六进制".to_string())?;
    let modulus_bytes =
        hex::decode(strip_hex(modulus_hex)).map_err(|_| "modulus 不是合法十六进制".to_string())?;
    let exponent = BigUint::from_bytes_be(&exponent_bytes);
    let modulus = BigUint::from_bytes_be(&modulus_bytes);
    if modulus.bits() == 0 {
        return Err("modulus 不能为 0".to_string());
    }
    if modulus.bits() > MAX_RSA_MODULUS_BITS {
        return Err(format!("modulus 超过 {} 位上限", MAX_RSA_MODULUS_BITS));
    }
    // 模幂是同步 Rust 代码，跑着的时候 QuickJS 的中断回调插不进来，外层超时也轮询不到。耗时跟指数位数成正比，不限的话一个几千万位的指数能把插件线程钉死，所以指数不许比模数长。真实协议的公钥指数就是 65537 这种十几位的数
    if exponent.bits() > modulus.bits() {
        return Err("exponent 不能比 modulus 长".to_string());
    }
    let modulus_len = modulus.bits().div_ceil(8) as usize;
    // 教科书 RSA 要求明文小于模数，长了算出来的也不是密文
    if data.len() > modulus_len {
        return Err("data 不能比 modulus 长".to_string());
    }
    let value = BigUint::from_bytes_be(data.as_bytes());
    let encrypted = value.modpow(&exponent, &modulus);
    Ok(format!("{:0>width$x}", encrypted, width = modulus_len * 2))
}

/// 允许写成奇数长度的十六进制时补前导零，也容忍 0x 前缀
fn strip_hex(value: &str) -> String {
    let trimmed = value.trim().trim_start_matches("0x").trim_start_matches("0X");
    if trimmed.len() % 2 == 1 {
        format!("0{}", trimmed)
    } else {
        trimmed.to_string()
    }
}

pub fn md5_hex(data: &str) -> String {
    format!("{:x}", Md5::digest(data.as_bytes()))
}

pub fn sha1_hex(data: &str) -> String {
    format!("{:x}", Sha1::digest(data.as_bytes()))
}

pub fn sha256_hex(data: &str) -> String {
    format!("{:x}", Sha256::digest(data.as_bytes()))
}

pub fn hmac_sha256_hex(data: &str, key: &str) -> String {
    // 显式指定 Mac trait：aes 的 KeyInit 也在作用域里，两个 trait 都有 new_from_slice；Hmac 接受任意长度密钥，对 Sha256 不会失败
    let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(key.as_bytes())
        .expect("HMAC 接受任意长度密钥");
    mac.update(data.as_bytes());
    hex::encode(mac.finalize().into_bytes())
}

pub fn base64_encode(data: &str) -> String {
    BASE64.encode(data.as_bytes())
}

/// 解码结果必须是合法 UTF-8：沙箱里只有字符串，二进制没法原样交给插件
pub fn base64_decode(data: &str) -> Result<String, String> {
    let bytes = BASE64
        .decode(data.trim())
        .map_err(|e| format!("base64 解码失败: {}", e))?;
    String::from_utf8(bytes).map_err(|_| "base64 解出的内容不是合法 UTF-8".to_string())
}

pub fn random_hex(bytes: u32) -> Result<String, String> {
    if bytes == 0 || bytes > MAX_RANDOM_BYTES {
        return Err(format!("randomHex 的字节数必须在 1 到 {} 之间", MAX_RANDOM_BYTES));
    }
    let mut buffer = vec![0u8; bytes as usize];
    rand::thread_rng().fill(buffer.as_mut_slice());
    Ok(hex::encode(buffer))
}

#[cfg(test)]
mod tests {
    use super::*;

    // 测试用的中立参数：随手起的 16 字节 key 与 iv，模数是一次性现生成的 1024 位 RSA 公钥
    const AES_KEY: &str = "hm-test-aes-k016";
    const AES_IV: &str = "hm-test-aes-iv16";
    const RSA_MODULUS: &str = "00ce50c5504c60da9a8fcff912a3ad1d18e7eb52b1460793b09cf080b76904ff45e60231ff8e82313c51317f8dfa132612c7650f78c0ac9c4f277fee79cd686465c8908f6b0b0d89847b827c058081ac93b19d0204ad6875ae7307ee64f34f789d993e99d12d6d5278595ea5039e26de03071d8d3942e7bb75ca9a3a26f825073d";
    const RSA_EXPONENT: &str = "010001";

    // 期望值由 Node 自带的 crypto（aes-128-cbc，默认 PKCS7）与 BigInt 模幂独立算出，不是这份代码自己跑出来的，所以钉住的是"原语算得对"，而不只是"跟上次一样"
    const REFERENCE_CBC: &str = "RDpa8FV1pMHK41/JANKCpsgSya2GMKUZfR1xuRlED0g=";
    const REFERENCE_RSA: &str = "5d7b49e6fdca8f05af38d117a6378ba2dfbb569934200f26d9ac984e87de522cb03fe6042dc86ab2c1f236f9bc715666a46b48e4962ffc22d8fca53531bcd0beb7597556fd8d3e6f234e1d5466a7e9b7424977f07a0d8095ea3aaa42638e99cd4ed1520fe5de8e5dc4ac9415dbb7353623434d9c976ce49ba06d6ecff58aff9f";

    #[test]
    fn cbc_matches_reference_vector() {
        let plain = r#"{"id":"1","token":""}"#;
        let generic = aes_encrypt(plain, AES_KEY, "cbc", Some(AES_IV)).unwrap();
        assert_eq!(generic, REFERENCE_CBC);
    }

    #[test]
    fn rsa_matches_reference_vector() {
        let generic = rsa_encrypt("fedcba9876543210", RSA_EXPONENT, RSA_MODULUS).unwrap();
        assert_eq!(generic, REFERENCE_RSA);
        assert_eq!(generic.len(), 256);
    }

    #[test]
    fn cbc_requires_iv_and_valid_key_length() {
        assert!(aes_encrypt("x", AES_KEY, "cbc", None).is_err());
        assert!(aes_encrypt("x", AES_KEY, "cbc", Some("short")).is_err());
        assert!(aes_encrypt("x", "tooshort", "cbc", Some(AES_IV)).is_err());
        assert!(aes_encrypt("x", AES_KEY, "gcm", Some(AES_IV)).is_err());
    }

    #[test]
    fn supports_aes_192_and_256() {
        assert!(aes_encrypt("x", &"k".repeat(24), "cbc", Some(AES_IV)).is_ok());
        assert!(aes_encrypt("x", &"k".repeat(32), "ecb", None).is_ok());
    }

    #[test]
    fn rsa_output_width_follows_modulus_size() {
        // 同一个模数写成带前导零和不带前导零，输出宽度必须一样
        let with_zero = rsa_encrypt("abc", RSA_EXPONENT, RSA_MODULUS).unwrap();
        let without_zero =
            rsa_encrypt("abc", RSA_EXPONENT, RSA_MODULUS.trim_start_matches("00")).unwrap();
        assert_eq!(with_zero, without_zero);
        assert_eq!(with_zero.len(), 256);
    }

    #[test]
    fn rsa_rejects_bad_input() {
        assert!(rsa_encrypt("abc", "zz", RSA_MODULUS).is_err());
        assert!(rsa_encrypt("abc", RSA_EXPONENT, "00").is_err());
    }

    /// 指数比模数长就拒，不去算：模幂是同步的，超长指数能把插件线程钉死，两道超时都插不进来
    #[test]
    fn rsa_rejects_exponent_longer_than_modulus() {
        let huge_exponent = "f".repeat(RSA_MODULUS.len() + 2);
        let started = std::time::Instant::now();
        assert!(rsa_encrypt("abc", &huge_exponent, RSA_MODULUS).is_err());
        assert!(started.elapsed() < std::time::Duration::from_secs(1), "应在算之前就拒掉");
    }

    #[test]
    fn rsa_rejects_data_longer_than_modulus() {
        let long_data = "x".repeat(129);
        assert!(rsa_encrypt(&long_data, RSA_EXPONENT, RSA_MODULUS).is_err());
    }

    #[test]
    fn digests_match_known_vectors() {
        assert_eq!(md5_hex(""), "d41d8cd98f00b204e9800998ecf8427e");
        // FIPS 180 的 "abc" 向量
        assert_eq!(sha1_hex("abc"), "a9993e364706816aba3e25717850c26c9cd0d89d");
        assert_eq!(
            sha256_hex("abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        // RFC 4231 test case 2
        assert_eq!(
            hmac_sha256_hex("what do ya want for nothing?", "Jefe"),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
    }

    #[test]
    fn base64_round_trips() {
        let text = "中文 mixed with ascii";
        assert_eq!(base64_decode(&base64_encode(text)).unwrap(), text);
        assert!(base64_decode("not valid base64!!!").is_err());
    }

    #[test]
    fn random_hex_is_bounded_and_sized() {
        assert_eq!(random_hex(8).unwrap().len(), 16);
        assert!(random_hex(0).is_err());
        assert!(random_hex(MAX_RANDOM_BYTES + 1).is_err());
        // 两次调用不该相同，随机性坏掉的话这里会稳定失败
        assert_ne!(random_hex(16).unwrap(), random_hex(16).unwrap());
    }
}
