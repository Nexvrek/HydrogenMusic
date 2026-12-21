<div align="center">
  <h1 align="center" style="font-weight: 600">还莫得图标</h1>
  <h2 align="center" style="font-weight: 600">HydrogenMusic</h2>
  <p align="center">基于 Tauri v2 重构的明日方舟工业风桌面音乐播放器</p>
  <p align="center">
    <a href="https://www.bilibili.com/video/BV1gG4y1c7f4">原版 Hydrogen-Music</a> 的二创重构版
  </p>
  <p align="center">
    <img src="docs/screenshots/player.png" alt="播放器界面">
  </p>
  <p align="center">
    <img src="docs/screenshots/player-lyrics.png" alt="歌词界面">
  </p>
</div>
## 关于这个项目

这是 Hydrogen-Music 的二创重构版。

原版是 Kaidesuyo 基于 Electron + Vue 开发的明日方舟风格音乐播放器（[B 站演示视频](https://www.bilibili.com/video/BV1gG4y1c7f4)），我非常喜欢它的设计和理念。但原作者已经停更，GitHub 仓库与账号均已注销，项目停留在了毕业设计阶段。出于对这个项目的喜爱，我决定用 Tauri v2 + Vue 3 + TypeScript 从零重构它，在忠实复刻原版 UI 风格的基础上，做一些自己想要的功能扩展。

**如果有大佬接手了原项目并创作出了更好的版本，或者原作者有一天回来继续更新了，那我会很乐意停更这个项目。**

说到底这是一个兴趣之作。虽然有 AI 辅助开发，但我自己的时间依旧很少——少到粥的足球赛活动都几乎没空打，快截止了才到处找人帮忙肝（）所以更新节奏随缘，能做多少做多少。

## 与原版的主要区别

| | 原版 Hydrogen-Music | 本项目 |
|---|---|---|
| 框架 | Electron | **Tauri v2 (Rust)** |
| 前端 | Vue 3 + JavaScript | **Vue 3 + TypeScript** |
| 在线播放 | 依赖外部 API 服务 | **交给插件** |
| 本地音乐 | 有限支持 | **Rust 端扫描 + 元数据解析** |
| 安装包体积 | ~80MB+ (Electron) | **更轻量** (Tauri) |

## 已实现功能

- 明日方舟工业风 UI（忠实复刻原版设计语言）
- 本地音乐库扫描与管理（Rust 端文件扫描 + 元数据解析）
- 插件系统（沙箱执行 + 签名校验 + 域名权限，详见下节）
- 多音质切换（档位由插件声明）
- 歌词同步显示（逐行高亮 + 滑入动画）
- BPM 检测（元数据优先，stratum-dsp 离线分析兜底）
- MV 播放（时间轴同步卡点）
- 播放器展开动画（四角驱动 + clip-path 蒙版）
- Windows 任务栏缩略图按钮（手动实现 ITaskbarList3）
- 启动初始自适应窗口分辨率（4K → 2K → 1080P → 720P）
- 在线曲目下载入库

## 插件系统

**本项目不内置、不分发、不索引任何插件**。播放器只提供一套受限的插件运行环境：

- 插件跑在嵌入式 QuickJS 沙箱里，没有文件系统、没有网络原语、没有定时器
- 出网必须经宿主转发，且只能连插件在 manifest 里声明的域名（**不支持通配符**，重定向每一跳都会重新校验）
- 登录凭证由宿主保管，插件全程拿不到明文
- 插件包可用 minisign 签名，安装时展示签名状态与申请的域名权限，由用户自行裁决（未认证包不能覆盖已认证或损坏的已装插件）

想接入哪个平台、遵不遵守该平台的服务条款，是插件作者与使用者自己的事。

## 技术栈

- **桌面框架**：[Tauri 2](https://v2.tauri.app/) (Rust)
- **前端**：Vue 3 (Composition API) + TypeScript + Pinia + Vue Router
- **音频引擎**：Rust 原生音频引擎（symphonia + libopus + cpal）
- **样式**：SCSS（方舟风格色板 + hover-sweep mixin + 自定义滚动条）
- **构建**：Vite + vue-tsc

## 构建与运行

### 环境要求

- Node.js (LTS)
- Rust 工具链（[安装 Rust](https://www.rust-lang.org/tools/install)）
- CMake，要在 PATH 里（opus 解码库 libopus 编译时从源码构建，Windows 上可以 `winget install Kitware.CMake`）
- 系统依赖：参考 [Tauri 前置条件](https://v2.tauri.app/start/prerequisites/)

### 开发模式

```shell
npm install
npm run tauri dev
```

### 生产构建

```shell
npm run tauri build
```

产物位于 `src-tauri/target/release/hydrogen-music.exe`

### 发布自动更新

发布产物只有一个：安装管理器外壳加内嵌 NSIS 包拼成的 `HydrogenMusic_<版本>_x64-setup.exe`。直接 `npm run tauri build` 出的是没有外壳的裸 NSIS 包，不能拿来发布。

在项目根目录一键出发布件（构建唯一产物，再签 Minisign 并生成 GitHub Releases 使用的 `latest.json`，最后打印要上传的三个文件）：

```shell
.\release-installer.cmd --notes "这一版修了什么"
```

紧急安全补丁额外传入 `--emergency --reason "强制闪断原因"`；产物已经构建好、只想重跑签名时加 `-SkipBuild`。

两步也可以分开跑：先 `npm run build:installer` 出产物，再 `node scripts/create-update-manifest.mjs --announcement-file release-notes.txt` 签名并生成 `latest.json`。

密钥与环境变量约定：

- manifest 工具只信任 `--key` 指向的私钥文件（默认 `~/.tauri/hydrogenmusic-updater.key`），并核对相邻 `.pub` 与应用内公钥一致；调用 signer 时会主动剔除环境中的密钥来源变量（`TAURI_SIGNING_PRIVATE_KEY(_PATH)` 等），构建阶段的遗留值不会与显式 key 路径冲突
- 签名密码只通过 Tauri CLI 交互提示或 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` 读取，不写入项目文件或命令参数
- 构建完成后清理当前 shell 中的密钥来源与密码变量，不让它们留到后续无关命令

## 声明

本项目仅供个人学习与研究使用，禁止用于商业用途或任何非法用途。项目内涉及的音乐、歌词、评论、图片、视频等内容版权归其权利方所有。

本仓库基于原 Hydrogen-Music 的创意与方向继续维护，感谢原作者的设计与实现。如原作者或相关权利方认为本仓库存在不妥，请联系维护者处理。

## 致谢

- Kaidesuyo / [Hydrogen-Music](https://www.bilibili.com/video/BV1gG4y1c7f4) — 原版项目，本项目的一切起点（作者的 GitHub 仓库与账号已注销，链接为 B 站演示视频）
- [明日方舟](https://ak.hypergryph.com/) — UI 设计灵感来源

## 许可证

本项目基于 [Polyform Noncommercial 1.0.0](https://polyformproject.org/licenses/noncommercial/1.0.0/) 许可开源。

你可以自由查看、使用、修改和分享本项目，但**不得用于任何商业目的**。原版 Hydrogen-Music 已被作者删除，出于对原作者的尊重，我不希望这份衍生作品被用于商业用途。

## Star History

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=Nexvrek/HydrogenMusic&type=Date&theme=dark" />
  <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=Nexvrek/HydrogenMusic&type=Date" />
</picture>
