use super::background::IMAGE_EXTENSIONS;
use crate::music::metadata::AUDIO_EXTENSIONS;

#[derive(serde::Serialize)]
pub struct MediaExtensions {
    pub audio: Vec<&'static str>,
    pub image: Vec<&'static str>,
}

/// 选文件对话框的扩展名过滤器以 Rust 清单为准，前端经这个 command 取，不另存第二份
#[tauri::command]
pub fn get_media_extensions() -> MediaExtensions {
    MediaExtensions {
        audio: AUDIO_EXTENSIONS.to_vec(),
        image: IMAGE_EXTENSIONS.to_vec(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extension_lists_are_lowercase_unique_and_include_webm() {
        for list in [AUDIO_EXTENSIONS, IMAGE_EXTENSIONS] {
            assert!(!list.is_empty());
            for ext in list {
                assert_eq!(*ext, ext.to_ascii_lowercase());
            }
            let mut sorted = list.to_vec();
            sorted.sort_unstable();
            sorted.dedup();
            assert_eq!(sorted.len(), list.len());
        }
        assert!(AUDIO_EXTENSIONS.contains(&"webm"));
        assert!(IMAGE_EXTENSIONS.contains(&"jpeg"));
    }
}
