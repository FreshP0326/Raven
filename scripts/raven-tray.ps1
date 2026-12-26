param()

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$projectRoot = Split-Path -Parent $PSScriptRoot
$dataDirectory = Join-Path $projectRoot "data"
$pidPath = Join-Path $dataDirectory "server.pid"
$entryServicePath = Join-Path $dataDirectory "entry-service.json"
$restartRequestPath = Join-Path $dataDirectory "restart.request"
$restartIntentPath = Join-Path $dataDirectory "restart-intent.json"
$stdoutPath = Join-Path $dataDirectory "server.stdout.log"
$stderrPath = Join-Path $dataDirectory "server.stderr.log"
$envPath = Join-Path $projectRoot ".env"

if (-not (Test-Path -LiteralPath $dataDirectory)) {
  New-Item -ItemType Directory -Path $dataDirectory | Out-Null
}

function Get-DotEnvValue {
  param([Parameter(Mandatory)][string]$Name)
  if (-not (Test-Path -LiteralPath $envPath)) { return $null }
  foreach ($line in Get-Content -LiteralPath $envPath) {
    if ($line -match "^\s*$([regex]::Escape($Name))\s*=\s*(.*)\s*$") {
      return $matches[1].Trim().Trim('"').Trim("'")
    }
  }
  return $null
}

$configuredDataDir = Get-DotEnvValue -Name "DATA_DIR"
if (-not $configuredDataDir) { $configuredDataDir = $env:DATA_DIR }
if ($configuredDataDir) {
  $dataDirectory = if ([System.IO.Path]::IsPathRooted($configuredDataDir)) {
    [System.IO.Path]::GetFullPath($configuredDataDir)
  } else {
    [System.IO.Path]::GetFullPath((Join-Path $projectRoot $configuredDataDir))
  }
  $pidPath = Join-Path $dataDirectory "server.pid"
  $entryServicePath = Join-Path $dataDirectory "entry-service.json"
  $restartRequestPath = Join-Path $dataDirectory "restart.request"
  $restartIntentPath = Join-Path $dataDirectory "restart-intent.json"
  $stdoutPath = Join-Path $dataDirectory "server.stdout.log"
  $stderrPath = Join-Path $dataDirectory "server.stderr.log"
}

function Sync-PortFromDotEnv {
  $portValue = Get-DotEnvValue -Name "PORT"
  $script:port = if ($portValue -and $portValue -match "^\d+$") { [int]$portValue } else { 4177 }
  $script:localUrl = "http://127.0.0.1:$script:port/"
  $script:publicUrl = Get-DotEnvValue -Name "PUBLIC_URL"
}

Sync-PortFromDotEnv

$createdNew = $false
$mutex = [System.Threading.Mutex]::new($true, "Local\RavenTray", [ref]$createdNew)
if (-not $createdNew) {
  # Opening the same build again must not interrupt imports or playback.
  $serverPid = Get-Content -LiteralPath $pidPath -ErrorAction SilentlyContinue
  $server = if ($serverPid -match '^\d+$') { Get-Process -Id $serverPid -ErrorAction SilentlyContinue }
  $inputs = Get-Item -LiteralPath "$projectRoot\dist-server\index.js", "$projectRoot\dist-client\index.html", $envPath -ErrorAction SilentlyContinue
  if (-not $server -or ($inputs | Where-Object { $_.LastWriteTimeUtc -gt $server.StartTime.ToUniversalTime() })) {
    Set-Content -LiteralPath $restartRequestPath -Value ([DateTimeOffset]::Now.ToUnixTimeMilliseconds()) -Encoding ascii
  }
  Start-Process -FilePath $(if ($publicUrl) { $publicUrl } else { $localUrl })
  exit 0
}
Remove-Item -LiteralPath $restartRequestPath -Force -ErrorAction SilentlyContinue

$context = [System.Windows.Forms.ApplicationContext]::new()
$notifyIcon = [System.Windows.Forms.NotifyIcon]::new()
$menu = [System.Windows.Forms.ContextMenuStrip]::new()
$serviceProcess = $null
$serviceManaged = $false
$lastServiceError = $null
$nextServiceRestartAt = [DateTime]::MinValue
$exiting = $false

$iconPath = Join-Path $PSScriptRoot "splash\raven.png"
$bitmap = [System.Drawing.Bitmap]::new($iconPath)
$notifyIcon.Icon = [System.Drawing.Icon]::FromHandle($bitmap.GetHicon())
$bitmap.Dispose()
$notifyIcon.Text = "Raven"
$notifyIcon.Visible = $true

$statusItem = [System.Windows.Forms.ToolStripMenuItem]::new("状态：正在启动")
$statusItem.Enabled = $false
$openLocalItem = [System.Windows.Forms.ToolStripMenuItem]::new("打开本机网站")
$openPublicItem = [System.Windows.Forms.ToolStripMenuItem]::new("打开公网网站")
$copyAddressItem = [System.Windows.Forms.ToolStripMenuItem]::new("复制访问地址")
$restartItem = [System.Windows.Forms.ToolStripMenuItem]::new("重新启动服务")
$openFolderItem = [System.Windows.Forms.ToolStripMenuItem]::new("打开项目文件夹")
$exitItem = [System.Windows.Forms.ToolStripMenuItem]::new("退出 Raven")

$openPublicItem.Visible = [bool]$publicUrl
$menu.Items.Add($statusItem) | Out-Null
$menu.Items.Add([System.Windows.Forms.ToolStripSeparator]::new()) | Out-Null
$menu.Items.Add($openLocalItem) | Out-Null
$menu.Items.Add($openPublicItem) | Out-Null
$menu.Items.Add($copyAddressItem) | Out-Null
$menu.Items.Add([System.Windows.Forms.ToolStripSeparator]::new()) | Out-Null
$menu.Items.Add($restartItem) | Out-Null
$menu.Items.Add($openFolderItem) | Out-Null
$menu.Items.Add([System.Windows.Forms.ToolStripSeparator]::new()) | Out-Null
$menu.Items.Add($exitItem) | Out-Null
$notifyIcon.ContextMenuStrip = $menu

function Update-ServiceStatus {
  $running = $serviceProcess -and -not $serviceProcess.HasExited
  if ($running) {
    if ($serviceManaged) {
      $ready = Test-LocalPortReady
      $statusItem.Text = if ($ready) { "状态：运行中" } else { "状态：正在启动" }
      $notifyIcon.Text = if ($ready) { "Raven - 运行中" } else { "Raven - 正在启动" }
      $restartItem.Enabled = $true
      $exitItem.Text = "退出 Raven"
      if ($ready) { $script:lastServiceError = $null }
    } else {
      $statusItem.Text = "状态：现有服务运行中"
      $notifyIcon.Text = "Raven - 现有服务运行中"
      $restartItem.Enabled = $false
      $exitItem.Text = "退出托盘"
    }
  } elseif ($lastServiceError) {
    $statusItem.Text = "状态：启动失败"
    $notifyIcon.Text = "Raven - 启动失败"
    $restartItem.Enabled = $true
    $exitItem.Text = "退出 Raven"
  } else {
    $statusItem.Text = "状态：服务已停止"
    $notifyIcon.Text = "Raven - 已停止"
    $restartItem.Enabled = $true
    $exitItem.Text = "退出 Raven"
  }
}

function Get-ListeningProcessId {
  $connections = @(Get-NetTCPConnection -LocalPort $port -ErrorAction SilentlyContinue)
  $connection = $connections | Where-Object { $_.State -eq "Listen" } | Select-Object -First 1
  if ($connection) { return [int]$connection.OwningProcess }

  if (Test-LocalPortReady) {
    foreach ($candidate in $connections | Where-Object { -not $_.State -and $_.OwningProcess -gt 0 }) {
      if (Get-ViewerProcessKind -ProcessId ([int]$candidate.OwningProcess)) {
        return [int]$candidate.OwningProcess
      }
    }
  }
  return $null
}

function Test-LocalPortReady {
  param([int]$TimeoutMilliseconds = 200)
  $client = [System.Net.Sockets.TcpClient]::new()
  try {
    $connectTask = $client.ConnectAsync("127.0.0.1", $port)
    if (-not $connectTask.Wait($TimeoutMilliseconds)) { return $false }
    return $client.Connected
  } catch {
    return $false
  } finally {
    $client.Dispose()
  }
}

function Get-ViewerProcessKind {
  param([Parameter(Mandatory)][int]$ProcessId)
  $processInfo = Get-CimInstance Win32_Process -Filter "ProcessId = $ProcessId" -ErrorAction SilentlyContinue
  if (-not $processInfo) { return $null }
  $commandLine = [string]$processInfo.CommandLine
  if ($commandLine -match "dist-server[\\/]index\.js") { return "production" }
  if ($commandLine -match "src[\\/]server[\\/]index\.ts") { return "development" }
  return $null
}

function Test-EntryOwnedViewerService {
  param([Parameter(Mandatory)][int]$ProcessId)
  if (-not (Test-Path -LiteralPath $entryServicePath)) { return $false }
  try {
    $owner = Get-Content -LiteralPath $entryServicePath -Raw | ConvertFrom-Json
    return ([int]$owner.pid -eq $ProcessId) -and ($owner.owner -in @("cli", "desktop"))
  } catch {
    return $false
  }
}

function Wait-ForPortRelease {
  param([int]$TimeoutMilliseconds = 5000)
  $stopwatch = [Diagnostics.Stopwatch]::StartNew()
  while ($stopwatch.ElapsedMilliseconds -lt $TimeoutMilliseconds) {
    if ($null -eq (Get-ListeningProcessId)) { return $true }
    Start-Sleep -Milliseconds 100
  }
  return $null -eq (Get-ListeningProcessId)
}

function Attach-ExistingViewerService {
  $portReady = Test-LocalPortReady
  $ownerId = if ($portReady) { Get-ListeningProcessId } else { $null }
  if ($null -eq $ownerId -and (Test-Path -LiteralPath $pidPath)) {
    $savedPid = 0
    if ([int]::TryParse((Get-Content -LiteralPath $pidPath -Raw).Trim(), [ref]$savedPid) -and
      (Get-ViewerProcessKind -ProcessId $savedPid) -eq "production" -and
      (Get-Process -Id $savedPid -ErrorAction SilentlyContinue)) {
      if (-not $portReady) {
        $script:serviceProcess = Get-Process -Id $savedPid -ErrorAction Stop
        $script:serviceManaged = -not (Test-EntryOwnedViewerService -ProcessId $savedPid)
        $script:lastServiceError = $null
        Update-ServiceStatus
        return $true
      }
      $ownerId = $savedPid
    } elseif (-not $portReady) {
      Remove-Item -LiteralPath $pidPath -Force -ErrorAction SilentlyContinue
    }
  }
  if ($null -eq $ownerId) { return $false }
  $processKind = Get-ViewerProcessKind -ProcessId $ownerId
  if (-not $processKind) {
    throw "端口 $port 已被其他程序占用（PID $ownerId）"
  }
  $process = Get-Process -Id $ownerId -ErrorAction Stop
  $script:serviceProcess = $process
  $script:serviceManaged = ($processKind -eq "production") -and -not (Test-EntryOwnedViewerService -ProcessId $ownerId)
  $script:lastServiceError = $null
  if ($serviceManaged) {
    Set-Content -LiteralPath $pidPath -Value $ownerId -Encoding ascii
  } else {
    Remove-Item -LiteralPath $pidPath -Force -ErrorAction SilentlyContinue
  }
  Update-ServiceStatus
  return $true
}

function Stop-ViewerService {
  if ($serviceProcess -and -not $serviceManaged) {
    $script:serviceProcess = $null
    $script:lastServiceError = $null
    Update-ServiceStatus
    return
  }
  $targetProcess = $serviceProcess
  if (-not $targetProcess -or $targetProcess.HasExited) {
    $ownerId = Get-ListeningProcessId
    if ($null -ne $ownerId -and (Get-ViewerProcessKind -ProcessId $ownerId) -eq "production") {
      $targetProcess = Get-Process -Id $ownerId -ErrorAction SilentlyContinue
    }
  }
  if ($targetProcess -and -not $targetProcess.HasExited) {
    # Kill the entire process tree (/T) so forked VaultReadPool child processes release stdout/stderr handles immediately
    try { & taskkill.exe /PID $targetProcess.Id /T /F 2>$null | Out-Null } catch {}
    Stop-Process -Id $targetProcess.Id -Force -ErrorAction SilentlyContinue
    $targetProcess.WaitForExit(3000) | Out-Null
  }
  if (-not (Wait-ForPortRelease)) {
    throw "服务进程已停止，但端口 $port 未能及时释放"
  }
  $script:serviceProcess = $null
  $script:serviceManaged = $false
  $script:lastServiceError = $null
  Remove-Item -LiteralPath $pidPath -Force -ErrorAction SilentlyContinue
  Update-ServiceStatus
}

function Start-ViewerService {
  if ($serviceProcess) { Stop-ViewerService }
  # Re-read PORT & PUBLIC_URL from .env so port changes applied before exit 75 take effect immediately!
  Sync-PortFromDotEnv
  if (Test-LocalPortReady) {
    $existingOwner = Get-ListeningProcessId
    if ($null -ne $existingOwner) {
      throw "端口 $port 仍被进程 $existingOwner 占用，未启动重复服务"
    }
    throw "端口 $port 已被占用，未启动重复服务"
  }
  $nodeCommand = Get-Command node.exe -ErrorAction Stop
  if (-not $env:UV_THREADPOOL_SIZE) {
    $env:UV_THREADPOOL_SIZE = "32"
  }
  # Brief retry in case an exiting process (e.g. exit 75 library switch) is still flushing stdout/stderr handles
  for ($attempt = 0; $attempt -lt 6; $attempt++) {
    Remove-Item -LiteralPath $stdoutPath, $stderrPath -Force -ErrorAction SilentlyContinue
    if (-not (Test-Path -LiteralPath $stdoutPath) -and -not (Test-Path -LiteralPath $stderrPath)) { break }
    Start-Sleep -Milliseconds 250
  }
  $newProcess = Start-Process `
    -FilePath $nodeCommand.Source `
    -ArgumentList "dist-server/index.js" `
    -WorkingDirectory $projectRoot `
    -WindowStyle Hidden `
    -RedirectStandardOutput $stdoutPath `
    -RedirectStandardError $stderrPath `
    -PassThru
  $script:serviceProcess = $newProcess
  $script:serviceManaged = $true
  $script:lastServiceError = $null
  Set-Content -LiteralPath $pidPath -Value $newProcess.Id -Encoding ascii
  Update-ServiceStatus
}

function Show-ServiceError {
  param([Parameter(Mandatory)][System.Exception]$Error)
  $script:lastServiceError = $Error.Message
  try {
    $ts = [DateTime]::Now.ToString("yyyy-MM-dd HH:mm:ss")
    Add-Content -LiteralPath (Join-Path $dataDirectory "tray-error.log") -Value "[$ts] $($Error.Message)" -Encoding utf8 -ErrorAction SilentlyContinue
  } catch {}
  Update-ServiceStatus
  $notifyIcon.ShowBalloonTip(4000, "Raven 启动失败", $Error.Message, [System.Windows.Forms.ToolTipIcon]::Error)
}

$openLocalItem.add_Click({ Start-Process -FilePath $localUrl })
$openPublicItem.add_Click({ if ($publicUrl) { Start-Process -FilePath $publicUrl } })
$copyAddressItem.add_Click({
  [System.Windows.Forms.Clipboard]::SetText($(if ($publicUrl) { $publicUrl } else { $localUrl }))
  $notifyIcon.ShowBalloonTip(1200, "Raven", "访问地址已复制", [System.Windows.Forms.ToolTipIcon]::Info)
})
$restartItem.add_Click({
  try {
    Start-ViewerService
    $notifyIcon.ShowBalloonTip(1500, "Raven", "服务正在重新启动", [System.Windows.Forms.ToolTipIcon]::Info)
  } catch {
    Show-ServiceError -Error $_.Exception
  }
})
$openFolderItem.add_Click({ Start-Process -FilePath "explorer.exe" -ArgumentList $projectRoot })
$exitItem.add_Click({
  $script:exiting = $true
  Stop-ViewerService
  $notifyIcon.Visible = $false
  $context.ExitThread()
})
$notifyIcon.add_DoubleClick({ Start-Process -FilePath $(if ($publicUrl) { $publicUrl } else { $localUrl }) })

$monitor = [System.Windows.Forms.Timer]::new()
$monitor.Interval = 1500
$monitor.add_Tick({
  if ($exiting) { return }
  try {
    if ($serviceProcess -and $serviceManaged -and $serviceProcess.HasExited -and $serviceProcess.ExitCode -eq 75) {
      $script:serviceProcess = $null
      $restartKind = "restore"
      if (Test-Path -LiteralPath $restartIntentPath) {
        try {
          $restartKind = (Get-Content -LiteralPath $restartIntentPath -Raw | ConvertFrom-Json).kind
        } catch {
          $restartKind = "restart"
        }
        Remove-Item -LiteralPath $restartIntentPath -Force -ErrorAction SilentlyContinue
      }
      try {
        Start-ViewerService
        $restartMessage = if ($restartKind -eq "library-switch") { "素材库切换完成，服务正在启动" } elseif ($restartKind -eq "port-change") { "服务端口已切换至 $port，服务正在启动" } elseif ($restartKind -eq "restore") { "索引数据库恢复完成，服务正在启动" } else { "配置已应用，服务正在启动" }
        $notifyIcon.ShowBalloonTip(1800, "Raven", $restartMessage, [System.Windows.Forms.ToolTipIcon]::Info)
      } catch {
        $script:serviceManaged = $true
        $script:nextServiceRestartAt = [DateTime]::Now.AddSeconds(5)
        Show-ServiceError -Error $_.Exception
      }
    } elseif ($serviceManaged -and ((-not $serviceProcess) -or $serviceProcess.HasExited) -and [DateTime]::Now -ge $nextServiceRestartAt) {
      $exitCode = if ($serviceProcess) { $serviceProcess.ExitCode } else { -1 }
      $script:serviceProcess = $null
      $script:nextServiceRestartAt = [DateTime]::Now.AddSeconds(10)
      try {
        Start-ViewerService
        $notifyIcon.ShowBalloonTip(1800, "Raven", "服务异常退出（代码 $exitCode），正在自动重启", [System.Windows.Forms.ToolTipIcon]::Warning)
      } catch {
        $script:serviceManaged = $true
        Show-ServiceError -Error $_.Exception
      }
    } elseif (Test-Path -LiteralPath $restartRequestPath) {
      Remove-Item -LiteralPath $restartRequestPath -Force -ErrorAction SilentlyContinue
      try {
        Start-ViewerService
        $notifyIcon.ShowBalloonTip(1500, "Raven", "新版本已应用，服务正在启动", [System.Windows.Forms.ToolTipIcon]::Info)
      } catch {
        $script:serviceManaged = $true
        $script:nextServiceRestartAt = [DateTime]::Now.AddSeconds(3)
        Show-ServiceError -Error $_.Exception
      }
    } else {
      Update-ServiceStatus
    }
  } catch {
    Show-ServiceError -Error $_.Exception
  }
})
$monitor.Start()

try {
  try {
    if (-not (Attach-ExistingViewerService)) { Start-ViewerService }
  } catch {
    Show-ServiceError -Error $_.Exception
  }
  if ($serviceProcess -and -not $serviceProcess.HasExited) {
    $address = if ($publicUrl) { $publicUrl } else { $localUrl }
    $ready = $serviceManaged -and (Test-LocalPortReady)
    $startedMessage = if ($serviceManaged -and $ready) { "双击图标打开 $address，右键可退出服务。" } elseif ($serviceManaged) { "服务正在启动，稍后可访问 $address，右键可退出服务。" } else { "已连接现有服务，双击图标打开 $address。" }
    $notifyIcon.ShowBalloonTip(2200, "Raven 已启动", $startedMessage, [System.Windows.Forms.ToolTipIcon]::Info)
  }
  [System.Windows.Forms.Application]::Run($context)
} finally {
  $monitor.Stop()
  $monitor.Dispose()
  if (-not $exiting) { Stop-ViewerService }
  $notifyIcon.Visible = $false
  $notifyIcon.Dispose()
  $menu.Dispose()
  $mutex.ReleaseMutex()
  $mutex.Dispose()
}
