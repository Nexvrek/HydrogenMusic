// 插件宿主
//
// 信任边界在这一层：边界之外（前端、插件 JS）说什么都不算数，裁决全在 Rust 做。三条不能越的线：
//   凭证不出 Rust，插件永远拿不到 cookie 明文，要拼进请求只能用 {{cookie:NAME}} 占位符
//   出网只走 manifest 声明的域名权限，重定向每一跳都重新校验
//   没有后台活动，插件没有定时器没有常驻循环，全部执行都是"宿主调用，插件返回"
//
// 目录结构见各子模块文件头。

pub mod bridge;
pub mod credentials;
pub mod host;
pub mod hostapi;
pub mod manifest;
pub mod package;
pub mod registry;
pub mod sandbox;
pub mod signature;

use serde::Serialize;

/// 插件调用的失败原因。
///
/// 这个 command 不走项目惯用的 Result<T, String>，因为桥接层要按结果决定"还能不能重试"（QR 轮询就靠它区分继续轮询还是落终止态）。裸字符串前缀只能表达二元，结构化 enum 让前端直接读 kind，不用解析前缀。其余命令语义只是"成功或一句人话错误"，继续用 Result<T, String>，不搞一刀切。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum PluginCallError {
    /// id 不在已装表里
    NotFound,
    /// 装了但当前停用
    Disabled,
    /// 包损坏或源码跑不起来，重装之前一直如此
    Broken { reason: String },
    /// method 不在契约导出名白名单里，属于调用方的编程错误
    UnknownMethod { method: String },
    /// manifest 没声明对应能力
    CapabilityNotDeclared { method: String },
    Timeout,
    /// 插件 JS 自己抛的业务错误
    PluginError { message: String },
    /// 宿主内部问题，要看日志
    Internal { message: String },
    /// 排队期间被同组更晚的调用取代，没有执行。不是失败：调用方早就不要这个结果了（连点下一首时前面那些解析），拿到它只该静默丢弃，别当错误报
    Canceled,
}

impl PluginCallError {
    /// 写日志用的一行描述。各变体的负载字段名不同，逐个取出来，不然日志里只剩一个变体名，插件到底报了什么全丢了
    pub fn describe(&self) -> String {
        match self {
            PluginCallError::NotFound => "插件未安装".to_string(),
            PluginCallError::Disabled => "插件已停用".to_string(),
            PluginCallError::Broken { reason } => format!("包损坏: {}", reason),
            PluginCallError::UnknownMethod { method } => format!("未知方法: {}", method),
            PluginCallError::CapabilityNotDeclared { method } => {
                format!("能力未声明: {}", method)
            }
            PluginCallError::Timeout => "调用超时".to_string(),
            PluginCallError::PluginError { message } => format!("插件抛出: {}", message),
            PluginCallError::Internal { message } => format!("宿主内部错误: {}", message),
            PluginCallError::Canceled => "已被更新的同组调用取代".to_string(),
        }
    }
}

impl From<sandbox::SandboxError> for PluginCallError {
    fn from(error: sandbox::SandboxError) -> Self {
        match error {
            sandbox::SandboxError::Load { reason } => PluginCallError::Broken { reason },
            sandbox::SandboxError::Timeout => PluginCallError::Timeout,
            sandbox::SandboxError::Plugin { message } => PluginCallError::PluginError { message },
            sandbox::SandboxError::Internal { message } => PluginCallError::Internal { message },
            sandbox::SandboxError::Canceled => PluginCallError::Canceled,
        }
    }
}
