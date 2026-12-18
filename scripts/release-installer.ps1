# 一键出发布件：构建唯一产物 → 签 Minisign + 出 latest.json → 打印要上传的三个文件。
# 用法（项目根目录）：
#   .\release-installer.cmd                      普通更新
#   .\release-installer.cmd --notes "修了什么"    带发布说明
#   .\release-installer.cmd --emergency --reason "为什么要闪断"   紧急安全补丁
#   .\release-installer.cmd -SkipBuild ...        产物已经构建好，只重跑签名与 manifest
# 第二步会向你要 Minisign 私钥密码（Tauri CLI 交互提示，或预先设 TAURI_SIGNING_PRIVATE_KEY_PASSWORD），本脚本不经手密码。
param(
    [switch]$SkipBuild,
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$ManifestArgs
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$version = (Get-Content (Join-Path $root 'package.json') -Raw | ConvertFrom-Json).version
$head = (git rev-parse --short HEAD 2>$null)
$dirty = (git status --porcelain 2>$null)
Write-Host "HydrogenMusic v$version  HEAD $head$(if ($dirty) { '  (工作树有未提交改动)' })" -ForegroundColor Cyan

if (-not $SkipBuild) {
    Write-Host '==== 1/2 构建唯一产物（npm run build:installer）' -ForegroundColor Cyan
    npm run build:installer
    if ($LASTEXITCODE -ne 0) { throw "构建失败（退出码 $LASTEXITCODE）" }
} else {
    Write-Host '==== 1/2 跳过构建（-SkipBuild）' -ForegroundColor DarkGray
}

Write-Host '==== 2/2 签名 + latest.json（node scripts/create-update-manifest.mjs）' -ForegroundColor Cyan
node (Join-Path $root 'scripts\create-update-manifest.mjs') @ManifestArgs
if ($LASTEXITCODE -ne 0) { throw "manifest 失败（退出码 $LASTEXITCODE）" }

$nsisDir = Join-Path $root 'src-tauri\target\release\bundle\nsis'
$artifact = Join-Path $nsisDir "HydrogenMusic_${version}_x64-setup.exe"
Write-Host ''
Write-Host '上传这三个文件到同一个 GitHub Release：' -ForegroundColor Green
foreach ($file in @($artifact, "$artifact.sig", (Join-Path $nsisDir 'latest.json'))) {
    if (Test-Path $file) {
        $size = [math]::Round((Get-Item $file).Length / 1KB)
        Write-Host ("  {0}  ({1} KB)" -f $file, $size)
    } else {
        Write-Host "  缺: $file" -ForegroundColor Red
    }
}
Write-Host ''
Write-Host '源码快照推 main 是另一步：powershell -File scripts/release.ps1' -ForegroundColor DarkGray
