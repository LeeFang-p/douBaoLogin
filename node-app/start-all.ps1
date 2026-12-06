# doubaoLogin 一键启动 / 重启 / 状态自检
# 统一管理三大常驻服务：
#   1) 主服务 index.js（端口 3001）
#   2) 视频执行器守护 video-exec-pool.js（独立进程树，规避安全软件 exit=5）
#   3) 豆包画布签名服务 sign-server.mjs（端口 3009）
param([switch]$Status, [switch]$Restart, [switch]$RestartAll)

$ErrorActionPreference = 'SilentlyContinue'
$srv     = Join-Path $PSScriptRoot 'server'
$node    = 'C:\Program Files\nodejs\node.exe'
$rootDir = Split-Path $PSScriptRoot -Parent
$genTmp  = Join-Path $rootDir 'doubao_output\.gen'
$queue   = Join-Path $genTmp 'queue'
$staleDir = Join-Path $queue '_stale'
$poolLog = Join-Path $PSScriptRoot 'exec-pool-out.log'
$signDir = Join-Path $rootDir 'doubao-web-mcp\canvas-sign'

function Get-NodeProcs {
  Get-CimInstance Win32_Process -Filter "Name='node.exe'"
}

# ---- 1) 主服务（端口 3001）----
$svcProc = Get-NodeProcs | Where-Object { $_.CommandLine -like '*index.js*' -and $_.CommandLine -notlike '*exec-pool*' }
if ($RestartAll -and $svcProc) {
  foreach ($p in $svcProc) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Seconds 2
  Write-Output '[服务] 已按 -RestartAll 停止旧实例'
  $svcProc = $null
}
$listening = (Get-NetTCPConnection -LocalPort 3001 -State Listen -ErrorAction SilentlyContinue) -ne $null
if ($Status) {
  Write-Output ("[服务] 端口3001监听={0} 进程={1}" -f $listening, ($svcProc.ProcessId -join ','))
} elseif (-not $listening) {
  Start-Process -FilePath $node -ArgumentList 'index.js' -WorkingDirectory $srv -WindowStyle Hidden
  Start-Sleep -Seconds 2
  Write-Output '[服务] 已启动 index.js (3001)'
} else {
  Write-Output ("[服务] 已在运行 pid={0}" -f ($svcProc.ProcessId -join ','))
}

# ---- 2) 视频执行器守护 ----
$poolProc = Get-NodeProcs | Where-Object { $_.CommandLine -like '*video-exec-pool*' -or $_.CommandLine -like '*gen-queue-watcher*' }
if (($Restart -or $RestartAll) -and $poolProc) {
  foreach ($p in $poolProc) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Seconds 2
  Write-Output '[执行器] 已停止旧实例'
  $poolProc = $null
}
if ($Status) {
  Write-Output ("[执行器] 进程={0}" -f ($poolProc.ProcessId -join ','))
} elseif (-not $poolProc) {
  Remove-Item (Join-Path $genTmp 'watcher_stop.flag') -Force
  Remove-Item (Join-Path $genTmp 'pool_stale.flag') -Force
  # 仅恢复 _stale/ 里 15 分钟内的新鲜搁置单，不复活陈年单
  if (Test-Path $staleDir) {
    $cutoff = (Get-Date).AddMinutes(-15)
    $stale = @(Get-ChildItem $staleDir -Filter '*_job.json' -ErrorAction SilentlyContinue | Where-Object { $_.LastWriteTime -gt $cutoff })
    foreach ($s in $stale) {
      Move-Item $s.FullName (Join-Path $queue $s.Name) -Force
    }
    if ($stale.Count -gt 0) { Write-Output ("[队列] 恢复近期搁置任务单 {0} 个" -f $stale.Count) }
  }
  Start-Process -FilePath $node -ArgumentList 'video-exec-pool.js' -WorkingDirectory $srv -WindowStyle Hidden
  Start-Sleep -Seconds 3
  $poolProc = Get-NodeProcs | Where-Object { $_.CommandLine -like '*video-exec-pool*' }
  if ($poolProc) {
    Write-Output ("[执行器] 已启动 pid={0}" -f ($poolProc.ProcessId -join ','))
    Get-Content $poolLog -Tail 4
  } else {
    Write-Output '[执行器] 启动失败，检查 exec-pool-out.log'
  }
} else {
  Write-Output ("[执行器] 已在运行 pid={0}" -f ($poolProc.ProcessId -join ','))
}

# ---- 3) 豆包画布签名服务（sign-server.mjs，端口 3009）----
$signProc = Get-NodeProcs | Where-Object { $_.CommandLine -like '*sign-server.mjs*' }
if ($RestartAll -and $signProc) {
  foreach ($p in $signProc) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Seconds 1
  $signProc = $null
}
$signListening = (Get-NetTCPConnection -LocalPort 3009 -State Listen -ErrorAction SilentlyContinue) -ne $null
if ($Status) {
  Write-Output ("[签名] 端口3009监听={0} 进程={1}" -f $signListening, ($signProc.ProcessId -join ','))
} elseif (-not $signListening) {
  if (Test-Path (Join-Path $signDir 'sign-server.mjs')) {
    Start-Process -FilePath $node -ArgumentList 'sign-server.mjs' -WorkingDirectory $signDir -WindowStyle Hidden
    Start-Sleep -Seconds 2
    $signListening = (Get-NetTCPConnection -LocalPort 3009 -State Listen -ErrorAction SilentlyContinue) -ne $null
    Write-Output ("[签名] 已启动 sign-server.mjs（3009 监听={0}）" -f $signListening)
  } else {
    Write-Output '[签名] 未找到 sign-server.mjs'
  }
} else {
  Write-Output ("[签名] 已在运行 pid={0}" -f ($signProc.ProcessId -join ','))
}

# ---- 4) 队列状态 ----
$jobs = @(Get-ChildItem $queue -Filter '*_job.json' -ErrorAction SilentlyContinue)
$dead = @(Get-ChildItem (Join-Path $queue '_dead') -File -ErrorAction SilentlyContinue)
Write-Output ("[队列] 待执行={0} 死信={1}" -f $jobs.Count, $dead.Count)
