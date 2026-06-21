$ErrorActionPreference = "Stop"

$repo = Split-Path -Parent $MyInvocation.MyCommand.Path
$bundledNode = Join-Path $env:USERPROFILE ".cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe"
$node = if (Test-Path $bundledNode) { $bundledNode } else { "node" }
$port = 9222
$loginUrl = "https://cricclubs.com/LPCL/login.do?clubId=1089463"
$dashboardUrl = "http://127.0.0.1:4173/"

function Test-Port($portNumber) {
  try {
    $client = New-Object Net.Sockets.TcpClient
    $client.Connect("127.0.0.1", $portNumber)
    $client.Close()
    return $true
  } catch {
    return $false
  }
}

Set-Location $repo

if (-not (Test-Port $port)) {
  $profile = Join-Path $env:TEMP "codex-cricclubs-lpcl-chrome-profile"
  New-Item -ItemType Directory -Force -Path $profile | Out-Null
  $chrome = "C:\Program Files\Google\Chrome\Application\chrome.exe"
  if (-not (Test-Path $chrome)) {
    $chrome = "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
  }
  Start-Process -FilePath $chrome -ArgumentList @(
    "--remote-debugging-port=$port",
    "--user-data-dir=$profile",
    "--new-window",
    $loginUrl
  )
  Write-Host "Log in to LPCL in the browser window that opened, then return here."
  Read-Host "Press Enter after login"
}

& $node "scripts\refresh.mjs" "--port=$port"

Start-Process $dashboardUrl
& $node "scripts\server.mjs"
