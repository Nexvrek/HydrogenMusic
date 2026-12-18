//! 一段播放的来源：本地文件或网络地址。
//! 本地文件每个解码线程各开一个句柄（删文件前要等这些线程都退出，见 engine 的 release_file）；网络地址一个地址一份下载缓存，同一首的预载、定位、预排各开读游标共用它。

pub(crate) mod arbiter;
pub(crate) mod cache;
pub(crate) mod http;
