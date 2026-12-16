param([string]$WorkRoot)
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot '..\NativeStartup.ps1')
$oldLocal=$env:LOCALAPPDATA;$oldRoaming=$env:APPDATA;$oldState=$env:CODEX_PANEL_STATE_DIR
try{
  $env:LOCALAPPDATA=Join-Path $WorkRoot 'Local'
  $env:APPDATA=Join-Path $WorkRoot 'ordinary-Roaming-must-not-be-used'
  $env:CODEX_PANEL_STATE_DIR=$null
  $family='OpenAI.Codex_2p2nqsd0c76g0'
  $cache=Join-Path $env:LOCALAPPDATA "Packages\$family\LocalCache"
  $profile=Get-PanelProfile $family $true
  if($profile -ne (Join-Path $cache 'Roaming\Codex\web\Codex')){throw 'Store profile must use its explicit backing directory'}
  if((Get-PanelProfile $family $false) -ne (Join-Path $cache 'Roaming\Codex')){throw 'classic profile mapping is wrong'}
  if((Get-PanelStateRoot) -ne (Join-Path $cache 'Local\CodexContextPanel')){throw 'state must use one shared backing directory'}
  $env:CODEX_PANEL_STATE_DIR=Join-Path $WorkRoot 'override'
  if((Get-PanelStateRoot) -ne $env:CODEX_PANEL_STATE_DIR){throw 'isolated state override was lost'}
  Write-Output 'Store profile and state paths are explicit; ordinary Roaming is ignored'
  $now=[DateTime]::UtcNow
  $app=[pscustomobject]@{ProcessId=123;CommandLine='ChatGPT.exe'}
  $status=[pscustomobject]@{ownerPid=999;phase='connected';windows=1;updatedAt=$now.ToString('o')}
  if((Get-PanelConnectionState $app $status $now) -ne 'restart-required'){throw 'An old owner masked a missing endpoint'}
  if((Get-PanelConnectionState $null $status $now) -ne 'not-running'){throw 'A closed app was reported as open'}
  $app.CommandLine='ChatGPT.exe --remote-debugging-port=0'
  $status.ownerPid=123
  if((Get-PanelConnectionState $app $status $now) -ne 'connected'){throw 'Live owner not recognized'}
  if((Get-PanelConnectionState $app $status ($now.AddSeconds(45))) -ne 'waiting'){throw 'Stale heartbeat accepted'}
  Write-Output 'Live, closed, missing endpoint and stale owner checks passed'
  # Capture task registration without changing Task Scheduler on the test host.
  function Register-ScheduledTask {
    param($TaskName,[xml]$Xml,[switch]$Force)
    $script:panelTaskXml=$Xml
  }
  Set-PanelMaintenance $WorkRoot
  $subscription=[xml]$script:panelTaskXml.Task.Triggers.EventTrigger.Subscription
  $filter=$subscription.QueryList.Query.Select.InnerText
  foreach($case in @(
    @{operation=1; app='ChatGPT'; expected=$true},
    @{operation=6; app='Codex'; expected=$true},
    @{operation=4; app='ChatGPT'; expected=$false},
    @{operation=5; app='ChatGPT'; expected=$false},
    @{operation=1; app='Other'; expected=$false}
  )){
    $eventXml=[xml]('<Event><System><EventID>400</EventID></System><EventData><Data Name="DeploymentOperation">'+$case.operation+'</Data><Data Name="PackageDisplayName">'+$case.app+'</Data></EventData></Event>')
    if([bool]$eventXml.SelectSingleNode($filter) -ne $case.expected){
      throw "Unexpected deployment match for $($case.app), operation $($case.operation)"
    }
  }
  Write-Output 'Store Add and Register events accepted; Stage, Remove and other apps ignored'
}finally{$env:LOCALAPPDATA=$oldLocal;$env:APPDATA=$oldRoaming;$env:CODEX_PANEL_STATE_DIR=$oldState}
