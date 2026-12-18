<#
Home PC fallback for Live trading (the Mumbai server is the preferred option).

Needs a static public IP from your internet provider, whitelisted on the FYERS trading app. Sets
the terminal's settings as user environment variables, then registers the 09:00 weekday auto-start
(scripts/install-autostart.ps1). The settings take effect in new windows and at the next auto-start.

    powershell -ExecutionPolicy Bypass -File deploy\windows\setup-home-live.ps1 -StaticIp 203.0.113.10 -AppId XXXXXXXXXX-200
    powershell -ExecutionPolicy Bypass -File deploy\windows\setup-home-live.ps1 -Remove    # back to data + paper

-NoSleep also stops the PC sleeping on mains power (a sleeping PC sends no exits and no square-off).
#>
param(
  [string]$StaticIp,
  [string]$AppId,
  [int]$Port = 4174,
  [string]$SquareOff = '15:15',
  [switch]$NoSleep,
  [switch]$Remove
)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path

if ($Remove) {
  foreach ($name in 'TERMINAL_TRADING_MODE', 'TERMINAL_STATIC_IP', 'TERMINAL_LIVE_SQUARE_OFF') {
    [Environment]::SetEnvironmentVariable($name, $null, 'User')
  }
  Write-Output 'Live settings removed: the terminal starts in Normal / Paper mode from the next start.'
  Write-Output 'If FYERS_APP_ID was changed to the trading app, set it back to your data app if you want to.'
  return
}

if (-not $StaticIp) { throw 'Give -StaticIp: the static public IP whitelisted on the FYERS trading app.' }
if (-not $AppId) { $AppId = [Environment]::GetEnvironmentVariable('FYERS_APP_ID', 'User') }
if (-not $AppId -or -not $AppId.EndsWith('200')) {
  throw 'Give -AppId: the FYERS trading app ID, which ends in -200 (only app type 200 can place orders).'
}
if (-not [Environment]::GetEnvironmentVariable('FYERS_SECRET_ID', 'User')) {
  Write-Warning 'FYERS_SECRET_ID is not set for this user: set it to the trading app''s secret with'
  Write-Warning "  [Environment]::SetEnvironmentVariable('FYERS_SECRET_ID', '<secret>', 'User')"
}

[Environment]::SetEnvironmentVariable('FYERS_APP_ID', $AppId, 'User')
[Environment]::SetEnvironmentVariable('TERMINAL_TRADING_MODE', 'live', 'User')
[Environment]::SetEnvironmentVariable('TERMINAL_STATIC_IP', $StaticIp, 'User')
[Environment]::SetEnvironmentVariable('TERMINAL_LIVE_SQUARE_OFF', $SquareOff, 'User')
if ($Port -ne 4174) { [Environment]::SetEnvironmentVariable('TERMINAL_PORT', "$Port", 'User') }

if ($NoSleep) {
  powercfg /change standby-timeout-ac 0
  powercfg /change hibernate-timeout-ac 0
  Write-Output 'Sleep and hibernate on mains power: off.'
}

& (Join-Path $root 'scripts\install-autostart.ps1')

Write-Output ''
Write-Output "Save this redirect URL on the FYERS trading app: http://127.0.0.1:$Port/api/auth/callback"
Write-Output 'Then, in a NEW PowerShell window (so it sees the settings):'
Write-Output "  python `"$root\deploy\preflight.py`""
Write-Output 'Stop the running collector before the preflight; it checks that the port is free.'
