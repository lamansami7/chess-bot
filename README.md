# Chess Botrrmmt1

make a chess.com bot  a chess engeine a very good one where like if i like i go to play chess.com and i am the chess start player then it should give me a move to make or if i want was not the one who started i should see the  oppents and move the opents i should moce the opens in the chess bot  tell me the move like it should ask me in the first time who is the starter you oor the opents and do that

## How it works

1. Before the session, choose White or Black, and engine mode. Speed has one fixed setting: **As fast as possible**.
2. **Maximum strength** (default) uses full-strength Stockfish 19, one principal variation, no randomized move selection, and no opening-book shortcuts. It prioritizes the shortest winning mate found by the search.
3. Optional **Human-like** mode offers approximate 800–2800 playing styles and Balanced / Aggressive / Solid / Tricky preferences. These are not certified Elo ratings.
4. Searches have a **250 ms thinking budget**, without added pacing delays. Initial engine loading, browser scheduling, and device speed can add latency. A shorter search may miss tactics that a longer search would find.
5. The engine **automatically plays your side on this board** as soon as its search finishes. Enter the opponent’s reply by dragging their piece, and the engine responds automatically. The in-game page shows only the board and a scrolling move list, with separate You/Opponent columns labeled White/Black and the newest move highlighted. Two quiet icon controls undo an exchange or return to setup. Settings remain on the pre-game screen.
6. Analysis cards, evaluations, engine details, position tools, branding, and setup controls are not displayed during the game. Loading/turn changes remain available to screen readers; errors appear only if something fails.

The engine runs locally in a browser web worker. Maximum mode gives its search budget to one best line; Human-like mode searches five candidate lines and applies rating/style selection. All modes prioritize the shortest positive mate reported among their candidates. This is an improved Stockfish integration, not a newly trained model, and cannot guarantee a forced or globally shortest checkmate in every position.

### Engine reliability

- Full initial-position + UCI move history is supplied on every search, so Stockfish can account for repetitions rather than seeing only a FEN snapshot.
- Maximum mode uses the final UCI `bestmove`, even when the last intermediate `info` line differs. Legal final moves still work if no candidate information arrives.
- All returned moves are checked against legal moves before automatic play, including promotion suffixes. Finished games are never advanced.
- The shipped lightweight Stockfish network and 250 ms thinking budget are unchanged. These integration fixes do not retrain its neural network or establish an Elo improvement.

Run a small tactical regression check against the actual shipped WASM (Node.js required):

```sh
node scripts/benchmark-engine.mjs
```

It checks White/Black mate in one, back-rank mate, winning a hanging queen, and promotion mate. This is a five-position smoke test, not a comprehensive strength benchmark or training run; wall-clock results depend on hardware.

Use for practice and analysis; follow the fair-play rules of any chess service.

### Checks

```sh
npm test
npx tsc --noEmit
npm run build
```

Tests cover setup-to-game flow, automatic responses, undoing an exchange, cancellation on session reset, Black's first turn, human-mode settings, mate prioritization, maximum-strength selection, and cancellation of worker searches.

This project was built with [Lovable](https://lovable.dev).

**Live app**: https://chess-botrrmmt1.lovable.app

## Build with Lovable

Continue developing this project in the [Lovable editor](https://lovable.dev/projects/a3056cf7-45ca-438f-99d5-9bbe97f53522).

- **Ship faster**: describe what you want to build and Lovable handles the code.
- **Stay in sync**: every change made in Lovable is committed straight to this repository.
- **Full ownership**: this code is yours. Push to `main` on GitHub and your changes sync back into Lovable, ready for your next prompt.

## Development

Prefer working locally? You need Node.js and npm — [install with nvm](https://github.com/nvm-sh/nvm#installing-and-updating).

```sh
git clone <this-repository-url>
cd <repository-name>
npm i
npm run dev
```
