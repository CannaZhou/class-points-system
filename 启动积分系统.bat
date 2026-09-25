@echo off
title 班级积分兑换系统 一键启动
cd /d "%~dp0"

echo ==========================================
echo   班级积分兑换系统 - 一键启动
echo   局域网与公网 points.aizqxx.top
echo ==========================================
echo.

rem 1 积分服务 端口3000
netstat -ano | findstr /c:":3000 " | findstr /c:"LISTENING" >nul 2>&1
if %errorlevel%==0 goto points_ok
echo 正在启动积分服务...
start "积分服务" /min node server.js
ping -n 4 127.0.0.1 >nul
echo 积分服务已启动 3000
goto tunnel_start
:points_ok
echo 积分服务已在运行 3000

:tunnel_start
echo.
echo 正在连接公网隧道，网络未恢复会自动重试，请保持本窗口打开...
:retry_tunnel
tasklist | findstr /i "cloudflared.exe" >nul 2>&1
if %errorlevel%==0 goto cfd_run
echo 启动 cloudflared 隧道...
start "cloudflared" /min "C:\Users\admin\bin\cloudflared.exe" tunnel run aizqxx
:cfd_run
ping -n 11 127.0.0.1 >nul
curl -s -o NUL --max-time 8 https://ai.aizqxx.top
if %errorlevel%==0 goto tunnel_ok
echo 隧道未连通，学校网络可能断网，20秒后重试...
ping -n 21 127.0.0.1 >nul
goto retry_tunnel

:tunnel_ok
echo.
echo 公网隧道已在线
echo.
echo  学生端(公网)  : https://points.aizqxx.top/student
echo  教师端(公网)  : https://points.aizqxx.top/teacher
echo  学生端(局域网): http://10.10.100.105:3000/student
echo  教师端(局域网): http://localhost:3000/teacher
echo.
echo  请保持本窗口打开 = 服务运行中
pause
