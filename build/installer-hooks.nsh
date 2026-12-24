; August Trading - NSIS hooks for the Tauri installer
; (bundle.windows.nsis.installerHooks in src-tauri/tauri.conf.json).
;
; Interactive install shows the license page (bundle.licenseFile). A silent
; install (/S) shows no pages, so it must accept the license explicitly:
;   August.Trading_x.y.z_x64-setup.exe /S --accept-license
; A silent install without the flag exits with code 2 and installs nothing.
; Auto-updates are exempt: the updater runs the installer with /UPDATE, and the
; trader accepted the license on first install.

!include FileFunc.nsh

!macro NSIS_HOOK_PREINSTALL
  ${If} ${Silent}
    ${GetParameters} $R0
    ClearErrors
    ${GetOptions} $R0 "/UPDATE" $R1
    ${If} ${Errors}
      ClearErrors
      ${GetOptions} $R0 "--accept-license" $R1
      ${If} ${Errors}
        ClearErrors
        ${GetOptions} $R0 "/ACCEPT-LICENSE" $R1
        ${If} ${Errors}
          SetErrorLevel 2
          Quit
        ${EndIf}
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend

; The notification id August registers for its alerts (src-tauri commands/notify.rs).
!macro NSIS_HOOK_POSTUNINSTALL
  DeleteRegKey HKCU "Software\Classes\AppUserModelId\com.augusttrading.desktop"
!macroend
