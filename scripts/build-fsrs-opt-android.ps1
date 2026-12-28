param(
  [string[]]$Targets = @("aarch64-linux-android", "x86_64-linux-android"),
  [string]$ApiLevel = "26"
)

$ErrorActionPreference = "Stop"
$rootDir = Split-Path -Parent $PSScriptRoot
$crateDir = Join-Path $rootDir "native\fsrs-opt"

$ndkHome = if ($env:ANDROID_NDK_HOME) { $env:ANDROID_NDK_HOME } else { "$env:LOCALAPPDATA\Android\Sdk\ndk\27.1.12297006" }
if (-not (Test-Path $ndkHome)) {
  Write-Warning "[build-fsrs-opt-android] ANDROID_NDK_HOME not found ($ndkHome). Skipping native compile."
  exit 0
}

$toolchainBin = Join-Path $ndkHome "toolchains\llvm\prebuilt\windows-x86_64\bin"
$llvmStrip = Join-Path $toolchainBin "llvm-strip.exe"
$llvmObjdump = Join-Path $toolchainBin "llvm-objdump.exe"

$cargoArgs = @()
if (-not (Get-Command link.exe -ErrorAction SilentlyContinue)) {
  if (Get-Command gcc.exe -ErrorAction SilentlyContinue) {
    $cargoArgs = @("+stable-x86_64-pc-windows-gnu")
  }
}

Push-Location $crateDir
try {
  foreach ($target in $Targets) {
    if ($target -eq "aarch64-linux-android") {
      $abi = "arm64-v8a"
      $linker = Join-Path $toolchainBin "aarch64-linux-android$ApiLevel-clang.cmd"
      $env:CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER = $linker
      $env:CARGO_TARGET_AARCH64_LINUX_ANDROID_RUSTFLAGS = "-C link-arg=-Wl,-z,max-page-size=16384 -C link-arg=-Wl,-z,common-page-size=16384"
    } elseif ($target -eq "x86_64-linux-android") {
      $abi = "x86_64"
      $linker = Join-Path $toolchainBin "x86_64-linux-android$ApiLevel-clang.cmd"
      $env:CARGO_TARGET_X86_64_LINUX_ANDROID_LINKER = $linker
      $env:CARGO_TARGET_X86_64_LINUX_ANDROID_RUSTFLAGS = "-C link-arg=-Wl,-z,max-page-size=16384 -C link-arg=-Wl,-z,common-page-size=16384"
    } else {
      throw "Unsupported target: $target"
    }

    Write-Host "[build-fsrs-opt-android] Building $target ($abi) ..."
    cargo @cargoArgs build --release --target $target
    if ($LASTEXITCODE -ne 0) { throw "cargo build failed for $target" }

    $builtBin = Join-Path $crateDir "target\$target\release\fsrs-opt"
    $outDir = Join-Path $rootDir "android\app\src\main\jniLibs\$abi"
    New-Item -ItemType Directory -Force -Path $outDir | Out-Null
    $outSo = Join-Path $outDir "libfsrs_opt.so"

    Copy-Item -Force $builtBin $outSo
    & $llvmStrip --strip-all $outSo
    if ($LASTEXITCODE -ne 0) { throw "llvm-strip failed for $outSo" }

    $sizeMb = [Math]::Round((Get-Item $outSo).Length / 1MB, 2)
    Write-Host "[build-fsrs-opt-android] Built $outSo ($sizeMb MiB)"

    Write-Host "[build-fsrs-opt-android] Verifying 16 KB ELF LOAD alignment for $abi :"
    $dump = & $llvmObjdump -p $outSo | Select-String "LOAD"
    $dump | ForEach-Object { Write-Host "  $($_.Line)" }
    if (-not ($dump | Select-String "2\*\*14")) {
      throw "16 KB alignment check failed for $outSo (expected align 2**14)"
    }
  }
} finally {
  Pop-Location
}

Write-Host "[build-fsrs-opt-android] All requested ABIs built and verified!"
