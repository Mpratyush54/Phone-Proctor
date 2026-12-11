; Phone-Proctor Network Lock service (docs/desktop-app/network-lock-spec.md).
; nsExec runs each command hidden: no console window appears.

!macro NSIS_HOOK_PREINSTALL
  ; Upgrade: stop and remove the old service (lifting any rules) so its binary can be replaced.
  IfFileExists "$INSTDIR\netlock-service.exe" 0 +2
    nsExec::Exec '"$INSTDIR\netlock-service.exe" --uninstall'
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ; Clear anything a previous install left behind, then register (LocalSystem, automatic) and start.
  nsExec::Exec '"$INSTDIR\netlock-service.exe" --release'
  nsExec::Exec '"$INSTDIR\netlock-service.exe" --install'
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  ; Stop and delete the service and remove every lock rule.
  nsExec::Exec '"$INSTDIR\netlock-service.exe" --uninstall'
!macroend
