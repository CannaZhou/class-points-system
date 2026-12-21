@echo off
chcp 936 >nul
title 生成二年级积分兑换单
cd /d "%~dp0"

set "PY=C:\Users\admin\AppData\Local\Programs\Python\Python37-32\python.exe"
if exist "%PY%" goto run

where python >nul 2>&1
if errorlevel 1 goto nopython
set "PY=python"

:run
echo 正在读取 points.db 并生成兑换单...
"%PY%" -I "%~dp0tools\make_redeem_form.py"
if errorlevel 1 goto failed

echo.
echo 生成成功：
echo   %~dp0output\二年级积分兑换单.xlsx
start "" "%~dp0output"
echo 请用 Excel 或 WPS 打开，先打印预览确认是 1 页 A4。
pause
exit /b 0

:nopython
echo.
echo 找不到 Python。
echo 请确认已安装 Python 3.7，或修改本文件里的 PY 路径。
pause
exit /b 1

:failed
echo.
echo 生成失败，常见原因：
echo   1. 兑换单 xlsx 正在 Excel 或 WPS 中打开，请先关闭；
echo   2. points.db 被占用或路径不对；
echo   3. Python 环境缺少 openpyxl。
pause
exit /b 1
