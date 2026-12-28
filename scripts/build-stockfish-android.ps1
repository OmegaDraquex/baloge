param(
  [string[]]$Abis = @("arm64-v8a", "x86_64"),
  [string]$ApiLevel = "26",
  [string]$StockfishTag = "sf_19"
)

$ErrorActionPreference = "Stop"
$rootDir = Split-Path -Parent $PSScriptRoot
$srcRoot = Join-Path $rootDir ".cache\stockfish-src"
$sfSrc = Join-Path $srcRoot "src"

$ndkHome = if ($env:ANDROID_NDK_HOME) { $env:ANDROID_NDK_HOME } else { "$env:LOCALAPPDATA\Android\Sdk\ndk\27.1.12297006" }
if (-not (Test-Path $ndkHome)) {
  Write-Warning "[build-stockfish-android] ANDROID_NDK_HOME not found ($ndkHome). Skipping native compile; Web WASM fallback remains active."
  exit 0
}

$toolchainBin = Join-Path $ndkHome "toolchains\llvm\prebuilt\windows-x86_64\bin"
$llvmStrip = Join-Path $toolchainBin "llvm-strip.exe"
$llvmObjdump = Join-Path $toolchainBin "llvm-objdump.exe"

if (-not (Test-Path $sfSrc)) {
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $srcRoot) | Out-Null
  Write-Host "[build-stockfish-android] Cloning official-stockfish/Stockfish ($StockfishTag)..."
  git clone --depth 1 --branch $StockfishTag https://github.com/official-stockfish/Stockfish.git $srcRoot
  if ($LASTEXITCODE -ne 0) { throw "git clone Stockfish failed" }
}

# Read default NNUE filename from evaluate.h
$evalHeader = Get-Content (Join-Path $sfSrc "evaluate.h") -Raw
if ($evalHeader -match '#define\s+EvalFileDefaultName\s+"([^"]+)"') {
  $nnueName = $Matches[1]
  $nnuePath = Join-Path $sfSrc $nnueName
  if (-not (Test-Path $nnuePath)) {
    Write-Host "[build-stockfish-android] Downloading NNUE $nnueName ..."
    $tmp = "$nnuePath.tmp"
    curl.exe -fL --progress-bar "https://tests.stockfishchess.org/api/nn/$nnueName" -o $tmp
    if ($LASTEXITCODE -ne 0) { Remove-Item $tmp -Force -ErrorAction SilentlyContinue; throw "Failed to download NNUE $nnueName" }
    Move-Item -Force $tmp $nnuePath
  }
} else {
  throw "Could not determine EvalFileDefaultName from evaluate.h"
}

# Exact 26 SRCS from Stockfish sf_19 src/Makefile (excludes src/universal/* multi-arch wrappers)
$relSrcs = @(
  "attacks.cpp",
  "benchmark.cpp",
  "bitboard.cpp",
  "evaluate.cpp",
  "main.cpp",
  "misc.cpp",
  "movegen.cpp",
  "movepick.cpp",
  "position.cpp",
  "search.cpp",
  "thread.cpp",
  "timeman.cpp",
  "tt.cpp",
  "uci.cpp",
  "ucioption.cpp",
  "tune.cpp",
  "syzygy/tbprobe.cpp",
  "nnue/nnue_accumulator.cpp",
  "nnue/nnue_misc.cpp",
  "nnue/network.cpp",
  "nnue/features/half_ka_v2_hm.cpp",
  "nnue/features/full_threats.cpp",
  "nnue/features/pp_3wide.cpp",
  "engine.cpp",
  "score.cpp",
  "memory.cpp"
)
$cppFiles = $relSrcs | ForEach-Object { Join-Path $sfSrc ($_ -replace '/', '\') }
Write-Host "[build-stockfish-android] Using $($cppFiles.Count) Makefile SRCS files"

foreach ($abi in $Abis) {
  $outDir = Join-Path $rootDir "android\app\src\main\jniLibs\$abi"
  New-Item -ItemType Directory -Force -Path $outDir | Out-Null
  $outSo = Join-Path $outDir "libstockfish.so"
  $objDir = Join-Path $rootDir ".cache\sf-obj-$abi"
  New-Item -ItemType Directory -Force -Path $objDir | Out-Null

  if ($abi -eq "arm64-v8a") {
    $clang = Join-Path $toolchainBin "aarch64-linux-android$ApiLevel-clang++.cmd"
    $archFlags = @("-DUSE_NEON=8", "-DUSE_NEON_DOTPROD", "-march=armv8.2-a+dotprod")
    # Fallback to baseline armv8-a+neon so every arm64 phone runs without SIGILL
    $archFlags = @("-DUSE_NEON=8", "-march=armv8-a")
  } elseif ($abi -eq "x86_64") {
    $clang = Join-Path $toolchainBin "x86_64-linux-android$ApiLevel-clang++.cmd"
    # Portable x86_64 flags (SSE4.1/POPCNT safe on Android emulator, avoid AVX2/AVX512 SIGILL)
    $archFlags = @("-msse4.1", "-mpopcnt", "-DUSE_SSE41", "-DUSE_POPCNT", "-DUSE_SSSE3", "-DUSE_SSE2")
  } else {
    throw "Unsupported ABI: $abi"
  }

  $commonFlags = @(
    "-stdlib=libc++",
    "-std=c++17",
    "-O3",
    "-DNDEBUG",
    "-DIS_64BIT",
    "-DUSE_PTHREADS",
    "-fno-exceptions",
    "-fPIE",
    "-I$sfSrc"
  ) + $archFlags

  # Compile in parallel using PowerShell background jobs (up to CPU count)
  Write-Host "[build-stockfish-android] Compiling $abi ..."
  $objFiles = @()
  $jobs = @()
  $maxParallel = [Math]::Max(2, [Environment]::ProcessorCount - 1)

  foreach ($src in $cppFiles) {
    $rel = $src.Substring($sfSrc.Length + 1) -replace '[\\/]', '_'
    $obj = Join-Path $objDir ($rel -replace '\.cpp$', '.o')
    $objFiles += $obj
    if ((Test-Path $obj) -and ((Get-Item $obj).LastWriteTime -ge (Get-Item $src).LastWriteTime)) {
      continue
    }
    while (($jobs | Where-Object { $_.State -eq 'Running' }).Count -ge $maxParallel) {
      Start-Sleep -Milliseconds 100
    }
    $jobs += Start-Job -ScriptBlock {
      param($c, $flags, $s, $o, $dir)
      Set-Location $dir
      & $c @flags -c $s -o $o 2>&1
      if ($LASTEXITCODE -ne 0) { throw "Compile failed ($LASTEXITCODE) for $s" }
    } -ArgumentList $clang, $commonFlags, $src, $obj, $sfSrc
  }

  $jobs | Wait-Job | Out-Null
  foreach ($j in $jobs) {
    $out = Receive-Job $j
    if ($j.State -eq 'Failed') {
      Write-Host $out
      $jobs | Remove-Job -Force | Out-Null
      throw "One or more C++ units failed to compile for $abi"
    }
    Remove-Job $j -Force | Out-Null
  }

  Write-Host "[build-stockfish-android] Linking $outSo (static libstdc++, 16 KB ELF page aligned)..."
  $linkFlags = @(
    "-fPIE",
    "-pie",
    "-stdlib=libc++",
    "-static-libstdc++",
    "-Wl,-z,max-page-size=16384",
    "-Wl,-z,common-page-size=16384",
    "-lm",
    "-llog"
  )
  & $clang @objFiles @linkFlags -o $outSo
  if ($LASTEXITCODE -ne 0) { throw "Link failed for $abi" }

  & $llvmStrip --strip-all $outSo
  if ($LASTEXITCODE -ne 0) { throw "llvm-strip failed for $abi" }

  $sizeMb = [Math]::Round((Get-Item $outSo).Length / 1MB, 2)
  Write-Host "[build-stockfish-android] Built $outSo ($sizeMb MiB)"

  Write-Host "[build-stockfish-android] Verifying 16 KB ELF LOAD alignment for $abi :"
  $dump = & $llvmObjdump -p $outSo | Select-String "LOAD"
  $dump | ForEach-Object { Write-Host "  $($_.Line)" }
  if (-not ($dump | Select-String "2\*\*14")) {
    throw "16 KB alignment check failed for $outSo (expected align 2**14)"
  }
}

Write-Host "[build-stockfish-android] All requested ABIs built and verified!"
