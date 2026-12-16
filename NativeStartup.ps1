[CmdletBinding()]
param([ValidateSet('Enable','Disable','Repair','Status')][string]$Action='Repair',[Alias('InstallRoot')][string]$PanelInstallRoot,[switch]$SkipMaintenance)
$ErrorActionPreference='Stop'
if(-not $PanelInstallRoot){$PanelInstallRoot=Split-Path -Parent $MyInvocation.MyCommand.Path}

function Get-PanelStateRoot {
  if($env:CODEX_PANEL_STATE_DIR){return $env:CODEX_PANEL_STATE_DIR}
  return Join-Path $env:LOCALAPPDATA 'Packages\OpenAI.Codex_2p2nqsd0c76g0\LocalCache\Local\CodexContextPanel'
}
function Get-PanelProfile([string]$PackageFamilyName,[bool]$Owl){
  # Explicit paths are shared by packaged Codex and the unpackaged Node service.
  $profile=Join-Path $env:LOCALAPPDATA ("Packages\$PackageFamilyName\LocalCache\Roaming\Codex")
  if($Owl){$profile=Join-Path $profile 'web\Codex'}
  return $profile
}
function Write-PanelJson([string]$Path,$Value){
  $temporary=$Path+'.'+[guid]::NewGuid().ToString('N')+'.tmp'
  ConvertTo-Json -InputObject $Value -Depth 8|Set-Content -LiteralPath $temporary -Encoding utf8
  Move-Item -LiteralPath $temporary -Destination $Path -Force
}
function Get-PanelPackage {
  $package=Get-AppxPackage -Name OpenAI.Codex|Sort-Object Version -Descending|Select-Object -First 1
  if(-not $package){throw '未找到 Windows Store 版 Codex，原生入口模式需要此安装类型'}
  if(-not [Environment]::Is64BitOperatingSystem -or $env:PROCESSOR_ARCHITECTURE -ne 'AMD64'){throw '原生入口模式目前仅支持 Windows x64'}
  return $package
}
function Invoke-PanelBridge([string]$Helper,[string]$Operation,[string]$Package){
  $process=Start-Process -FilePath $Helper -ArgumentList @($Operation,$Package) -WindowStyle Hidden -PassThru
  if(-not $process.WaitForExit(10000)){throw '包级启动配置超时'}
  if($process.ExitCode -ne 0){throw "包级启动配置失败，退出码：$($process.ExitCode)"}
}
function Get-PanelConnectionState($ApplicationProcess,$Status,[DateTime]$NowUtc){
  if(-not $ApplicationProcess){return 'not-running'}
  if($Status -and $Status.ownerPid -eq $ApplicationProcess.ProcessId -and $Status.phase -eq 'connected' -and $Status.windows -gt 0){
    try{
      $age=($NowUtc-([DateTimeOffset]$Status.updatedAt).UtcDateTime).TotalSeconds
      if($age -ge 0 -and $age -le 30){return 'connected'}
    }catch{}
  }
  if($ApplicationProcess.CommandLine -notmatch '--remote-debugging-port='){return 'restart-required'}
  return 'waiting'
}
function Get-PanelStartupStatus {
  $stateDir=Get-PanelStateRoot
  $record=Join-Path $stateDir 'native-startup.json'
  if(-not (Test-Path -LiteralPath $record)){return '未启用原生入口'}
  $registration=Get-Content -LiteralPath $record -Raw -Encoding UTF8 | ConvertFrom-Json
  $package=Get-PanelPackage
  $executable=Join-Path $package.InstallLocation 'app\ChatGPT.exe'
  $app=Get-CimInstance Win32_Process -Filter "Name='ChatGPT.exe'" |
    Where-Object {$_.ExecutablePath -eq $executable -and $_.CommandLine -notmatch '--type='} |
    Sort-Object CreationDate | Select-Object -First 1
  $status=$null
  try{$status=Get-Content -LiteralPath (Join-Path $stateDir 'status.json') -Raw -Encoding UTF8 | ConvertFrom-Json}catch{}
  $registration | Add-Member -NotePropertyName packageMatches -NotePropertyValue ($registration.packageFullName -eq $package.PackageFullName)
  $registration | Add-Member -NotePropertyName connection -NotePropertyValue (Get-PanelConnectionState $app $status ([DateTime]::UtcNow))
  $registration | ConvertTo-Json -Depth 6
}
function Set-PanelMaintenance([string]$Root){
  $taskName='CodexContextPanel-RepairStartup'
  $identity=[Security.Principal.WindowsIdentity]::GetCurrent()
  $user=$identity.User.Value
  $arguments='-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "'+(Join-Path $Root 'NativeStartup.ps1')+'" -Action Repair -InstallRoot "'+$Root+'" -SkipMaintenance'
  # Store updates can finish as Add (1) without emitting Register (6).
  # Match the named app so staging and unrelated deployments do not trigger repair.
  $channel='Microsoft-Windows-AppXDeploymentServer/Operational'
  $operations='(Data[@Name="DeploymentOperation"]="1" or Data[@Name="DeploymentOperation"]="6")'
  $applications='(Data[@Name="PackageDisplayName"]="ChatGPT" or Data[@Name="PackageDisplayName"]="Codex")'
  $filter="*[System[EventID=400] and EventData[$operations and $applications]]"
  $subscription='<QueryList><Query Id="0" Path="'+$channel+'"><Select Path="'+$channel+'">'+$filter+'</Select></Query></QueryList>'
  $query=[Security.SecurityElement]::Escape($subscription)
  $command=[Security.SecurityElement]::Escape((Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'))
  $argumentXml=[Security.SecurityElement]::Escape($arguments)
  $directory=[Security.SecurityElement]::Escape($Root)
  $xml=@"
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>Repair Codex panel startup registration only; never launch Codex.</Description></RegistrationInfo>
  <Triggers>
    <LogonTrigger><Enabled>true</Enabled><UserId>$user</UserId><Delay>PT5S</Delay></LogonTrigger>
    <EventTrigger><Enabled>true</Enabled><Subscription>$query</Subscription></EventTrigger>
  </Triggers>
  <Principals><Principal id="Owner"><UserId>$user</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><StartWhenAvailable>true</StartWhenAvailable><ExecutionTimeLimit>PT30S</ExecutionTimeLimit></Settings>
  <Actions Context="Owner"><Exec><Command>$command</Command><Arguments>$argumentXml</Arguments><WorkingDirectory>$directory</WorkingDirectory></Exec></Actions>
</Task>
"@
  Register-ScheduledTask -TaskName $taskName -Xml $xml -Force|Out-Null
}
function Enable-PanelNativeStartup([string]$Root,[switch]$NoMaintenance,[switch]$ReconnectAfterUpdate){
  $expected=[IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA 'Programs\CodexContextPanel'))+[IO.Path]::DirectorySeparatorChar
  if(-not ([IO.Path]::GetFullPath($Root)).StartsWith($expected,[StringComparison]::OrdinalIgnoreCase)){throw '原生集成必须安装到当前用户的 Programs\CodexContextPanel 目录；隔离检查请使用 -SkipIntegration'}
  $package=Get-PanelPackage
  $stateRoot=Get-PanelStateRoot
  New-Item -ItemType Directory -Force -Path $stateRoot|Out-Null
  $recordPath=Join-Path $stateRoot 'native-startup.json'
  $previous=$null;if(Test-Path -LiteralPath $recordPath){$previous=Get-Content -LiteralPath $recordPath -Raw -Encoding UTF8|ConvertFrom-Json}
  $helper=Join-Path $Root 'StartupBridge.exe'
  Copy-Item -LiteralPath (Join-Path $Root 'Recover-NativeStartup.ps1') -Destination (Join-Path $stateRoot 'Recover-NativeStartup.ps1') -Force
  $config=Get-Content -LiteralPath (Join-Path $Root 'install-config.json') -Raw -Encoding UTF8|ConvertFrom-Json
  $executable=Join-Path $package.InstallLocation 'app\ChatGPT.exe'
  $nativeProfile=Get-PanelProfile $package.PackageFamilyName (Test-Path -LiteralPath (Join-Path $package.InstallLocation 'app\resources\owl-app.ini'))
  Write-PanelJson (Join-Path $Root 'bridge-config.json') @{executablePath=$executable;nodePath=$config.nodePath;servicePath=(Join-Path $Root 'service.mjs');daemonPath=(Join-Path $Root 'daemon.mjs');stateRoot=$stateRoot;userDataDirectory=$nativeProfile;launchDaemon=$true}
  try{
    Invoke-PanelBridge $helper '--register' $package.PackageFullName
    Write-PanelJson $recordPath @{version=$config.version;installRoot=$Root;helperPath=$helper;packageFullName=$package.PackageFullName;packageFamilyName=$package.PackageFamilyName;executablePath=$executable;updatedAt=(Get-Date).ToUniversalTime().ToString('o')}
    if($previous -and $previous.packageFullName -ne $package.PackageFullName -and (Test-Path -LiteralPath $previous.helperPath)){try{Invoke-PanelBridge $previous.helperPath '--unregister' $previous.packageFullName}catch{}}
  }catch{
    try{Invoke-PanelBridge $helper '--unregister' $package.PackageFullName}catch{}
    if($previous -and (Test-Path -LiteralPath $previous.helperPath)){try{Invoke-PanelBridge $previous.helperPath '--register' $previous.packageFullName}catch{}}
    throw
  }
  if(-not $NoMaintenance){
    try{Set-PanelMaintenance $Root}catch{Write-Warning ('原生入口已启用；自动维护任务未建立：'+$_.Exception.Message+'。应用更新后可运行 NativeStartup.ps1 -Action Repair。')}
  }elseif($ReconnectAfterUpdate -and $previous -and $previous.packageFullName -ne $package.PackageFullName){
    # A Store update can restart the desktop app before registration finishes.
    $restartOwner=& (Join-Path $Root 'Start.ps1') -NoMessage -NoActivate
    # Keep the launcher available while the reminder is visible.
    if($restartOwner){
      Start-Sleep -Seconds 2
      $current=Get-CimInstance Win32_Process -Filter "ProcessId=$([int]$restartOwner)"
      if($current -and $current.ExecutablePath -eq $executable -and $current.CommandLine -notmatch '--remote-debugging-port='){
        $shell=New-Object -ComObject WScript.Shell
        [void]$shell.Popup('Codex 更新后，当前窗口需要重开才能显示上下文面板。请保存工作，完全退出后从开始菜单打开「Codex 上下文面板」。',12,'Codex 上下文面板',64)
      }
    }
  }
}
function Disable-PanelNativeStartup([string]$Root){
  $recordPath=Join-Path (Get-PanelStateRoot) 'native-startup.json'
  if(-not (Test-Path -LiteralPath $recordPath)){return}
  $record=Get-Content -LiteralPath $recordPath -Raw -Encoding UTF8|ConvertFrom-Json
  if($record.installRoot -ne $Root){return}
  if(-not (Test-Path -LiteralPath $record.helperPath)){& (Join-Path (Split-Path $recordPath -Parent) 'Recover-NativeStartup.ps1') -StateRoot (Split-Path $recordPath -Parent);return}
  $task=Get-ScheduledTask -TaskName 'CodexContextPanel-RepairStartup' -ErrorAction SilentlyContinue
  if($task -and @($task.Actions|Where-Object {$_.Arguments -and $_.Arguments.Contains($Root)}).Count){Stop-ScheduledTask -TaskName $task.TaskName -ErrorAction SilentlyContinue;Unregister-ScheduledTask -TaskName $task.TaskName -Confirm:$false}
  Invoke-PanelBridge $record.helperPath '--unregister' $record.packageFullName
  Remove-Item -LiteralPath $recordPath -Force
}
if($MyInvocation.InvocationName -ne '.'){
  if($Action -eq 'Status'){Get-PanelStartupStatus}
  elseif($Action -eq 'Disable'){Disable-PanelNativeStartup $PanelInstallRoot}
  else{Enable-PanelNativeStartup $PanelInstallRoot -NoMaintenance:$SkipMaintenance -ReconnectAfterUpdate:($Action -eq 'Repair' -and $SkipMaintenance)}
}
