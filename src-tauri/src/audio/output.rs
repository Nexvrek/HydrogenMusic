//! 声卡输出：建 cpal 输出流，把 Renderer 放进回调。
//!
//! 只有一个输出流，固定为默认输出设备的混音格式（Windows 下 WASAPI 共享模式，cpal 建流时带了格式自动转换）。
//! 每首歌在解码线程里转成这个采样率，所以换歌不重建流，无缝衔接才拼得上。
//!
//! 默认输出设备换了：cpal 自己听系统通知（WASAPI 后端的 DefaultDeviceMonitor），在错误回调里报 StreamInvalidated，设备拔掉报 DeviceNotAvailable。错误回调跑在音频线程上，这里只置一个标记，由引擎线程看到后重建输出。
//!
//! 没有歌在响时引擎会把流停掉（suspend）：一直开着的音频流会让系统认为在放声音，挡住自动睡眠。

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};

use super::render::Renderer;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct DeviceFormat {
    pub rate: u32,
    pub channels: u16,
}

/// 一个建好的输出流（格式由引擎在建的时候记下）
pub(crate) trait Output {
    /// 让回调开始跑（已经在跑就什么都不做）
    fn start(&mut self) -> Result<(), String>;
    /// 停掉回调，声卡那边不再有活动的流
    fn stop(&mut self);
    /// 流坏了（设备换了、拔了），要重建
    fn broken(&self) -> bool;
}

/// 建输出流的那一方。引擎线程上调用，建出来的流也只在引擎线程上用
pub(crate) trait OutputFactory: Send {
    fn probe(&mut self) -> Result<DeviceFormat, String>;
    fn build(&mut self, format: DeviceFormat, renderer: Renderer) -> Result<Box<dyn Output>, String>;
}

pub(crate) struct CpalFactory;

impl OutputFactory for CpalFactory {
    fn probe(&mut self) -> Result<DeviceFormat, String> {
        let device = cpal::default_host().default_output_device().ok_or("没有默认输出设备")?;
        let config = device.default_output_config().map_err(|e| format!("读取输出设备格式失败: {e}"))?;
        Ok(DeviceFormat { rate: config.sample_rate(), channels: config.channels() })
    }

    fn build(&mut self, format: DeviceFormat, mut renderer: Renderer) -> Result<Box<dyn Output>, String> {
        let device = cpal::default_host().default_output_device().ok_or("没有默认输出设备")?;
        let config = cpal::StreamConfig {
            channels: format.channels,
            sample_rate: format.rate,
            buffer_size: cpal::BufferSize::Default,
        };
        let broken = Arc::new(AtomicBool::new(false));
        let flag = broken.clone();
        let channels = usize::from(format.channels);
        let stream = device
            .build_output_stream::<f32, _, _>(
                config,
                move |data: &mut [f32], _: &cpal::OutputCallbackInfo| renderer.render(data, channels),
                move |error: cpal::Error| {
                    // 音频线程上：只置标记，不写日志不拿锁。欠载、实时优先级被拒这类只影响一下音质，不用重建
                    if matches!(
                        error.kind(),
                        cpal::ErrorKind::StreamInvalidated
                            | cpal::ErrorKind::DeviceNotAvailable
                            | cpal::ErrorKind::BackendError
                            | cpal::ErrorKind::Other
                    ) {
                        flag.store(true, Ordering::Release);
                    }
                },
                None,
            )
            .map_err(|e| format!("建输出流失败: {e}"))?;
        Ok(Box::new(CpalOutput { stream, running: false, broken }))
    }
}

struct CpalOutput {
    stream: cpal::Stream,
    running: bool,
    broken: Arc<AtomicBool>,
}

impl Output for CpalOutput {
    fn start(&mut self) -> Result<(), String> {
        if !self.running {
            self.stream.play().map_err(|e| format!("启动输出流失败: {e}"))?;
            self.running = true;
        }
        Ok(())
    }

    fn stop(&mut self) {
        if self.running {
            let _ = self.stream.pause();
            self.running = false;
        }
    }

    fn broken(&self) -> bool {
        self.broken.load(Ordering::Acquire)
    }
}
