@echo off
rem One-shot release: build the installer, sign it, write latest.json.
rem Arguments are passed through to scripts/create-update-manifest.mjs (e.g. --notes "..." or --emergency --reason "...").
rem Use -SkipBuild as the first argument to re-sign an existing build.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\release-installer.ps1" %*
