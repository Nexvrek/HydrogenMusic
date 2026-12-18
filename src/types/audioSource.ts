// 交给原生播放引擎的来源：本地文件给原始路径，网络给播放地址
//
// 形状与 Rust 那边 audio/engine.rs 的 SourceSpec 一一对应（kind 标签、camelCase），经 invoke 原样过去；本地文件不走 convertFileSrc：那是给 WebView 加载用的 asset 地址，引擎在 Rust 里直接开文件，要的是路径本身。
//
// 身份键是 path 或 url，与 Rust SourceSpec::key 同一口径：预载按它认领，同一个路径或同一个地址就是同一份。需要键的地方就地按 kind 取（预载条目在建的时候取一次存下），不另写取键函数。预载器自己的条目键（曲目加音质档位）是另一回事，见 playerStore 的 preloadEntryKey

export type AudioSource =
  | { kind: 'file'; path: string }
  | { kind: 'url'; url: string }
