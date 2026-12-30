param(
  [ValidateSet('start', 'stop', 'restart', 'status')]
  [string]$Action = 'status',
  [int]$Port = 3789
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$RootDir = Split-Path -Parent $PSScriptRoot
$HubEntry = Join-Path $RootDir 'src\hub.mjs'
$DataDir = Join-Path $RootDir 'data'
$LogDir = Join-Path $RootDir 'logs'
$PidFile = Join-Path $DataDir 'hub.pid'
$OutLog = Join-Path $LogDir 'hub.out.log'
$ErrLog = Join-Path $LogDir 'hub.err.log'

function Resolve-NodeExe {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd -and (Test-Path $cmd.Source)) {
    return $cmd.Source
  }
  $localPrograms = Join-Path $env:LOCALAPPDATA 'Programs'
  if (Test-Path $localPrograms) {
    $candidate = Get-ChildItem -Path $localPrograms -Directory -Filter 'node*' -ErrorAction SilentlyContinue |
      Sort-Object Name -Descending |
      ForEach-Object { Join-Path $_.FullName 'node.exe' } |
      Where-Object { Test-Path $_ } |
      Select-Object -First 1
    if ($candidate) {
      return $candidate
    }
  }
  throw '未找到 node.exe，请先安装 Node.js 20+ 或将其加入 PATH。'
}

function Get-HubProcesses {
  $pids = New-Object System.Collections.Generic.HashSet[int]

  if (Test-Path $PidFile) {
    $rawPid = (Get-Content $PidFile -ErrorAction SilentlyContinue | Select-Object -First 1)
    if ($rawPid -match '^\d+$') {
      $p = Get-CimInstance Win32_Process -Filter "ProcessId=$rawPid" -ErrorAction SilentlyContinue
      if ($p -and $p.Name -match '^node(\.exe)?$' -and $p.CommandLine -like '*hub.mjs*') {
        [void]$pids.Add([int]$p.ProcessId)
      }
    }
  }

  $conns = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
  foreach ($c in $conns) {
    $p = Get-CimInstance Win32_Process -Filter "ProcessId=$($c.OwningProcess)" -ErrorAction SilentlyContinue
    if ($p -and $p.Name -match '^node(\.exe)?$' -and $p.CommandLine -like '*hub.mjs*') {
      [void]$pids.Add([int]$p.ProcessId)
    }
  }

  $allNodes = Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue
  foreach ($p in $allNodes) {
    if ($p.CommandLine -and $p.CommandLine -like "*$HubEntry*") {
      [void]$pids.Add([int]$p.ProcessId)
    }
  }

  return @($pids)
}

function Stop-Hub {
  $pids = Get-HubProcesses
  if ($pids.Count -eq 0) {
    if (Test-Path $PidFile) { Remove-Item $PidFile -Force -ErrorAction SilentlyContinue }
    Write-Host '[AI Chatroom] 服务当前未运行。' -ForegroundColor Yellow
    return
  }

  foreach ($id in $pids) {
    Stop-Process -Id $id -Force -ErrorAction SilentlyContinue
    Write-Host "[AI Chatroom] 已停止后台进程 PID: $id" -ForegroundColor Green
  }

  Start-Sleep -Milliseconds 400
  if (Test-Path $PidFile) { Remove-Item $PidFile -Force -ErrorAction SilentlyContinue }
  Write-Host '[AI Chatroom] 停止完成。' -ForegroundColor Green
}

function Start-Hub {
  $existing = Get-HubProcesses
  if ($existing.Count -gt 0) {
    Write-Host "[AI Chatroom] 服务已在后台运行中 (PID: $($existing -join ', '))。" -ForegroundColor Yellow
    try {
      $h = Invoke-RestMethod "http://127.0.0.1:$Port/api/health" -TimeoutSec 2
      Write-Host "  Web 控制台 : $($h.lanUrl)" -ForegroundColor Cyan
      Write-Host "  MCP 地址   : $($h.mcpUrl)" -ForegroundColor Cyan
    } catch {}
    return
  }

  $nodeExe = Resolve-NodeExe
  New-Item -ItemType Directory -Path $DataDir -Force | Out-Null
  New-Item -ItemType Directory -Path $LogDir -Force | Out-Null

  $proc = Start-Process `
    -FilePath $nodeExe `
    -ArgumentList "`"$HubEntry`"" `
    -WorkingDirectory $RootDir `
    -WindowStyle Hidden `
    -RedirectStandardOutput $OutLog `
    -RedirectStandardError $ErrLog `
    -PassThru

  Set-Content -Path $PidFile -Value $proc.Id -Encoding Ascii

  $healthy = $null
  for ($i = 0; $i -lt 20; $i++) {
    Start-Sleep -Milliseconds 200
    if ($proc.HasExited) { break }
    try {
      $healthy = Invoke-RestMethod "http://127.0.0.1:$Port/api/health" -TimeoutSec 2
      if ($healthy.ok) { break }
    } catch {}
  }

  if ($healthy -and $healthy.ok) {
    Write-Host "[AI Chatroom] 已在后台静默启动成功！(PID: $($proc.Id))" -ForegroundColor Green
    Write-Host "  Web 控制台 : $($healthy.lanUrl)" -ForegroundColor Cyan
    Write-Host "  MCP 地址   : $($healthy.mcpUrl)" -ForegroundColor Cyan
    Write-Host "  运行日志   : $OutLog" -ForegroundColor DarkGray
  } else {
    Write-Host '[AI Chatroom] 启动失败，请检查错误日志：' -ForegroundColor Red
    Write-Host "  $ErrLog" -ForegroundColor Red
    if (Test-Path $ErrLog) {
      Get-Content $ErrLog -Tail 20 | ForEach-Object { Write-Host "  $_" -ForegroundColor Red }
    }
    exit 1
  }
}

switch ($Action) {
  'start' { Start-Hub }
  'stop' { Stop-Hub }
  'restart' {
    Stop-Hub
    Start-Hub
  }
  'status' {
    $pids = Get-HubProcesses
    if ($pids.Count -gt 0) {
      Write-Host "[AI Chatroom] 运行中 (PID: $($pids -join ', '))" -ForegroundColor Green
      try {
        $h = Invoke-RestMethod "http://127.0.0.1:$Port/api/health" -TimeoutSec 2
        Write-Host "  Web 控制台 : $($h.lanUrl)" -ForegroundColor Cyan
        Write-Host "  MCP 地址   : $($h.mcpUrl)" -ForegroundColor Cyan
      } catch {}
    } else {
      Write-Host '[AI Chatroom] 未运行' -ForegroundColor Yellow
    }
  }
}
