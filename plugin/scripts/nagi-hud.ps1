param(
  [string]$RuntimeDir = (Join-Path $env:USERPROFILE ".agents\nagi-team-runtime"),
  [string]$ConfigPath = (Join-Path $env:USERPROFILE ".agents\team-config.json")
)

$ErrorActionPreference = "SilentlyContinue"
Add-Type -AssemblyName PresentationFramework
Add-Type -AssemblyName PresentationCore
Add-Type -AssemblyName WindowsBase

$posFile = Join-Path $RuntimeDir "hud-pos.json"
$pidFile = Join-Path $RuntimeDir "hud.pid.json"
$snapFile = Join-Path $RuntimeDir "hud-snapshot.json"
$activeDir = Join-Path $RuntimeDir "active-runs"
$tracesFile = Join-Path $RuntimeDir "dispatch-traces.json"
$ledgerFile = Join-Path $RuntimeDir "usage-ledger.json"

function Format-Tok([double]$n) {
  if ($n -ge 1000000) { return ("{0:N2}M" -f ($n / 1000000.0)) }
  if ($n -ge 1000) { return ("{0:N1}K" -f ($n / 1000.0)) }
  return ([int]$n).ToString()
}

function Test-PidAlive([int]$p) {
  if ($p -le 0) { return $false }
  return $null -ne (Get-Process -Id $p -ErrorAction SilentlyContinue)
}

function Read-JsonSafe([string]$fp) {
  if (-not (Test-Path $fp)) { return $null }
  try {
    $raw = [System.IO.File]::ReadAllText($fp, [System.Text.Encoding]::UTF8)
    if ([string]::IsNullOrWhiteSpace($raw)) { return $null }
    return ($raw | ConvertFrom-Json)
  } catch {
    return $null
  }
}

function Get-LiveHudState {
  $cfg = Read-JsonSafe $ConfigPath
  $snap = Read-JsonSafe $snapFile
  $tracesDoc = Read-JsonSafe $tracesFile
  $ledger = Read-JsonSafe $ledgerFile

  $enabled = if ($null -ne $cfg) { [bool]$cfg.enabled } elseif ($null -ne $snap) { [bool]$snap.enabled } else { $true }
  $draining = if ($null -ne $cfg -and $null -ne $cfg.draining) { [bool]$cfg.draining } else { $false }
  $budget = if ($null -ne $cfg -and $cfg.budgetMode) { [string]$cfg.budgetMode } else { "all" }

  # Scan live active-runs/*.json directly so HUD is live even when Control Panel is closed
  $runs = @()
  if (Test-Path $activeDir) {
    $nowUtc = [DateTime]::UtcNow
    foreach ($f in (Get-ChildItem -Path $activeDir -Filter "*.json" -File -ErrorAction SilentlyContinue)) {
      $r = Read-JsonSafe $f.FullName
      if ($null -eq $r) { continue }
      $alive = $false
      if ($r.wrapperPid) { $alive = Test-PidAlive ([int]$r.wrapperPid) }
      if (-not $alive -and $r.childPid) { $alive = Test-PidAlive ([int]$r.childPid) }
      if (-not $alive) { continue }
      $elapsed = 0
      try {
        $started = [DateTime]::Parse($r.startedAt).ToUniversalTime()
        $elapsed = [Math]::Max(0, [int][Math]::Floor(($nowUtc - $started).TotalSeconds))
      } catch {}
      $mName = [string]($r.model)
      if ([string]::IsNullOrWhiteSpace($mName)) { $mName = [string]$r.route }
      $mName = $mName -replace '^(our-free-model|codex|codebuddy)/', ''
      $runs += [PSCustomObject]@{
        RunId = [string]$r.runId
        Model = $mName
        Label = [string]$r.taskLabel
        Phase = [string]$r.phase
        Elapsed = $elapsed
      }
    }
  }

  $codexRem = if ($null -ne $snap -and $null -ne $snap.codex5hRem) { "$($snap.codex5hRem)%" } else { "--" }
  $cbToday = if ($null -ne $snap -and $null -ne $snap.cbTodayCalls) { [int]$snap.cbTodayCalls } else { 0 }
  $ofmStr = if ($null -ne $snap -and $null -ne $snap.ofmTotal) { "$($snap.ofmReady)/$($snap.ofmTotal)" } else { "--" }

  # Today net saved AG tokens & turns
  $todayKey = (Get-Date).ToUniversalTime().ToString("yyyy-MM-dd")
  $todayTok = 0
  $todayTurns = 0
  if ($null -ne $ledger -and $null -ne $ledger.dailySavedAgTokens -and $null -ne $ledger.dailySavedAgTokens.$todayKey) {
    $saved = [double]$ledger.dailySavedAgTokens.$todayKey
    $agLoss = if ($null -ne $ledger.dailyAgLossTokens -and $null -ne $ledger.dailyAgLossTokens.$todayKey) { [double]$ledger.dailyAgLossTokens.$todayKey } else { 0.0 }
    $todayTok = [Math]::Max(0.0, $saved - $agLoss)
  } elseif ($null -ne $snap -and $null -ne $snap.todaySavedAgTokens) {
    $todayTok = [double]$snap.todaySavedAgTokens
  }
  if ($null -ne $ledger -and $null -ne $ledger.dailySavedAgTurns -and $null -ne $ledger.dailySavedAgTurns.$todayKey) {
    $todayTurns = [int]$ledger.dailySavedAgTurns.$todayKey
  } elseif ($null -ne $snap -and $null -ne $snap.todaySavedAgTurns) {
    $todayTurns = [int]$snap.todaySavedAgTurns
  }

  # Latest run savings (prefer latest trace with savings, fallback to hud-snapshot)
  $lastCost = "暂无记录"
  $lastSaved = ""
  $sv = $null
  $latestTrace = $null
  if ($null -ne $tracesDoc -and $null -ne $tracesDoc.traces) {
    foreach ($t in $tracesDoc.traces) {
      if ($null -ne $t.savings) { $latestTrace = $t; break }
    }
  }
  if ($null -ne $latestTrace) {
    $sv = $latestTrace.savings
  } elseif ($null -ne $snap -and $null -ne $snap.latestRunSavings) {
    $sv = $snap.latestRunSavings
  }
  if ($null -ne $sv) {
    $lastCost = [string]$sv.subagentCostLabel
    $runFailed = $sv.ok -eq $false -or ($null -eq $sv.ok -and $latestTrace.ok -eq $false)
    if ($runFailed -and $sv.wastedChannelSummary) {
      $lastSaved = "损耗 $($sv.wastedChannelSummary)"
    } else {
      $netSaved = if ($null -ne $sv.netSavedAgTokens) { $sv.netSavedAgTokens } else { $sv.savedAgTokens }
      $lastSaved = "净省 AG $(Format-Tok ([double]$netSaved)) tok (~$($sv.savedAgTurns)轮)"
    }
  }

  return [PSCustomObject]@{
    Enabled = $enabled
    Draining = $draining
    Budget = $budget
    Runs = $runs
    CodexRem = $codexRem
    CbToday = $cbToday
    OfmStr = $ofmStr
    TodayTok = $todayTok
    TodayTurns = $todayTurns
    LastCost = $lastCost
    LastSaved = $lastSaved
  }
}

[xml]$xaml = @'
<Window
  xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
  xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
  Title="Nagi Team HUD"
  SizeToContent="WidthAndHeight"
  WindowStyle="None"
  AllowsTransparency="True"
  Background="Transparent"
  Topmost="True"
  ShowInTaskbar="False"
  ResizeMode="NoResize">

  <Border x:Name="RootCard" Background="#EC141821" BorderBrush="#35FFFFFF" BorderThickness="1" CornerRadius="14" Padding="10,7,10,7" SnapsToDevicePixels="True">
    <Border.Effect>
      <DropShadowEffect Color="#000000" BlurRadius="14" ShadowDepth="2" Opacity="0.45"/>
    </Border.Effect>

    <StackPanel>
      <!-- Mini Pill / Header Row (Always visible) -->
      <Grid MinWidth="175">
        <Grid.ColumnDefinitions>
          <ColumnDefinition Width="Auto"/>
          <ColumnDefinition Width="*"/>
          <ColumnDefinition Width="Auto"/>
        </Grid.ColumnDefinitions>

        <StackPanel Grid.Column="0" Orientation="Horizontal" VerticalAlignment="Center">
          <Ellipse x:Name="StatusDot" Width="8" Height="8" Fill="#34D399" Margin="0,0,7,0"/>
          <TextBlock x:Name="LblBrand" Text="Nagi" Foreground="#EEF1F6" FontFamily="Segoe UI" FontWeight="SemiBold" FontSize="12" VerticalAlignment="Center"/>
          <Border x:Name="RunBadge" Background="#264F9CFF" CornerRadius="8" Padding="6,1,6,1" Margin="6,0,0,0">
            <TextBlock x:Name="LblRunCount" Text="空闲" Foreground="#7CB8FF" FontFamily="Segoe UI" FontSize="10.5" FontWeight="SemiBold"/>
          </Border>
        </StackPanel>

        <TextBlock x:Name="LblMiniQuota" Grid.Column="1" Text="CX --" Foreground="#9AA4B5" FontFamily="Consolas" FontSize="10.5"
                   VerticalAlignment="Center" HorizontalAlignment="Right" Margin="8,0,6,0"/>

        <StackPanel Grid.Column="2" Orientation="Horizontal" VerticalAlignment="Center">
          <Button x:Name="BtnToggleMaster" Content="开" Width="26" Height="20" Margin="0,0,3,0"
                  Background="#2234D399" Foreground="#34D399" BorderThickness="0" FontSize="10.5" FontWeight="SemiBold" Cursor="Hand"/>
          <Button x:Name="BtnExpand" Content="▾" Width="20" Height="20" Margin="0,0,2,0"
                  Background="Transparent" Foreground="#9AA4B5" BorderThickness="0" FontSize="12" Cursor="Hand"/>
          <Button x:Name="BtnClose" Content="×" Width="20" Height="20"
                  Background="Transparent" Foreground="#6D7789" BorderThickness="0" FontSize="13" Cursor="Hand"/>
        </StackPanel>
      </Grid>

      <!-- Expanded Detail Section -->
      <StackPanel x:Name="DetailPanel" Visibility="Collapsed" Width="288" Margin="0,8,0,2">
        <Border Height="1" Background="#1AFFFFFF" Margin="0,0,0,7"/>

        <!-- Quotas Row -->
        <Grid Margin="0,0,0,7">
          <Grid.ColumnDefinitions>
            <ColumnDefinition Width="*"/>
            <ColumnDefinition Width="*"/>
            <ColumnDefinition Width="*"/>
          </Grid.ColumnDefinitions>
          <Border Grid.Column="0" Background="#16FFFFFF" CornerRadius="7" Padding="7,4,7,4" Margin="0,0,4,0">
            <StackPanel>
              <TextBlock Text="Codex 5h" Foreground="#8A94A6" FontSize="9.5"/>
              <TextBlock x:Name="LblCodex" Text="--" Foreground="#EEF1F6" FontFamily="Consolas" FontWeight="Bold" FontSize="12"/>
            </StackPanel>
          </Border>
          <Border Grid.Column="1" Background="#16FFFFFF" CornerRadius="7" Padding="7,4,7,4" Margin="2,0,2,0">
            <StackPanel>
              <TextBlock Text="CB 今日" Foreground="#8A94A6" FontSize="9.5"/>
              <TextBlock x:Name="LblCb" Text="0 次" Foreground="#EEF1F6" FontFamily="Consolas" FontWeight="Bold" FontSize="12"/>
            </StackPanel>
          </Border>
          <Border Grid.Column="2" Background="#16FFFFFF" CornerRadius="7" Padding="7,4,7,4" Margin="4,0,0,0">
            <StackPanel>
              <TextBlock Text="OFM 就绪" Foreground="#8A94A6" FontSize="9.5"/>
              <TextBlock x:Name="LblOfm" Text="--" Foreground="#EEF1F6" FontFamily="Consolas" FontWeight="Bold" FontSize="12"/>
            </StackPanel>
          </Border>
        </Grid>

        <!-- Savings Box (Item #6) -->
        <Border Background="#1A34D399" BorderBrush="#3334D399" BorderThickness="1" CornerRadius="8" Padding="8,5,8,5" Margin="0,0,0,7">
          <StackPanel>
            <TextBlock x:Name="LblLastRun" Text="最近调用：暂无记录" Foreground="#D1FAE5" FontSize="10.5" TextTrimming="CharacterEllipsis"/>
            <TextBlock x:Name="LblTodaySaved" Text="今日累计：省 AG 0 tok (~0轮)" Foreground="#34D399" FontFamily="Consolas" FontWeight="SemiBold" FontSize="10.5" Margin="0,2,0,0"/>
          </StackPanel>
        </Border>

        <!-- Concurrent Running Tasks List (Item #1) -->
        <TextBlock x:Name="LblTasksHeader" Text="在跑子任务 (0)" Foreground="#8A94A6" FontSize="10" FontWeight="SemiBold" Margin="0,0,0,4"/>
        <ScrollViewer MaxHeight="128" VerticalScrollBarVisibility="Auto">
          <StackPanel x:Name="RunsContainer"/>
        </ScrollViewer>
      </StackPanel>
    </StackPanel>
  </Border>
</Window>
'@

$reader = New-Object System.Xml.XmlNodeReader $xaml
$window = [Windows.Markup.XamlReader]::Load($reader)

$statusDot = $window.FindName("StatusDot")
$runBadge = $window.FindName("RunBadge")
$lblRunCount = $window.FindName("LblRunCount")
$lblMiniQuota = $window.FindName("LblMiniQuota")
$btnToggleMaster = $window.FindName("BtnToggleMaster")
$btnExpand = $window.FindName("BtnExpand")
$btnClose = $window.FindName("BtnClose")
$detailPanel = $window.FindName("DetailPanel")
$lblCodex = $window.FindName("LblCodex")
$lblCb = $window.FindName("LblCb")
$lblOfm = $window.FindName("LblOfm")
$lblLastRun = $window.FindName("LblLastRun")
$lblTodaySaved = $window.FindName("LblTodaySaved")
$lblTasksHeader = $window.FindName("LblTasksHeader")
$runsContainer = $window.FindName("RunsContainer")

$script:isExpanded = $false
$savedPos = Read-JsonSafe $posFile
$workArea = [System.Windows.SystemParameters]::WorkArea
if ($null -ne $savedPos -and $null -ne $savedPos.Left -and $null -ne $savedPos.Top) {
  $window.Left = [Math]::Max($workArea.Left, [Math]::Min($workArea.Right - 220, [double]$savedPos.Left))
  $window.Top = [Math]::Max($workArea.Top, [Math]::Min($workArea.Bottom - 60, [double]$savedPos.Top))
  if ($null -ne $savedPos.Expanded) { $script:isExpanded = [bool]$savedPos.Expanded }
} else {
  $window.Left = $workArea.Right - 240
  $window.Top = $workArea.Bottom - 96
}

function Save-HudPos {
  try {
    if (-not (Test-Path $RuntimeDir)) { [void](New-Item -ItemType Directory -Path $RuntimeDir -Force) }
    $obj = @{ Left = $window.Left; Top = $window.Top; Expanded = $script:isExpanded } | ConvertTo-Json -Compress
    [System.IO.File]::WriteAllText($posFile, $obj, [System.Text.Encoding]::UTF8)
  } catch {}
}

function Apply-ExpandState {
  if ($script:isExpanded) {
    $detailPanel.Visibility = [System.Windows.Visibility]::Visible
    $btnExpand.Content = "▴"
  } else {
    $detailPanel.Visibility = [System.Windows.Visibility]::Collapsed
    $btnExpand.Content = "▾"
  }
}
Apply-ExpandState

function Brush-FromHex([string]$hex) {
  return (New-Object System.Windows.Media.BrushConverter).ConvertFromString($hex)
}

function Update-HudUI {
  $st = Get-LiveHudState
  $cnt = $st.Runs.Count

  if (-not $st.Enabled) {
    $statusDot.Fill = Brush-FromHex "#F87171"
    $btnToggleMaster.Content = "关"
    $btnToggleMaster.Background = Brush-FromHex "#26F87171"
    $btnToggleMaster.Foreground = Brush-FromHex "#F87171"
  } elseif ($st.Draining) {
    $statusDot.Fill = Brush-FromHex "#FBBF24"
    $btnToggleMaster.Content = "停"
    $btnToggleMaster.Background = Brush-FromHex "#26FBBF24"
    $btnToggleMaster.Foreground = Brush-FromHex "#FBBF24"
  } elseif ($cnt -gt 0) {
    $statusDot.Fill = Brush-FromHex "#4F9CFF"
    $btnToggleMaster.Content = "开"
    $btnToggleMaster.Background = Brush-FromHex "#2234D399"
    $btnToggleMaster.Foreground = Brush-FromHex "#34D399"
  } else {
    $statusDot.Fill = Brush-FromHex "#34D399"
    $btnToggleMaster.Content = "开"
    $btnToggleMaster.Background = Brush-FromHex "#2234D399"
    $btnToggleMaster.Foreground = Brush-FromHex "#34D399"
  }

  if ($cnt -gt 0) {
    $lblRunCount.Text = "$cnt 运行"
    $lblRunCount.Foreground = Brush-FromHex "#7CB8FF"
    $runBadge.Background = Brush-FromHex "#2B4F9CFF"
  } elseif ($st.Draining) {
    $lblRunCount.Text = "停机中"
    $lblRunCount.Foreground = Brush-FromHex "#FBBF24"
    $runBadge.Background = Brush-FromHex "#26FBBF24"
  } elseif (-not $st.Enabled) {
    $lblRunCount.Text = "单兵"
    $lblRunCount.Foreground = Brush-FromHex "#F87171"
    $runBadge.Background = Brush-FromHex "#26F87171"
  } else {
    $lblRunCount.Text = "空闲"
    $lblRunCount.Foreground = Brush-FromHex "#9AA4B5"
    $runBadge.Background = Brush-FromHex "#18FFFFFF"
  }

  $lblMiniQuota.Text = "CX $($st.CodexRem)"
  $lblCodex.Text = $st.CodexRem
  $lblCb.Text = "$($st.CbToday) 次"
  $lblOfm.Text = $st.OfmStr
  $lblLastRun.Text = if ($st.LastSaved) { "上次：$($st.LastCost) · $($st.LastSaved)" } else { "上次：$($st.LastCost)" }
  $lblTodaySaved.Text = "今日净省 AG：$(Format-Tok $st.TodayTok) tok (~$($st.TodayTurns) 轮)"
  $lblTasksHeader.Text = "在跑子任务 ($cnt)"

  $runsContainer.Children.Clear()
  if ($cnt -eq 0) {
    $empty = New-Object System.Windows.Controls.TextBlock
    $empty.Text = "当前无运行中子任务"
    $empty.Foreground = Brush-FromHex "#6D7789"
    $empty.FontSize = 10.5
    [void]$runsContainer.Children.Add($empty)
  } else {
    foreach ($r in $st.Runs) {
      $row = New-Object System.Windows.Controls.Border
      $row.Background = Brush-FromHex "#14FFFFFF"
      $row.CornerRadius = New-Object System.Windows.CornerRadius(6)
      $row.Padding = New-Object System.Windows.Thickness(7, 4, 7, 4)
      $row.Margin = New-Object System.Windows.Thickness(0, 0, 0, 4)

      $sp = New-Object System.Windows.Controls.StackPanel
      $top = New-Object System.Windows.Controls.TextBlock
      $top.Text = "$($r.Label) · $($r.Elapsed)s"
      $top.Foreground = Brush-FromHex "#EEF1F6"
      $top.FontSize = 11
      $top.FontWeight = [System.Windows.FontWeights]::SemiBold
      $top.TextTrimming = [System.Windows.TextTrimming]::CharacterEllipsis

      $sub = New-Object System.Windows.Controls.TextBlock
      $sub.Text = "$($r.Model)  [$($r.Phase)]"
      $sub.Foreground = Brush-FromHex "#9AA4B5"
      $sub.FontFamily = New-Object System.Windows.Media.FontFamily("Consolas")
      $sub.FontSize = 10
      $sub.TextTrimming = [System.Windows.TextTrimming]::CharacterEllipsis

      [void]$sp.Children.Add($top)
      [void]$sp.Children.Add($sub)
      $row.Child = $sp
      [void]$runsContainer.Children.Add($row)
    }
  }
}

$window.Add_MouseLeftButtonDown({
  param($sender, $e)
  if ($e.ButtonState -eq [System.Windows.Input.MouseButtonState]::Pressed) {
    try { $sender.DragMove() } catch {}
    Save-HudPos
  }
})

$btnExpand.Add_Click({
  $script:isExpanded = -not $script:isExpanded
  Apply-ExpandState
  Save-HudPos
})

$btnToggleMaster.Add_Click({
  $toggleScript = Join-Path $PSScriptRoot "hud-toggle.mjs"
  $handled = $false
  if (Test-Path $toggleScript) {
    try {
      $p = Start-Process -FilePath "node.exe" -ArgumentList @("`"$toggleScript`"") -WindowStyle Hidden -Wait -PassThru
      if ($p.ExitCode -eq 0) { $handled = $true }
    } catch {}
  }
  if (-not $handled) {
    $cfg = Read-JsonSafe $ConfigPath
    if ($null -eq $cfg) { return }
    $st = Get-LiveHudState
    if ($cfg.enabled -and $st.Runs.Count -gt 0) {
      if ($null -eq $cfg.PSObject.Properties["draining"]) {
        $cfg | Add-Member -NotePropertyName "draining" -NotePropertyValue $true
      } else {
        $cfg.draining = $true
      }
    } else {
      $cfg.enabled = -not [bool]$cfg.enabled
      if ($null -ne $cfg.PSObject.Properties["draining"]) { $cfg.draining = $false }
    }
    $cfg.updatedAt = (Get-Date).ToUniversalTime().ToString("o")
    try {
      $json = $cfg | ConvertTo-Json -Depth 12
      $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
      [System.IO.File]::WriteAllText($ConfigPath, $json + "`n", $utf8NoBom)
    } catch {}
  }
  Update-HudUI
})

$btnClose.Add_Click({
  Save-HudPos
  if (Test-Path $pidFile) { Remove-Item $pidFile -Force -ErrorAction SilentlyContinue }
  $window.Close()
})

$window.Add_Closed({
  if (Test-Path $pidFile) { Remove-Item $pidFile -Force -ErrorAction SilentlyContinue }
})

Update-HudUI
$timer = New-Object System.Windows.Threading.DispatcherTimer
$timer.Interval = [TimeSpan]::FromMilliseconds(1200)
$timer.Add_Tick({ Update-HudUI })
$timer.Start()

[void]$window.ShowDialog()
