param(
  [string]$Package = '',
  [string]$Config = '',
  [string]$Sha256 = ''
)
$ErrorActionPreference = 'Stop'

function New-SystemOnlyFolder([string]$Path) {
  $acl = New-Object Security.AccessControl.DirectorySecurity
  $acl.SetAccessRuleProtection($true, $false)
  foreach ($sid in 'S-1-5-18', 'S-1-5-32-544') { $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule (New-Object Security.Principal.SecurityIdentifier $sid), 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')) }
  if (Test-Path $Path) { Set-Acl -Path $Path -AclObject $acl } else { [IO.Directory]::CreateDirectory($Path, $acl) | Out-Null }
}

function Copy-CheckedPackage([string]$Package, [string]$Sha256, [string]$Folder) {
  $copy = Join-Path $Folder 'guard-windows.zip'
  if ($Sha256 -notmatch '^[0-9A-Fa-f]{64}$') { throw 'the guard package sha256 is required' }
  Copy-Item -Path $Package -Destination $copy
  if ((Get-FileHash -Algorithm SHA256 -Path $copy).Hash -ne $Sha256) { throw 'the guard package hash does not match' }
  $copy
}

function Install-Guard([string]$Package, [string]$Config, [string]$Sha256, [string]$Root = $env:ProgramData) {
  $staging = Join-Path $Root ('Guard Install ' + [Guid]::NewGuid().ToString('N'))
  New-SystemOnlyFolder $staging
  try {
    $copy = Copy-CheckedPackage $Package $Sha256 $staging
    Expand-Archive -Path $copy -DestinationPath (Join-Path $staging 'package')
    $binary = Join-Path $staging 'package\guard.exe'
    $identity = & $binary identity windows
    if ($LASTEXITCODE -ne 0) { throw "guard identity exited with $LASTEXITCODE" }
    $line = $identity | Where-Object { $_ -like 'Dir=*' }
    if (-not $line) { throw 'this package does not say where it installs' }
    $guardDir = Join-Path $Root (Split-Path $line.Substring(4) -Leaf)
    New-SystemOnlyFolder $guardDir
    [IO.File]::WriteAllText((Join-Path $guardDir 'config.json'), [IO.File]::ReadAllText($Config))
    & $binary install
    if ($LASTEXITCODE -ne 0) { throw "guard install exited with $LASTEXITCODE" }
  } finally {
    Remove-Item -Recurse -Force $staging -ErrorAction SilentlyContinue
  }
}

if ($Package) {
  if (-not $Config -or -not $Sha256) { throw 'usage: install-windows.ps1 <guard-windows.zip> <config.json> <sha256>' }
  Install-Guard $Package $Config $Sha256
}
