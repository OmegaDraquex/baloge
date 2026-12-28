# Third-Party Licenses & Attribution

## Stockfish (GPL-3.0)
- **Web WASM fallback:** `stockfish@19.0.2` (`stockfish-19-lite-single.{js,wasm}`).
- **Android native binary:** Stockfish compiled as a separate standalone OS process (`libstockfish.so`) communicating solely via standard UCI stdin/stdout pipes.
- **License:** GNU General Public License v3.0 (GPL-3.0).
- **Source offer:** Full corresponding Stockfish source code is available at <https://github.com/official-stockfish/Stockfish> (and inside `node_modules/stockfish` for the pinned npm build).

## Cburnett Chess Piece Artwork (CC BY-SA 3.0)
- Default SVG piece graphics rendered by `react-chessboard` v5 are adapted from the Colin M.L. Burnett (Cburnett) chess piece set.
- **License:** Creative Commons Attribution-ShareAlike 3.0 Unported (CC BY-SA 3.0).

## Lichess Puzzle Database (CC0)
- Puzzle positions and themes are sliced from <https://database.lichess.org/lichess_db_puzzle.csv.zst>.
- **License:** Creative Commons Zero (CC0 1.0 Public Domain Dedication).

## FSRS Optimizer (`fsrs-rs`, BSD-3-Clause)
- **Android native binary:** Standalone isolated process (`libfsrs_opt.so`) compiled from the official `fsrs` v7.0.0 Rust crate (<https://github.com/open-spaced-repetition/fsrs-rs>).
- **License:** BSD-3-Clause.

## Allie 2.2 / `allie-fast` (MIT)
- **Android native binary:** Standalone isolated process (`liballie.so`) ported to ARM64 NEON / x86_64 from `y0mingzhang/allie` (`rust/allie-fast`, <https://github.com/y0mingzhang/allie>).
- **Model weights:** User-supplied `model.safetensors` from `yimingzhang/allie-2.2` or `allie-2.3` (MIT).
- **License:** MIT License.

## Key MIT Libraries
- `react-chessboard` v5 (MIT)
- `ts-fsrs` v6 (MIT)
- `chess.js` v1.4 (BSD-2-Clause)
