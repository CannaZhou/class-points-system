@echo off
chcp 65001 >nul
title 设置防火墙 - 班级积分系统

cd /d "%~dp0"

echo ╔══════════════════════════════════════════╗
echo ║   🔓 开放防火墙端口3000                   ║
echo ║   请在弹出的UAC窗口中点击"是"             ║
echo ╚══════════════════════════════════════════╝
echo.

:: 检查是否已提权
net session >nul 2>&1
if %errorLevel% neq 0 (
  echo 🔄 正在请求管理员权限...
  :: 以管理员身份重新运行自己
  powershell -Command "Start-Process '%~f0' -Verb RunAs"
  timeout /t 3 /nobreak >nul
  exit /b
)

echo ✅ 已获取管理员权限，正在添加防火墙规则...
netsh advfirewall firewall add rule name="班级积分系统-3000" protocol=TCP dir=in localport=3000 action=allow

echo.
echo ✅ 防火墙规则添加完成！
echo 学生现在可以通过 http://本机局域网IP:3000 访问了
echo.
echo 按任意键关闭...
pause >nul
