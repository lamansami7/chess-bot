# Chess Botrrmmt1

make a chess.com bot a chess engeine a very good one where like if i like i go to play chess.com and i am the chess start player then it should give me a move to make or if i want was not the one who started i should see the oppents and move the opents i should moce the opens in the chess bot tell me the move like it should ask me in the first time who is the starter you oor the opents and do that

## How it works

1. Choose your side and one of eight human-style playing levels, from Beginner (800) to Grandmaster (2800). The labels are approximate settings, not measured or certified Elo ratings, and the engine does not simulate an actual person.
2. Stockfish searches for approximately **750 ms**, but its depth is capped by level — about six plies at Beginner up to an uncapped search at Grandmaster — and its candidate list widens from five lines at the strongest levels to eight at Expert and ten at Beginner. Selection blends its evaluations with positional heuristics and a small hand-curated opening preference, and it avoids aimless early king moves, needless retreats of developed pieces, early rook lifts to the fourth-to-sixth rank, minor pieces drifting back to their own first rank, and shuffles — undoing its own last move or sending a piece back to its starting square. It also takes back on the square it was just captured on, the way people almost always do.
3. Below Expert level it also allows the occasional outright error: about 7% of moves at Beginner, 14% at Improver, 2% at Advanced and 0.8% at Expert, and never at Grandmaster. Beginner errs less often than Improver on request: it was giving away pieces it should have held, so the bottom two levels now sit close together in strength. An error is not a slightly worse engine line but a legal move the search never ranked at all — a loose piece, a wasted pawn move, often a grab or a stray check — and the moves that leave the piece just moved undefended are favoured, so a slip usually costs material. When the model is available the slip is weighted by it too, so the error is one a player of that rating might plausibly consider rather than an arbitrary legal move; the error rate itself is unchanged. It is more likely in a busy position than on a nearly empty board. Forced mates are never sacrificed. Lower levels also get a wider loss window and flatter sampling, so they reach the loose but plausible moves weaker players choose instead of a strong engine's second-best idea. From the first move, a Maia-2 blitz model trained on human games contributes move probabilities. These probabilities influence only Stockfish's legal candidates within the selected level's loss window. A candidate's human probability enters the choice raised to the twenty-fourth power from the first move, so the model's ordering leads inside that window and the curated opening preference, the style bonuses and the move-history tells only break ties within it. A move the model rates highly that the level's narrow search never returned at all is verified with one short search of that move alone and added to the candidates when it is inside the level's loss window, so the search's width stops being a ceiling on how human the choice looks. The choice is therefore usually one Maia rates as a likely move for that rating, and the measurements are under [Human-likeness](#human-likeness). Known winning mates are prioritized. This hybrid is not identical to Maia's standalone predictions and has not been benchmarked for Elo.
4. On first use, the browser downloads a roughly **43 MB** ONNX model from [dxg7's Maia model mirror](https://github.com/dxg7/maia-chess-models), plus a roughly 15 MB (uncompressed) ONNX Runtime Web binary from this app. Model inference and chess positions stay on the device; the mirror sees the download request. The model is SHA-256 verified. If it fails or times out, the app displays a notice and falls back to its built-in heuristic. The browser's normal HTTP cache may reuse downloads, but offline availability is not guaranteed.
5. The engine plays its chosen move automatically on this board. Enter the other side's moves by dragging pieces. Undo an exchange or return to setup using the controls beside the board.

Maia-2's model groups input ratings below 1100 together, and all ratings 2000 and above together. The Stockfish loss window still changes between the eight levels. The app assumes both players have the selected level for Maia's two rating inputs. The opening used to lean on the curated preference, with the model weighted lightly there, because Maia-2's raw opening picks are noisier than its middlegame ones; measurement below showed that cost most of the gap to Maia, so the model now leads from the first move and the preference only breaks ties inside its ordering. [Maia research](https://www.microsoft.com/en-us/research/blog/the-human-side-of-ai-for-chess/) finds that models trained on human games predict human moves more closely than weakened traditional engines, but those results do not measure this hybrid. See [Maia-2](https://github.com/CSSLab/maia2), the [ONNX encoding and reference fixtures](https://github.com/IndieFoundry/maia2-onnx), and the [model mirror's license notice](https://github.com/dxg7/maia-chess-models).

These levels cannot guarantee a win, human-like play, or avoid fair-play detection. Use this tool for practice or post-game analysis only. Do not use engine assistance in live games where the service prohibits it. If your account is suspended, contact the service's support about the suspension and follow its rules.

### Opening research

Chess.com describes 1.e4 and 1.d4 as the two leading first moves, with common replies including 1...e5 or 1...c5 against e4 and 1...d5 or 1...Nf6 against d4. It also describes 2.Nf3 Nc6 followed by Bc4, Bb5 or d4, and 2.c4 after d4 d5. See [Intro to Book Openings](https://www.chess.com/article/view/intro-to-book-openings-1). A [2023 study of Lichess games](https://www.nature.com/articles/s41598-023-31658-w) also identifies e4, d4 and c4 as common first moves. These sources describe moves played by people, not statistics on engine recommendations.

The app uses a small hand-curated set of those example positions and modest, manually chosen multipliers—not measured frequencies. A move is only considered if Stockfish returned it as a legal candidate within the selected level's loss window; mate priority and the normal fallback still apply. Outside these positions, the opening preference is neutral. It does not download an opening database or claim to reproduce the population's exact choices.

### Error model

The human-style selection is heuristic, not a trained model of any specific player. Its "errors" are deliberately injected: a level-scaled chance of playing a legal move the search never ranked, weighted towards captures, checks and moves that hang the piece being moved, and scaled by how many legal moves the position offers. That wording is deliberate — at a beginner's search depth the engine's whole reported list is reasonable, so an error has to come from outside it, and its cost is not capped. Forced mates are never sacrificed. None of this is calibrated against real games, so the accuracy a given level produces in your own games will vary; self-play measurements placed Beginner around 85% (about one move in nine loses more than a pawn), Expert around 92% and Grandmaster around 99% on a per-move accuracy metric against a depth-12 reference, searching moves outside that reference's top lines rather than scoring them as free. Those figures come from `scripts/accuracy-sweep.mjs` and are not an Elo estimate.

### Human-likeness

`scripts/human-likeness.mjs` measures how human the chosen moves are. It mirrors the board's path — the level's MultiPV and depth, the 750 ms budget, Maia-2 from the first move, the shipped selection — and then asks the same Maia-2 blitz model, conditioned on the level's rating, how likely a human would be to play the move. Over 25 positions and twenty repetitions per level (500 moves each) it reports `top1` (the move is Maia's most likely human move), `top3` (inside Maia's three most likely), `mean p` (the probability Maia gives the move played) and `rank` (its place in Maia's ordering of the legal moves).

Measured at the shipped settings:

| Level            | top1 | top3 | mean p | mean rank | accuracy | moves over 100 cp |
| ---------------- | ---- | ---- | ------ | --------- | -------- | ----------------- |
| 800 Beginner     | 93%  | 95%  | 54%    | 1.4 / 36  | 93%      | 4%                |
| 1000 Improver    | 87%  | 91%  | 51%    | 1.7 / 36  | 90%      | 8%                |
| 1200 Club        | 96%  | 97%  | 59%    | 1.2 / 36  | 94%      | 2%                |
| 1400 Skilled     | 95%  | 98%  | 60%    | 1.2 / 36  | 95%      | 2%                |
| 1600 Advanced    | 93%  | 98%  | 60%    | 1.2 / 36  | 95%      | 1%                |
| 2000 Expert      | 97%  | 99%  | 63%    | 1.1 / 36  | 97%      | 1%                |
| 2400 Master      | 95%  | 100% | 63%    | 1.1 / 36  | 98%      | 0%                |
| 2800 Grandmaster | 95%  | 100% | 63%    | 1.1 / 36  | 98%      | 0%                |

Accuracy and the over-100 cp share come from the same run, so the human model is in the loop as it is in the app; they therefore sit slightly above the model-free sweep described under Error model.

Scored against Maia's own ceiling — mean p divided by the probability Maia gives its first choice in that position — the same rows read 94%, 88%, 96%, 97%, 98%, 98%, 98% and 98%, 96% on average. A perfect imitator would score 100% of that ceiling by definition. Three changes moved it from the 95% this section reported earlier (92%, 87%, 95%, 96%, 97%, 98%, 98% and 97%): the model's weight in the choice went from the tenth power to the twenty-fourth, the four lowest levels now ask for 20/16/16/12 engine lines instead of 10/10/10/8, and a move the model prefers that the level's search never listed is verified with one short 200 ms search and added to the candidates when it lands inside the level's loss window (18–20 of 500 moves at Advanced, Master and Grandmaster; none at the levels whose wider list already contains the model's pick). `top1` rose 4 to 9 points at six of the eight levels, and per-move accuracy fell by a point at five, rose at one and held at two — the cost of letting a human policy lead rather than the engine's ranking. Weighting the deliberate error by the model as well lifted Improver's accuracy from 91% to 93% and cut its mean loss from 35 to 25 cp in a run of its own, without changing how often it errs.

What is left is not slack the selector can remove. Beginner and Improver give moves away on purpose — one move in fourteen and one in nine, more often in busy positions — and a slip is by definition not a move Maia rates likely, so those two stay furthest below the ceiling. Everywhere else the remaining gap is Maia's own second choice: at Master and Grandmaster the model's first move is in the candidate list 96% of the time and is played 95% of the time, and what little is left is the positions where its second and third choices are nearly as likely for a human.

Before the model's ordering was given this much weight, the same harness measured `top1` of 51%, 62%, 56%, 62%, 60%, 71%, 67% and 71% from Beginner to Grandmaster, with mean p of 32%–53%. Letting the model lead inside the loss window and run from the first move lifted `top1` by 3–21 points and mean p by 5–11 points, and accuracy rose slightly at every level rather than falling, because the move still has to be inside the level's own loss window. Beginner gains least: its deliberate slips are what hold it back, not the model. Weighting those slips by the model as well — so a beginner's error is a move a beginner might actually consider — took its `top1` from 54% to 57%, `top3` from 66% to 74%, its mean rank from 6.8 to 4.0 and its accuracy from 82% to 86%, with the slip rate unchanged; every other level moved by one to three points, which is the harness's run-to-run noise. Grandmaster's mean p of 60% is close to the 64% its top move averages, so there is little headroom left there.

Read those numbers against these baselines: Maia's own first choice averages 57%–64% probability in these positions, so a perfect imitator would score `top1` 100%; Stockfish's top line instead matches Maia's top move 40%–64% of the time, with mean p of 38%–52%. Run-to-run variation is a few points, because the timed searches can stop a ply earlier or later.

Run it with the pinned model (42.5 MB, SHA-256 starting `fdfa2a8d`), whose bytes the script verifies before use:

```sh
bun scripts/human-likeness.mjs /path/to/maia2_blitz.fp16.onnx
```

This is one small, opening-heavy sample scored by one model. It says the bot's moves are likely human moves for the rating; it does not prove an opponent cannot tell, and it is not an Elo rating.

### Games actually played

`scripts/played-games.mjs` asks the same question of games instead of sampled positions. Every preset level plays itself for five complete games, both sides using the shipped path, each game opened with a different short book line so the five are not the same game five times. Every move the bot then made is scored with Maia-2 at the level's rating and against a depth-12 reference. Over 40 games and 4,016 moves:

| Level            | moves | top1 | top3 | mean p | mean rank | accuracy | moves losing >10 win% | slips |
| ---------------- | ----- | ---- | ---- | ------ | --------- | -------- | --------------------- | ----- |
| 800 Beginner     | 427   | 73%  | 91%  | 47%    | 2.0 / 26  | 89%      | 10%                   | 7%    |
| 1000 Improver    | 504   | 75%  | 88%  | 49%    | 2.2 / 22  | 86%      | 18%                   | 6%    |
| 1200 Club        | 549   | 73%  | 91%  | 48%    | 2.0 / 24  | 86%      | 18%                   | 5%    |
| 1400 Skilled     | 491   | 74%  | 93%  | 49%    | 1.7 / 26  | 88%      | 14%                   | 2%    |
| 1600 Advanced    | 412   | 70%  | 91%  | 49%    | 2.0 / 29  | 88%      | 11%                   | 2%    |
| 2000 Expert      | 512   | 77%  | 95%  | 53%    | 1.6 / 28  | 91%      | 10%                   | 1%    |
| 2400 Master      | 541   | 70%  | 93%  | 49%    | 1.6 / 29  | 94%      | 5%                    | 0%    |
| 2800 Grandmaster | 580   | 65%  | 89%  | 47%    | 1.9 / 27  | 93%      | 2%                    | 0%    |

`top1`, `top3`, `mean p` and `rank` are the measures defined above, now over moves a game actually forced. Accuracy and the error column use the same depth-12 reference as the sweep, with mate scores capped at fifteen pawns: uncapped, a decided game turns every trailing move into a thousand-centipawn "loss". `slips` is the share of moves taken from outside the level's own search list — the injected-error branch — so it is not the same thing as a bad move.

Games score well below the sampled harness — Club 73% against 90%, Beginner 73% against 84%, Grandmaster 65% against 86% — for two reasons a sample of opening positions cannot show. A real game spends many moves in long, quiet endgames where Maia's distribution is flat, and there Maia's own first choice was in the level's candidate list only 80%–92% of the time, against 88%–100% in the sample; both cap how human any selector can look. Scored against Maia's ceiling the games rows sit near 80%–88%, against 87%–98% in the sampled harness. Accuracy in these games is 86–94%, and differentiating it by level is not meaningful at five games each: Grandmaster's four long draws move its average more than any property of the level does. Five games per level is a small sample, and both sides are the same bot, so the result line says nothing about strength: Beginner finished 3-0-2 from White and Grandmaster 1-4-0.

Run it with the same pinned model:

```sh
PG_GAMES=5 bun scripts/played-games.mjs /path/to/maia2_blitz.fp16.onnx
```

`PG_OUT=summary.json` also writes the PGNs and a per-move `.jsonl` next to it, and `PG_LEVELS=800,1000` limits which levels are played.

### Fastest mate and reply time

A reply is assembled from the level's own search, one extra search that only runs in a decided position, and the presentation pause that only decides when the piece lands. `scripts/mate-speed.mjs` measures the forced mates, `scripts/mate-depth.mjs` how long a mate each level can prove, and `scripts/reply-latency.mjs` the timing on positions taken from a real game.

Three things made a real game feel slower than it needed to be:

- **The mate probe ran before the search on every move.** Seven of the eight levels paid its whole 250 ms budget even in completely quiet positions, which is what most of a game is. It now runs _after_ the level's own search, and only where that search says the position is not decided.
- **The pause was added to the search instead of overlapping it.** The board starts the human pause when the bot starts thinking, so a reply lands after whichever is longer, not after both. The pause itself is unchanged — 50–320 ms, varying by position, and none at all for a mating move.
- **The human-move model had no time limit.** From ply ten every move waited for Maia-2 however long it took, so a slow prediction — or the one-off 43 MB download on the first such move — stalled the board. The prediction now runs beside the search and the board waits at most 150 ms past the search for it, playing on the built-in heuristic when the model is slower. One prediction measured 56–167 ms here, so the model still decides in practice.

Measured on seven positions from a game — five middle-game snapshots from a 32-ply Stockfish self-play game plus two decided endgames — time before the bot's move lands:

| Level            | median reply | worst reply | mean before |
| ---------------- | ------------ | ----------- | ----------- |
| 800 Beginner     | **162 ms**   | 1204 ms     | 207 ms      |
| 1000 Improver    | **99 ms**    | 974 ms      | 134 ms      |
| 1200 Club        | **161 ms**   | 190 ms      | 196 ms      |
| 1400 Skilled     | **211 ms**   | 211 ms      | 229 ms      |
| 1600 Advanced    | **149 ms**   | 149 ms      | 177 ms      |
| 2000 Expert      | **279 ms**   | 377 ms      | 394 ms      |
| 2400 Master      | **751 ms**   | 985 ms      | 721 ms      |
| 2800 Grandmaster | **751 ms**   | 1783 ms     | 917 ms      |

The median is the ordinary move and it is faster than before at every level. The worst column is the two decided endgames, where the search below deliberately spends up to 1.2 s to find the shortest mate.

### Mating in the fewest moves

Every level plays the shortest mate its own search proves — but that search is deliberately narrow. Beginner asks for ten lines at depth six, Master and Grandmaster for five lines inside 750 ms. Proving a _shorter_ mate needs depth, not width, so in a decided position one extra search runs with a single line and its whole budget in depth: 1.2 s, up to depth 32. It runs only where the game is already won (three pawns up or more), or where the level's own search reported a mate of five moves or longer, since a wide search reports the first mate it proves rather than the shortest — measured here, Beginner's shallow search announced mate in ten where nine was available, and Grandmaster announced thirteen. The shorter of the two answers is what gets played.

Measured on the 14-position ladder in `scripts/mate-depth.mjs` (mates in one to five, plus long king-and-queen conversions), with a cold engine per level and per position:

| Level            | deepest mate proved before | after | positions mated before | after       |
| ---------------- | -------------------------- | ----- | ---------------------- | ----------- |
| 800 Beginner     | 2                          | **9** | 6 / 14                 | **14 / 14** |
| 1000 Improver    | 2                          | **9** | 6 / 14                 | **14 / 14** |
| 1200 Club        | 2                          | **9** | 6 / 14                 | **14 / 14** |
| 1400 Skilled     | 2                          | **9** | 6 / 14                 | **14 / 14** |
| 1600 Advanced    | 2                          | **9** | 6 / 14                 | **14 / 14** |
| 2000 Expert      | 6                          | **9** | 8 / 14                 | **14 / 14** |
| 2400 Master      | 5                          | **9** | 9 / 14                 | **14 / 14** |
| 2800 Grandmaster | 5                          | **9** | 9 / 14                 | **14 / 14** |

Every level now proves a mate in all fourteen, and never reports one longer than the position's own label: on the two positions the ladder over-labels ("mate in 12", where no king-and-queen mate takes more than ten moves) each level proves mate in 8 instead, which is both shorter and correct. The deepest proof is mate in 9 at every level.

Getting there took three fixes in the decisive search, all measured on this ladder. It now starts from an empty transposition table: the level's own wide, shallow search has just filled the hash, and a polluted table stopped the deep search proving anything at all in a bare endgame — on one king-and-queen position the same search reported mate in 9 in 2.2 s from a clean table and had reached only depth 18 with no mate after the whole 9 s from the inherited one. And the bare-endgame proof asks for depth 48 rather than 72, because 72 spends 5.6–8.4 s of its 9 s budget while depth 48 finds the identical shortest mates in 1.1–2.9 s; at depth 72 two positions (Beginner's and Master's) came back with no mate at all when the clock ran out first. A bare endgame a rook or more up is also treated as decided without waiting for the level's own evaluation to reach 300 cp, which is what had kept Beginner's shallow search from unlocking the proof in the first place.

This does not change human-likeness: the extra search exists only in won positions, and every other position takes exactly the path it took before.

`scripts/mate-speed.mjs` asks the other half of the question — did the move played actually force the position's minimum mate — and now grades against a depth-30, 3.5 s reference rather than a depth-18, 800 ms one, because the weaker reference was calling one bare position mate in nine while every level mated it in eight and the script scored that as a miss for being faster. It also counts a shorter mate than the reference as a pass. On its seven forced-mate positions every level plays the fastest mate, 7 of 7, with the fastest mating move landing in about 1.0 s at the bottom of the ladder and 1.6 s at the top.

### Finishing a won game

A won position used to be played like any other, and that is what let it run on. Two rules now stop that, and both only apply where the game is already decided:

- **A decided endgame plays the engine's move.** With at most eight pieces besides the kings and the side to move 2.5 pawns or more better, a level's loss window admits almost every legal move, so the same spread that makes Beginner weak in the middlegame makes it shuffle a decided ending for thirty moves.
- **A decided position follows the extra search.** The single-line conversion search is the deepest look the bot takes, and its first move is the plan the deepest line follows. It used to be read only for a mate distance: when it proved no mate, the level fell back to its own loose candidate list and threw away the 1.2 s search that knew better.

`scripts/mate-convert.mjs` plays complete games from clearly won positions — the bot against a fixed defender, so the win has to be constructed — and counts the moves until mate, capped at 60:

| Starting position                | 800 before | after  | 1200 before | after  | 2000 before | after  |
| -------------------------------- | ---------- | ------ | ----------- | ------ | ----------- | ------ |
| queen up, middlegame (31 pieces) | 28         | **21** | 43          | **28** | 43          | 45     |
| rook up, middlegame (31 pieces)  | 23         | 35     | unfinished  | **28** | unfinished  | **47** |
| rook up, ten pieces              | 1          | 1      | 1           | 1      | 1           | 1      |
| queen and rook up, twelve pieces | 3          | 3      | 3           | 3      | 3           | 3      |

"Unfinished" means still playing after 60 moves: the report this change came from was a Club game that had not finished at move 48. The two middlegames are the ones that matter, and they are the ones that changed — clean finishes at every level, where two of them used to run past sixty moves. Not every individual game improves: at 800 the rook-up game mated in 23 before and 35 after, and at 2000 the queen-up game took 43 against 45. Those are one sample each and both stay inside a normal conversion length.

The cost is on the same move. A decided position now spends its 1.2 s search and then plays it, where before it often spent the search and ignored it: measured across those games, Club's mean time per move in a won position went from 149–467 ms to about 1 s. Every position that is not decided keeps its ordinary reply — the level's search finishes in tens of milliseconds at the bottom of the ladder, plus a pause of at most 320 ms that overlaps it.

Every level was then run through the same four positions once more, so the table covers the whole ladder rather than three levels:

| Level            | queen up (31 pieces) | rook up (31 pieces) | rook up (10 pieces) | Q+R up (12 pieces) | mean moves | mean ms per move |
| ---------------- | -------------------- | ------------------- | ------------------- | ------------------ | ---------- | ---------------- |
| 800 Beginner     | 32                   | 39                  | **1**               | **3**              | 18.8       | 954              |
| 1000 Improver    | 43                   | 38                  | **1**               | **3**              | 21.3       | 1029             |
| 1200 Club        | 21                   | 53                  | **1**               | **3**              | 19.5       | 1031             |
| 1400 Skilled     | 37                   | 34                  | **1**               | **3**              | 18.8       | 974              |
| 1600 Advanced    | 23                   | 39                  | **1**               | **3**              | 16.5       | 918              |
| 2000 Expert      | 36                   | 34                  | **1**               | **3**              | 18.5       | 1005             |
| 2400 Master      | 25                   | 32                  | **1**               | **3**              | 15.3       | 1458             |
| 2800 Grandmaster | 25                   | 39                  | **1**               | **3**              | 17.0       | 1674             |

All thirty-two games finished; nothing ran to the sixty-move cap. The two bare-material endings are mate in one and mate in three at every level, so the middlegames are where the spread lives — and it does not follow strength: Beginner's 18.8-move mean beats Club's 19.5, because the deep conversion search is the same at every level and what changes is how the defender happens to respond. Club's own two games took 21 and 53 moves in the same run, so read the columns as typical, not exact. The ms/move columns are means over won positions only, where the 1.2 s conversion search runs nearly every move; Master and Grandmaster spend more per move because their own search is the slower uncapped one.

All four harnesses are re-runnable:

```sh
bun scripts/reply-latency.mjs
bun scripts/mate-speed.mjs
bun scripts/mate-convert.mjs
MC_LEVELS=800,1200,2000 bun scripts/mate-convert.mjs
```

### Engine reliability

- Full initial-position + UCI move history is supplied on every search, so Stockfish can account for repetitions rather than seeing only a FEN snapshot.
- All returned moves are checked against legal moves before automatic play, including promotion suffixes. Finished games are never advanced.
- This is a Stockfish/Maia hybrid using an existing pretrained model, not a model trained by this project; short searches can miss tactics.

Run a tactical regression check against the shipped WASM (Node.js required):

```sh
node scripts/benchmark-engine.mjs
```

This is a small smoke test, not a comprehensive strength benchmark. To verify the external model and two reference predictions independently (without a browser), download the [model](https://dxg7.github.io/maia-chess-models/maia2_blitz.fp16.onnx) and run:

```sh
node scripts/check-maia-model.mjs /path/to/maia2_blitz.fp16.onnx
```

This verifies the pinned bytes and output encoding, not actual human-likeness or browser network availability.

To see how often each level's chosen move matches a depth-12 reference search, run
`bun scripts/accuracy-sweep.mjs` (it imports the shipped selection modules, so it needs Bun; set
`ACC_LEVELS=800` for a single level). It prints accuracy, how often the engine's top move was played
and the mean centipawn loss per level. Accuracy against one fixed reference is not an Elo rating and
does not measure how human a move looks. For that, run
`bun scripts/human-likeness.mjs <path-to-maia2_blitz.fp16.onnx>`; it scores each level's chosen moves
with the human model — see Human-likeness above — and `bun scripts/played-games.mjs <model>` does the same for complete games instead of sampled positions.

### Checks

```sh
npm test
npx tsc --noEmit
npm run build
```

Tests cover setup-to-game flow, automatic responses, undoing an exchange, cancellation on session reset, Black's first turn, human-style level selection, mate prioritization, the shortest mate winning at every level and in maximum mode, a mating move landing with no pause, engine move selection, cancellation of worker searches, the level-scaled error model (rate, position sharpness, unranked legal moves, hanging-piece weighting, model-weighted slips and mate priority), and the verified rescue of a move the human model prefers that the level's own search never listed.

This project was built with [Lovable](https://lovable.dev).

**Live app**: https://chess-bot20212.lovable.app

## Build with Lovable

Continue developing this project in the [Lovable editor](https://lovable.dev/projects/a3056cf7-45ca-438f-99d5-9bbe97f53522).

- **Ship faster**: describe what you want to build and Lovable handles the code.
- **Stay in sync**: every change made in Lovable is committed straight into this repository.
- **Full ownership**: this code is yours. Push to `main` on GitHub and your changes sync back into Lovable, ready for your next prompt.

## Development

Prefer working locally? You need Node.js and npm — [install with nvm](https://github.com/nvm-sh/nvm#installing-and-updating).

```sh
git clone <this-repository-url>
cd <repository-name>
npm i
npm run dev
```
