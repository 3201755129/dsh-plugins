<#
  project_check.ps1 - day-0 health check for a SAS project workspace (DSH).
  Checks: directories/writability, sas.exe, smoke SAS batch run, DSH python libs.

  Run INSIDE the project workspace (the session workspace must contain ProjectDir):
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\project_check.ps1 -ProjectDir "D:\proj\40统计分析"

  Exit code: 0 = all checks passed, 1 = at least one failure.
  Messages are English on purpose: Windows PowerShell 5.1 reads UTF-8 without BOM
  as ANSI, so Chinese literals would print mojibake.
#>
param(
  [Parameter(Mandatory = $true)][string]$ProjectDir,
  [string]$SasExe = 'C:\Program Files\SASHome\SASFoundation\9.4\sas.exe',
  [switch]$SkipSas
)

$ErrorActionPreference = 'Stop'
$script:fail = 0
function Ok   { param($m) Write-Host ("  [OK]   " + $m) }
function Bad  { param($m) Write-Host ("  [FAIL] " + $m); $script:fail++ }
function Info { param($m) Write-Host ("         " + $m) }

Write-Host ""
Write-Host "== 1. directories and write permission"
if (-not (Test-Path -LiteralPath $ProjectDir)) {
  New-Item -ItemType Directory -Force -Path $ProjectDir | Out-Null
}
$ProjectDir = (Resolve-Path -LiteralPath $ProjectDir).Path
Info "project dir: $ProjectDir"

$dirs = @('scripts', 'out', 'deliver', 'saswork', 'sasuser')
foreach ($d in $dirs) {
  $p = Join-Path $ProjectDir $d
  if (-not (Test-Path -LiteralPath $p)) { New-Item -ItemType Directory -Force -Path $p | Out-Null }
}
$probe = Join-Path $ProjectDir 'out\.write_probe'
try {
  Set-Content -LiteralPath $probe -Value 'ok' -Encoding ASCII
  Remove-Item -LiteralPath $probe -Force
  Ok ("writable; ready: " + ($dirs -join ' / '))
} catch {
  Bad ("not writable - check workspace root and sandbox policy: " + $_.Exception.Message)
}

Write-Host ""
Write-Host "== 2. SAS executable"
$hasSas = Test-Path -LiteralPath $SasExe
if (-not $hasSas) {
  Bad "sas.exe not found: $SasExe"
} else {
  Ok "sas.exe found"
  $v = (Get-Item -LiteralPath $SasExe).VersionInfo.FileVersion
  if ($v) { Info "file version: $v" }
}

Write-Host ""
Write-Host "== 3. smoke SAS batch run (-sasuser/-work inside the project)"
if ($SkipSas) {
  Write-Host "  [SKIP] -SkipSas given"
} elseif (-not $hasSas) {
  Write-Host "  [SKIP] prerequisite failed"
} else {
  $smoke = Join-Path $ProjectDir 'out\smoke.sas'
  $slog  = Join-Path $ProjectDir 'out\smoke.log'
  $slst  = Join-Path $ProjectDir 'out\smoke.lst'
  $suser = Join-Path $ProjectDir 'sasuser'
  $code = @'
data _null_;
  put "SMOKE_OK";
run;
proc sql;
  select "SMOKE_SQL_OK" as msg from sashelp.class(obs=1);
quit;
'@
  Set-Content -LiteralPath $smoke -Value $code -Encoding ASCII

  function Invoke-Smoke {
    param([string]$WorkDir, [string]$Tag)
    Remove-Item -LiteralPath $slog, $slst -Force -ErrorAction SilentlyContinue
    New-Item -ItemType Directory -Force -Path $WorkDir | Out-Null
    $sw = [Diagnostics.Stopwatch]::StartNew()
    & cmd.exe /c "`"$SasExe`" -batch -nosplash -noterminal -sysin `"$smoke`" -log `"$slog`" -print `"$slst`" -work `"$WorkDir`" -sasuser `"$suser`""
    $ec = $LASTEXITCODE
    $sw.Stop()
    return [pscustomobject]@{
      Exit = $ec; Secs = [math]::Round($sw.Elapsed.TotalSeconds, 1); Tag = $Tag
      HasLog = [bool](Test-Path -LiteralPath $slog)
    }
  }

  $r = Invoke-Smoke -WorkDir (Join-Path $ProjectDir 'saswork') -Tag 'project saswork'
  if (-not $r.HasLog -and ($r.Exit -eq 111 -or $r.Exit -eq 112)) {
    # Known on this machine: a non-ASCII -work directory under C:\ fails kernel init
    # (exit 112, no log) while D:\ project paths work. Retry with an ASCII temp WORK.
    $fallback = Join-Path $env:TEMP 'dsh_sas_work'
    Write-Host ("         retry with ASCII WORK fallback: " + $fallback)
    $r2 = Invoke-Smoke -WorkDir $fallback -Tag 'ascii temp work'
    if ($r2.HasLog -and ($r2.Exit -eq 0 -or $r2.Exit -eq 1)) {
      Write-Host "         NOTE: keep -work on an ASCII path for this project (e.g. %TEMP%\dsh_sas_work)."
      Write-Host "         -sasuser and -sysin/-log/-print may stay inside the project (Chinese OK)."
      $r = $r2
    }
  }

  if (-not $r.HasLog) {
    Bad ("no .log produced - kernel init failed (treat as 111/112; check -sasuser/-work). exit=" + $r.Exit + ", " + $r.Secs + "s [" + $r.Tag + "]")
  } elseif ($r.Exit -eq 0 -or $r.Exit -eq 1) {
    $errs  = @(Select-String -LiteralPath $slog -Pattern '^ERROR'   -ErrorAction SilentlyContinue).Count
    $warns = @(Select-String -LiteralPath $slog -Pattern '^WARNING' -ErrorAction SilentlyContinue).Count
    if ($errs -gt 0) {
      Bad "smoke job produced $errs ERROR line(s) (exit=$($r.Exit), $($r.Secs)s) - read out\smoke.log"
    } else {
      Ok "smoke passed: exit=$($r.Exit), ERROR=0, WARNING=$warns, $($r.Secs)s [$($r.Tag)]"
    }
  } else {
    Bad "smoke failed: exit=$($r.Exit), log exists=$($r.HasLog), $($r.Secs)s"
  }
}

Write-Host ""
Write-Host "== 4. python / office libraries (DSH bundled runtime)"
$py = Join-Path $env:USERPROFILE '.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\python\python.exe'
if (-not (Test-Path -LiteralPath $py)) { $py = 'python' }
try {
  $pyv = (& $py -c "import sys;print(sys.version.split()[0])") 2>$null
  Ok "python $pyv"
} catch {
  Bad "python not runnable at $py"
}
foreach ($mod in @('pandas', 'openpyxl', 'docx', 'pptx')) {
  try {
    & $py -c "import $mod" 2>$null
    if ($LASTEXITCODE -eq 0) { Ok "import $mod" } else { Bad "missing module: $mod" }
  } catch {
    Bad "missing module: $mod"
  }
}

Write-Host ""
if ($script:fail -eq 0) {
  Write-Host "== RESULT: PASS ($ProjectDir)"
  exit 0
} else {
  Write-Host ("== RESULT: FAIL, " + $script:fail + " check(s) failed")
  exit 1
}
