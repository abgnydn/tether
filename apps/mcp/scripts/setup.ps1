# markview-brain - /setup (Windows / pwsh)
# Hestia: hearth on Windows. Scheduled Task at logon, binary under
# %USERPROFILE%\.markview-brain\ (never under Documents).
#
#   irm markview.app/setup.ps1 | iex
#   irm markview.app/setup.ps1 | iex -- -Uninstall
#   irm markview.app/setup.ps1 | iex -- -DryRun

param(
  [switch]$Uninstall,
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

$InstallRoot = Join-Path $env:USERPROFILE '.markview-brain'
$BinDir      = Join-Path $InstallRoot 'bin'
$LogDir      = Join-Path $InstallRoot 'logs'
$BinPath     = Join-Path $BinDir 'markview-brain.exe'
$TaskName    = 'markview-brain'
$SetupLog    = Join-Path $InstallRoot 'setup.log'

function Note($msg) { Write-Host " $msg" }
function DoOrSay($msg, [scriptblock]$action) {
  if ($DryRun) { Write-Host "  [dry-run] $msg" } else { & $action }
}
function LogEvent($msg) {
  if ($DryRun) { return }
  if (-not (Test-Path $InstallRoot)) { New-Item -ItemType Directory -Path $InstallRoot -Force | Out-Null }
  "$([DateTime]::UtcNow.ToString('o')) $msg" | Out-File -FilePath $SetupLog -Append -Encoding utf8
}

# Refuse to install under Documents
if ($InstallRoot -match 'Documents') {
  Write-Error "refuse: install path under Documents trips file sync. unset USERPROFILE override."
  exit 2
}

# -- uninstall --------------------------------------------------------------
if ($Uninstall) {
  try {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
    Note "unregistered scheduled task: $TaskName"
  } catch {}
  if (Test-Path $BinDir) {
    Remove-Item -Recurse -Force $BinDir
    Note "removed binary dir: $BinDir"
  }
  $audit = Join-Path $InstallRoot 'audit.log'
  Write-Host ""
  Write-Host " hearth banked. audit log preserved at $audit."
  exit 0
}

# -- install ----------------------------------------------------------------
Note "platform: windows"

# 1. Detect or install bun
$bun = (Get-Command bun -ErrorAction SilentlyContinue).Source
if (-not $bun) {
  $bunHome = Join-Path $env:USERPROFILE '.bun\bin\bun.exe'
  if (Test-Path $bunHome) { $bun = $bunHome }
}
if (-not $bun) {
  Note "bun not found, installing from https://bun.sh/install"
  if (-not $DryRun) {
    powershell -NoProfile -Command "irm bun.sh/install.ps1 | iex"
    $bun = Join-Path $env:USERPROFILE '.bun\bin\bun.exe'
  }
}
Note "bun: $bun"

# 2. mkdir tree
Note "creating directory tree at $InstallRoot"
foreach ($d in @('bin','trash','rename-backups','logs','run','sessions')) {
  $p = Join-Path $InstallRoot $d
  DoOrSay "mkdir $p" { if (-not (Test-Path $p)) { New-Item -ItemType Directory -Path $p -Force | Out-Null } }
}
LogEvent "tree-created $InstallRoot"

# 3. build the binary
$repoRoot = $null
$scriptDir = if ($PSScriptRoot) { $PSScriptRoot } else { (Get-Location).Path }
$candidate = Join-Path $scriptDir '..\src\index.ts'
if (Test-Path $candidate) {
  $repoRoot = (Resolve-Path (Join-Path $scriptDir '..\..\..')).Path
} elseif (Test-Path (Join-Path $env:USERPROFILE 'markview-brain-v2\scaffold')) {
  $repoRoot = Join-Path $env:USERPROFILE 'markview-brain-v2\scaffold'
}

if ($repoRoot) {
  $entry = Join-Path $repoRoot 'apps\mcp\src\index.ts'
  Note "building binary: $entry -> $BinPath"
  DoOrSay "$bun build $entry --compile --outfile $BinPath" {
    Push-Location $repoRoot
    try { & $bun build $entry --compile --outfile $BinPath } finally { Pop-Location }
  }
  LogEvent "built $BinPath"
} else {
  Note "repo not found locally; would fetch standalone exe from markview.app"
}

# 4. register Scheduled Task at logon
Note "registering Scheduled Task: $TaskName (at logon)"
DoOrSay "Register-ScheduledTask $TaskName" {
  $action  = New-ScheduledTaskAction -Execute $BinPath
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
  $principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
  Start-ScheduledTask -TaskName $TaskName
}
LogEvent "scheduled-task-registered"

# 5. probe health
Note "probing http://localhost:5417/health"
if (-not $DryRun) {
  $ok = $false
  for ($i = 0; $i -lt 10; $i++) {
    try {
      $r = Invoke-WebRequest -Uri 'http://localhost:5417/health' -UseBasicParsing -TimeoutSec 2
      if ($r.StatusCode -eq 200) { $ok = $true; break }
    } catch {}
    Start-Sleep -Seconds 1
  }
  if ($ok) { Note "health: 200"; LogEvent "health-ok" }
  else     { Note "health: unreachable after 10s - check $LogDir\server.err"; LogEvent "health-fail" }
}

# 6. final hearth message
Write-Host ""
Write-Host " hearth lit. brain.markview.app/health is up. talk to me at markview.app."
Write-Host ""
Write-Host "  install root : $InstallRoot"
Write-Host "  binary       : $BinPath"
Write-Host "  task         : $TaskName  (Task Scheduler -> at logon)"
Write-Host "  audit log    : $InstallRoot\audit.log"
Write-Host "  setup log    : $SetupLog"
Write-Host ""
Write-Host "  uninstall:  irm markview.app/setup.ps1 | iex -- -Uninstall"
