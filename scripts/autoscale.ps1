[CmdletBinding()]
param(
  [ValidatePattern('^[a-z0-9][a-z0-9_-]*$')]
  [string]$Project = 'registry-scale',
  [ValidateRange(1, 3)]
  [int]$MinimumReplicas = 1,
  [ValidateRange(1, 3)]
  [int]$MaximumReplicas = 3,
  [ValidateRange(1, 100)]
  [int]$ScaleUpCpuPercent = 70,
  [ValidateRange(0, 99)]
  [int]$ScaleDownCpuPercent = 25,
  [ValidateRange(1, 60)]
  [int]$SampleSeconds = 10,
  [ValidateRange(1, 60)]
  [int]$ScaleUpSamples = 3,
  [ValidateRange(1, 60)]
  [int]$ScaleDownSamples = 6,
  [ValidateRange(0, 600)]
  [int]$CooldownSeconds = 45
)

$ErrorActionPreference = 'Stop'
if ($MinimumReplicas -gt $MaximumReplicas -or $ScaleDownCpuPercent -ge $ScaleUpCpuPercent) {
  throw 'Replica bounds and CPU thresholds must be in ascending order.'
}

$root = Split-Path -Parent $PSScriptRoot
$compose = @('compose', '-p', $Project, '-f', (Join-Path $root 'compose.yaml'),
  '-f', (Join-Path $root 'compose.scale.yaml'))
$proxy = @(docker @compose ps --status running -q proxy)
if ($LASTEXITCODE -ne 0 -or $proxy.Count -ne 1) {
  throw 'Start the Compose stack with compose.scale.yaml before starting the controller.'
}

$highSamples = 0
$lowSamples = 0
$nextScaleTime = [DateTimeOffset]::MinValue
Write-Host "Watching $Project API CPU. Press Ctrl+C to stop the controller."

while ($true) {
  $containerIds = @(docker @compose ps --status running -q api)
  if ($LASTEXITCODE -ne 0 -or $containerIds.Count -eq 0) {
    throw 'No running API replicas found.'
  }

  $health = @(docker inspect --format '{{.State.Health.Status}}' @containerIds)
  if ($LASTEXITCODE -ne 0 -or $health.Count -ne $containerIds.Count -or $health -ne 'healthy') {
    $highSamples = 0
    $lowSamples = 0
    Start-Sleep -Seconds $SampleSeconds
    continue
  }

  $samples = @(docker stats --no-stream --format '{{.CPUPerc}}' @containerIds)
  if ($LASTEXITCODE -ne 0 -or $samples.Count -ne $containerIds.Count -or
      ($samples | Where-Object { $_ -notmatch '^\d+(\.\d+)?%$' })) {
    $highSamples = 0
    $lowSamples = 0
    Start-Sleep -Seconds $SampleSeconds
    continue
  }

  $cpu = ($samples | ForEach-Object {
    [double]::Parse($_.TrimEnd('%'), [Globalization.CultureInfo]::InvariantCulture)
  } | Measure-Object -Average).Average
  $replicas = $containerIds.Count
  Write-Host ('{0:HH:mm:ss} replicas={1} average CPU={2:F1}%' -f (Get-Date), $replicas, $cpu)

  if ([DateTimeOffset]::UtcNow -ge $nextScaleTime) {
    $highSamples = if ($cpu -ge $ScaleUpCpuPercent) { $highSamples + 1 } else { 0 }
    $lowSamples = if ($cpu -le $ScaleDownCpuPercent) { $lowSamples + 1 } else { 0 }
    $desired = [Math]::Max($MinimumReplicas, [Math]::Min($MaximumReplicas, $replicas))
    if ($highSamples -ge $ScaleUpSamples -and $replicas -lt $MaximumReplicas) {
      $desired = [Math]::Max($MinimumReplicas, $replicas + 1)
    }
    if ($lowSamples -ge $ScaleDownSamples -and $replicas -gt $MinimumReplicas) {
      $desired = [Math]::Min($MaximumReplicas, $replicas - 1)
    }

    if ($desired -ne $replicas) {
      & {
        # Windows PowerShell can treat Docker's stderr progress as an error in background jobs.
        $ErrorActionPreference = 'Continue'
        docker @compose --progress quiet up -d --no-deps --no-build --no-recreate --scale "api=$desired" api
        if ($LASTEXITCODE -ne 0) { throw "Could not scale API to $desired replicas." }
      }
      Write-Host "Scaled API from $replicas to $desired."
      $nextScaleTime = [DateTimeOffset]::UtcNow.AddSeconds($CooldownSeconds)
      $highSamples = 0
      $lowSamples = 0
    }
  }
  Start-Sleep -Seconds $SampleSeconds
}
