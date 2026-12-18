# Snapshot-release: put the current dev tree onto main as one new commit
# (no history link, internal dev history never reaches the public repo), then push main.
# Files listed in scripts/main-exclude.txt are dropped from the snapshot: they stay on dev only.
# Usage: powershell -File scripts/release.ps1 [-Message "Release v0.2.0"] [-NoPush]
param(
    [string]$Message,
    [switch]$NoPush
)
$ErrorActionPreference = 'Stop'

git diff --quiet
if ($LASTEXITCODE -ne 0) { throw 'Uncommitted changes on dev; commit them first.' }
git diff --cached --quiet
if ($LASTEXITCODE -ne 0) { throw 'Staged but uncommitted changes; commit them first.' }

$branch = git symbolic-ref --short HEAD
if ($branch -ne 'dev') { throw "Run from dev (current branch: $branch)" }

if (-not $Message) {
    $ver = (Get-Content package.json -Raw | ConvertFrom-Json).version
    $Message = "Release v$ver"
}

$excludeFile = Join-Path $PSScriptRoot 'main-exclude.txt'
$exclude = @()
if (Test-Path $excludeFile) {
    $exclude = @(Get-Content $excludeFile | ForEach-Object { $_.Trim().Replace('\', '/') } | Where-Object { $_ -and -not $_.StartsWith('#') })
}
$devFiles = @(git ls-tree -r --name-only dev)
foreach ($path in $exclude) {
    if ($devFiles -notcontains $path) { Write-Warning "main-exclude.txt lists $path but dev has no such file (typo?)" }
}
if ($exclude.Count -eq 0) {
    $tree = git rev-parse 'dev^{tree}'
} else {
    # Build the tree in a throwaway index so the working tree and the real index are never touched
    $tempIndex = Join-Path ([IO.Path]::GetTempPath()) ("hm-release-index-" + [guid]::NewGuid())
    $previousIndex = $env:GIT_INDEX_FILE
    try {
        $env:GIT_INDEX_FILE = $tempIndex
        git read-tree dev
        if ($LASTEXITCODE -ne 0) { throw 'git read-tree dev failed' }
        foreach ($path in $exclude) {
            git update-index --force-remove -- $path
            if ($LASTEXITCODE -ne 0) { throw "git update-index --force-remove failed for $path" }
        }
        $tree = git write-tree
        if ($LASTEXITCODE -ne 0) { throw 'git write-tree failed' }
    } finally {
        if ($null -eq $previousIndex) { Remove-Item Env:GIT_INDEX_FILE -ErrorAction SilentlyContinue } else { $env:GIT_INDEX_FILE = $previousIndex }
        Remove-Item $tempIndex -Force -ErrorAction SilentlyContinue
    }
    # The whole point is keeping these out of the public repo: verify instead of trusting the steps above
    $leaked = @(git ls-tree -r --name-only $tree | Where-Object { $exclude -contains $_ })
    if ($leaked.Count -gt 0) { throw "Dev-only files still in the snapshot tree: $($leaked -join ', ')" }
    Write-Host "Kept on dev only: $($exclude -join ', ')"
}
$parent = git rev-parse main
$commit = git commit-tree $tree -p $parent -m $Message
git branch -f main $commit
Write-Host "main -> $commit ($Message)"

if (-not $NoPush) {
    git push origin main
}
