# Baloge

A calm, minimal, dark-mode-only chess tactics & game trainer built with a portable TypeScript core (Vite + React + Capacitor) — runs completely offline as an **iPhone / iPad / Desktop PWA** and as a native **Android** app.

**Live Web / PWA:** https://ajbianchi.com/baloge/

<p align="center"><img src="docs/demo.webp" alt="Baloge FSRS-7 chess tactics and game trainer demo" width="320" /></p>

## Why Baloge?
Baloge is a minimal offline chess app: play Allie, a human-like opponent running on your device, and drill your own blunders as spaced-repetition puzzles.

## Features

### Puzzle Mode (FSRS-7 + Anti-Burnout Flow Pacing)
- **50,000-Puzzle Offline Pack:** Bit-packed CC0 Lichess `LPZ2` database (`2.2 MiB`, ratings 400–2400+) with O(log N) rating-band sampling and 64-bit tactical motif metadata.
- **Strict Binary FSRS-7 Scheduling:** Pure `Pass` (`Good`) / `Fail` (`Again`) grading at `70%` desired retention with zero hints, zero puzzle countdown clocks, zero overdue "wall of work" counters, an AFK-safe solve timer that pauses automatically when backgrounded, and a quiet **"Don't see it"** escape button (fading in after 15s of active thinking so you can log an honest `Fail`, see the winning move arrow, and recover with an anti-tilt softball instead of guessing). On Android, a bundled native `fsrs-rs` (`libfsrs_opt.so`) binary silently auto-reoptimizes your personal 34-parameter FSRS-7 weights in the background.
- **Invisible Anti-Burnout Pacing (`SessionFlowDirector`):**
  - **2-Puzzle Cold Warmup:** Every session opens straight onto the board with 2 approachable comfort puzzles before serving heavy due blunders.
  - **Anti-Tilt Softballs:** Failing a puzzle automatically interleaves 1 quick pattern-recognition puzzle (escalating to 2 on consecutive misses) to break tilt spirals.
  - **Anti-Grind Cadence:** After 2 consecutive deep calculation puzzles (≥ 3 player moves, high-rated grinds, or multi-move personal blunders), automatically inserts a crisp 1–2 move tactical breather.
  - **Rolling Motif Diversity:** Soft-enforces a 3-puzzle cooldown per tactical motif and at most 3 appearances per motif in any 15-puzzle window so you read the board instead of guessing the theme.
  - **FSRS-Pure Redemption:** Cleanly solving a previously-lapsed puzzle on its natural FSRS return is marked `Pass · Redemption` with zero same-session retry detention and zero synthetic logs.
- **Grounded `"Why?"` Explanations:** Instant deterministic offline tactical takeaways, plus an optional BYOK Gemini coach validated against `chess.js` legality with live board arrows.

### Game Mode & Human-Friendly Blunder Mining
- **Matchmaking & Persistence:** Roll the SVG die for White or Black (`Untimed`, `5+0`, or `10+0`), face Elo-matched opponents (`±50` Elo, independent Game Elo starting at `600` so game streaks never distort puzzle difficulty), no takebacks, smart two-tap resign (only unlocks when you have no mating material left or virtually zero win chance for 2+ consecutive turns), and full board & clock persistence across app closures.
- **Dual On-Device Opponents:**
  - **Stockfish 19:** Calibrated MultiPV softmax below 1320 Elo and native `UCI_LimitStrength` at 1320+ (isolated native subprocess on Android; single-threaded WASM Worker on Web/iOS).
  - **Allie 2.2 / 2.3 (optional human-like neural opponent):** Upload `model.safetensors` from [`yimingzhang/allie-2.2`](https://huggingface.co/yimingzhang/allie-2.2) in **Settings → Game Opponent → Allie 2.2**:
    - **Web / iPhone / iPad PWA:** Runs in a WebAssembly SIMD128 Worker with on-demand OPFS MoE expert streaming (~189 MiB peak RAM, zero COOP/COEP headers).
    - **Android:** Runs natively via `liballie.so` (ARM64 NEON + zero-copy read-only `mmap`).
- **Deep, Human-Friendly Personal Blunder & Flagged-Position Mining:** During a game, tap the quiet flag button on any turn where you can't think of a plan (`0` hints/spoilers mid-game). After the game ends, Baloge analyzes both your blunders and flagged positions with Stockfish (`depth 18/16`, `MultiPV 5`, forcing-line verification up to 9 plies, `≥ -75 cp` starting and terminal soundness floor) + Allie 2.2 human-move ranking — turning healthy flagged spots where a clearer human move existed into `Flagged` FSRS puzzles and letting you review them right on the Game Over screen with `"Why?"` explanations. Legacy personal blunders are silently re-verified in the background without blocking play.

### Audio & Data Portability
- **Calm, Tactile Audio:** 48 kHz synthesized classic wooden piece move/capture clacks, a muted low-wood thud on wrong puzzle moves (never a harsh buzzer), and a warm Lo-Fi Rhodes Shepard arpeggio on solves — unlocked cleanly for iOS Safari standalone PWAs.
- **Local-First & Portable:** All progress lives in IndexedDB with one-tap Zod-validated JSON backup export/import (automatically stripping API keys and untrusted fields).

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
