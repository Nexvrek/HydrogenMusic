//! 原生播放引擎：symphonia 解码 + cpal（Windows 下是 WASAPI）输出，取代 WebView 里的媒体元素播放。
//!
//! 为什么自己做：WebView 每首歌一个媒体元素，自然播完的衔接是"上一首发 ended、下一首才 play"的接力，中间稳定空出八十毫秒左右。这里所有歌拼在同一条输出时间线上，下一首的第一个样本紧跟上一首的最后一个样本。
//!
//! 模块分工：
//! commands 前端命令与引擎线程的外壳，engine 引擎线程（全部播放状态），decode 解码线程（每段一个），convert 声道与采样率转换，source 本地与网络来源，render 输出回调里的实时拼接与增益（唯一的实时代码），output 建 cpal 输出流，events 发给前端的事件。

pub(crate) mod commands;
pub(crate) mod convert;
pub(crate) mod decode;
pub(crate) mod engine;
pub(crate) mod events;
pub(crate) mod output;
pub(crate) mod render;
pub(crate) mod source;
