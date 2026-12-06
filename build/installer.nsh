; August Trading - NSIS hooks for electron-builder's assisted installer.
;
; Interactive install: License -> Installing -> Finish. The license page itself
; comes from `nsis.license` in package.json; electron-builder skips it on an
; auto-update (--updated), because the trader accepted it on first install.
;
; Silent install (/S) shows no pages, so it must accept the license explicitly:
;   August-Trading-Setup-x.y.z.exe /S --accept-license
; A silent install without the flag exits with code 2 and installs nothing.
; Auto-updates (/S --updated) are exempt.

!include FileFunc.nsh

!macro customInit
  ${If} ${Silent}
  ${AndIfNot} ${isUpdated}
    ${GetParameters} $R0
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
!macroend

; Keep the existing per-user install (no admin prompt, same location the
; one-click installer used), and skip the "for me / for all users" page.
!macro customInstallMode
  StrCpy $isForceCurrentInstall "1"
!macroend
