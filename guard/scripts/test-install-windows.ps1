$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'install-windows.ps1')

$failures = 0
function Check([string]$Name, [bool]$Passed) {
  if ($Passed) { "PASS $Name" } else { "FAIL $Name"; $script:failures++ }
}

$work = Join-Path ([IO.Path]::GetTempPath()) ('guard-install-test-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $work | Out-Null
try {
  foreach ($name in 'checked', 'swapped') {
    $folder = Join-Path $work $name
    New-Item -ItemType Directory -Path $folder | Out-Null
    Set-Content -Path (Join-Path $folder 'guard.exe') -Value $name -Encoding ASCII
    Microsoft.PowerShell.Archive\Compress-Archive -Path (Join-Path $folder 'guard.exe') -DestinationPath (Join-Path $work "$name.zip")
  }
  $package = Join-Path $work 'package.zip'
  $config = Join-Path $work 'config.json'
  Set-Content -Path $config -Value '{}' -Encoding ASCII
  $root = Join-Path $work 'root'
  New-Item -ItemType Directory -Path $root | Out-Null

  $staging = Join-Path $work 'staging'
  New-SystemOnlyFolder $staging
  $acl = Get-Acl $staging
  $sids = $acl.Access | ForEach-Object { $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value } | Sort-Object -Unique
  Check 'the staging folder is only for SYSTEM and Administrators, with no inheritance' ($acl.AreAccessRulesProtected -and (($sids -join ',') -eq 'S-1-5-18,S-1-5-32-544'))

  Copy-Item (Join-Path $work 'checked.zip') $package -Force
  $refused = $false
  try { Install-Guard $package $config '' $root } catch { $refused = $_.Exception.Message -eq 'the guard package sha256 is required' }
  Check 'a package without a sha256 is refused' $refused

  $refused = $false
  try { Install-Guard $package $config ('0' * 64) $root } catch { $refused = $_.Exception.Message -eq 'the guard package hash does not match' }
  Check 'a package with another sha256 is refused' $refused

  $sha256 = (Microsoft.PowerShell.Utility\Get-FileHash -Algorithm SHA256 -Path $package).Hash
  $script:extracted = ''
  function Get-FileHash([string]$Algorithm, [string]$Path) {
    $result = Microsoft.PowerShell.Utility\Get-FileHash -Algorithm $Algorithm -Path $Path
    Copy-Item (Join-Path $work 'swapped.zip') $package -Force
    $result
  }
  function Expand-Archive([string]$Path, [string]$DestinationPath) {
    Microsoft.PowerShell.Archive\Expand-Archive -Path $Path -DestinationPath $DestinationPath
    $script:extracted = (Get-Content (Join-Path $DestinationPath 'guard.exe') -Raw).Trim()
  }
  try { Install-Guard $package $config $sha256 $root } catch { }
  Check 'a package swapped right after the sha256 check is not the one installed' ($script:extracted -eq 'checked')
  Check 'the staging folder is gone afterwards' (-not (Get-ChildItem $root -Directory | Where-Object { $_.Name -like 'Guard Install *' }))
} finally {
  Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
}
if ($failures -gt 0) { exit 1 }
