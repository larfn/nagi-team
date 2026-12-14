param(
  [string]$RuntimeDir = (Join-Path $env:USERPROFILE ".agents\nagi-team-runtime"),
  [string]$ConfigPath = $(if ($env:NAGI_TEAM_CONFIG_PATH) { $env:NAGI_TEAM_CONFIG_PATH } else { Join-Path $env:USERPROFILE ".agents\team-config.json" })
)

$ErrorActionPreference = "SilentlyContinue"
Add-Type -AssemblyName PresentationFramework
Add-Type -AssemblyName PresentationCore
Add-Type -AssemblyName WindowsBase

$posFile = Join-Path $RuntimeDir "hud-pos.json"
$pidFile = Join-Path $RuntimeDir "hud.pid.json"
$snapFile = Join-Path $RuntimeDir "hud-snapshot.json"
$liveFile = Join-Path $RuntimeDir "codex-live-quota.json"
$activeDir = Join-Path $RuntimeDir "active-runs"
$tracesFile = Join-Path $RuntimeDir "dispatch-traces.json"
$ledgerFile = Join-Path $RuntimeDir "usage-ledger.json"
$poolFile = Join-Path $RuntimeDir "cb-accounts\pool.json"
$sceneColors = @{
  "cat-rides-dragon" = "#E8BB63"
  "free-daily" = "#53DCB0"
  "balanced-cb" = "#70ACFF"
  "sprint-full" = "#BB94FF"
  "offline-solo" = "#C2CAD4"
}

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

function Get-QuotaTime($value, [string]$file) {
  if ($value) {
    try { return ([DateTimeOffset]$value).UtcDateTime } catch {}
  }
  return [System.IO.File]::GetLastWriteTimeUtc($file)
}

function Get-CodexRemaining($window, $fallback) {
  if ($window.resetsAt) {
    try { if (([DateTimeOffset]$window.resetsAt).UtcDateTime -le [DateTime]::UtcNow) { return "100%" } } catch {}
  }
  if ($null -ne $window.remainingPercent) { return "$($window.remainingPercent)%" }
  if ($null -ne $window.usedPercent) { return "$([Math]::Max(0.0, 100.0 - [double]$window.usedPercent))%" }
  if ($null -ne $fallback) { return "$fallback%" }
  return "--"
}

function Update-CodexQuota($snap) {
  $live = Read-JsonSafe $liveFile
  $stamp = if ($snap.codexLiveUpdatedAt) { $snap.codexLiveUpdatedAt } else { $snap.updatedAt }
  if ($null -ne $live -and (Get-QuotaTime $live.updatedAt $liveFile) -lt (Get-QuotaTime $stamp $snapFile)) {
    $live = $null
  }
  $five = Get-CodexRemaining $live.primaryWindow $snap.codex5hRem
  $week = Get-CodexRemaining $live.secondaryWindow $snap.codexWeekRem
  $lblMiniQuota.Text = "CX $five/$week"
  $lblCodex.Text = "$five/$week"
}

function Get-LiveHudState {
  $cfg = Read-JsonSafe $ConfigPath
  $snap = Read-JsonSafe $snapFile
  $tracesDoc = Read-JsonSafe $tracesFile
  $ledger = Read-JsonSafe $ledgerFile
  $pool = Read-JsonSafe $poolFile
  $slots = @($pool.slots.PSObject.Properties.Name)
  $slotIndex = [Array]::IndexOf($slots, [string]$pool.activeSlot)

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
    Profile = [string]$cfg.activeProfileId
    Slot = [string]$pool.activeSlot
    SlotNumber = $slotIndex + 1
    SlotCount = $slots.Count
    Draining = $draining
    Budget = $budget
    Runs = $runs
    Snapshot = $snap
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

  <Border x:Name="RootCard" Background="#DE141821" BorderBrush="#35FFFFFF" BorderThickness="1" CornerRadius="18" Padding="10,5" SnapsToDevicePixels="True">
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
          <Border x:Name="RunBadge" Background="#264F9CFF" CornerRadius="8" Padding="6,1,6,1">
            <TextBlock x:Name="LblRunCount" Text="空闲" Foreground="#7CB8FF" FontFamily="Segoe UI" FontSize="10.5" FontWeight="SemiBold"/>
          </Border>
          <TextBlock x:Name="LblMiniSaved" Text="净省 --" Foreground="#A7F3D0" Margin="7,0,0,0" FontSize="11" VerticalAlignment="Center"/>
        </StackPanel>

        <TextBlock x:Name="LblMiniQuota" Grid.Column="1" Text="CX --" Foreground="#9AA4B5" FontFamily="Consolas" FontSize="10.5"
                   VerticalAlignment="Center" HorizontalAlignment="Right" Margin="8,0,6,0"/>

        <StackPanel Grid.Column="2" Orientation="Horizontal" VerticalAlignment="Center">
          <TextBlock x:Name="LblMiniSlot" Text="CB --" Foreground="#DBEAFE" FontFamily="Consolas" FontSize="11" Margin="0,0,7,0" MaxWidth="70" TextTrimming="CharacterEllipsis" VerticalAlignment="Center"/>
          <Button x:Name="BtnToggleMaster" Content="开" Width="26" Height="20" Margin="0,0,3,0"
                  Background="#2234D399" Foreground="#34D399" BorderThickness="0" FontSize="10.5" FontWeight="SemiBold" Cursor="Hand"/>
          <Button x:Name="BtnExpand" Content="▾" Width="20" Height="20" Margin="0,0,2,0"
                  Background="Transparent" Foreground="#9AA4B5" BorderThickness="0" FontSize="12" Cursor="Hand"/>
          <Button x:Name="BtnClose" Content="×" Width="20" Height="20"
                  Background="Transparent" Foreground="#6D7789" BorderThickness="0" FontSize="13" Cursor="Hand"/>
        </StackPanel>
      </Grid>

      <!-- Expanded Detail Section -->
      <StackPanel x:Name="DetailPanel" Visibility="Collapsed" Width="310" Margin="0,8,0,2">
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
              <TextBlock Text="Codex 5h / 周" Foreground="#8A94A6" FontSize="9.5"/>
              <TextBlock x:Name="LblCodex" Text="--" Foreground="#EEF1F6" FontFamily="Consolas" FontWeight="Bold" FontSize="11"/>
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

        <UniformGrid Rows="1" Margin="0,0,0,7">
          <Button x:Name="BtnFreeDaily" Content="日常白嫖" Margin="0,0,3,0" Padding="4" FontSize="11" Background="#23483D" Foreground="#B4F7D8" BorderThickness="0" Cursor="Hand"/>
          <Button x:Name="BtnSwitchSlot" Content="切换 CB 槽位" Margin="2,0" Padding="4" FontSize="11" Background="#243C58" Foreground="#C3DEFF" BorderThickness="0" Cursor="Hand"/>
          <Button x:Name="BtnKillAll" Content="全部终止" Margin="3,0,0,0" Padding="4" FontSize="11" Background="#502A34" Foreground="#FFC5C5" BorderThickness="0" Cursor="Hand"/>
        </UniformGrid>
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
$rootCard = $window.FindName("RootCard")
$lblMiniSaved = $window.FindName("LblMiniSaved")
$lblMiniSlot = $window.FindName("LblMiniSlot")
$btnFreeDaily = $window.FindName("BtnFreeDaily")
$btnSwitchSlot = $window.FindName("BtnSwitchSlot")
$btnKillAll = $window.FindName("BtnKillAll")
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
$script:hoverOpen = $false
$savedPos = Read-JsonSafe $posFile
$workArea = [System.Windows.SystemParameters]::WorkArea
if ($null -ne $savedPos -and $null -ne $savedPos.Left -and $null -ne $savedPos.Top) {
  $window.Left = [Math]::Max($workArea.Left, [Math]::Min($workArea.Right - 360, [double]$savedPos.Left))
  $window.Top = [Math]::Max($workArea.Top, [Math]::Min($workArea.Bottom - 60, [double]$savedPos.Top))
} else {
  $window.Left = $workArea.Right - 360
  $window.Top = $workArea.Bottom - 340
}

function Save-HudPos {
  try {
    if (-not (Test-Path $RuntimeDir)) { [void](New-Item -ItemType Directory -Path $RuntimeDir -Force) }
    $obj = @{ Left = $window.Left; Top = $window.Top } | ConvertTo-Json -Compress
    [System.IO.File]::WriteAllText($posFile, $obj, [System.Text.Encoding]::UTF8)
  } catch {}
}

function Apply-ExpandState {
  if ($script:isExpanded -or $script:hoverOpen) {
    $detailPanel.Visibility = [System.Windows.Visibility]::Visible
    $btnExpand.Content = if ($script:isExpanded) { "▴" } else { "◇" }
    $btnExpand.ToolTip = if ($script:isExpanded) { "收起" } else { "固定展开" }
  } else {
    $detailPanel.Visibility = [System.Windows.Visibility]::Collapsed
    $btnExpand.Content = "▾"
    $btnExpand.ToolTip = "展开"
  }
}
Apply-ExpandState

function Brush-FromHex([string]$hex) {
  return (New-Object System.Windows.Media.BrushConverter).ConvertFromString($hex)
}

function Update-HudUI {
  $st = Get-LiveHudState
  $cnt = $st.Runs.Count
  $color = $sceneColors[$st.Profile]
  if (-not $color) { $color = "#70ACFF" }
  $rootCard.BorderBrush = Brush-FromHex $color
  $statusDot.Fill = $rootCard.BorderBrush
  $statusDot.ToolTip = $st.Profile
  $lblMiniSaved.Text = "净省 $(Format-Tok $st.TodayTok)"
  $lblMiniSlot.Text = if ($st.SlotNumber -gt 0) { "CB-S$($st.SlotNumber)" } else { "CB --" }
  $lblMiniSlot.ToolTip = $st.Slot
  $btnSwitchSlot.IsEnabled = $st.SlotCount -gt 1
  $btnKillAll.IsEnabled = $cnt -gt 0

  if (-not $st.Enabled) {
    $btnToggleMaster.Content = "关"
    $btnToggleMaster.Background = Brush-FromHex "#26F87171"
    $btnToggleMaster.Foreground = Brush-FromHex "#F87171"
  } elseif ($st.Draining) {
    $btnToggleMaster.Content = "停"
    $btnToggleMaster.Background = Brush-FromHex "#26FBBF24"
    $btnToggleMaster.Foreground = Brush-FromHex "#FBBF24"
  } else {
    $btnToggleMaster.Content = "开"
    $btnToggleMaster.Background = Brush-FromHex "#2234D399"
    $btnToggleMaster.Foreground = Brush-FromHex "#34D399"
  }

  if ($cnt -gt 0) {
    $lblRunCount.Text = "$cnt 运行中"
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
    $lblRunCount.Text = "0 运行中"
    $lblRunCount.Foreground = Brush-FromHex "#9AA4B5"
    $runBadge.Background = Brush-FromHex "#18FFFFFF"
  }

  Update-CodexQuota $st.Snapshot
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

$window.Add_SizeChanged({
  if ($window.ActualWidth -gt 0) {
    $window.Left = [Math]::Max($workArea.Left, [Math]::Min($window.Left, $workArea.Right - $window.ActualWidth))
    $window.Top = [Math]::Max($workArea.Top, [Math]::Min($window.Top, $workArea.Bottom - $window.ActualHeight))
  }
})
$window.Add_MouseEnter({
  $script:hoverOpen = $true
  Apply-ExpandState
})
$window.Add_MouseLeave({
  $script:hoverOpen = $false
  Apply-ExpandState
})
$btnExpand.Add_Click({
  $script:isExpanded = -not $script:isExpanded
  $script:hoverOpen = $false
  Apply-ExpandState
})

# Only the Node helper mutates configuration or the account pool.
function Invoke-HudAction([string]$action) {
  if ($script:actionProcess) { return }
  try {
    $helper = Join-Path $PSScriptRoot "hud-toggle.mjs"
    $info = New-Object System.Diagnostics.ProcessStartInfo
    $info.FileName = "node.exe"
    $info.Arguments = '"{0}" {1}' -f $helper, $action
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.EnvironmentVariables["NAGI_RUNTIME_DIR"] = $RuntimeDir
    $info.EnvironmentVariables["NAGI_TEAM_CONFIG_PATH"] = $ConfigPath
    $script:actionProcess = [System.Diagnostics.Process]::Start($info)
    $script:actionStartedAt = [DateTime]::UtcNow
    $rootCard.IsEnabled = $false
  } catch {
    [void][System.Windows.MessageBox]::Show($window, "无法启动 HUD 操作，请检查 Node.js 和插件目录。", "Nagi Team")
  }
}

$btnToggleMaster.Add_Click({ Invoke-HudAction "" })
$btnFreeDaily.Add_Click({ Invoke-HudAction "--profile free-daily" })
$btnSwitchSlot.Add_Click({ Invoke-HudAction "--switch-cb-slot" })
$btnKillAll.Add_Click({
  $choice = [System.Windows.MessageBox]::Show($window, "终止全部在途任务？未保存的进度可能丢失。", "Nagi Team", "YesNo", "Warning", "No")
  if ($choice -eq [System.Windows.MessageBoxResult]::Yes) { Invoke-HudAction "--kill-all" }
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
$timer.Interval = [TimeSpan]::FromMilliseconds(450)
$script:quotaOnly = $true
$timer.Add_Tick({
  if ($script:actionProcess) {
    $timedOut = $script:actionStartedAt -and (([DateTime]::UtcNow - $script:actionStartedAt).TotalSeconds -gt 12)
    if ($script:actionProcess.HasExited -or $timedOut) {
      $code = if ($timedOut -and -not $script:actionProcess.HasExited) {
        try { $script:actionProcess.Kill() } catch {}
        124
      } else {
        $script:actionProcess.ExitCode
      }
      $script:actionProcess.Dispose()
      $script:actionProcess = $null
      $script:actionStartedAt = $null
      $rootCard.IsEnabled = $true
      $script:quotaOnly = $false
      if ($code -ne 0) {
        $msg = if ($code -eq 124) { "HUD 操作超时（>12s），已自动恢复界面。" } else { "操作失败，请检查配置、账号池与运行状态。" }
        [void][System.Windows.MessageBox]::Show($window, $msg, "Nagi Team")
      }
    }
  }
  if ($script:quotaOnly) { Update-CodexQuota (Read-JsonSafe $snapFile) } else { Update-HudUI }
  $script:quotaOnly = -not $script:quotaOnly
})
$timer.Start()

[void]$window.ShowDialog()
