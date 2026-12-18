//! 命令行到运行模式的判定。只认这里列出的形态，别的一律拒绝，宁可弹框也不猜。
//!
//! 输入是 GetCommandLineW 的原始串，不是 std::env::args：NSIS 的 `_?=` 与 `/D=` 尾巴不能带引号、含空格也要逐字转交，std 那套按引号拆开再拼回去就变样了。所以这里只按 Windows 的引号规则切出前两个 token 做判定，需要原样转交的部分取 token 之后的原始子串。

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Mode {
    /// 无参数且自身 overlay 里有 payload：安装 UI
    InstallUi,
    /// updater 以 passive 参数拉起（含 /UPDATE、不含 /S）：更新 UI。
    /// raw_tail 是 exe 之后的整段原始参数，WebView2 缺失时原样透传给 NSIS；app_args 是 /ARGS 之后的部分，完成页启动应用时带上
    UpdateUi {
        raw_tail: String,
        app_args: Option<String>,
    },
    /// NSIS 风格参数但不走 UI（含 /S，或没有 /UPDATE 的无头装）：释放 payload 后原样透传
    NsisPassthrough { raw_tail: String },
    /// 构建脚本自检：校验自身 overlay
    VerifyPayload,
    /// Windows 设置调起（UninstallString）：卸载 UI，就在安装目录原地跑。
    /// 不自拷到 %TEMP% 再重启自己：那个动作正是杀软"自删除型木马"启发式盯的形态（火绒 ADV:Trojan/SelfRemove 实锤），开跑前把运行中的自身改名挪走就够了
    UninstallUi,
    /// NSIS GUI 覆盖安装选"先卸载"时会带 NSIS 尾巴调 UninstallString：原样交给同目录的 uninstall.exe
    UninstallPassthrough { raw_tail: String },
    /// 无参数也无 payload：装在安装目录里那份被双击了
    NoPayload,
    /// 认不出的参数组合，附原始尾巴供日志
    Unsupported(String),
}

/// 按 Windows 的引号规则切出第一个 token，返回 (去引号的 token, 紧跟其后的原始剩余串)。
/// 只处理引号成对包裹这一种形态，不处理反斜杠转义：这里只需要识别 exe 路径与几个固定开关，`/ARGS`、`_?=`、`/D=` 之后的内容一律按原始子串转交，不再切
pub fn split_first_token(input: &str) -> (String, &str) {
    let trimmed = input.trim_start();
    if trimmed.is_empty() {
        return (String::new(), trimmed);
    }
    let mut token = String::new();
    let mut in_quotes = false;
    let mut end = trimmed.len();
    for (index, ch) in trimmed.char_indices() {
        match ch {
            '"' => in_quotes = !in_quotes,
            c if c.is_whitespace() && !in_quotes => {
                end = index;
                break;
            }
            c => token.push(c),
        }
    }
    (token, &trimmed[end..])
}

fn is_flag(token: &str, flag: &str) -> bool {
    token.eq_ignore_ascii_case(flag)
}

/// 主判定。has_payload 由调用方读自身 overlay 得出，这里不碰文件
pub fn classify(cmdline: &str, has_payload: bool) -> Mode {
    let (_exe, rest) = split_first_token(cmdline);
    let rest = rest.trim_start();
    if rest.is_empty() {
        return if has_payload {
            Mode::InstallUi
        } else {
            Mode::NoPayload
        };
    }
    let (first, after_first) = split_first_token(rest);
    match first.as_str() {
        "--verify-payload" if after_first.trim().is_empty() => Mode::VerifyPayload,
        "--uninstall" => classify_uninstall(after_first.trim_start()),
        _ => classify_nsis_style(rest, has_payload),
    }
}

/// `--uninstall` 之后的尾巴：空 = 卸载 UI；NSIS 风格 = 透传；别的拒绝
fn classify_uninstall(tail: &str) -> Mode {
    if tail.is_empty() {
        return Mode::UninstallUi;
    }
    let mut rest = tail;
    loop {
        let (token, after) = split_first_token(rest);
        if token.is_empty() {
            break;
        }
        // _?= 必须是最后一个参数，它后面的一切（含空格）都是安装目录，不再切
        if token.starts_with("_?=") {
            return Mode::UninstallPassthrough {
                raw_tail: tail.to_string(),
            };
        }
        if !(is_flag(&token, "/P") || is_flag(&token, "/S") || is_flag(&token, "/UPDATE")) {
            return Mode::Unsupported(format!("--uninstall {tail}"));
        }
        rest = after;
    }
    Mode::UninstallPassthrough {
        raw_tail: tail.to_string(),
    }
}

/// NSIS 安装参数：token 全部落在 {/P, /S, /R, /UPDATE, /D=…(末位), /ARGS 及其后} 里才认，updater 传的是 `/P /R /UPDATE /ARGS <应用参数>`
fn classify_nsis_style(raw: &str, has_payload: bool) -> Mode {
    let mut rest = raw;
    let mut has_update = false;
    let mut has_silent = false;
    let mut app_args = None;
    loop {
        let (token, after) = split_first_token(rest);
        if token.is_empty() {
            break;
        }
        if is_flag(&token, "/ARGS") {
            app_args = Some(after.trim_start().to_string());
            break;
        }
        if token.get(..3).is_some_and(|prefix| prefix.eq_ignore_ascii_case("/D=")) {
            // /D= 之后是目录，允许含空格，必须是最后一个开关
            break;
        }
        if is_flag(&token, "/UPDATE") {
            has_update = true;
        } else if is_flag(&token, "/S") {
            has_silent = true;
        } else if !(is_flag(&token, "/P") || is_flag(&token, "/R")) {
            return Mode::Unsupported(raw.to_string());
        }
        rest = after;
    }
    if !has_payload {
        // 装在安装目录里那份没有 NSIS 可释放，这串参数对它没意义
        return Mode::Unsupported(raw.to_string());
    }
    if has_update && !has_silent {
        Mode::UpdateUi {
            raw_tail: raw.to_string(),
            app_args,
        }
    } else {
        Mode::NsisPassthrough {
            raw_tail: raw.to_string(),
        }
    }
}

/// 进程的原始命令行（含 argv[0]）
#[cfg(windows)]
pub fn raw_command_line() -> String {
    unsafe {
        windows::Win32::System::Environment::GetCommandLineW()
            .to_string()
            .unwrap_or_default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const EXE: &str = r#""C:\Users\a b\AppData\Local\HydrogenMusic\hydrogen-setup.exe""#;

    #[test]
    fn no_args_depends_on_payload() {
        assert_eq!(classify(EXE, true), Mode::InstallUi);
        assert_eq!(classify(EXE, false), Mode::NoPayload);
        assert_eq!(classify(&format!("{EXE}   "), true), Mode::InstallUi);
    }

    #[test]
    fn exe_path_containing_uninstall_word_is_not_a_flag() {
        let cmd = r#""D:\tools\--uninstall stuff\hydrogen-setup.exe""#;
        assert_eq!(classify(cmd, true), Mode::InstallUi);
        let cmd = r#""D:\tools\--uninstall stuff\hydrogen-setup.exe" --uninstall"#;
        assert_eq!(classify(cmd, false), Mode::UninstallUi);
    }

    #[test]
    fn uninstall_ui_only_from_bare_flag() {
        assert_eq!(classify(&format!("{EXE} --uninstall"), false), Mode::UninstallUi);
        assert_eq!(classify(&format!("{EXE} --uninstall   "), false), Mode::UninstallUi);
        assert!(matches!(
            classify(&format!("{EXE} --uninstall --relaunched"), false),
            Mode::Unsupported(_)
        ));
        assert!(matches!(
            classify(&format!("{EXE} --Uninstall"), false),
            Mode::Unsupported(_)
        ));
    }

    #[test]
    fn uninstall_passthrough_keeps_raw_tail_verbatim() {
        let tail = r"/P _?=C:\Program Files\HydrogenMusic";
        assert_eq!(
            classify(&format!("{EXE} --uninstall {tail}"), false),
            Mode::UninstallPassthrough {
                raw_tail: tail.to_string()
            }
        );
        let tail = r"/S /UPDATE _?=C:\音乐\HydrogenMusic\";
        assert_eq!(
            classify(&format!("{EXE} --uninstall {tail}"), false),
            Mode::UninstallPassthrough {
                raw_tail: tail.to_string()
            }
        );
        assert_eq!(
            classify(&format!("{EXE} --uninstall /S"), false),
            Mode::UninstallPassthrough {
                raw_tail: "/S".to_string()
            }
        );
        assert!(matches!(
            classify(&format!("{EXE} --uninstall --instdir X"), false),
            Mode::Unsupported(_)
        ));
    }

    #[test]
    fn updater_passive_args_become_update_ui() {
        let tail = r#"/P /R /UPDATE /ARGS --foo "bar baz""#;
        assert_eq!(
            classify(&format!("{EXE} {tail}"), true),
            Mode::UpdateUi {
                raw_tail: tail.to_string(),
                app_args: Some(r#"--foo "bar baz""#.to_string()),
            }
        );
        let tail = "/P /R /UPDATE /ARGS";
        assert_eq!(
            classify(&format!("{EXE} {tail}"), true),
            Mode::UpdateUi {
                raw_tail: tail.to_string(),
                app_args: Some(String::new()),
            }
        );
        let tail = "/p /update";
        assert_eq!(
            classify(&format!("{EXE} {tail}"), true),
            Mode::UpdateUi {
                raw_tail: tail.to_string(),
                app_args: None,
            }
        );
    }

    #[test]
    fn silent_or_headless_install_is_passthrough() {
        for tail in ["/S", "/S /R", "/S /UPDATE", r"/S /D=C:\a b\HydrogenMusic", "/P /R"] {
            assert_eq!(
                classify(&format!("{EXE} {tail}"), true),
                Mode::NsisPassthrough {
                    raw_tail: tail.to_string()
                },
                "{tail}"
            );
        }
    }

    #[test]
    fn nsis_style_args_without_payload_are_unsupported() {
        assert!(matches!(
            classify(&format!("{EXE} /P /R /UPDATE"), false),
            Mode::Unsupported(_)
        ));
    }

    #[test]
    fn unknown_tokens_are_rejected() {
        assert!(matches!(
            classify(&format!("{EXE} /P /X"), true),
            Mode::Unsupported(_)
        ));
        // 多字节字符开头的 token 不能在切前缀时 panic
        assert!(matches!(
            classify(&format!("{EXE} /日本"), true),
            Mode::Unsupported(_)
        ));
        assert!(matches!(
            classify(&format!("{EXE} --help"), true),
            Mode::Unsupported(_)
        ));
        assert!(matches!(
            classify(&format!("{EXE} --verify-payload extra"), true),
            Mode::Unsupported(_)
        ));
    }

    #[test]
    fn verify_payload() {
        assert_eq!(classify(&format!("{EXE} --verify-payload"), true), Mode::VerifyPayload);
        assert_eq!(classify(&format!("{EXE} --verify-payload"), false), Mode::VerifyPayload);
    }

    #[test]
    fn split_first_token_handles_quotes_and_unicode() {
        let (token, rest) = split_first_token(r#"  "C:\路径 含空格\x.exe" /P rest"#);
        assert_eq!(token, r"C:\路径 含空格\x.exe");
        assert_eq!(rest, " /P rest");
        let (token, rest) = split_first_token("plain");
        assert_eq!(token, "plain");
        assert_eq!(rest, "");
        let (token, rest) = split_first_token("");
        assert_eq!(token, "");
        assert_eq!(rest, "");
    }
}
