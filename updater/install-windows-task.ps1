# 在云工作机注册常驻自动更新守护进程 DoubaoUpdater（开机自启 + 每分钟看门狗）
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$agentJs = Join-Path $PSScriptRoot 'agent.js'
$nodeExe = (Get-Command node -ErrorAction Stop).Source

$taskName = 'DoubaoUpdater'
$action = New-ScheduledTaskAction -Execute $nodeExe -Argument "`"$agentJs`"" -WorkingDirectory $root
$trigger1 = New-ScheduledTaskTrigger -AtStartup
$trigger2 = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 2)
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Days 365)
$principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger @($trigger1, $trigger2) -Settings $settings -Principal $principal -Force | Out-Null
Start-ScheduledTask -TaskName $taskName
Write-Host "DoubaoUpdater 计划任务已注册并启动 ($agentJs)"
