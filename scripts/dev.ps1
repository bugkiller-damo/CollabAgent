# slock 本地开发一键启动（Windows / PowerShell）
# 用法: powershell -ExecutionPolicy Bypass -File scripts\dev.ps1
# 效果: 起 postgres+valkey 容器，并用三个独立窗口分别跑 server / web / daemon
# 关闭对应窗口即停止该进程；本脚本可重复执行（已运行的进程不会重复拉起由各窗口自行负责）。

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot

Write-Host "[1/4] 启动 postgres + valkey (docker compose)..."
Push-Location $root
docker compose up -d postgres valkey
Pop-Location

$services = @(
  @{ Name = 'server'; Filter = '@collabagent/server' },
  @{ Name = 'web';    Filter = '@collabagent/web' },
  @{ Name = 'daemon'; Filter = '@collabagent/daemon' }
)

foreach ($s in $services) {
  Write-Host "[+] 启动 $($s.Name) -> http://localhost:$(@{server=3001;web=5174;daemon='(ws)'}[$s.Name])"
  $cmd = "cd '$root'; pnpm --filter $($s.Filter) dev"
  Start-Process powershell -ArgumentList '-NoExit', '-Command', $cmd
}

Write-Host ""
Write-Host "完成。入口:"
Write-Host "  web    http://localhost:5174  (demo / password123)"
Write-Host "  server http://localhost:3001  (health: /api/health)"
Write-Host "  daemon 已在独立窗口运行，日志即该窗口输出"
