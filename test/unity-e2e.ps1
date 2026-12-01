#requires -Version 5.1
<#
  End-to-end test of the Unity listener (Windows): create a throwaway Unity project, add
  listeners/unity/GameLoopRpc.cs and a one-scene demo, make a Development Build, then run
  test/selftest.js against the built game (launch, exec, a write command, in-game shot, log, close).

    .\test\unity-e2e.ps1 -Unity 'C:\Program Files\Unity\Hub\Editor\6000.4.0f1\Editor\Unity.exe' [-Work <dir>] [-Keep]

  Needs a Hub-activated editor with Windows build support, Node and Python. The work folder is
  deleted afterwards unless -Keep.
#>
param(
  [Parameter(Mandatory)][string]$Unity,
  [string]$Work = (Join-Path ([IO.Path]::GetTempPath()) ('game-loop-unity-' + [guid]::NewGuid().ToString('N').Substring(0, 8))),
  [switch]$Keep
)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$proj = Join-Path $Work 'GameLoopDemo'

function Invoke-Unity([string[]]$UnityArgs, [string]$Log) {
  $p = Start-Process -FilePath $Unity -ArgumentList $UnityArgs -Wait -PassThru -NoNewWindow
  if ($p.ExitCode -ne 0) { Get-Content $Log -Tail 40 -ErrorAction SilentlyContinue; throw "Unity exited with $($p.ExitCode) (log: $Log)" }
}

try {
  New-Item -ItemType Directory -Force $Work | Out-Null
  "== creating project in $proj"
  Invoke-Unity @('-batchmode', '-quit', '-createProject', $proj, '-logFile', "$Work\create.log") "$Work\create.log"

  New-Item -ItemType Directory -Force "$proj\Assets\GameLoop", "$proj\Assets\Editor" | Out-Null
  Copy-Item "$repo\listeners\unity\GameLoopRpc.cs" "$proj\Assets\GameLoop\"
  Copy-Item "$repo\test\unity\DemoSpinner.cs" "$proj\Assets\GameLoop\"
  Copy-Item "$repo\test\unity\Editor\BuildDemo.cs" "$proj\Assets\Editor\"

  "== building the Development Build"
  Invoke-Unity @('-batchmode', '-quit', '-projectPath', $proj, '-buildTarget', 'Win64', '-executeMethod', 'BuildDemo.Build', '-logFile', "$Work\build.log") "$Work\build.log"
  $exe = Join-Path $proj 'Build\GameLoopDemo.exe'
  if (-not (Test-Path $exe)) { throw "no player at $exe (see $Work\build.log)" }

  $config = Join-Path $Work 'game.json'
  @{
    prefix = 'unitydemo'; title = 'the Unity demo build'; exe = $exe; cwd = (Split-Path $exe)
    args = @('-screen-fullscreen', '0', '-screen-width', '800', '-screen-height', '450')
    processName = 'GameLoopDemo'; port = 47818
    log = '%USERPROFILE%/AppData/LocalLow/GameLoopMcp/GameLoopDemo/Player.log'
    launchTimeoutSeconds = 60
  } | ConvertTo-Json | Set-Content $config -Encoding ascii

  "== self-test against the build"
  & node "$repo\test\selftest.js" $config --read 'find Spinner' --read 'objects Spin' --read 'scene' --write 'spin 180'
  $code = $LASTEXITCODE
  if ($code -ne 0) { throw "selftest failed ($code)" }
  "Unity end-to-end: passed"
}
finally {
  if (-not $Keep -and (Test-Path $Work)) { Remove-Item -Recurse -Force $Work -ErrorAction SilentlyContinue }
  elseif ($Keep) { "kept $Work" }
}
