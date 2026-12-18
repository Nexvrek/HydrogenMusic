# 出唯一发布产物 HydrogenMusic_<ver>_x64-setup.exe = 安装管理器壳 + 内嵌 NSIS 包。
# 五步：壳前端 → 壳（无 payload）→ tauri build 出裸 NSIS（hook 把壳 File 进包）→ 拼接 → 壳自检。
# 之后照旧 node scripts/create-update-manifest.mjs 签名出 latest.json（它会静态校验拼接结构）。
# 用法：powershell -File scripts/build-installer.ps1
param()
$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
if (-not ($env:Path -split ';' | Where-Object { $_ -like '*\.cargo\bin' })) {
    $env:Path += ";$env:USERPROFILE\.cargo\bin"
}

$version = (Get-Content (Join-Path $root 'package.json') -Raw | ConvertFrom-Json).version
$canonical = "HydrogenMusic_${version}_x64-setup.exe"
$nsisDir = Join-Path $root 'src-tauri\target\release\bundle\nsis'
$staging = Join-Path $root 'src-tauri\target\release\setup-staging'
$shell = Join-Path $root 'src-tauri\target\release\hydrogen-setup.exe'

function Invoke-Step([string]$label, [scriptblock]$block) {
    Write-Host "== $label" -ForegroundColor Cyan
    & $block
    if ($LASTEXITCODE -ne 0) { throw "$label 失败（退出码 $LASTEXITCODE）" }
}

# 上一轮的产物先清掉：bundle\nsis 里留着旧的 .sig 或旧壳会混淆后面的判断
if (Test-Path $nsisDir) { Remove-Item -Recurse -Force $nsisDir }
if (Test-Path $staging) { Remove-Item -Recurse -Force $staging }
New-Item -ItemType Directory -Force $staging | Out-Null

Invoke-Step '[1/5] 壳前端 vite build' { npm run build:setup }

# 不带 tauri/custom-protocol 会编成 dev 形态（tauri 的 build.rs 按这个 feature 判 dev）
Invoke-Step '[2/5] 壳 cargo build' {
    Push-Location (Join-Path $root 'src-tauri')
    try { cargo build --release -p hydrogen-setup --features tauri/custom-protocol } finally { Pop-Location }
}
if (-not (Test-Path $shell)) { throw "壳没编出来: $shell" }

# hook 里的 File "$%HM_SETUP_SHELL%" 在 makensis 编译期展开，makensis 由 tauri CLI 拉起、继承这个环境变量。
# 这一步不出 updater 签名产物：tauri.conf.json 里 createUpdaterArtifacts 保持 true 不动，只在本次构建用 --config 关掉；裸 NSIS 的 .sig 没有意义（最终签的是拼好的壳，后面的 manifest 工具做），留着签名步骤只会在终端等密码把脚本卡死。
# 直接调 CLI 而不是 npm run tauri build --：PowerShell 5.1 会吞掉 -- 之后的参数名
$noSigConfig = Join-Path $staging 'tauri.build-override.json'
Set-Content -Path $noSigConfig -Value '{"bundle":{"createUpdaterArtifacts":false}}' -Encoding Ascii
$env:HM_SETUP_SHELL = $shell
try {
    Invoke-Step '[3/5] tauri build（裸 NSIS）' {
        node (Join-Path $root 'node_modules\@tauri-apps\cli\tauri.js') build --config $noSigConfig
    }
} finally {
    Remove-Item Env:HM_SETUP_SHELL -ErrorAction SilentlyContinue
}
$rawNsis = Join-Path $nsisDir $canonical
if (-not (Test-Path $rawNsis)) { throw "tauri build 没有产出 $rawNsis" }
# 裸 NSIS 挪到 bundle 之外的暂存目录（只给 SMOKE 实机用，不上传）
$stagedNsis = Join-Path $staging "HydrogenMusic_${version}_x64-setup.nsis.exe"
Move-Item $rawNsis $stagedNsis -Force
Remove-Item "$rawNsis.sig" -Force -ErrorAction SilentlyContinue

Write-Host '== [4/5] 拼接：壳 + 48 字节头 + NSIS' -ForegroundColor Cyan
$shellBytes = [IO.File]::ReadAllBytes($shell)
$nsisBytes = [IO.File]::ReadAllBytes($stagedNsis)
$sha = [Security.Cryptography.SHA256]::Create().ComputeHash($nsisBytes)
# 头布局与 src-tauri/setup/src/payload.rs、create-update-manifest.mjs 一致：magic 8 + u64 LE 长度 8 + sha256 32
$header = New-Object byte[] 48
[Text.Encoding]::ASCII.GetBytes('HMSETUP1').CopyTo($header, 0)
[BitConverter]::GetBytes([uint64]$nsisBytes.Length).CopyTo($header, 8)
$sha.CopyTo($header, 16)
# 先写临时名再改名：半截文件永远不占规范名
$tmp = "$rawNsis.tmp"
$stream = [IO.File]::Create($tmp)
try {
    $stream.Write($shellBytes, 0, $shellBytes.Length)
    $stream.Write($header, 0, $header.Length)
    $stream.Write($nsisBytes, 0, $nsisBytes.Length)
} finally {
    $stream.Dispose()
}
Move-Item $tmp $rawNsis -Force

# 壳是 GUI 子系统的 exe，用 & 调 PowerShell 不会等它、$LASTEXITCODE 还是上一步的；Start-Process -Wait 才拿得到它的退出码
Write-Host '== [5/5] 壳自检 --verify-payload' -ForegroundColor Cyan
$verify = Start-Process -FilePath $rawNsis -ArgumentList '--verify-payload' -Wait -PassThru -NoNewWindow
if ($verify.ExitCode -ne 0) { throw "壳自检失败（退出码 $($verify.ExitCode)），产物不可用" }

$size = [math]::Round((Get-Item $rawNsis).Length / 1MB, 1)
Write-Host ''
Write-Host "产物: $rawNsis ($size MB)" -ForegroundColor Green
Write-Host "裸 NSIS（只给实机冒烟用，不上传）: $stagedNsis"
Write-Host '下一步: node scripts/create-update-manifest.mjs  （签名 + latest.json）'
