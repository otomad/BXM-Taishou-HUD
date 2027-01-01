@echo off
setlocal DisableDelayedExpansion
cd /d "%~dp0" || exit /b 1
set "COOKIE_FILE=c.txt"
if not "%~1"=="" set "COOKIE_FILE=%~f1"

if not exist "links.txt" (
    echo Missing links.txt next to download.cmd.
    goto failed
)
if not exist "yt-dlp.exe" (
    echo Put yt-dlp.exe next to download.cmd.
    goto failed
)
where.exe ffmpeg.exe >nul 2>&1
if errorlevel 1 (
    echo Put ffmpeg.exe next to download.cmd or add it to PATH.
    goto failed
)
if not exist "%COOKIE_FILE%" (
    echo Put your Bilibili cookies file c.txt next to download.cmd.
    echo Or drag a Netscape cookies file onto download.cmd.
    goto failed
)

rem Keep the 12-character BV id even if yt-dlp appends a part suffix.
set "FORMAT=bv[height<=1080][ext=mp4][vcodec*=avc]+ba[ext=m4a][acodec*=mp4a]/b[height<=1080][ext=mp4][vcodec*=avc][acodec*=mp4a]"
".\yt-dlp.exe" --ignore-config --batch-file "links.txt" --cookies "%COOKIE_FILE%" --no-playlist --no-abort-on-error --continue --no-overwrites --sleep-interval 3 --windows-filenames -f "%FORMAT%" --merge-output-format mp4 -o "%%(title).55s [%%(id).12s].%%(ext)s"
if errorlevel 1 (
    echo Some videos failed. Check the messages above before retrying.
    goto failed
)
echo Download finished.
pause
exit /b 0

:failed
pause
exit /b 1
