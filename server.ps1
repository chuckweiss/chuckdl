# Requires Windows Package Manager (winget)

# Elevate if needed
# $curr = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
# if (-not $curr.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
#   $args = "-NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`""
#   Start-Process -FilePath "powershell.exe" -ArgumentList $args -Verb RunAs
#   exit
# }

$startScript = Join-Path $PSScriptRoot 'start.ps1'
$retryDelaySeconds = 60

while ($true) {
  try {
    & $startScript
    $exitCode = if ($null -ne $LASTEXITCODE) { $LASTEXITCODE } elseif ($?) { 0 } else { 1 }
  }
  catch {
    $exitCode = 1
    Write-Warning "start.ps1 threw an error: $($_.Exception.Message)"
  }

  if ($exitCode -eq 0) {
    break
  }

  Write-Warning "start.ps1 failed with exit code $exitCode. Retrying in $retryDelaySeconds seconds..."
  Start-Sleep -Seconds $retryDelaySeconds
}
