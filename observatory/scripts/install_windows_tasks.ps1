#Requires -Version 5.1
<#
.SYNOPSIS
  在当前 Windows 本机注册 Candle Ledger（烛台簿）5 个静默准点自动化托管计划任务。
  使用 pwsh.exe -WindowStyle Hidden 零弹窗执行 observatory/scripts/auto_host_runner.py。
#>
param(
    [switch]$Unregister
)

$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$Runner = Join-Path $PSScriptRoot "auto_host_runner.py"
$PythonExe = (Get-Command python -ErrorAction Stop).Source
$PwshCmd = Get-Command pwsh -ErrorAction SilentlyContinue
if ($PwshCmd) {
    $PwshExe = $PwshCmd.Source
} else {
    $PwshExe = (Get-Command powershell -ErrorAction Stop).Source
}

$TaskDefs = @(
    @{
        Name = "CandleLedger_AutoHost_PreOpen"
        Slot = "pre_open"
        Desc = "工作日 08:35 结算昨夜期货夜盘 + 刷新 09:00 日盘挂单"
        Triggers = @(New-ScheduledTaskTrigger -Weekly -DaysOfWeek Monday,Tuesday,Wednesday,Thursday,Friday -At "08:35")
    },
    @{
        Name = "CandleLedger_AutoHost_Intraday"
        Slot = "intraday"
        Desc = "工作日 09:35-14:35 每 30 分钟盘中实时刷新全A/90行业/赛场触发快照"
        Triggers = @(& {
            $t = New-ScheduledTaskTrigger -Weekly -DaysOfWeek Monday,Tuesday,Wednesday,Thursday,Friday -At "09:35"
            $t.Repetition = (New-ScheduledTaskTrigger -Once -At "09:35" -RepetitionInterval (New-TimeSpan -Minutes 30) -RepetitionDuration (New-TimeSpan -Hours 5 -Minutes 5)).Repetition
            $t
        })
    },
    @{
        Name = "CandleLedger_AutoHost_PostClose"
        Slot = "post_close"
        Desc = "工作日 15:18 A股收盘准点结算 + 90行业穿透 + 三系统判词 + 推送Pages"
        Triggers = @(New-ScheduledTaskTrigger -Weekly -DaysOfWeek Monday,Tuesday,Wednesday,Thursday,Friday -At "15:18")
    },
    @{
        Name = "CandleLedger_AutoHost_FuturesNight"
        Slot = "futures_night"
        Desc = "工作日 20:35 结算期货日盘 + 刷新 21:00 夜盘挂单（自动跳过节前无夜盘）"
        Triggers = @(New-ScheduledTaskTrigger -Weekly -DaysOfWeek Monday,Tuesday,Wednesday,Thursday,Friday -At "20:35")
    },
    @{
        Name = "CandleLedger_AutoHost_EveningBili"
        Slot = "evening_bili"
        Desc = "每日 22:05 巡检趋势耿鬼 B 站新投稿对齐 + 全量健康审计"
        Triggers = @(New-ScheduledTaskTrigger -Daily -At "22:05")
    }
)

if ($Unregister) {
    foreach ($td in $TaskDefs) {
        if (Get-ScheduledTask -TaskName $td.Name -ErrorAction SilentlyContinue) {
            Unregister-ScheduledTask -TaskName $td.Name -Confirm:$false
            Write-Host "Unregistered: $($td.Name)"
        }
    }
    exit 0
}

$Settings = New-ScheduledTaskSettingsSet `
    -StartWhenAvailable `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 12) `
    -MultipleInstances IgnoreNew

foreach ($td in $TaskDefs) {
    $ArgStr = "-NoProfile -NonInteractive -WindowStyle Hidden -Command `"& '$PythonExe' '$Runner' --slot $($td.Slot)`""
    $Action = New-ScheduledTaskAction -Execute $PwshExe -Argument $ArgStr -WorkingDirectory $RepoRoot
    Register-ScheduledTask `
        -TaskName $td.Name `
        -Action $Action `
        -Trigger $td.Triggers `
        -Settings $Settings `
        -Description $td.Desc `
        -Force | Out-Null
    Write-Host "Registered: $($td.Name) [$($td.Slot)] -> $($td.Desc)"
}

Write-Host "`n--- Verification ---"
Get-ScheduledTask -TaskName "CandleLedger_AutoHost_*" |
    Select-Object TaskName, State, @{N="NextRun";E={(Get-ScheduledTaskInfo -TaskName $_.TaskName).NextRunTime}} |
    Format-Table -AutoSize
