# 班级积分兑换系统 - 启动脚本 (PowerShell)
Write-Host "╔══════════════════════════════════════════╗" -ForegroundColor Cyan
Write-Host "║      🎯 班级积分兑换系统 - 启动中...     ║" -ForegroundColor Cyan
Write-Host "╚══════════════════════════════════════════╝" -ForegroundColor Cyan
Write-Host ""

Set-Location $PSScriptRoot

# Check dependencies
if (-not (Test-Path "node_modules")) {
    Write-Host "📦 首次运行，正在安装依赖..." -ForegroundColor Yellow
    npm install --loglevel=error
    if ($LASTEXITCODE -ne 0) {
        Write-Host "❌ 安装失败，请检查网络后重试" -ForegroundColor Red
        Read-Host "按回车键退出"
        exit 1
    }
}

Write-Host "🚀 启动服务器..." -ForegroundColor Green
node server.js

Read-Host "按回车键退出"
