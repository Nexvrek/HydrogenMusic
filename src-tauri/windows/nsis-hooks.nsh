; Tauri Updater 的 passive NSIS 模式默认传 /R，安装成功后会自动拉起应用。
; 安装管理器（hydrogen-setup.exe）更新时对 NSIS 只传 /S /UPDATE，/R 根本到不了这里；
; 这段是第二道：WebView2 缺失时壳把 updater 的参数原样透传，或有人直接拿裸 NSIS 跑 /P /R /UPDATE，
; 那时它是第一道。清空命令行只阻止 .onInstSuccess 读取 /R，不改变已经完成的安装。
!macro NSIS_HOOK_POSTINSTALL
  ${If} $UpdateMode = 1
    Push $R0
    ClearErrors
    ReadEnvStr $R0 "HM_UPDATE_RELAUNCH"
    ${If} $R0 != "1"
      StrCpy $CMDLINE ""
    ${EndIf}
    ClearErrors
    Pop $R0
  ${EndIf}

  ; 安装管理器：一份没有 payload 的壳放进安装目录，Windows 设置里的"卸载"指向它。
  ; 模板每次安装（含更新）都把 UninstallString 写回 uninstall.exe（installer.nsi 的注册表段），所以这里每次都要重写。
  ; 壳的路径由 build-installer.ps1 通过编译期环境变量给绝对路径；没设或文件不在，makensis 直接失败，发布必须走那个脚本。
  ; QuietUninstallString 保持 NSIS 静默：winget / 企业静默卸载不进 UI、不删用户数据；没有 _?= 所以是 NSIS 自拷异步语义。
  File "/oname=hydrogen-setup.exe" "$%HM_SETUP_SHELL%"
  WriteRegStr SHCTX "${UNINSTKEY}" "UninstallString" '"$INSTDIR\hydrogen-setup.exe" --uninstall'
  WriteRegStr SHCTX "${UNINSTKEY}" "QuietUninstallString" '"$INSTDIR\uninstall.exe" /S'
!macroend

; 卸载数据清理执行层（混合架构）：
; UI 层 = 安装管理器 hydrogen-setup.exe 的卸载模式（收集五类勾选 + 显示阶段进度），
; 本 hook 只负责按静默参数执行删除：uninstall.exe /S /DELCONFIG=1 ... _?=<安装目录>
; 不带参数的常规卸载（QuietUninstallString、直接双击 uninstall.exe）不删任何用户数据（安全默认）。
;
; 五类参数 → 分区映射（与 paths.rs 七分区对应；壳侧 categories.rs 有同一张表，测试解析本文件逐项比对）：
;   /DELCONFIG=1      → config/            设置项（顺带删记录安装目录的注册表键）
;   /DELDOWNLOADS=1   → downloads/         下载的内容（默认分区目录；用户自定义
;                                          下载目录是用户自己的文件夹，不删）
;   /DELDATA=1        → data/              个性化配置（音乐库缓存/MV 映射/曲绘/BPM/歌单/插件）
;   /DELCREDENTIALS=1 → credentials/       账号凭证
;   /DELCACHE=1       → cache/ session/ logs/  缓存与日志（顺带删 LOCALAPPDATA 下的 WebView2 profile）
; 边界：只删 app data 下的精确分区子目录，绝不递归触碰 $APPDATA 根
!macro NSIS_HOOK_POSTUNINSTALL
  ; 程序文件善后：壳是本 hook 放进去的，模板的卸载段不认识它。模板那次 RMDir "$INSTDIR" 跑在本 hook 之前，
  ; 当时壳还在所以没删成；壳自己在 %TEMP% 的副本上运行，原件可删。
  ; 更新模式下这段不会执行：2.11.2 的模板 /UPDATE 时直接跳过旧卸载器（PageLeaveReinstall 的 reinst_done）
  Delete "$INSTDIR\hydrogen-setup.exe"
  RMDir "$INSTDIR"

  ; 纵深防线两条。更新模式绝不删数据：当前模板 /UPDATE 下根本不跑旧卸载器，这个判断只为防模板改版。
  ; 参数值必须严格 == "1" 才删：未来若用"全类传参、未勾选 =0"的常见方式，宽松判断会把未勾选的一起删掉
  ${If} $UpdateMode <> 1
    Push $R0
    Push $R1
    Push $R2
    StrCpy $R1 "$APPDATA\com.nexvrek.hydrogenmusic"

    ClearErrors
    ${GetOptions} $CMDLINE "/DELCONFIG=" $R0
    ${IfNot} ${Errors}
      ${If} $R0 == "1"
        RMDir /r "$R1\config"
        ; 记录上次安装目录的键归"设置项"，模板自己的 deleteAppData 也是删它
        DeleteRegKey HKCU "Software\nexvrek\HydrogenMusic"
        DeleteRegKey /ifempty HKCU "Software\nexvrek"
      ${EndIf}
    ${EndIf}

    ClearErrors
    ${GetOptions} $CMDLINE "/DELDOWNLOADS=" $R0
    ${IfNot} ${Errors}
      ${If} $R0 == "1"
        RMDir /r "$R1\downloads"
      ${EndIf}
    ${EndIf}

    ClearErrors
    ${GetOptions} $CMDLINE "/DELDATA=" $R0
    ${IfNot} ${Errors}
      ${If} $R0 == "1"
        RMDir /r "$R1\data"
      ${EndIf}
    ${EndIf}

    ClearErrors
    ${GetOptions} $CMDLINE "/DELCREDENTIALS=" $R0
    ${IfNot} ${Errors}
      ${If} $R0 == "1"
        RMDir /r "$R1\credentials"
      ${EndIf}
    ${EndIf}

    ClearErrors
    ${GetOptions} $CMDLINE "/DELCACHE=" $R0
    ${IfNot} ${Errors}
      ${If} $R0 == "1"
        RMDir /r "$R1\cache"
        RMDir /r "$R1\session"
        RMDir /r "$R1\logs"
        ; WebView2 profile（EBWebView）。刚退出或刚被杀的主程序，它的 msedgewebview2.exe 子进程可能还握着锁，
        ; 失败就等一秒再试，最多三次；仍在的话壳的卸载校验把它当"尽力项"提示，不算失败。
        ; 目录本来不存在时不进循环：RMDir 对不存在的目录也置错误标志，会白等三秒
        ${If} ${FileExists} "$LOCALAPPDATA\com.nexvrek.hydrogenmusic\*.*"
          StrCpy $R2 0
          del_local_retry:
            ClearErrors
            RMDir /r "$LOCALAPPDATA\com.nexvrek.hydrogenmusic"
            ${If} ${Errors}
            ${AndIf} $R2 < 3
              IntOp $R2 $R2 + 1
              Sleep 1000
              Goto del_local_retry
            ${EndIf}
        ${EndIf}
      ${EndIf}
    ${EndIf}

    ; 五类全删后若 app data 根已空则移除空壳（非递归，安全：有任何残留即保留）
    RMDir "$R1"
    Pop $R2
    Pop $R1
    Pop $R0
  ${EndIf}
!macroend
