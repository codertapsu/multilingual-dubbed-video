#requires -Version 5.1
<#
.SYNOPSIS
  Fetch the PINNED Node.js the orchestrator sidecar is built on, verify it, and
  output its path.

.DESCRIPTION
  Windows counterpart of scripts/package/fetch-node.sh. The orchestrator sidecar
  is a Node SEA: this node.exe is both the program that makes the blob and the
  binary the blob is injected into, so its version IS the backend's runtime.

  The build used whatever node was on PATH until 2026-11-29, and Windows builds
  shipped 24.15.0. Its libuv passed RtlGetVersion an OSVERSIONINFOW whose size
  field was never set, on every TCP connect; now and then Windows wrote past it
  onto the stack cookie and the backend died with a silent 0xC0000409 (see the
  "node" entry of pinned-downloads.json). Pinned, the runtime is a reviewable
  diff like every other bundled binary.

  The download is cached under apps\desktop\src-tauri\binaries\.node and checked
  against its sha256 on every run. The ONLY thing written to the output stream
  is the path of node.exe; progress goes to the host.

.PARAMETER TargetTriple
  Override the auto-detected Rust host triple.
#>
[CmdletBinding()]
param(
  [string]$TargetTriple = $env:TARGET_TRIPLE
)

$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot  = Resolve-Path (Join-Path $ScriptDir "..\..")
$CacheRoot = Join-Path $RepoRoot "apps\desktop\src-tauri\binaries\.node"

function Resolve-Triple {
  if ($TargetTriple) { return $TargetTriple }
  if (Get-Command rustc -ErrorAction SilentlyContinue) {
    $line = (& rustc -Vv | Select-String '^host:').ToString()
    return ($line -replace '^host:\s*', '').Trim()
  }
  throw "rustc not found and TargetTriple not set."
}

$Triple = Resolve-Triple
$pins = (Get-Content -Raw (Join-Path $ScriptDir "pinned-downloads.json") | ConvertFrom-Json).node
if (-not $pins) { throw "pinned-downloads.json has no ""node"" entry." }
$version = $pins.version
if (-not ($pins.PSObject.Properties.Name -contains $Triple)) {
  throw "pinned-downloads.json pins no Node $version for $Triple."
}
$pin = $pins.$Triple
$cache = Join-Path $CacheRoot "v$version-$Triple"
New-Item -ItemType Directory -Force -Path $cache | Out-Null
$fileName = ($pin.url -split '/')[-1]
$download = Join-Path $cache $fileName

function Test-Pin([string]$Path) {
  if (-not (Test-Path $Path)) { return $false }
  return (Get-FileHash -Algorithm SHA256 -Path $Path).Hash.ToLowerInvariant() -eq $pin.sha256.ToLowerInvariant()
}

if (-not (Test-Pin $download)) {
  Write-Host "==> Downloading Node $version for $Triple"
  Write-Host "    $($pin.url)"
  $partial = "$download.partial"
  Remove-Item -Force $partial -ErrorAction SilentlyContinue
  $ProgressPreference = 'SilentlyContinue'
  Invoke-WebRequest -Uri $pin.url -OutFile $partial -UseBasicParsing
  $actual = (Get-FileHash -Algorithm SHA256 -Path $partial).Hash.ToLowerInvariant()
  if ($actual -ne $pin.sha256.ToLowerInvariant()) {
    Remove-Item -Force $partial -ErrorAction SilentlyContinue
    throw "Node $version for $Triple failed its checksum.`n       expected $($pin.sha256)`n       actual   $actual`n       Refresh the ""node"" entry of scripts/package/pinned-downloads.json from https://nodejs.org/dist/v$version/SHASUMS256.txt."
  }
  Move-Item -Force $partial $download
}
Write-Host "    sha256 OK (Node $version $Triple)"

if ($fileName -like '*.exe') {
  $node = $download
} else {
  # A tarball (only when this script runs on a non-Windows PowerShell).
  $node = Join-Path $cache "node-v$version\bin\node"
  if (-not (Test-Path $node)) {
    & tar -xzf $download -C $cache
    if ($LASTEXITCODE -ne 0) { throw "tar could not unpack $download." }
    $unpacked = Get-ChildItem $cache -Directory | Where-Object { $_.Name -like "node-v$version-*" } | Select-Object -First 1
    if (-not $unpacked) { throw "the Node archive held no node-v$version-* folder." }
    Rename-Item $unpacked.FullName "node-v$version"
  }
}

$reported = (& $node --version).Trim()
if ($reported -ne "v$version") { throw "$node reports $reported, not the pinned v$version." }
Write-Output $node
