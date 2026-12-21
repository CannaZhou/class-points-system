@echo off
chcp 936 >nul
title 生成学生兑换订单汇总
cd /d "%~dp0"

set "PY=C:\Users\admin\AppData\Local\Programs\Python\Python37-32\python.exe"
if exist "%PY%" goto run

where python >nul 2>&1
if errorlevel 1 goto nopython
set "PY=python"

:run
echo 正在读取 points.db，按班级和日期生成订单汇总...
"%PY%" -I "%~dp0tools\make_order_list.py"
if errorlevel 1 goto failed

echo.
echo 生成成功：
echo   %~dp0output\学生兑换订单汇总_待发货.xlsx
start "" "%~dp0output"
echo 在 Excel 或 WPS 里打开后按 Ctrl+P 打印，A4 纵向，一个班一页。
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
echo   1. 输出文件正在 Excel 或 WPS 里打开，请先关闭；
echo   2. points.db 被占用或路径不可写；
echo   3. Python 缺少 openpyxl。
pause
exit /b 1
