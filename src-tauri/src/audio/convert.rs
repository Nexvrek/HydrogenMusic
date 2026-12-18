//! 解码之后、进环形缓冲之前的两步格式转换：声道归一成立体声，采样率转到设备混音率。
//! 整条播放时间线只有一个输出流，每首歌都在这里转成同一种格式，换歌不重建输出流，无缝衔接才拼得上。

use rubato::audioadapter_buffers::direct::InterleavedSlice;
use rubato::{Fft, FixedSync, Indexing, Resampler};

/// 引擎内部统一的声道数。设备不是双声道时由输出那一层再映射，见 render.rs 的 write_device_frames
pub(crate) const STEREO: usize = 2;

/// 中置与环绕并入左右声道的系数（-3 dB），ITU-R BS.775 的常用下混取值
const DOWNMIX_SIDE_GAIN: f32 = std::f32::consts::FRAC_1_SQRT_2;

/// 重采样器一次吃进的输入帧数。FFT 重采样器延迟随它增长，1024 帧在 44.1k 下约 23 毫秒，只影响解码线程，不影响出声延迟
const RESAMPLE_CHUNK_FRAMES: usize = 1024;

/// 把任意声道数的交错样本转成立体声，追加到 out。
/// 单声道复制到两边；双声道原样；三声道及以上按 symphonia 的声道顺序（左、右、中置、低音、后左、后右……）下混：中置与后环绕按 -3 dB 并入左右，低音声道丢弃，再整体缩放防止削波。更多的声道（7.1 的侧环绕等）不参与，曲库里几乎见不到
pub(crate) fn mix_to_stereo(input: &[f32], channels: usize, out: &mut Vec<f32>) {
    match channels {
        0 => {}
        1 => {
            out.reserve(input.len() * 2);
            for &s in input {
                out.push(s);
                out.push(s);
            }
        }
        2 => out.extend_from_slice(input),
        n => {
            let has_rear = n >= 6;
            let scale = 1.0 / (1.0 + DOWNMIX_SIDE_GAIN + if has_rear { DOWNMIX_SIDE_GAIN } else { 0.0 });
            out.reserve(input.len() / n * 2);
            for frame in input.chunks_exact(n) {
                let centre = frame[2] * DOWNMIX_SIDE_GAIN;
                let (rear_l, rear_r) = if has_rear {
                    (frame[4] * DOWNMIX_SIDE_GAIN, frame[5] * DOWNMIX_SIDE_GAIN)
                } else {
                    (0.0, 0.0)
                };
                out.push((frame[0] + centre + rear_l) * scale);
                out.push((frame[1] + centre + rear_r) * scale);
            }
        }
    }
}

/// 一首歌从头到尾的流式重采样（立体声）。输入输出采样率相同时直通，样本逐位不变。
///
/// 无缝的关键是总长度精确：FFT 重采样器开头有一段固定延迟，这里把它从输出开头裁掉；结尾用静音把滞留在重采样器里的尾巴推出来，再截到 round(输入帧数 × 输出率 / 输入率)。所以一首歌转出来的帧数与原长按比例对齐，前后两首拼起来既不多一截也不少一截
pub(crate) struct StreamResampler {
    inner: Option<Box<FftStream>>,
}

struct FftStream {
    fft: Fft<f32>,
    rate_in: u64,
    rate_out: u64,
    /// 还没凑够一块的输入（交错立体声）
    pending: Vec<f32>,
    /// 重采样器单次输出的暂存
    scratch: Vec<f32>,
    /// 输出开头还要丢掉的延迟帧数
    delay_left: usize,
    frames_in: u64,
    frames_out: u64,
}

impl StreamResampler {
    pub(crate) fn new(rate_in: u32, rate_out: u32) -> Result<Self, String> {
        if rate_in == rate_out {
            return Ok(Self { inner: None });
        }
        let fft = Fft::<f32>::new(
            rate_in as usize,
            rate_out as usize,
            RESAMPLE_CHUNK_FRAMES,
            STEREO,
            FixedSync::Input,
        )
        .map_err(|e| format!("建重采样器失败 {rate_in}->{rate_out}: {e}"))?;
        let scratch = vec![0.0; fft.output_frames_max() * STEREO];
        let delay_left = fft.output_delay();
        Ok(Self {
            inner: Some(Box::new(FftStream {
                fft,
                rate_in: u64::from(rate_in),
                rate_out: u64::from(rate_out),
                pending: Vec::with_capacity(RESAMPLE_CHUNK_FRAMES * STEREO * 2),
                scratch,
                delay_left,
                frames_in: 0,
                frames_out: 0,
            })),
        })
    }

    /// 送入一段交错立体声，转好的部分追加到 out（可能为空，攒够一块才出）
    pub(crate) fn process(&mut self, input: &[f32], out: &mut Vec<f32>) -> Result<(), String> {
        match self.inner.as_mut() {
            None => {
                out.extend_from_slice(input);
                Ok(())
            }
            Some(stream) => {
                stream.frames_in += (input.len() / STEREO) as u64;
                stream.pending.extend_from_slice(input);
                stream.drain_full_chunks(out)
            }
        }
    }

    /// 输入已经全部送完：把滞留的尾巴推出来，并把总长截到按比例换算的精确帧数
    pub(crate) fn finish(&mut self, out: &mut Vec<f32>) -> Result<(), String> {
        let Some(stream) = self.inner.as_mut() else {
            return Ok(());
        };
        let expected = (stream.frames_in * stream.rate_out + stream.rate_in / 2) / stream.rate_in;
        let mut partial = stream.pending.len() / STEREO;
        while stream.frames_out < expected {
            // 第一轮把不满一块的剩余输入送进去，之后全是静音，只为把重采样器里滞留的样本推出来
            let need = stream.fft.input_frames_next();
            stream.pending.resize(need * STEREO, 0.0);
            let indexing = Indexing::new().partial_len(partial);
            stream.run_chunk(Some(&indexing), out, expected)?;
            stream.pending.clear();
            partial = 0;
        }
        Ok(())
    }
}

impl FftStream {
    fn drain_full_chunks(&mut self, out: &mut Vec<f32>) -> Result<(), String> {
        loop {
            let need = self.fft.input_frames_next();
            if self.pending.len() / STEREO < need {
                return Ok(());
            }
            self.run_chunk(None, out, u64::MAX)?;
            self.pending.drain(..need * STEREO);
        }
    }

    /// 处理 pending 开头的一块。limit 是总输出帧数的上限（收尾截断用）
    fn run_chunk(&mut self, indexing: Option<&Indexing>, out: &mut Vec<f32>, limit: u64) -> Result<(), String> {
        let need = self.fft.input_frames_next();
        let out_frames = self.scratch.len() / STEREO;
        let input = InterleavedSlice::new(&self.pending[..need * STEREO], STEREO, need)
            .map_err(|e| format!("重采样输入尺寸不对: {e}"))?;
        let mut output = InterleavedSlice::new_mut(&mut self.scratch[..], STEREO, out_frames)
            .map_err(|e| format!("重采样输出尺寸不对: {e}"))?;
        let (_, produced) = self
            .fft
            .process_into_buffer(&input, &mut output, indexing)
            .map_err(|e| format!("重采样失败: {e}"))?;
        let skip = self.delay_left.min(produced);
        self.delay_left -= skip;
        let usable = (produced - skip) as u64;
        let take = usable.min(limit.saturating_sub(self.frames_out)) as usize;
        out.extend_from_slice(&self.scratch[skip * STEREO..(skip + take) * STEREO]);
        self.frames_out += take as u64;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mono_is_duplicated_to_both_channels() {
        let mut out = Vec::new();
        mix_to_stereo(&[0.1, -0.2], 1, &mut out);
        assert_eq!(out, vec![0.1, 0.1, -0.2, -0.2]);
    }

    #[test]
    fn surround_downmix_keeps_left_right_and_drops_lfe() {
        // 5.1：左 右 中置 低音 后左 后右
        let frame = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];
        let mut out = Vec::new();
        mix_to_stereo(&frame, 6, &mut out);
        let scale = 1.0 / (1.0 + 2.0 * DOWNMIX_SIDE_GAIN);
        assert!((out[0] - scale).abs() < 1e-6);
        assert_eq!(out[1], 0.0, "低音声道不进左右，只有左声道有值时右边应为 0");
    }

    #[test]
    fn same_rate_passes_through_bit_exact() {
        let mut rs = StreamResampler::new(48000, 48000).unwrap();
        let input: Vec<f32> = (0..2000).map(|i| (i as f32 * 0.001).sin()).collect();
        let mut out = Vec::new();
        rs.process(&input, &mut out).unwrap();
        rs.finish(&mut out).unwrap();
        assert_eq!(out, input);
    }

    /// 44.1k 转 48k：总长必须精确等于按比例换算的帧数，且开头没有重采样延迟留下的静音（正弦从第一帧起就对得上相位）
    #[test]
    fn resampled_length_is_exact_and_start_is_aligned() {
        for &frames_in in &[221_042u64, 1_000, 44_100, 7] {
            let mut rs = StreamResampler::new(44100, 48000).unwrap();
            let freq = 440.0f64;
            let input: Vec<f32> = (0..frames_in)
                .flat_map(|i| {
                    let s = (2.0 * std::f64::consts::PI * freq * i as f64 / 44100.0).sin() as f32 * 0.5;
                    [s, s]
                })
                .collect();
            let mut out = Vec::new();
            // 故意不按块大小切，模拟解码器每包帧数不定
            for chunk in input.chunks(1153 * 2) {
                rs.process(chunk, &mut out).unwrap();
            }
            rs.finish(&mut out).unwrap();
            let expected = (frames_in * 48000 + 22050) / 44100;
            assert_eq!((out.len() / 2) as u64, expected, "输入 {frames_in} 帧");
            if frames_in >= 44_100 {
                // 中段逐帧对照理想正弦，误差应在滤波器的量级内，证明没有整体错位
                for i in (4800..9600).step_by(97) {
                    let ideal = (2.0 * std::f64::consts::PI * freq * i as f64 / 48000.0).sin() as f32 * 0.5;
                    assert!((out[i * 2] - ideal).abs() < 0.01, "第 {i} 帧偏离理想值");
                }
            }
        }
    }
}
