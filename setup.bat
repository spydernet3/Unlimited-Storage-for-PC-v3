@echo off
cd /d "%~dp0"
echo Installing WinFsp (virtual drive driver) and rclone...
winget install -e --id WinFsp.WinFsp
winget install -e --id Rclone.Rclone
call npm install
echo.
echo Done. Close this window, open a NEW terminal here and run:  node tgdrive.js login
pause
