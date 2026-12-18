//! 自身 exe 尾部（PE overlay）里的 NSIS 安装包。
//!
//! 布局：[PE 镜像][48 字节头][NSIS 字节]。头 = 8 字节 magic "HMSETUP1" + u64 LE 的 NSIS 长度 + NSIS 的 sha256。
//! overlay 的起点从 PE 节表算（各节 PointerToRawData + SizeOfRawData 的最大值），终点是安全目录的偏移（有 Authenticode 签名时）否则文件末尾。头放在 overlay 起点而不是"读文件末 16 字节"，签名块追加在 overlay 之后也不影响协议。
//! 构建脚本 build-installer.ps1 与 create-update-manifest.mjs 里各有一份同判定，改这里要一起改。

use sha2::{Digest, Sha256};
use std::ops::Range;

pub const MAGIC: &[u8; 8] = b"HMSETUP1";
pub const HEADER_LEN: usize = 48;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OverlayBounds {
    pub start: usize,
    pub end: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PayloadError {
    /// 自身不是能解析的 PE（理论上不可能，除非文件被截断/损坏）
    NotPe(&'static str),
    /// 头里声明的长度超出 overlay
    LengthOutOfRange { declared: u64, available: usize },
    /// sha256 对不上
    ChecksumMismatch,
}

impl std::fmt::Display for PayloadError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            PayloadError::NotPe(why) => write!(f, "自身不是可解析的 PE 文件（{why}）"),
            PayloadError::LengthOutOfRange {
                declared,
                available,
            } => write!(f, "payload 声明长度 {declared} 超出 overlay 可用 {available} 字节"),
            PayloadError::ChecksumMismatch => write!(f, "payload sha256 与头里声明的不符"),
        }
    }
}

fn u16_at(image: &[u8], at: usize) -> Option<u16> {
    image
        .get(at..at + 2)
        .map(|b| u16::from_le_bytes([b[0], b[1]]))
}

fn u32_at(image: &[u8], at: usize) -> Option<u32> {
    image
        .get(at..at + 4)
        .map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
}

/// PE 头 → overlay 区间。纯函数，测试用合成 PE 头喂
pub fn overlay_bounds(image: &[u8]) -> Result<OverlayBounds, PayloadError> {
    if image.get(0..2) != Some(b"MZ") {
        return Err(PayloadError::NotPe("缺 MZ"));
    }
    let pe = u32_at(image, 0x3c).ok_or(PayloadError::NotPe("缺 e_lfanew"))? as usize;
    if image.get(pe..pe + 4) != Some(b"PE\0\0") {
        return Err(PayloadError::NotPe("缺 PE 签名"));
    }
    let coff = pe + 4;
    let section_count = u16_at(image, coff + 2).ok_or(PayloadError::NotPe("COFF 头截断"))? as usize;
    let optional_len = u16_at(image, coff + 16).ok_or(PayloadError::NotPe("COFF 头截断"))? as usize;
    let optional = coff + 20;
    let magic = u16_at(image, optional).ok_or(PayloadError::NotPe("可选头截断"))?;
    // PE32+ 与 PE32 的数据目录偏移不同；安全目录是第 4 项，每项 8 字节
    let (dir_count_at, dir_at) = match magic {
        0x20b => (optional + 108, optional + 112),
        0x10b => (optional + 92, optional + 96),
        _ => return Err(PayloadError::NotPe("可选头 magic 未知")),
    };
    let dir_count = u32_at(image, dir_count_at).ok_or(PayloadError::NotPe("可选头截断"))?;
    let security_offset = if dir_count > 4 {
        u32_at(image, dir_at + 4 * 8).ok_or(PayloadError::NotPe("数据目录截断"))? as usize
    } else {
        0
    };
    let sections = optional + optional_len;
    let mut start = sections + section_count * 40;
    for index in 0..section_count {
        let header = sections + index * 40;
        let raw_size = u32_at(image, header + 16).ok_or(PayloadError::NotPe("节表截断"))? as usize;
        let raw_ptr = u32_at(image, header + 20).ok_or(PayloadError::NotPe("节表截断"))? as usize;
        start = start.max(raw_ptr + raw_size);
    }
    if start > image.len() {
        return Err(PayloadError::NotPe("节数据超出文件"));
    }
    let end = if security_offset != 0 {
        if security_offset < start || security_offset > image.len() {
            return Err(PayloadError::NotPe("安全目录偏移不在 overlay 之后"));
        }
        security_offset
    } else {
        image.len()
    };
    Ok(OverlayBounds { start, end })
}

/// 头解析：返回 (声明长度, 声明 sha256)。magic 不对返回 None（普通壳，没有 payload）
pub fn parse_header(bytes: &[u8]) -> Option<(u64, [u8; 32])> {
    if bytes.len() < HEADER_LEN || &bytes[..8] != MAGIC {
        return None;
    }
    let mut len = [0u8; 8];
    len.copy_from_slice(&bytes[8..16]);
    let mut digest = [0u8; 32];
    digest.copy_from_slice(&bytes[16..48]);
    Some((u64::from_le_bytes(len), digest))
}

/// 头的构造（与解析对称；构建脚本 build-installer.ps1 用 PowerShell 写同一布局，这里只给测试当对照）
#[cfg(test)]
pub fn build_header(payload: &[u8]) -> [u8; HEADER_LEN] {
    let mut header = [0u8; HEADER_LEN];
    header[..8].copy_from_slice(MAGIC);
    header[8..16].copy_from_slice(&(payload.len() as u64).to_le_bytes());
    header[16..48].copy_from_slice(&Sha256::digest(payload));
    header
}

/// 在镜像里定位 payload。Ok(None) = 没有 magic，就是一份普通壳
pub fn locate(image: &[u8]) -> Result<Option<(OverlayBounds, Range<usize>)>, PayloadError> {
    let bounds = overlay_bounds(image)?;
    let Some((declared, _)) = parse_header(&image[bounds.start..bounds.end]) else {
        return Ok(None);
    };
    let body_start = bounds.start + HEADER_LEN;
    let available = bounds.end - body_start;
    if declared > available as u64 {
        return Err(PayloadError::LengthOutOfRange {
            declared,
            available,
        });
    }
    Ok(Some((bounds, body_start..body_start + declared as usize)))
}

/// 定位并校验 sha256，返回 payload 字节
pub fn extract(image: &[u8]) -> Result<Option<&[u8]>, PayloadError> {
    let Some((bounds, range)) = locate(image)? else {
        return Ok(None);
    };
    let (_, declared_digest) = parse_header(&image[bounds.start..bounds.end]).expect("locate 已验过 magic");
    let body = &image[range];
    if Sha256::digest(body).as_slice() != declared_digest {
        return Err(PayloadError::ChecksumMismatch);
    }
    Ok(Some(body))
}

/// 镜像里 overlay 之前的部分，就是没有 payload 的壳本体（安装校验用它跟装进目录的那份比字节）
pub fn shell_image(image: &[u8]) -> Result<&[u8], PayloadError> {
    let bounds = overlay_bounds(image)?;
    Ok(&image[..bounds.start])
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 合成一个最小 PE32+：DOS 头 + PE 签名 + COFF + 可选头（240 字节）+ 一个节（原始数据在 0x200..0x400），security 给的是安全目录 (offset, size)，None 表示未签名
    fn fake_pe(security: Option<(u32, u32)>) -> Vec<u8> {
        let mut image = vec![0u8; 0x400];
        image[0..2].copy_from_slice(b"MZ");
        image[0x3c..0x40].copy_from_slice(&0x80u32.to_le_bytes());
        let pe = 0x80;
        image[pe..pe + 4].copy_from_slice(b"PE\0\0");
        let coff = pe + 4;
        image[coff + 2..coff + 4].copy_from_slice(&1u16.to_le_bytes());
        image[coff + 16..coff + 18].copy_from_slice(&240u16.to_le_bytes());
        let optional = coff + 20;
        image[optional..optional + 2].copy_from_slice(&0x20bu16.to_le_bytes());
        image[optional + 108..optional + 112].copy_from_slice(&16u32.to_le_bytes());
        if let Some((offset, size)) = security {
            let dir = optional + 112 + 4 * 8;
            image[dir..dir + 4].copy_from_slice(&offset.to_le_bytes());
            image[dir + 4..dir + 8].copy_from_slice(&size.to_le_bytes());
        }
        let section = optional + 240;
        image[section + 16..section + 20].copy_from_slice(&0x200u32.to_le_bytes());
        image[section + 20..section + 24].copy_from_slice(&0x200u32.to_le_bytes());
        image
    }

    #[test]
    fn plain_shell_has_no_overlay() {
        let image = fake_pe(None);
        let bounds = overlay_bounds(&image).unwrap();
        assert_eq!(bounds, OverlayBounds { start: 0x400, end: 0x400 });
        assert_eq!(locate(&image).unwrap(), None);
        assert_eq!(extract(&image).unwrap(), None);
        assert_eq!(shell_image(&image).unwrap().len(), 0x400);
    }

    #[test]
    fn payload_round_trip() {
        let payload = b"NSIS bytes here".to_vec();
        let mut image = fake_pe(None);
        image.extend_from_slice(&build_header(&payload));
        image.extend_from_slice(&payload);
        assert_eq!(extract(&image).unwrap(), Some(payload.as_slice()));
        assert_eq!(shell_image(&image).unwrap().len(), 0x400);
    }

    #[test]
    fn wrong_magic_means_no_payload() {
        let mut image = fake_pe(None);
        let mut header = build_header(b"x");
        header[0] = b'X';
        image.extend_from_slice(&header);
        image.extend_from_slice(b"x");
        assert_eq!(locate(&image).unwrap(), None);
    }

    #[test]
    fn declared_length_beyond_overlay_is_an_error() {
        let mut image = fake_pe(None);
        let mut header = build_header(b"abc");
        header[8..16].copy_from_slice(&1000u64.to_le_bytes());
        image.extend_from_slice(&header);
        image.extend_from_slice(b"abc");
        assert_eq!(
            locate(&image),
            Err(PayloadError::LengthOutOfRange {
                declared: 1000,
                available: 3
            })
        );
    }

    #[test]
    fn checksum_mismatch_is_an_error() {
        let mut image = fake_pe(None);
        image.extend_from_slice(&build_header(b"abc"));
        image.extend_from_slice(b"abd");
        assert_eq!(extract(&image), Err(PayloadError::ChecksumMismatch));
    }

    #[test]
    fn signature_block_bounds_the_overlay() {
        let payload = b"payload".to_vec();
        let header = build_header(&payload);
        let overlay_len = (HEADER_LEN + payload.len()) as u32;
        let mut image = fake_pe(Some((0x400 + overlay_len, 64)));
        image.extend_from_slice(&header);
        image.extend_from_slice(&payload);
        image.extend_from_slice(&[0xAA; 64]);
        let bounds = overlay_bounds(&image).unwrap();
        assert_eq!(bounds.end, 0x400 + overlay_len as usize);
        assert_eq!(extract(&image).unwrap(), Some(payload.as_slice()));
        // 签名块把 overlay 截短到 payload 之内 → 长度越界
        let mut short = fake_pe(Some((0x400 + HEADER_LEN as u32 + 2, 64)));
        short.extend_from_slice(&header);
        short.extend_from_slice(&payload);
        assert!(matches!(
            locate(&short),
            Err(PayloadError::LengthOutOfRange { .. })
        ));
    }

    #[test]
    fn garbage_is_not_pe() {
        assert!(matches!(overlay_bounds(b"hello"), Err(PayloadError::NotPe(_))));
        let mut image = fake_pe(None);
        image[0x3c] = 0xff;
        assert!(matches!(overlay_bounds(&image), Err(PayloadError::NotPe(_))));
    }
}
