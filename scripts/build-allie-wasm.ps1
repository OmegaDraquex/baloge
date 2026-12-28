$ErrorActionPreference = "Stop"
$rootDir = Split-Path -Parent $PSScriptRoot
$crateDir = Join-Path $rootDir "native\allie-cli"

$cargoArgs = @()
if (-not (Get-Command link.exe -ErrorAction SilentlyContinue)) {
  if (Get-Command gcc.exe -ErrorAction SilentlyContinue) {
    $cargoArgs = @("+stable-x86_64-pc-windows-gnu")
  }
}

Push-Location $crateDir
try {
  $env:CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_RUSTFLAGS = "-C target-feature=+simd128"
  Write-Host "[build-allie-wasm] Building wasm32-unknown-unknown (+simd128) ..."
  cargo @cargoArgs build --release --lib --target wasm32-unknown-unknown
  if ($LASTEXITCODE -ne 0) { throw "cargo wasm32 build failed" }

  $built = Join-Path $crateDir "target\wasm32-unknown-unknown\release\allie_wasm.wasm"
  $outDir = Join-Path $rootDir "public\allie"
  New-Item -ItemType Directory -Force -Path $outDir | Out-Null
  $outWasm = Join-Path $outDir "allie-wasm.wasm"
  Copy-Item -Force $built $outWasm

  $sizeKb = [Math]::Round((Get-Item $outWasm).Length / 1KB, 1)
  Write-Host "[build-allie-wasm] Built $outWasm ($sizeKb KiB)"
} finally {
  Pop-Location
}
