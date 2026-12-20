# Move Coach — HS Engine

Move Coach is a chess practice site. It plays against **HS Engine**, an original chess engine built for this project, and makes the bot's moves look like moves people play. No other chess engine is used in the app.

The two parts stay separate. `src/lib/hs/` is a pure engine that plays for maximum strength, like a chess engine. Human-like play (the Maia-2 model, move sampling, level windows and slips) lives on top of it in the app files below. Keep human-like behaviour out of the engine files.

## What is in the app

- **HS Engine** (`src/lib/hs`): a TypeScript chess engine written from scratch. It uses a 0x88 board, Zobrist hashing, legal move generation, castling, en passant, promotion, repetition and draw detection, a tapered evaluation (material, piece-square tables, passed and connected pawns, pawn threats, knight outposts, rook on the seventh rank, bishop pair, king safety, mobility), and an alpha-beta search with iterative deepening, a transposition table shared across moves, principal variation search, null-move pruning, reverse futility pruning, razoring, late-move reductions and pruning, static exchange evaluation (SEE), history and countermove move ordering, quiescence search and MultiPV. It runs in a Web Worker so the board stays responsive.
- **Human moves** (`src/lib/humanizer.ts`, `src/lib/move-policy.ts`, `src/lib/maia.ts`): the engine's candidate moves are filtered and sampled by the level's settings. Maia-2, a model trained on human games, gives move probabilities that pull the choice towards human moves. Small human tells (development, castling, recaptures, avoiding early queen moves and aimless retreats) break close ties.
- **One shared decision path** (`src/lib/bot.ts`): the site and the test scripts call the same `chooseBotMove` function. It runs the level's search, the human model, a deeper look at mates and won positions, one verification search for a human move the shallow search missed, and then the level's selection.
- **Board flow**: choose your side and a level, play your moves by dragging pieces, see the bot reply automatically, view the move list, undo a full turn, or open `/analyze` for a free board with suggestions.

## Levels

There are eight levels, from 800 to 1800. "Strength" is a computer-engine rating estimate, not a FIDE rating.

| Level | Label | Search time | Depth cap | Lines | Loss window | Slip chance | Human weight |
| ----- | ----- | ----------- | --------- | ----- | ----------- | ----------- | ------------ |
| 800   | Beginner | 0.75 s | 6 | 20 | 270 cp | 13% | 1.5 |
| 1000  | Improver | 0.75 s | 5 | 16 | 295 cp | 5% | 4 |
| 1200  | Club | 0.75 s | 7 | 12 | 145 cp | 1% | 14 |
| 1400  | Skilled | 0.97 s | 7 | 14 | 175 cp | 1.8% | 15 |
| 1500  | Sharp | 1.08 s | 7 | 14 | 150 cp | 1% | 24 |
| 1600  | Advanced | 1.40 s | 8 | 16 | 100 cp | 0.3% | 60 |
| 1700  | Expert | 2.00 s | 10 | 12 | 70 cp | 0.1% | 100 |
| 1800  | Ace | 2.60 s | 12 | 8 | 40 cp | 0% | 200 |

A "slip" is a deliberate error: a legal move the level's own search did not rank, weighted towards captures, checks and loose pieces. A wide window and low human weight let weak levels pick plausible but inferior moves. A narrow window, deeper search and high human weight make strong levels both strong and varied.

The first time the human model is used, the browser downloads a roughly 43 MB Maia-2 ONNX model from [dxg7's model mirror](https://github.com/dxg7/maia-chess-models) and an ONNX Runtime Web binary. The model is SHA-256 verified. If it fails or is slow, the site falls back to the opening and move-style rules. Maia groups all ratings below 1100 together, so 800 and 1000 share its rating input, but HS Engine's search still differs.

## How the levels were calibrated

These calibration numbers were measured before the search upgrade described under "Engine strength summary" below. Re-run the calibration script to refresh them for the current engine.

Levels were tuned in offline games against two external xboard engines, which are development-only and are not part of the app:

- **TSCP 1.81** — CCRL Blitz rating 1608.
- **micro-Max 4.8** — CCRL Blitz rating 1853.

Depth-limited versions were rated against the full anchors (TSCP depth 2 ≈ 825, depth 3 ≈ 1120, depth 4 ≈ 1420, depth 5 ≈ 1500; micro-Max with its 1-second clock setting (about 75 ms per move in its own time formula) ≈ 1700 in this test setup). HS Engine then played matches with the shared `chooseBotMove` path, using 12 short opening lines, alternating colours, and fixed seeds. "Performance" is the Elo a level played at in its match, based on its score against the anchor.

| Level | Opponent | Games | Score | Performance |
| ----- | -------- | ----- | ----- | ----------- |
| 800   | TSCP depth 2 (~825) | 8 | 3/8 (37.5%) | ≈ 735 (tuning run; final slip chance is lower, so the shipped level should be slightly stronger) |
| 1000  | TSCP depth 2 (~825) | 8 | 6/8 (75%) | ≈ 1015 |
| 1200  | TSCP depth 3 (~1120) | 8 | 4.5/8 (56.3%) | ≈ 1165 (tuning run; final settings are slightly tighter, about 1180–1200) |
| 1400  | TSCP depth 4 (~1420) | 8 | 4.5/8 (56.3%) | ≈ 1460 (tuning run; final settings are slightly looser, about 1400–1440) |
| 1500  | TSCP depth 5 (~1500) | 4 | 1.5/4 (37.5%) | ≈ 1415 (small sample: three draws and one loss) |
| 1600  | TSCP depth 5 (~1500) | 4 | 2.5/4 (62.5%) | ≈ 1595 |
| 1700  | TSCP depth 5 (~1500) | 4 | 2/4 (50%, all draws at the 70-ply cap) | ≈ 1505; the sample is too small and capped to separate 1700 from 1600 |
| 1800  | micro-Max (~1700) | 2 of 4 finished | 2 draws (70-ply cap) | ≈ 1700; the run was stopped after two long games, so the 1800 label is an estimate from raw-engine speed (0.75 s raw scored 3.5/6 against the same anchor, about 1755) plus the final 2.6 s budget |

These matches are small. A score over 6–8 games has a wide error bar (roughly ±100 Elo or more), so treat the performance figures as estimates for this test setup, not certified ratings. The raw anchor measurements used for the ladder were: TSCP depth 2 scored 2/16 against depth 3; depth 3 scored 2/16 against depth 4; depth 4 scored 1.5/6 against TSCP at 1 s per move; depth 5 scored 7.5/12 against depth 4 and 3/12 against micro-Max. Those results place the fast depth-limited anchors at the approximate ratings shown above. The 1500–1800 rows are the least certain: their samples are very small, and in several games the 70-ply cap turned a small edge into a draw. Treat the top two labels as estimates with a possible error of 50–100 Elo.

## Measured scores

### Human-likeness and quality

These numbers were measured before the search upgrade described under "Engine strength summary" below. Re-run the script to refresh them for the current engine.

`scripts/human-likeness.mjs` runs the exact shared decision path on 12 positions (the starting position plus 11 opening and middlegame positions), two times each, for 24 moves per level. Every chosen move is scored two ways:

- **Human-likeness**: Maia-2, conditioned on the level's rating, says how likely a human is to play that move. The script reports `top1` (share of moves that are Maia's first choice), `top3`, mean Maia probability, and mean rank among legal moves. `ceiling` is the mean probability Maia gives its own first choice in those positions, so 100% of ceiling is a perfect imitator.
- **Quality**: a deeper HS Engine search (depth 12, 1.2 s, one line) scores the position before and after the chosen move. The script reports Lichess-style accuracy (win-percentage loss converted to a 0–100 accuracy score), mean centipawn loss, and the share of moves losing more than 100 cp or more than 300 cp.

Measured with the shipped settings:

| Level | Moves | top1 | top3 | Mean Maia p | Share of Maia ceiling | Mean rank | Accuracy | Mean loss | >100 cp | >300 cp |
| ----- | ----- | ---- | ---- | ----------- | --------------------- | --------- | -------- | --------- | ------- | ------- |
| 800 Beginner | 24 | 67% | 88% | 45.0% | 86% | 1.9 / 34 | 94.6% | 14 cp | 0% | 0% |
| 1000 Improver | 24 | 71% | 88% | 45.5% | 87% | 1.8 / 34 | 89.3% | 38 cp | 8% | 4% |
| 1200 Club | 24 | 96% | 100% | 57.3% | 100% | 1.0 / 34 | 94.4% | 14 cp | 0% | 0% |
| 1400 Skilled | 24 | 100% | 100% | 59.4% | 100% | 1.0 / 34 | 94.4% | 14 cp | 0% | 0% |
| 1500 Sharp | 24 | 100% | 100% | 59.2% | 100% | 1.0 / 34 | 94.4% | 14 cp | 0% | 0% |
| 1600 Advanced | 24 | 100% | 100% | 60.0% | 100% | 1.0 / 34 | 93.0% | 18 cp | 0% | 0% |
| 1700 Expert | 24 | 100% | 100% | 60.5% | 100% | 1.0 / 34 | 93.0% | 18 cp | 0% | 0% |
| 1800 Ace | 24 | 100% | 100% | 61.5% | 100% | 1.0 / 34 | 93.0% | 18 cp | 0% | 0% |

Across all eight levels (192 moves): **92% top1**, **97% top3**, mean Maia probability **56%**, and **96.6% of Maia's own top-choice ceiling**. Move quality against the depth-12 HS Engine reference: **93.3% average accuracy**, mean loss **18.7 cp**, and **1.04% of moves losing more than 100 cp** (2 of 192).

How to read these scores:

- **Human-look score: 79 / 100.** This is the average of two parts:
  - Agreement with Maia-2's first human choice: **91.7%** (top1; top3 is 96.9%).
  - Diversity closeness: **66.1%**. This is 100 minus the average gap, in percentage points, between how often the bot takes Maia's first choice (91.7% overall) and how often a human does. Maia's mean probability for its own first choice is 57.8% in these positions, so people pick it about 58% of the time. The bottom levels (67% and 71% top1) are close to human variety; levels 1200 and above take Maia's first choice 96%–100% of the time and are therefore too predictable.
  - The second part lowers the headline: a bot that always plays Maia's first move matches human choices but does not match human variety. The moves still look human because they are Maia's human moves; the bot is just less varied than a person.
- **Move quality: 93 / 100** (average accuracy against a deeper HS Engine search). Mean loss is under a fifth of a pawn. The 1000 level has the lowest accuracy and the only moves losing more than a pawn (one slip in 24 moves); the 800 level did not slip in this small sample, which is why its accuracy is slightly higher than 1000's. With 24 moves per level, one slip moves a row by about four points.
- **Caution:** these are opening-heavy positions scored by one model and one reference search. A perfect Maia imitator scores 100% top1 by definition. Human move probabilities are measured against Maia's model, not against real players in a controlled study.

The test positions are opening-heavy and the sample is small. These scores show that the moves are plausible human moves and reasonable moves for the level. They do not prove that a person cannot tell the bot from a human.

### Engine strength summary

- **Goal:** make HS Engine as strong as possible and beat full-strength Stockfish. It does not beat Stockfish yet.
- **Two upgrade steps, measured in direct matches** at 100 ms per move with paired openings:
  - Search and evaluation speed (shared transposition table across moves, SEE, history and countermove ordering, stronger pruning, faster evaluation): the first build scored 22.5/32 (70.3%: 16 wins, 13 draws, 3 losses) against the previous HS Engine.
  - Added position terms (pawn threats, knight outposts, rook on the seventh rank, connected pawns) and a history penalty for moves that fail low: the second build scored 25/48 (52.1%: 17 wins, 16 draws, 15 losses) against the first build. A small, uncertain gain.
  - The shipped engine (both steps) scored 31.5/48 (65.6%: 21 wins, 21 draws, 6 losses) against the previous HS Engine.
- **Against Stockfish 19 with its strength dial set** at 250 ms per move (16 games per level: 8 openings, both colours):
  - Previous HS Engine: 43.8% vs 2500 (W-D-L 3-8-5), 31.3% vs 2900 (0-10-6), 18.8% vs 3190 (0-6-10).
  - Shipped HS Engine: 46.9% vs 2500 (1-13-2), 25.0% vs 2900 (0-8-8), 6.3% vs 3190 (0-2-14).
  - A 16-game set has a standard error of about 12 percentage points. These matches cannot show the gain that the direct matches show, and the Stockfish dial is calibrated for slower games, so treat this table as a rough guide only.
- **Against full-strength Stockfish 19** (no strength limit) at 250 ms per move: the shipped engine scored 0.5/8 (0 wins, 1 move-cap draw, 7 losses); the previous engine scored 1/8 (0 wins, 2 move-cap draws, 6 losses).
- **Older anchor numbers (previous engine, before the upgrade):** raw HS Engine at 0.75 s per move scored 3.5/6 against micro-Max (~1700) and 4.5/5 against TSCP depth 4 (~1420), about 1750–1800 in that setup. Those numbers were not re-measured after the upgrade.
- With the human layer, the top level searches for 2.6 s per move with no injected error and a 40 cp window, so its strength is close to the raw engine's. The engine is strongest in the 800–1800 range. Higher labels would not be honest with this engine and browser time budget.
- **Next steps toward beating full-strength Stockfish:** a neural-network evaluation trained on our own data (like Stockfish's NNUE) and a much faster search. Hand-tuned evaluation and alpha-beta pruning alone will not close the gap.

## Commands

```sh
bun install            # dependencies
bun run dev            # development server
bun run test           # unit tests
bun run build          # production build
bun scripts/benchmark-engine.mjs              # HS Engine tactic and speed check
bun scripts/human-likeness.mjs /path/to/maia2_blitz.fp16.onnx   # human-likeness and quality report
# Calibration against an external xboard anchor (anchors are not shipped):
MAIA_MODEL=/path/to/maia2_blitz.fp16.onnx HS_RATING=1200 OPP=tscp \\
  OPP_PATH=/path/to/tscp OPP_DEPTH=3 GAMES=8 MAX_PLIES=110 bun scripts/calibrate-engine.mjs
```

`HL_LEVELS=800,1200 HL_REPS=3 HL_POSITIONS=16 HL_OUT=report.json` adjusts the human-likeness run. `scripts/calibrate-engine.mjs` uses the shared `chooseBotMove` path; it is the same harness that produced the calibration table above. It needs an external xboard binary and the Maia model file, which are not included in the repository.

`scripts/check-maia-model.mjs` checks the external Maia model and two reference predictions without a browser. `scripts/build-piece-templates.mjs` is a development helper for piece images.

## Limits

- The evidence for "plays like its label" comes from a small number of offline games against two weak anchors. Ratings can move by 50–100 Elo between runs and machines. The calibration and human-likeness tables were measured before the search upgrade; the stronger engine may shift the levels a little until they are re-measured.
- HS Engine's transposition table uses about 20 MB inside the worker (on top of the roughly 43 MB human model downloaded on first use).
- The human model is an existing pretrained model, not one trained by this project. Short searches can still miss tactics.
- These levels cannot guarantee a win or avoid fair-play detection. Use the site for practice and post-game analysis only. Do not use engine help in live games where it is not allowed.
