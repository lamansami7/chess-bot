// How human are the moves in games the bot actually plays?
//
// scripts/human-likeness.mjs asks the question on isolated positions sampled
// from a few openings. This script asks it on complete games: each preset level
// plays itself, both sides using the shipped path — the level's MultiPV and
// depth with the 750 ms budget, Maia-2 from the first move, the mate probe and
// single-line conversion search in a decided position, the verified rescue, then
// selectEngineMove() — and every move the bot makes is scored afterwards, so the
// numbers come from positions a game forced rather than from a hand-picked
// sample. Games therefore end the way the app ends one, in checkmate once a win
// is there; an earlier version of this script left the first two steps out and
// its games ran past a hundred moves into draws the app would have converted.
//
// Each game opens with a different short book line so the five games per level
// are not the same game five times (at 2800 the choice is nearly deterministic).
// The book moves are not counted as the bot's moves; play starts after them.
//
// Reported per game and per level: the result, the length in full moves, and
// whether the game ended in checkmate.
//
// Reported per level, over the moves both sides actually played:
//   top1   share of moves that are Maia's most likely human move in that position
//   top3   share inside Maia's three most likely human moves
//   p      the Maia probability Maia gives the move played (averaged)
//   rank   the move's place in Maia's ordering of the legal moves
//   acc    per-move accuracy against a depth-12 reference (same formula as the
//          accuracy sweep)
//   slip   share of moves the level's own search never ranked (the error branch)
//
// Baselines printed for context: Maia's own top move's probability (ceiling) and
// how often that top move was even in the selector's candidate list (reach).
//
// The model is the pinned Maia-2 blitz conversion; its bytes are verified here,
// so these numbers can only come from that model. It is not an Elo estimate and
// human-move matching does not prove the bot is indistinguishable from a person.
//
//   bun scripts/played-games.mjs ../.models/maia2_blitz.fp16.onnx
//   PG_LEVELS=800,1000 PG_GAMES=5 bun scripts/played-games.mjs <model>
//   PG_OUT=../artifacts/played-games.json bun scripts/played-games.mjs <model>
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Chess } from "chess.js";
import * as ort from "onnxruntime-web";
import { createMaia } from "@indiefoundry/maia2-onnx";
import { ratingParams } from "../src/lib/humanizer.ts";
import {
  conversionMove,
  convertSearchOptionsFor,
  mateProbeOptions,
  rescuedCandidate,
  selectEngineMove,
  humanMateChoice,
  winningHumanMove,
  shorterMate,
  shortestMate,
  shouldProbeForMate,
} from "../src/lib/move-policy.ts";

const MODEL_SHA256 = "fdfa2a8d52d88b73373074cd9124f1c1e244e6d8ff4175f2400ca532ecca9e13";
const modelPath = process.argv[2];
if (!modelPath) {
  throw new Error("Usage: bun scripts/played-games.mjs <path-to-maia2_blitz.fp16.onnx>");
}

const FAST_MOVE_MS = 750; // must match src/routes/index.tsx
const REFERENCE_MS = 250;
const REFERENCE_DEPTH = 12;
const START_FEN = new Chess().fen();

// ---- Stockfish ------------------------------------------------------------
const SOURCE = fileURLToPath(new URL("../public/engine/", import.meta.url));
const temp = await mkdtemp(join(tmpdir(), "playedgames-"));
await copyFile(join(SOURCE, "stockfish-19-lite-single.js"), join(temp, "stockfish.cjs"));
await copyFile(join(SOURCE, "stockfish-19-lite-single.wasm"), join(temp, "stockfish.wasm"));
const engine = spawn(process.execPath, [join(temp, "stockfish.cjs")], {
  stdio: ["pipe", "pipe", "pipe"],
});

let buffer = "";
const lines = [];
const waiters = [];
engine.stdout.on("data", (chunk) => {
  buffer += String(chunk);
  let end;
  while ((end = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, end).trim();
    buffer = buffer.slice(end + 1);
    lines.push(line);
    for (const waiter of [...waiters]) waiter(line);
  }
});
const waitFor = (prefix) => {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  const listener = (line) => {
    if (line.startsWith(prefix)) {
      waiters.splice(waiters.indexOf(listener), 1);
      resolve(line);
    }
  };
  waiters.push(listener);
  return promise;
};
const guarded = (promise) => {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("engine timeout")), 120000);
  });
  // Clear the timer when the search wins, or the process idles until it fires.
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

const sync = async () => {
  const ready = waitFor("readyok");
  engine.stdin.write("isready\n");
  await guarded(ready);
};

engine.stdin.write(
  [
    "uci",
    "setoption name Skill Level value 20",
    "setoption name UCI_LimitStrength value false",
    "setoption name Hash value 128",
    "setoption name Move Overhead value 30",
    "isready",
    "",
  ].join("\n"),
);
await guarded(waitFor("readyok"));

const scoreOfLine = (line) => {
  const cp = line.match(/score cp (-?\d+)/);
  if (cp) return Number(cp[1]);
  const mate = line.match(/score mate (-?\d+)/);
  if (!mate) return null;
  const distance = Number(mate[1]);
  return distance > 0 ? 20000 - distance * 100 : -20000 - distance * 100;
};

/** Search a position, optionally with the game's move history for repetition. */
const search = async (fen, { multipv, depth, movetime, position, fresh = false }) => {
  // A decisive search starts from an empty table, exactly as the board asks.
  if (fresh) {
    engine.stdin.write("ucinewgame\n");
    await sync();
  }
  const start = lines.length;
  const done = waitFor("bestmove");
  const positionCommand = position
    ? `position fen ${position.initialFen}${
        position.moves.length ? ` moves ${position.moves.join(" ")}` : ""
      }`
    : `position fen ${fen}`;
  engine.stdin.write(
    `setoption name MultiPV value ${multipv}\n${positionCommand}\ngo depth ${depth} movetime ${movetime}\n`,
  );
  await guarded(done);
  const found = new Map();
  for (const line of lines.slice(start)) {
    if (!line.startsWith("info depth") || !line.includes(" pv ")) continue;
    const index = Number(line.match(/multipv (\d+)/)?.[1] ?? 1);
    const uci = (line.split(" pv ")[1] ?? "").split(" ")[0];
    const mate = /score mate (-?\d+)/.exec(line);
    if (!uci) continue;
    found.set(index, {
      uci,
      pv: [uci],
      scoreCp: mate ? null : scoreOfLine(line),
      mate: mate ? Number(mate[1]) : null,
      depth: Number(line.match(/depth (\d+)/)?.[1] ?? depth),
      multipv: index,
    });
  }
  return [...found.entries()].sort((a, b) => a[0] - b[0]).map(([, value]) => value);
};

const scoreOf = (candidate) => {
  if (!candidate) return null;
  if (candidate.mate !== null && candidate.mate !== undefined) {
    return candidate.mate > 0 ? 20000 - candidate.mate * 100 : -20000 - candidate.mate * 100;
  }
  return candidate.scoreCp ?? 0;
};

// Depth-12 reference from the side to move's point of view. Fen-keyed because
// the reference deliberately ignores repetition history (as the sweep does).
// Mate scores are capped at fifteen pawns: self-play games are usually decided
// by the end, and an uncapped mate score turns every trailing move into a
// thousand-centipawn "loss" while the win-probability metric shows no change.
const CP_CAP = 1500;
const capCp = (cp) => Math.max(-CP_CAP, Math.min(CP_CAP, cp));
const refCache = new Map();
const referenceEval = async (fen) => {
  if (refCache.has(fen)) return refCache.get(fen);
  const [best] = await search(fen, {
    multipv: 1,
    depth: REFERENCE_DEPTH,
    movetime: REFERENCE_MS,
  });
  const value = capCp(scoreOf(best) ?? 0);
  refCache.set(fen, value);
  return value;
};

// ---- Maia-2 ---------------------------------------------------------------
const bytes = await readFile(modelPath);
const hash = createHash("sha256").update(bytes).digest("hex");
if (hash !== MODEL_SHA256) throw new Error("Unexpected Maia model hash");
ort.env.wasm.numThreads = 1;
const session = await ort.InferenceSession.create(bytes, { executionProviders: ["wasm"] });
const maia = createMaia({
  Tensor: ort.Tensor,
  session: {
    async run(feeds) {
      const out = await session.run({
        board: feeds.boards,
        elo_self: feeds.elo_self,
        elo_oppo: feeds.elo_oppo,
      });
      return { logits_move: out.policy, logits_value: out.value };
    },
  },
});

const predictions = new Map();
const predict = async (fen, rating) => {
  const key = `${fen}|${rating}`;
  let entry = predictions.get(key);
  if (!entry) {
    const { moves } = await maia.predict(fen, rating, rating);
    const sorted = [...moves].sort((a, b) => b.p - a.p);
    entry = {
      sorted,
      rank: new Map(sorted.map((move, i) => [move.uci, i + 1])),
      prob: new Map(sorted.map((move) => [move.uci, move.p])),
    };
    predictions.set(key, entry);
  }
  return entry;
};

// ---- Games ----------------------------------------------------------------
// Five short, legal book lines. Each game starts from a different one so the
// five games do not collapse into the same game at the sharp end of the scale.
const BOOKS = [
  ["e2e4", "e7e5", "g1f3", "b8c6", "f1c4", "f8c5"],
  ["e2e4", "c7c5", "g1f3", "d7d6", "d2d4", "c5d4"],
  ["d2d4", "d7d5", "c2c4", "e7e6", "b1c3", "g8f6"],
  ["e2e4", "e7e6", "d2d4", "d7d5", "b1c3", "g8f6"],
  ["c2c4", "g8f6", "b1c3", "e7e5", "g2g3", "d7d5"],
];

const winPct = (cp) => {
  const clamped = Math.max(-1500, Math.min(1500, cp));
  return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * clamped)) - 1);
};
const accuracyOf = (best, played) =>
  Math.max(0, Math.min(100, 103.1668 * Math.exp(-0.04354 * (best - played)) - 3.1669));
const mulberry = (seed) => () => {
  seed |= 0;
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const requested = process.env.PG_LEVELS?.split(",")
  .map((value) => Number(value.trim()))
  .filter((value) => Number.isFinite(value));
const LEVELS = requested?.length ? requested : [800, 1000, 1200, 1400, 1600, 2000, 2400, 2800];
const GAMES = Number(process.env.PG_GAMES ?? 5);
const MAX_PLIES = Number(process.env.PG_PLIES ?? 220);
const SEED = Number(process.env.PG_SEED ?? 20261121);
const OUT = process.env.PG_OUT;

const summary = [];
const pgns = [];
const moveLog = [];

for (const rating of LEVELS) {
  const params = ratingParams(rating);
  Math.random = mulberry(SEED + rating);
  const level = {
    rating,
    games: [],
    moves: 0,
    top1: 0,
    top3: 0,
    probSum: 0,
    rankSum: 0,
    legalSum: 0,
    accSum: 0,
    lossSum: 0,
    winLossSum: 0,
    blunders: 0,
    slips: 0,
    reach: 0,
    ceiling: 0,
    engineTop1: 0,
    engineProb: 0,
  };
  console.log(
    `\n== ${rating} (temp ${params.temperature}, window ${params.window}, depth ${params.depth}, multipv ${params.multipv}, slip ${(params.slipChance * 100).toFixed(0)}%)`,
  );

  for (let g = 0; g < GAMES; g++) {
    const started = Date.now();
    // A fresh board in the app means a fresh worker: no hash carried over.
    engine.stdin.write("ucinewgame\n");
    await sync();
    const game = new Chess();
    const book = BOOKS[g % BOOKS.length];
    for (const move of book) game.move(move);
    let ended = "unfinished";
    let moves = 0;
    let top1 = 0;
    let top3 = 0;
    let probSum = 0;
    let rankSum = 0;
    let legalSum = 0;
    let accSum = 0;
    let lossSum = 0;
    let winLossSum = 0;
    let blunders = 0;
    let slips = 0;
    let failed = false;

    while (!game.isGameOver() && game.history().length < MAX_PLIES) {
      const fen = game.fen();
      const played = game.history({ verbose: true });
      const referenceBefore = await referenceEval(fen);
      const position = { initialFen: START_FEN, moves: played.map((move) => move.lan) };
      let candidates;
      try {
        candidates = await search(fen, {
          multipv: params.multipv,
          depth: params.depth,
          movetime: FAST_MOVE_MS,
          position,
        });
      } catch {
        failed = true;
        break;
      }
      if (!candidates.length) {
        failed = true;
        break;
      }
      const human = await predict(fen, rating);
      const result = {
        bestMove: candidates[0].uci,
        scoreText: "",
        pv: candidates[0].pv,
        candidates,
        depth: params.depth,
        nodes: 0,
        nps: 0,
        elapsedMs: FAST_MOVE_MS,
      };
      // The board consults Maia on every move; the selector sets the weight.
      const probabilities = human.sorted.map(({ uci, p }) => ({ uci, p }));
      // The board's own decision order, in full. A decided position gets the
      // mate probe or the single-line conversion search first, because that is
      // what finishes a won game; then the verified rescue of a move the model
      // prefers that this level's search never listed; then the ordinary
      // selection. Leaving the first step out is what let these games run past
      // a hundred moves and end in draws that the app would have converted.
      const convert = convertSearchOptionsFor(fen, result, rating);
      const probe = convert ? null : mateProbeOptions(rating);
      const extra = convert ?? (probe && shouldProbeForMate(rating, result) ? probe : null);
      let decidedMove = null;
      let authoritative = false;
      // Which part of the decision order produced the move, so a run can say
      // where its non-human moves came from instead of guessing.
      let branch = "pick";
      let rescuedUci = null;
      let uci = null;
      if (extra) {
        const foundLines = await search(fen, { ...extra, position });
        const found = foundLines.length
          ? { bestMove: foundLines[0].uci, candidates: foundLines }
          : null;
        const mate = shorterMate(
          shortestMate(game, result),
          found ? shortestMate(game, found) : null,
        );
        if (mate) {
          uci =
            humanMateChoice(
              game,
              [...result.candidates, ...(found?.candidates ?? [])],
              probabilities,
              mate.mate,
            ) ?? mate.uci;
          authoritative = true;
          branch = "mate";
        } else if (convert) {
          decidedMove =
            winningHumanMove(game, result, probabilities, rating) ?? conversionMove(game, found);
          authoritative = decidedMove !== null;
          if (decidedMove) branch = "decided";
        }
      }
      if (!uci && !decidedMove) {
        const rescued = await rescuedCandidate(
          game,
          result,
          probabilities,
          rating,
          async (move) => {
            const child = new Chess(fen);
            try {
              child.move({
                from: move.slice(0, 2),
                to: move.slice(2, 4),
                promotion: move[4] || "q",
              });
            } catch {
              return null;
            }
            if (child.isCheckmate()) return 20000;
            const [line] = await search(child.fen(), {
              multipv: 1,
              depth: params.depth,
              movetime: 200,
            });
            if (!line || line.mate !== null || line.scoreCp === null) return null;
            return -line.scoreCp;
          },
        );
        rescuedUci = rescued?.uci ?? null;
        const considered = rescued
          ? { ...result, candidates: [...result.candidates, rescued] }
          : result;
        uci = selectEngineMove(game, considered, false, rating, "balanced", probabilities);
        if (uci && uci === rescuedUci) branch = "rescue";
      }
      uci = uci ?? decidedMove;
      if (!uci) {
        failed = true;
        break;
      }
      const wasSlip = !authoritative && !candidates.some((candidate) => candidate.uci === uci);
      if (wasSlip) branch = "slip";

      const reach = candidates.some((candidate) => candidate.uci === human.sorted[0].uci);

      let moved;
      try {
        moved = game.move({
          from: uci.slice(0, 2),
          to: uci.slice(2, 4),
          promotion: uci[4] || "q",
        });
      } catch {
        failed = true;
        break;
      }

      // Value after the move, from the mover's side, at the reference depth.
      let referenceAfter;
      if (game.isCheckmate()) referenceAfter = CP_CAP;
      else if (game.isGameOver()) referenceAfter = 0;
      else referenceAfter = -(await referenceEval(game.fen()));
      const playedEval = referenceBefore + referenceAfter;
      const loss = Math.max(0, referenceBefore - playedEval);
      const winLoss = Math.max(0, winPct(referenceBefore) - winPct(playedEval));
      const legal = new Chess(fen).moves({ verbose: true }).length;
      const rank = human.rank.get(uci) ?? legal;

      moves++;
      level.moves++;
      if (rank === 1) {
        top1++;
        level.top1++;
      }
      if (rank <= 3) {
        top3++;
        level.top3++;
      }
      const probability = human.prob.get(uci) ?? 0;
      probSum += probability;
      level.probSum += probability;
      rankSum += rank;
      level.rankSum += rank;
      legalSum += legal;
      level.legalSum += legal;
      level.ceiling += human.sorted[0].p;
      if (candidates.some((candidate) => candidate.uci === human.sorted[0].uci)) {
        level.reach++;
      }
      const engineMove = candidates[0].uci;
      if (engineMove === human.sorted[0].uci) level.engineTop1++;
      level.engineProb += human.prob.get(engineMove) ?? 0;
      if (wasSlip) {
        slips++;
        level.slips++;
      }
      const accuracy = accuracyOf(winPct(referenceBefore), winPct(playedEval));
      accSum += accuracy;
      level.accSum += accuracy;
      lossSum += loss;
      level.lossSum += loss;
      winLossSum += winLoss;
      level.winLossSum += winLoss;
      // A move that costs more than ten win-percentage points: the usual
      // threshold between a small inaccuracy and a real mistake.
      if (winLoss > 10) {
        blunders++;
        level.blunders++;
      }
      moveLog.push({
        rating,
        game: g + 1,
        ply: played.length + 1,
        uci,
        san: moved.san,
        top1: rank === 1,
        rank,
        p: probability,
        lossCp: Math.round(loss),
        winLoss: Number(winLoss.toFixed(1)),
        accuracy: Number(accuracy.toFixed(1)),
        slip: wasSlip,
        branch,
        reach,
      });
    }

    if (game.isCheckmate()) ended = game.turn() === "w" ? "0-1" : "1-0";
    else if (game.isGameOver()) ended = "1/2-1/2";

    const pct = (count) => `${((100 * count) / Math.max(1, moves)).toFixed(0)}%`;
    const seconds = ((Date.now() - started) / 1000).toFixed(0);
    // Full moves, not plies: "how many moves did it take to mate" is asked in
    // whole moves, and the harness counts every ply as one of its "moves".
    const fullMoves = Math.ceil(game.history().length / 2);
    const line = `${rating} game ${g + 1}: ${book.join(" ")} · ${ended}${
      failed ? " (stopped)" : ""
    } · ${fullMoves} moves (${moves} plies) in ${seconds}s · top1 ${pct(top1)} top3 ${pct(
      top3,
    )} p ${((100 * probSum) / Math.max(1, moves)).toFixed(0)}% acc ${(
      accSum / Math.max(1, moves)
    ).toFixed(0)}%`;
    console.log(line);
    if (ended !== "unfinished" || moves > 0) {
      const pgn = game.pgn({ maxWidth: 80, newline: "\n" });
      pgns.push(
        `[Event "played-games ${rating}"]\n[White "Bot ${rating}"]\n[Black "Bot ${rating}"]\n[Result "${ended === "unfinished" ? "*" : ended}"]\n\n${pgn}\n`,
      );
    }
    level.games.push({
      book,
      result: ended,
      failed,
      moves,
      fullMoves,
      mate: game.isCheckmate(),
      seconds: Number(seconds),
      top1: moves ? top1 / moves : null,
      top3: moves ? top3 / moves : null,
      meanP: moves ? probSum / moves : null,
      meanRank: moves ? rankSum / moves : null,
      accuracy: moves ? accSum / moves : null,
      meanLoss: moves ? lossSum / moves : null,
      meanWinLoss: moves ? winLossSum / moves : null,
      blunders: moves ? blunders / moves : null,
      slips: moves ? slips / moves : null,
    });
  }

  const n = Math.max(1, level.moves);
  const pct = (count) => `${((100 * count) / n).toFixed(0)}%`.padStart(4);
  const record = {
    rating,
    params,
    games: level.games.length,
    moves: level.moves,
    movesPerGame: level.moves / Math.max(1, level.games.length),
    meanFullMoves:
      level.games.reduce((sum, game) => sum + game.fullMoves, 0) / Math.max(1, level.games.length),
    mates: level.games.filter((game) => game.mate).length,
    meanMateFullMoves: (() => {
      const mated = level.games.filter((game) => game.mate);
      return mated.length
        ? mated.reduce((sum, game) => sum + game.fullMoves, 0) / mated.length
        : null;
    })(),
    meanGameSeconds:
      level.games.reduce((sum, game) => sum + game.seconds, 0) / Math.max(1, level.games.length),
    top1: level.top1 / n,
    top3: level.top3 / n,
    meanP: level.probSum / n,
    meanRank: level.rankSum / n,
    meanLegal: level.legalSum / n,
    accuracy: level.accSum / n,
    meanLoss: level.lossSum / n,
    meanWinLoss: level.winLossSum / n,
    blunders: level.blunders / n,
    slips: level.slips / n,
    ceiling: level.ceiling / n,
    reach: level.reach / n,
    engineTop1: level.engineTop1 / n,
    engineProb: level.engineProb / n,
    results: level.games.reduce((counts, game) => {
      counts[game.result] = (counts[game.result] ?? 0) + 1;
      return counts;
    }, {}),
  };
  summary.push(record);
  console.log(
    `${String(rating).padStart(4)} · ${level.games.length} games · mean ${record.meanFullMoves.toFixed(
      0,
    )} moves · ${record.mates} mate${record.mates === 1 ? "" : "s"}${
      record.meanMateFullMoves ? ` (mean ${record.meanMateFullMoves.toFixed(0)} moves)` : ""
    }` +
      ` · ${record.results["1-0"] ?? 0}-${record.results["1/2-1/2"] ?? 0}-${record.results["0-1"] ?? 0} (W-D-L from White)` +
      ` · top1 ${pct(level.top1)} top3 ${pct(level.top3)} p ${((100 * level.probSum) / n).toFixed(
        0,
      )}% rank ${(level.rankSum / n).toFixed(1)}/${(level.legalSum / n).toFixed(0)}` +
      ` · acc ${(level.accSum / n).toFixed(0)}% · blunder ${pct(level.blunders)} (win-loss ${(
        level.winLossSum / n
      ).toFixed(1)}pts, ${(level.lossSum / n).toFixed(0)}cp) · slip ${pct(
        level.slips,
      )} · ceiling ${((100 * level.ceiling) / n).toFixed(0)}% reach ${pct(level.reach)}`,
  );
}

console.log("\nSummary");
console.log(
  "level  games  moves  moves/game  top1  top3  mean p  mean rank   accuracy  mean loss  win-loss  blunder  slip%  ceiling  reach",
);
for (const row of summary) {
  const pct = (value) => `${(100 * value).toFixed(0)}%`.padStart(4);
  console.log(
    `${String(row.rating).padStart(4)} ${String(row.games).padStart(6)} ${String(row.moves).padStart(6)}` +
      ` ${row.movesPerGame.toFixed(1).padStart(10)} ${pct(row.top1)} ${pct(row.top3)}` +
      ` ${(100 * row.meanP).toFixed(1).padStart(6)}% ${row.meanRank.toFixed(1).padStart(5)}/${row.meanLegal
        .toFixed(0)
        .padStart(2)} ${row.accuracy.toFixed(1).padStart(9)}% ${row.meanLoss
        .toFixed(0)
        .padStart(9)}cp ${row.meanWinLoss.toFixed(1).padStart(6)}pt ${pct(row.blunders).padStart(
        7,
      )} ${pct(row.slips).padStart(6)}` +
      ` ${(100 * row.ceiling).toFixed(1).padStart(7)}% ${pct(row.reach).padStart(6)}`,
  );
}
if (OUT) {
  await writeFile(OUT, JSON.stringify(summary, null, 2) + "\n");
  await writeFile(OUT.replace(/\.json$/, "") + ".pgn", pgns.join("\n"));
  await writeFile(
    OUT.replace(/\.json$/, "") + ".moves.jsonl",
    moveLog.map((record) => JSON.stringify(record)).join("\n") + "\n",
  );
  console.log(`\nwrote ${OUT} and ${OUT.replace(/\.json$/, "")}.pgn`);
}

console.log("DONE");
const stopped = new Promise((resolve) => engine.once("exit", resolve));
engine.kill();
await stopped;
await session.release();
await rm(temp, { recursive: true, force: true });
