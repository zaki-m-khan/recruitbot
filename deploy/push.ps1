<#
.SYNOPSIS
  Push job-radar to a VPS and run the installer. Windows to Linux.

.DESCRIPTION
  Uses the OpenSSH client and tar that ship with Windows 10/11, so there is
  nothing to install locally. Safe to re-run: the installer preserves the
  database on the server, so redeploying never re-alerts on old postings.

  NOTE: keep this file ASCII-only. Windows PowerShell 5.1 reads BOM-less .ps1
  files as ANSI, and a stray em-dash is enough to break parsing.

.EXAMPLE
  .\deploy\push.ps1 -Target root@203.0.113.10

.EXAMPLE
  .\deploy\push.ps1 -Target ubuntu@myvps -Port 2222
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$Target,

  [int]$Port = 22
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$stamp = Get-Random
$archive = Join-Path $env:TEMP "job-radar-$stamp.tar.gz"
$remoteDir = "/tmp/job-radar-$stamp"

function Step($msg) { Write-Host "`n==> $msg" -ForegroundColor Cyan }

if (-not (Test-Path (Join-Path $root '.env'))) {
  throw ".env not found in $root. The installer needs it for the Telegram token."
}

Step "Packing project"
# data/ is excluded on purpose: the server's database must survive redeploys,
# otherwise seeding restarts and every open posting looks new again.
& tar -czf $archive -C $root `
  --exclude=node_modules --exclude=data --exclude=.git `
  --exclude=.tmp --exclude='*.log' --exclude='*.tar.gz' .
if ($LASTEXITCODE -ne 0) { throw "tar failed" }
$sizeKb = [math]::Round((Get-Item $archive).Length / 1KB)
Write-Host "    $sizeKb KB"

Step "Copying to $Target"
& scp -P $Port -q $archive "${Target}:/tmp/job-radar.tar.gz"
if ($LASTEXITCODE -ne 0) { throw "scp failed. Check the host, user and your SSH key." }

Step "Installing on the server (first run takes a few minutes)"
$remoteCmd = @"
set -e
rm -rf $remoteDir && mkdir -p $remoteDir
tar -xzf /tmp/job-radar.tar.gz -C $remoteDir
sudo bash $remoteDir/deploy/install.sh
rm -rf $remoteDir /tmp/job-radar.tar.gz
"@

# No -t: forcing a TTY makes ssh print "Connection to <host> closed." on stderr,
# and PowerShell escalates native stderr into a terminating NativeCommandError —
# so a completely successful deploy reported as a failure. The remote user has
# passwordless sudo, so no TTY is needed. 2>&1 keeps remote stderr as plain
# output rather than error records.
& ssh -p $Port $Target $remoteCmd 2>&1 | ForEach-Object { "$_" }
$code = $LASTEXITCODE

Remove-Item $archive -ErrorAction SilentlyContinue

if ($code -ne 0) {
  throw "Remote install failed (exit $code). Inspect with: ssh $Target 'journalctl -u job-radar -n 50'"
}

Step "Done"
Write-Host "    Follow the live log:" -ForegroundColor Green
Write-Host "      ssh $Target 'journalctl -u job-radar -f'" -ForegroundColor Green
Write-Host "    Check status:" -ForegroundColor Green
Write-Host "      ssh $Target 'systemctl status job-radar'" -ForegroundColor Green
