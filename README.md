# Chess Botrrmmt1

make a chess.com bot  a chess engeine a very good one where like if i like i go to play chess.com and i am the chess start player then it should give me a move to make or if i want was not the one who started i should see the  oppents and move the opents i should moce the opens in the chess bot  tell me the move like it should ask me in the first time who is the starter you oor the opents and do that

## How it works

1. Tell the app who starts (you as White, or your opponent as White).
2. On your turn it suggests a move — play it on chess.com, then drag your opponent's reply here.
3. Pick **Play like** (800–2800) and a **style** (Balanced / Aggressive / Solid / Tricky) to make the move feel human, and a **speed** (Blitz / Rapid / Deep) to control think time.

The engine is Stockfish 19 (full strength, MultiPV top-5) with a humanizer layer on top: it picks among near-best moves weighted by rating and style, explains the move in plain words, and paces its "thinking" like a person. Book moves in the opening are instant.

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
