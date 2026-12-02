@echo off
chcp 65001 >nul
setlocal
where node >nul 2>nul
if errorlevel 1 goto :node_missing
node -e "if (Number(process.versions.node.split('.')[0]) < 22) process.exitCode = 1"
if errorlevel 1 goto :node_missing
set "TEYVAT_LOGISTICS_SERVER=%~dp0config-tool\server.mjs"
echo 提瓦特后勤司配置工具。关闭此窗口可停止服务。
powershell.exe -NoLogo -NoProfile -Command "& node $env:TEYVAT_LOGISTICS_SERVER --no-open | ForEach-Object { Write-Host $_; if ($_ -match '^http://127\.0\.0\.1:[0-9]+$') { Start-Process $_ } }; exit $LASTEXITCODE"
if errorlevel 1 pause
exit /b

:node_missing
echo 配置工具需要 Node.js 22 或更新版本。请确认 node 已加入 PATH。
pause
exit /b 1
