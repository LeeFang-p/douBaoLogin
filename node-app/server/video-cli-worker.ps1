# Video CLI worker - invoked by Windows Task Scheduler every minute.
# Runs one queued CLI job as a child of the Task Scheduler service, which is
# outside the flagged node-service process tree (python exit=5 there).
# This script is intentionally pure-ASCII; all paths with CJK chars come from the UTF-8 job JSON.
param([string]$ProjectRoot)

$ErrorActionPreference = 'SilentlyContinue'
function Log([string]$m) {
  Add-Content -Path (Join-Path $ProjectRoot 'node-app\video-cli-worker.log') -Value ("{0} {1}" -f (Get-Date -Format 'HH:mm:ss'), $m)
}

$genTmp = Join-Path $ProjectRoot 'doubao_output\.gen'
$queueDir = Join-Path $genTmp 'queue'
if (-not (Test-Path $queueDir)) { exit 0 }

$jobs = Get-ChildItem -Path $queueDir -Filter '*_job.json' | Sort-Object LastWriteTime
foreach ($jf in $jobs) {
  $base = $jf.BaseName -replace '_job$', ''
  $runningFlag = Join-Path $queueDir ($base + '.running')
  if (Test-Path $runningFlag) { continue }

  $raw = [System.IO.File]::ReadAllText($jf.FullName, [System.Text.Encoding]::UTF8)
  try { $job = $raw | ConvertFrom-Json } catch { Log ("BAD JSON " + $jf.Name + " : " + $_); continue }

  Set-Content -Path $runningFlag -Value '1'
  Log ("PICK " + $base + " pid=" + $PID)

  $exitFile = $job.exitFile
  $logFile = $job.logFile
  $pidFile = $job.pidFile

  $argv = @()
  foreach ($a in $job.args) { $argv += [string]$a }

  # Splatting via & keeps each argument (including spaces/CJK) intact, unlike Start-Process -ArgumentList.
  Push-Location $job.cwd
  try {
    & $job.python @argv 2>&1 | Add-Content -Path $logFile -Encoding UTF8
    $code = $LASTEXITCODE
  } finally {
    Pop-Location
  }
  if ($pidFile) { Set-Content -Path $pidFile -Value ([string]$PID) }

  $exitObj = '{"code":' + $code + ',"signal":null,"at":' + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + '}'
  [System.IO.File]::WriteAllText($exitFile, $exitObj, (New-Object System.Text.UTF8Encoding($false)))
  Log ("DONE " + $base + " exit=" + $code)

  Remove-Item $jf.FullName -Force
  Remove-Item $runningFlag -Force
}
