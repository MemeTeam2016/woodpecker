# Woodpecker Trainer

A browser trainer for the **Woodpecker Method** (Smith & Tikkanen): solve the same
puzzle set 7 times, aiming to finish each cycle in half the time of the one before.

**Live:** https://memeteam2016.github.io/woodpecker/

## Features
- Import your own puzzles: **PGN** (FEN tag + main line), **FEN/EPD** lines
  (`FEN Qxf7+ Kxf7 …` or `bm Qxf7+;`), or the **Lichess puzzle CSV**.
- Lichess-style solving: make a move; a wrong move is rejected and taken back
  without revealing the answer. "View solution" appears only after a mistake.
- 7 cycles with a **day counter** and live clock for the current cycle.
- From cycle 2 on, a **goal of half the previous cycle's time**, with a deadline
  and an ahead/behind-pace indicator.
- **Open in Lichess** for any position.
- **Stockfish 19 lite** runs in the browser (WebAssembly, ~1.9 MB, loaded on first use):
  engine lines, and checking moves in puzzles that have no stored solution.
- Progress is saved in your browser; export/import it as JSON.

## License
GPL-3.0-or-later (it bundles [Chessground](https://github.com/lichess-org/chessground), GPL-3.0).
[chess.js](https://github.com/jhlywa/chess.js) is BSD-2-Clause (`vendor/LICENSE-chess.js`).
[Stockfish.js](https://github.com/nmrugg/stockfish.js) 19 lite is GPL-3.0 (`vendor/stockfish/`).
