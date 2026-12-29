# Baloge

A minimal, dark-mode-only chess tactics & game trainer built with a portable TypeScript core (Vite + React + Capacitor) — runs offline as an **iPhone / iPad / Desktop PWA** and as a native **Android** app.

**Live Web / PWA:** https://ajbianchi.com/baloge/

<p align="center"><img src="docs/demo.webp" alt="Baloge FSRS-7 chess tactics and game trainer demo" width="320" /></p>

## Features
- **Puzzle Mode (FSRS-7):** 50,000-puzzle bit-packed CC0 Lichess `LPZ2` pack (`2.2 MiB`), strict binary `Pass` / `Fail` FSRS-7 scheduling (`70%` desired retention), zero hints, and grounded `"Why?"` explanations (instant offline templates + optional BYOK Gemini coach with live board arrows).
- **Game Mode:** Roll the SVG die for White or Black (`Untimed`, `5+0`, or `10+0`), Elo-matched opponents (`±50` Elo, starting at `600`), no resign / no takebacks, full state & clock persistence across reloads/closures, and silent background Stockfish blunder mining directly into your Puzzle queue.
- **Dual Game Opponents:**
  - **Stockfish 19** (calibrated MultiPV sampling below 1320 Elo; native `UCI_LimitStrength` at 1320+; isolated native subprocess on Android, single-threaded WASM Worker on web/iOS).
  - **Allie 2.2 / 2.3 (optional human-like opponent):** Upload `model.safetensors` from [`yimingzhang/allie-2.2`](https://huggingface.co/yimingzhang/allie-2.2) in **Settings → Game Opponent → Allie 2.2**:
    - **Web / iPhone / iPad PWA:** Runs in a WebAssembly SIMD128 Worker with on-demand OPFS MoE expert streaming (~190 MiB RAM, zero COOP/COEP headers).
    - **Android:** Runs natively via `liballie.so` (ARM64 NEON + zero-copy read-only `mmap`).
- **PGN Import:** Paste or share PGN games to mine your worst blunders into due FSRS cards.

## Add to Home Screen (iPhone & iPad)
1. Open **https://ajbianchi.com/baloge/** in **Safari**.
2. Tap **Share** → **Add to Home Screen** → **Add**.
3. Launch **Baloge** from your Home Screen for full-screen offline play.

## Local Development
```bash
npm install
npm test
npm run dev
```

Build the static PWA:
```bash
npm run build
```

### Optional Native Builds (Android & Allie WASM)
- **Allie WASM (`public/allie/allie-wasm.wasm`):** `./scripts/build-allie-wasm.ps1` (requires `wasm32-unknown-unknown` Rust target).
- **Android native binaries (`libstockfish.so`, `libfsrs_opt.so`, `liballie.so`):** Run `./scripts/build-stockfish-android.ps1`, `./scripts/build-fsrs-opt-android.ps1`, and `./scripts/build-allie-android.ps1` with Android NDK 27+, then `npx cap sync android` and `./android/gradlew assembleDebug`.

## Licenses & Attribution
Application code is MIT-licensed ([LICENSE](./LICENSE)). See [THIRD_PARTY_LICENSES.md](./THIRD_PARTY_LICENSES.md) for Stockfish (GPL-3.0), Allie 2.2 (MIT), `fsrs-rs` (BSD-3-Clause), Cburnett piece artwork (CC BY-SA 3.0), and Lichess puzzles (CC0).
