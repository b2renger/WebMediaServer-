; Fragmented Screen, Windows installer hooks (tauri.windows.conf.json).
;
; After the install (and after each update, which re-runs this installer): sets up the free NDI runtime when it
; is not on the machine yet, so that NDI sources (ArtLux, TouchDesigner, OBS...) work with nothing else to
; install. Same check as ArtLux's installer: NDI 6 sets NDI_RUNTIME_DIR_V6; its default folder is looked at too.
; A machine that already has ArtLux or NDI Tools is left alone.
;
; NDI's installer needs administrator rights and this one does not run with them: Windows asks ("runas"),
; only when the runtime is missing. Declined or failed, the app still works; its admin page, under Setup,
; says how to install the runtime by hand.
;
; redist\NDI-Runtime.exe is NDI's own installer, unmodified (desktop/scripts/stage.mjs fetches it and checks
; its signature). NDI(R) is a registered trademark of Vizrt NDI AB.

!macro NSIS_HOOK_POSTINSTALL
  ReadEnvStr $0 "NDI_RUNTIME_DIR_V6"
  StrCmp $0 "" 0 fs_ndi_done
  IfFileExists "$PROGRAMFILES64\NDI\NDI 6 Runtime\v6\Processing.NDI.Lib.x64.dll" fs_ndi_done 0
  IfFileExists "$INSTDIR\redist\NDI-Runtime.exe" 0 fs_ndi_done
  DetailPrint "Installing the NDI runtime (for NDI video sources)..."
  ExecShellWait "runas" "$INSTDIR\redist\NDI-Runtime.exe" "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART" SW_HIDE
  fs_ndi_done:
!macroend
