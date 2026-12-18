//! 引擎发给前端的事件（主窗口的 audio:event）。每条都带 playbackId，前端只认当前那次播放的，迟到的旧事件丢掉。
//! 时间一律是秒。

use serde::Serialize;

use super::render::PlaybackId;

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub(crate) enum AudioEvent {
    /// 格式认出来了。时长容器没写就是 null，解完以后会再发一次带上实际时长。seekable 是来源是否支持随机定位
    Loaded { playback_id: PlaybackId, duration: Option<f64>, seekable: bool },
    /// 真正出声了（输出回调送出了第一帧），每次播放只发一次
    Started { playback_id: PlaybackId, position: f64 },
    /// 进度。在响时约每 100 毫秒一次，停下时补发一次。monoMs 是引擎这边取样的单调时钟（毫秒），前端插值用
    Position { playback_id: PlaybackId, position: f64, playing: bool, mono_ms: u64 },
    /// 出声途中缓冲见底
    Buffering { playback_id: PlaybackId },
    BufferingRecovered { playback_id: PlaybackId },
    /// 网络源已下载的时间区间（按字节比例估算）
    BufferedRanges { playback_id: PlaybackId, ranges: Vec<[f64; 2]> },
    /// 放完了，而且没有预排的下一首
    Ended { playback_id: PlaybackId },
    /// 无缝越过拼接点：from 放完的同时 to 已经在响。seekable 是接上那首来源的定位能力
    Advanced { from: PlaybackId, to: PlaybackId, duration: Option<f64>, seekable: bool },
    /// 打开、解码或网络失败。code 是 source / unsupported / corrupt / output / url-expired / source-changed / source-interrupted / unseekable
    Error { playback_id: PlaybackId, code: String, message: String },
    /// 引擎接下了定位（样本还在解）。之后发的进度都是新位置的，前端在收到它之前丢掉进度事件
    Seeked { playback_id: PlaybackId, position: f64 },
    /// 不可定位来源上的定位被拒：不切歌不失败，播放位置保持/回落到 position
    SeekRejected { playback_id: PlaybackId, position: f64, reason: String },
    /// 暂停真正生效（淡出的话是淡完那一刻）
    Paused { playback_id: PlaybackId, position: f64 },
    /// 输出设备变了，流已经重建
    DeviceChanged,
}

#[cfg(test)]
impl AudioEvent {
    /// 测试里按顺序比对事件种类用
    pub(crate) fn name(&self) -> &'static str {
        match self {
            AudioEvent::Loaded { .. } => "loaded",
            AudioEvent::Started { .. } => "started",
            AudioEvent::Position { .. } => "position",
            AudioEvent::Buffering { .. } => "buffering",
            AudioEvent::BufferingRecovered { .. } => "buffering-recovered",
            AudioEvent::BufferedRanges { .. } => "buffered-ranges",
            AudioEvent::Ended { .. } => "ended",
            AudioEvent::Advanced { .. } => "advanced",
            AudioEvent::Error { .. } => "error",
            AudioEvent::Seeked { .. } => "seeked",
            AudioEvent::SeekRejected { .. } => "seek-rejected",
            AudioEvent::Paused { .. } => "paused",
            AudioEvent::DeviceChanged => "device-changed",
        }
    }
}

/// 事件的去处：正式运行是发给主窗口，测试里收进列表
pub(crate) trait EventSink: Send {
    fn emit(&mut self, event: AudioEvent);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serializes_with_kind_tag_and_camel_case_fields() {
        let json = serde_json::to_value(AudioEvent::Advanced { from: 1, to: 2, duration: Some(3.5), seekable: true }).unwrap();
        assert_eq!(
            json,
            serde_json::json!({ "kind": "advanced", "from": 1, "to": 2, "duration": 3.5, "seekable": true })
        );
        let json = serde_json::to_value(AudioEvent::Loaded { playback_id: 3, duration: None, seekable: false }).unwrap();
        assert_eq!(json, serde_json::json!({ "kind": "loaded", "playbackId": 3, "duration": null, "seekable": false }));
        let json = serde_json::to_value(AudioEvent::SeekRejected {
            playback_id: 3,
            position: 12.5,
            reason: "unseekable".into(),
        })
        .unwrap();
        assert_eq!(json, serde_json::json!({ "kind": "seekRejected", "playbackId": 3, "position": 12.5, "reason": "unseekable" }));
        let json = serde_json::to_value(AudioEvent::BufferingRecovered { playback_id: 7 }).unwrap();
        assert_eq!(json, serde_json::json!({ "kind": "bufferingRecovered", "playbackId": 7 }));
        let json = serde_json::to_value(AudioEvent::DeviceChanged).unwrap();
        assert_eq!(json, serde_json::json!({ "kind": "deviceChanged" }));
    }
}
