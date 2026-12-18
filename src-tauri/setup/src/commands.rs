//! 壳与前端之间的全部 IPC：一个 bootstrap 拿齐初始数据与阶段快照，动作各一个 command，进度走事件。
//! 前端只显示，判断全在这边；更新模式连"开跑"都不等前端，建窗后 Rust 自己起。

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use crate::categories::{Category, CATEGORIES};
use crate::install::{InstallJob, APP_EXE, UNINSTALLER_EXE};
use crate::uninstall::UninstallJob;
use crate::{install, log, native, nsis, process, registry, uninstall};

#[derive(Debug, Clone)]
pub enum UiMode {
    Install,
    Update {
        /// updater 传来的 /ARGS 之后的部分，用户选启动时原样交给应用
        app_args: Option<String>,
    },
    Uninstall,
}

impl UiMode {
    fn name(&self) -> &'static str {
        match self {
            UiMode::Install => "install",
            UiMode::Update { .. } => "update",
            UiMode::Uninstall => "uninstall",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum StageState {
    Pending,
    Running,
    Done,
    Failed,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StageView {
    pub id: String,
    pub label: String,
    pub state: StageState,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Finished {
    pub ok: bool,
    pub error: Option<String>,
    pub log_path: String,
    pub notes: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub stages: Vec<StageView>,
    pub finished: Option<Finished>,
}

fn stages_for(mode: &UiMode) -> Vec<StageView> {
    let pending = |id: &str, label: &str| StageView {
        id: id.to_string(),
        label: label.to_string(),
        state: StageState::Pending,
        detail: None,
    };
    match mode {
        UiMode::Install => vec![
            pending("extract", "释放安装包"),
            pending("install", "安装程序文件"),
            pending("shortcut", "桌面快捷方式"),
            pending("verify", "校验安装结果"),
        ],
        UiMode::Update { .. } => vec![
            pending("extract", "释放安装包"),
            pending("install", "更新程序文件"),
            pending("verify", "校验更新结果"),
        ],
        UiMode::Uninstall => vec![
            pending("remove", "移除程序文件"),
            pending("verify", "核对数据清理"),
        ],
    }
}

pub struct SetupState {
    pub mode: UiMode,
    pub version: String,
    /// 自身 exe 的完整字节（校验装进目录的壳时取 overlay 之前那段）
    pub image: Vec<u8>,
    /// 从自身 overlay 里抠出的 NSIS 安装包，卸载模式没有
    pub payload: Option<Vec<u8>>,
    /// 更新模式在跑 NSIS 之前定死的目标目录
    pub update_dir: Option<PathBuf>,
    /// 更新模式开跑前注册表里的旧版本号（跑完之后注册表已经是新的，标题要的是旧的）
    pub update_from_version: Option<String>,
    pub progress: Mutex<Progress>,
    pub busy: AtomicBool,
    /// 前端来过没有（更新模式无人值守时靠它决定要不要自动退出）
    pub bootstrapped: AtomicBool,
    /// 建窗失败：事件循环退出后按模式走无 UI 的退路
    pub window_failed: AtomicBool,
    /// 卸载第一趟成功后记下安装目录，退出时拉第二趟 `uninstall.exe /S` 让 NSIS 删掉壳自身与空目录
    pub final_pass_dir: Mutex<Option<PathBuf>>,
    /// 用户选择“立即重启”时安装成功后自动拉起新版并退出壳；下次启动自动安装不带此标记，停在完成页给启动选项
    pub relaunch: bool,
}

impl SetupState {
    pub fn new(
        mode: UiMode,
        version: String,
        image: Vec<u8>,
        payload: Option<Vec<u8>>,
        update_dir: Option<PathBuf>,
        update_from_version: Option<String>,
        relaunch: bool,
    ) -> Self {
        let stages = stages_for(&mode);
        Self {
            mode,
            version,
            image,
            payload,
            update_dir,
            update_from_version,
            progress: Mutex::new(Progress {
                stages,
                finished: None,
            }),
            busy: AtomicBool::new(false),
            bootstrapped: AtomicBool::new(false),
            window_failed: AtomicBool::new(false),
            final_pass_dir: Mutex::new(None),
            relaunch,
        }
    }

    pub fn is_busy(&self) -> bool {
        self.busy.load(Ordering::SeqCst)
    }

    fn snapshot(&self) -> Progress {
        self.progress.lock().map(|p| p.clone()).unwrap_or_default()
    }
}

/// 执行线程向前端汇报的唯一通道：改快照 + 发事件。快照让晚到的前端能追上
pub struct Reporter {
    app: AppHandle,
    state: Arc<SetupState>,
}

impl Reporter {
    pub fn new(app: AppHandle, state: Arc<SetupState>) -> Self {
        Self { app, state }
    }

    fn set(&self, id: &str, next: StageState, detail: Option<String>) {
        let view = {
            let mut progress = match self.state.progress.lock() {
                Ok(p) => p,
                Err(_) => return,
            };
            let Some(stage) = progress.stages.iter_mut().find(|s| s.id == id) else {
                return;
            };
            stage.state = next;
            stage.detail = detail;
            stage.clone()
        };
        let _ = self.app.emit("setup-stage", &view);
    }

    pub fn begin(&self, id: &str) {
        self.set(id, StageState::Running, None);
    }

    pub fn done(&self, id: &str) {
        self.set(id, StageState::Done, None);
    }

    pub fn fail(&self, id: &str, detail: &str) {
        self.set(id, StageState::Failed, Some(detail.to_string()));
    }

    pub fn finish(&self, ok: bool, error: Option<String>, notes: Vec<String>) {
        let finished = Finished {
            ok,
            error,
            log_path: log::log_path().to_string_lossy().to_string(),
            notes,
        };
        if let Ok(mut progress) = self.state.progress.lock() {
            progress.finished = Some(finished.clone());
        }
        self.state.busy.store(false, Ordering::SeqCst);
        log::log(format!("[{}] finished ok={ok}", self.state.mode.name()));
        let _ = self.app.emit("setup-finished", &finished);
        if ok && self.state.relaunch && matches!(self.state.mode, UiMode::Update { .. }) {
            match self.launch_installed_app() {
                Ok(()) => {
                    log::log("[update] auto relaunch after update");
                    self.app.exit(0);
                    return;
                }
                Err(error) => {
                    log::log(format!("[update] auto relaunch failed: {error}"));
                }
            }
        }
        if matches!(self.state.mode, UiMode::Update { .. }) {
            arm_unattended_exit(self.app.clone(), self.state.clone());
        }
    }

    fn launch_installed_app(&self) -> Result<(), String> {
        let dir = self
            .state
            .update_dir
            .clone()
            .ok_or_else(|| "没有安装目录".to_string())?;
        let app_args = match &self.state.mode {
            UiMode::Update { app_args } => app_args.as_deref(),
            _ => None,
        };
        spawn_app(&dir, app_args)
    }
}

fn spawn_app(dir: &PathBuf, app_args: Option<&str>) -> Result<(), String> {
    if native::is_elevated() {
        return Err("安装管理器以管理员身份运行，请从开始菜单启动".to_string());
    }
    let exe = dir.join(install::APP_EXE);
    if !exe.is_file() {
        return Err(format!("主程序不存在: {}", exe.display()));
    }
    let mut command = std::process::Command::new(&exe);
    command.current_dir(dir);
    if let Some(args) = app_args {
        if !args.trim().is_empty() {
            use std::os::windows::process::CommandExt;
            command.raw_arg(args.trim());
        }
    }
    command
        .spawn()
        .map_err(|e| format!("启动失败: {e}"))?;
    log::log(format!("[launch] {}", exe.display()));
    Ok(())
}

/// 更新模式无人值守：完成/失败之后 15 秒内前端一次都没来，就自己退出（成功 = 应用保持关闭；失败 = 交给主应用下次启动的 pending 检测）
fn arm_unattended_exit(app: AppHandle, state: Arc<SetupState>) {
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(15));
        if !state.bootstrapped.load(Ordering::SeqCst) {
            log::log("[update] no frontend after finish, exiting unattended");
            app.exit(0);
        }
    });
}

/// 更新模式建窗后立刻开跑，不等前端
pub fn start_update(app: &AppHandle, state: Arc<SetupState>) {
    let Some(dir) = state.update_dir.clone() else {
        let reporter = Reporter::new(app.clone(), state.clone());
        reporter.fail("extract", "没有安装目录");
        reporter.finish(false, Some("没有找到安装目录".to_string()), Vec::new());
        return;
    };
    spawn_job(app, state, move |state, reporter| {
        install::run(
            InstallJob {
                dir,
                desktop_shortcut: true,
                update: true,
            },
            state,
            reporter,
        )
    });
}

fn spawn_job<F>(app: &AppHandle, state: Arc<SetupState>, job: F)
where
    F: FnOnce(Arc<SetupState>, Reporter) + Send + 'static,
{
    state.busy.store(true, Ordering::SeqCst);
    // 重试时把上一次的 done/failed 清回 pending，并逐个发出去：前端的阶段列表只靠事件更新，不发它就留着旧状态
    let reset: Vec<StageView> = match state.progress.lock() {
        Ok(mut progress) => {
            progress.finished = None;
            for stage in &mut progress.stages {
                stage.state = StageState::Pending;
                stage.detail = None;
            }
            progress.stages.clone()
        }
        Err(_) => Vec::new(),
    };
    for stage in reset {
        let _ = app.emit("setup-stage", &stage);
    }
    let reporter = Reporter::new(app.clone(), state.clone());
    let fallback = Reporter::new(app.clone(), state.clone());
    let state_for_job = state.clone();
    std::thread::spawn(move || {
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
            job(state_for_job, reporter)
        }));
        if result.is_err() {
            log::log("[job] worker panicked");
            fallback.finish(false, Some("安装管理器内部错误，详见日志".to_string()), Vec::new());
        }
    });
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledInfo {
    pub version: Option<String>,
    pub dir: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Bootstrap {
    pub mode: &'static str,
    pub version: String,
    pub installed: Option<InstalledInfo>,
    pub default_dir: String,
    pub dir_locked: bool,
    /// 注册表有残留记录但不是有效安装（键在、程序不在）
    pub residual_record: bool,
    pub elevated: bool,
    pub data_categories: Vec<Category>,
    pub progress: Progress,
    /// 执行线程正在跑（更新模式 Rust 自驱，前端来的时候可能已经在跑）
    pub busy: bool,
    pub log_path: String,
}

/// 有效安装 = 卸载键有 UninstallString 与 InstallLocation，且目录下主程序在
pub fn valid_installation() -> Option<(registry::UninstallRecord, PathBuf)> {
    let record = registry::uninstall_record()?;
    let dir = record.dir();
    if dir.join(APP_EXE).is_file() {
        Some((record, dir))
    } else {
        None
    }
}

fn default_install_dir() -> PathBuf {
    std::env::var_os("LOCALAPPDATA")
        .map(|p| PathBuf::from(p).join("HydrogenMusic"))
        .unwrap_or_else(|| PathBuf::from(r"C:\HydrogenMusic"))
}

/// 更新模式的目标目录，与 NSIS .onInit 的解析顺序一致：卸载键 → 上次目录键 → 默认
pub fn resolve_update_dir() -> PathBuf {
    registry::uninstall_record()
        .map(|r| r.dir())
        .or_else(registry::last_install_dir)
        .unwrap_or_else(default_install_dir)
}

#[tauri::command]
pub fn setup_bootstrap(state: tauri::State<'_, Arc<SetupState>>) -> Bootstrap {
    state.bootstrapped.store(true, Ordering::SeqCst);
    // 更新模式：注册表在 NSIS 跑完后已经是新版本，"从哪来"用开跑前的快照
    let (installed, default_dir, residual) = if let (UiMode::Update { .. }, Some(dir)) =
        (&state.mode, &state.update_dir)
    {
        (
            Some(InstalledInfo {
                version: state.update_from_version.clone(),
                dir: dir.to_string_lossy().to_string(),
            }),
            dir.clone(),
            false,
        )
    } else {
        let valid = valid_installation();
        let residual = valid.is_none() && registry::uninstall_record().is_some();
        match valid {
            Some((record, dir)) => (
                Some(InstalledInfo {
                    version: record.display_version.clone(),
                    dir: dir.to_string_lossy().to_string(),
                }),
                dir,
                residual,
            ),
            None => (
                None,
                registry::uninstall_record()
                    .map(|r| r.dir())
                    .or_else(registry::last_install_dir)
                    .unwrap_or_else(default_install_dir),
                residual,
            ),
        }
    };
    Bootstrap {
        mode: state.mode.name(),
        version: state.version.clone(),
        dir_locked: installed.is_some(),
        installed,
        default_dir: default_dir.to_string_lossy().to_string(),
        residual_record: residual,
        elevated: native::is_elevated(),
        data_categories: CATEGORIES.to_vec(),
        progress: state.snapshot(),
        busy: state.is_busy(),
        log_path: log::log_path().to_string_lossy().to_string(),
    }
}

/// 选安装目录。async：同步 command 跑在主线程，文件夹对话框会卡事件循环
#[tauri::command]
pub async fn setup_pick_dir(app: AppHandle, current: String) -> Option<String> {
    use tauri_plugin_dialog::DialogExt;
    let mut picker = app.dialog().file();
    let current_path = PathBuf::from(&current);
    if let Some(parent) = current_path.parent() {
        if parent.is_dir() {
            picker = picker.set_directory(parent);
        }
    }
    let picked = picker.blocking_pick_folder()?;
    let picked = picked.into_path().ok()?;
    // 用户选的是 D:\Apps 这种杂目录时追加一级，别把文件撒进去
    let leaf_is_ours = picked
        .file_name()
        .map(|n| n.to_string_lossy().eq_ignore_ascii_case("HydrogenMusic"))
        .unwrap_or(false);
    let target = if leaf_is_ours {
        picked
    } else {
        picked.join("HydrogenMusic")
    };
    Some(target.to_string_lossy().to_string())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunningInfo {
    pub running: bool,
    pub exe_path: Option<String>,
}

#[tauri::command]
pub fn setup_check_running() -> RunningInfo {
    match process::find_running_app() {
        Some(app) => RunningInfo {
            running: true,
            exe_path: app.path.map(|p| p.to_string_lossy().to_string()),
        },
        None => RunningInfo {
            running: false,
            exe_path: None,
        },
    }
}

#[tauri::command]
pub fn setup_run_install(
    app: AppHandle,
    state: tauri::State<'_, Arc<SetupState>>,
    dir: String,
    desktop_shortcut: bool,
) -> Result<(), String> {
    if !matches!(state.mode, UiMode::Install) {
        return Err("当前不是安装模式".to_string());
    }
    if state.is_busy() {
        return Err("正在进行中".to_string());
    }
    let dir = PathBuf::from(dir.trim());
    if dir.as_os_str().is_empty() {
        return Err("安装目录为空".to_string());
    }
    log::log(format!("[install] start dir={} desktop_shortcut={desktop_shortcut}", dir.display()));
    spawn_job(&app, state.inner().clone(), move |state, reporter| {
        install::run(
            InstallJob {
                dir,
                desktop_shortcut,
                update: false,
            },
            state,
            reporter,
        )
    });
    Ok(())
}

/// 更新模式的重试（首跑由 start_update 自动发起）
#[tauri::command]
pub fn setup_run_update(
    app: AppHandle,
    state: tauri::State<'_, Arc<SetupState>>,
) -> Result<(), String> {
    if !matches!(state.mode, UiMode::Update { .. }) {
        return Err("当前不是更新模式".to_string());
    }
    if state.is_busy() {
        return Err("正在进行中".to_string());
    }
    log::log("[update] retry");
    start_update(&app, state.inner().clone());
    Ok(())
}

#[tauri::command]
pub fn setup_run_uninstall(
    app: AppHandle,
    state: tauri::State<'_, Arc<SetupState>>,
    categories: Vec<String>,
) -> Result<(), String> {
    if !matches!(state.mode, UiMode::Uninstall) {
        return Err("当前不是卸载模式".to_string());
    }
    if state.is_busy() {
        return Err("正在进行中".to_string());
    }
    let Some((_, dir)) = valid_installation() else {
        return Err("没有找到 HydrogenMusic 的安装记录".to_string());
    };
    let mut selected = Vec::new();
    for id in &categories {
        let Some(category) = crate::categories::by_id(id) else {
            return Err(format!("未知的数据类别: {id}"));
        };
        selected.push(category);
    }
    log::log(format!(
        "[uninstall] start dir={} categories={:?}",
        dir.display(),
        selected.iter().map(|c| c.id).collect::<Vec<_>>()
    ));
    spawn_job(&app, state.inner().clone(), move |state, reporter| {
        uninstall::run(
            UninstallJob {
                dir,
                categories: selected,
            },
            state,
            reporter,
        )
    });
    Ok(())
}

/// 完成页"启动 HydrogenMusic"。壳提权时拒绝：应用会继承高完整性级别
#[tauri::command]
pub fn setup_launch_app(state: tauri::State<'_, Arc<SetupState>>, dir: String) -> Result<(), String> {
    let args = match &state.mode {
        UiMode::Update { app_args } => app_args.as_deref(),
        _ => None,
    };
    spawn_app(&PathBuf::from(dir), args)
}

#[tauri::command]
pub fn setup_open_log(app: AppHandle) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let path = log::log_path();
    app.opener()
        .open_path(path.to_string_lossy().to_string(), None::<&str>)
        .map_err(|e| format!("打开日志失败: {e}"))
}

#[tauri::command]
pub fn setup_open_dir(app: AppHandle, dir: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_path(dir, None::<&str>)
        .map_err(|e| format!("打开目录失败: {e}"))
}

/// 唯一的退出收口：进行中拒绝（NSIS 子进程还在），否则退出进程
#[tauri::command]
pub fn setup_exit(app: AppHandle, state: tauri::State<'_, Arc<SetupState>>) -> Result<(), String> {
    request_exit(&app, &state)
}

pub fn request_exit(app: &AppHandle, state: &SetupState) -> Result<(), String> {
    if state.is_busy() {
        return Err("正在进行中，请等待完成".to_string());
    }
    log::log(format!("[{}] exit requested", state.mode.name()));
    // 卸载第二趟：壳一退出，NSIS 在 %TEMP% 的副本就能删掉壳自身、uninstall.exe 与空目录。只拉起不等
    let final_pass = state.final_pass_dir.lock().ok().and_then(|mut dir| dir.take());
    if let Some(dir) = final_pass {
        let command = nsis::uninstall_final_pass(&dir.join(UNINSTALLER_EXE));
        match command.spawn_detached(&log::temp_root()) {
            Ok(()) => log::log(format!("[uninstall] final pass spawned: {}", command.display())),
            Err(e) => log::log(format!("[uninstall] final pass failed to start: {e}")),
        }
    }
    app.exit(0);
    Ok(())
}

pub fn state_of(app: &AppHandle) -> Arc<SetupState> {
    app.state::<Arc<SetupState>>().inner().clone()
}
