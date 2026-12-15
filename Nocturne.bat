@echo off
cd /d "%~dp0"
set "PY=C:\Users\Admin\AppData\Local\Programs\Python\Python312\python.exe"
if not exist "%PY%" set "PY=python"
set PYTHONUTF8=1
"%PY%" -c "import webview,fastapi,uvicorn,httpx,pystray,PIL" 2>nul
if errorlevel 1 "%PY%" -m pip install pywebview fastapi uvicorn httpx pystray pillow -i https://pypi.tuna.tsinghua.edu.cn/simple
start "Nocturne" /min cmd /c ""%PY%" desktop\app_host.py --log || (echo. & echo Launch failed. Log: & type "%USERPROFILE%\.nocturne\host.log" & pause)"
