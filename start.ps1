$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $Root

$EnvPath = Join-Path $Root '.env'
$BinDir = Join-Path $Root 'bin'
$DataDir = Join-Path $Root 'data'
$NodeModulesDir = Join-Path $Root 'node_modules'
$FfmpegExe = Join-Path $NodeModulesDir 'ffmpeg-static\ffmpeg.exe'
$FfmpegInstaller = Join-Path $NodeModulesDir 'ffmpeg-static\install.js'
$CloudflaredPath = Join-Path $BinDir 'cloudflared.exe'
$IndexScript = Join-Path $Root 'src\index.js'

if (-not (Get-Command 'node' -ErrorAction SilentlyContinue)) {
  Write-Host ''
  Write-Host 'Node.js is required to run Jukebox Bot (free 1-minute install).' -ForegroundColor Yellow
  Write-Host 'Download the LTS version from: https://nodejs.org' -ForegroundColor Cyan
  Write-Host ''
  $open = Read-Host 'Open https://nodejs.org in your browser now? (Y/N)'
  if ($open -match '^[Yy]') {
    Start-Process 'https://nodejs.org'
  }
  Write-Host 'After installing Node.js, close this window and double-click Start Jukebox.bat again.'
  exit 1
}

New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
New-Item -ItemType Directory -Force -Path $DataDir | Out-Null

if (-not (Test-Path $NodeModulesDir)) {
  Write-Host ''
  Write-Host 'First-time setup: installing Jukebox packages (~15 seconds)...' -ForegroundColor Cyan
  & npm install
  if ($LASTEXITCODE -ne 0) {
    Write-Host 'Package install failed. Check your internet connection and try again.' -ForegroundColor Red
    exit 1
  }
}

if (-not (Test-Path $FfmpegExe) -and (Test-Path $FfmpegInstaller)) {
  Write-Host 'Finishing audio engine setup (ffmpeg)...' -ForegroundColor Cyan
  & node $FfmpegInstaller
}

try {
  Get-Process -Name 'cloudflared' -ErrorAction SilentlyContinue | Where-Object {
    $_.Path -eq $CloudflaredPath
  } | Stop-Process -Force -ErrorAction SilentlyContinue
} catch {}

try {
  Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue | Where-Object {
    $_.CommandLine -and $_.CommandLine.Contains($IndexScript)
  } | ForEach-Object {
    Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
  }
} catch {}

Start-Sleep -Milliseconds 300

$Token = ''
$Port = '3456'
$ConfiguredPublicUrl = ''

if (Test-Path $EnvPath) {
  foreach ($line in Get-Content $EnvPath) {
    if ($line -match '^DISCORD_TOKEN=(.*)$') { $Token = $Matches[1].Trim() }
    if ($line -match '^PORT=(.*)$' -and $Matches[1].Trim()) { $Port = $Matches[1].Trim() }
    if ($line -match '^PUBLIC_URL=(.*)$' -and $Matches[1].Trim()) { $ConfiguredPublicUrl = $Matches[1].Trim() }
  }
}

if (-not $Token) {
  Write-Host ''
  Write-Host '=== First-Time Jukebox Setup ===' -ForegroundColor Cyan
  Write-Host '1. Create a bot at: https://discord.com/developers/applications'
  Write-Host '2. Go to Bot -> Reset Token -> Copy'
  Write-Host '3. Go to OAuth2 -> URL Generator -> check bot + applications.commands'
  Write-Host '   Permissions: View Channels, Send Messages, Manage Messages, Embed Links, Connect, Speak'
  Write-Host '4. Open the Generated URL to add the bot to your server'
  Write-Host ''
  Write-Host 'Paste your Discord Bot Token below and press Enter:'
  Write-Host '(Saved locally in .env so you only do this once.)'
  Write-Host ''
  $Token = (Read-Host 'Discord Bot Token').Trim()
  if (-not $Token) {
    Write-Host 'No token entered. Exiting.' -ForegroundColor Red
    exit 1
  }
  @(
    "DISCORD_TOKEN=$Token"
    "PORT=$Port"
    "PUBLIC_URL=$ConfiguredPublicUrl"
  ) | Set-Content -Path $EnvPath -Encoding UTF8
  Write-Host 'Saved token to .env!' -ForegroundColor Green
}

$TunnelProc = $null
$PublicUrl = $ConfiguredPublicUrl

if (-not $PublicUrl) {
  if (-not (Test-Path $CloudflaredPath)) {
    Write-Host 'Downloading Cloudflare Tunnel helper (one-time)...' -ForegroundColor Cyan
    try {
      Invoke-WebRequest -Uri 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe' -OutFile $CloudflaredPath -UseBasicParsing
    } catch {
      Write-Host 'Could not download cloudflared; falling back to localhost only.' -ForegroundColor Yellow
    }
  }

  if (Test-Path $CloudflaredPath) {
    Get-ChildItem -Path $DataDir -Filter 'tunnel*.log' -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
    $TunnelLog = Join-Path $DataDir ("tunnel-" + (Get-Date -Format 'yyyyMMdd-HHmmss') + ".log")
    Write-Host 'Starting secure HTTPS tunnel for your Discord server...' -ForegroundColor Cyan
    $TunnelProc = Start-Process -FilePath $CloudflaredPath -ArgumentList @('tunnel', '--url', "http://localhost:$Port", '--no-autoupdate') -RedirectStandardError $TunnelLog -WindowStyle Hidden -PassThru

    for ($i = 0; $i -lt 30; $i++) {
      Start-Sleep -Milliseconds 500
      if (Test-Path $TunnelLog) {
        $content = Get-Content $TunnelLog -Raw -ErrorAction SilentlyContinue
        if ($content -match 'https://[a-z0-9-]+\.trycloudflare\.com') {
          $PublicUrl = $Matches[0]
          break
        }
      }
    }
  }
}

if (-not $PublicUrl) {
  $PublicUrl = "http://localhost:$Port"
  Write-Host "Running in local mode: $PublicUrl" -ForegroundColor Yellow
} else {
  Write-Host "Public Jukebox URL: $PublicUrl" -ForegroundColor Green
}

$env:PUBLIC_URL = $PublicUrl
$env:PORT = $Port

try {
  Write-Host ''
  Write-Host 'Starting Jukebox Bot... Keep this window open while using the bot.' -ForegroundColor Cyan
  Write-Host ''
  & node $IndexScript
} finally {
  if ($TunnelProc -and -not $TunnelProc.HasExited) {
    try { Stop-Process -Id $TunnelProc.Id -Force } catch {}
  }
}
