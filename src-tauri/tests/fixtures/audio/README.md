# 原生播放引擎的解码测试夹具

参考信号是 2 秒、48 kHz、单声道的线性扫频 `0.5·sin(2π(150t + 60t²))`。测试里按同一个公式算参考值，不另存 wav。扫频没有周期性，用来判断首尾错位时不会被相位折叠骗过；纯正弦每隔一个周期就能“对上”一次，判不出偏移。

信号在第 50021 帧处切成 a、b 两段。切点故意不落在任何编码帧边界上，两段各自编码；无缝衔接要求两段解出来的结果首尾相接后与原始信号一致。

用 ffmpeg 生成，需要带 libmp3lame、libopus、libvorbis：

```sh
ffmpeg -f lavfi -i "aevalsrc='0.5*sin(2*PI*(150*t+60*t*t))':s=48000:d=2" -c:a pcm_s16le chirp.wav
ffmpeg -i chirp.wav -af atrim=end_sample=50021 -c:a pcm_s16le a.tmp.wav
ffmpeg -i chirp.wav -af "atrim=start_sample=50021,asetpts=PTS-STARTPTS" -c:a pcm_s16le b.tmp.wav
# 下面三行把 x 换成 a 跑一遍、换成 b 再跑一遍，得到 chirp-a.* 与 chirp-b.*
ffmpeg -i x.tmp.wav -c:a flac chirp-x.flac
ffmpeg -i x.tmp.wav -c:a libmp3lame -b:a 192k chirp-x.mp3
ffmpeg -i x.tmp.wav -c:a libopus -b:a 96k chirp-x.opus
# 只给 a 段
ffmpeg -i a.tmp.wav -c:a libvorbis -q:a 5 chirp-a.ogg
ffmpeg -i a.tmp.wav -c:a libopus -b:a 96k chirp-a.webm
```

`not-audio.mp3` 是一行纯文本，用来测“扩展名像音频、内容不是”的情况。
