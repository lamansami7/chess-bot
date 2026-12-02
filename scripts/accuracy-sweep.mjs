// How accurate is each level, really?
//
// For every preset rating this mirrors what the app does on a move: a search at
// that level's MultiPV and depth with the level's own search budget
// (searchMsFor), then selectEngineMove() — the same function the board calls.
// Each played move is scored against a depth-12 reference search in the same
// position. Because a move can fall outside the reference's top lines, an
// off-list move is searched directly and the child score negated, so a real loss
// is never counted as free.
//
// Accuracy is the usual win-percentage loss curve. It is not an Elo estimate and
// says nothing about how human a move looks.
//
//   bun scripts/accuracy-sweep.mjs            # every level
//   ACC_LEVELS=800 bun scripts/accuracy-sweep.mjs
import { spawn } from "node:child_process";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Chess } from "chess.js";
import { ratingParams, searchMsFor } from "../src/lib/humanizer.ts";
import { selectEngineMove } from "../src/lib/move-policy.ts";

const SOURCE = fileURLToPath(new URL("../public/engine/", import.meta.url));
const temp = await mkdtemp(join(tmpdir(), "accuracy-"));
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
const guarded = (promise) =>
  Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error("engine timeout")), 120000)),
  ]);

const ready = waitFor("readyok");
engine.stdin.write("uci\nsetoption name Skill Level value 20\nisready\n");
await guarded(ready);

const scoreOfLine = (line) => {
  const cp = line.match(/score cp (-?\d+)/);
  if (cp) return Number(cp[1]);
  const mate = line.match(/score mate (-?\d+)/);
  if (!mate) return null;
  const distance = Number(mate[1]);
  return distance > 0 ? 20000 - distance * 100 : -20000 - distance * 100;
};

const search = async (fen, { multipv, depth, movetime }) => {
  const start = lines.length;
  const done = waitFor("bestmove");
  engine.stdin.write(
    `setoption name MultiPV value ${multipv}\nposition fen ${fen}\ngo depth ${depth} movetime ${movetime}\n`,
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

// Sample positions: a handful of common openings played six plies further with a
// shallow search, so the set is not just the first few book moves.
const openings = [
  ["e2e4", "e7e5", "g1f3", "b8c6", "f1c4", "f8c5"],
  ["e2e4", "c7c5", "g1f3", "d7d6", "d2d4", "c5d4"],
  ["d2d4", "d7d5", "c2c4", "e7e6", "b1c3", "g8f6"],
  ["e2e4", "e7e6", "d2d4", "d7d5", "b1c3", "g8f6"],
  ["c2c4", "g8f6", "b1c3", "e7e5", "g2g3", "d7d5"],
  ["e2e4", "e7e5", "g1f3", "g8f6", "f3e5", "d7d6"],
];
const fens = [new Chess().fen()];
for (const opening of openings) {
  const game = new Chess();
  for (const move of opening) game.move(move);
  for (let ply = 0; ply < 8; ply++) {
    if (game.isGameOver()) break;
    const linesHere = await search(game.fen(), { multipv: 3, depth: 6, movetime: 120 });
    if (!linesHere.length) break;
    const uci = linesHere[0].uci;
    game.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] || "q" });
    if (ply % 2 === 1) fens.push(game.fen());
  }
}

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

const playedScores = new Map();
const scorePlayed = async (fen, uci, reference) => {
  const listed = reference.find((candidate) => candidate.uci === uci);
  if (listed) return { score: scoreOf(listed), listed: true };
  const key = `${fen}|${uci}`;
  if (playedScores.has(key)) return { score: playedScores.get(key), listed: false };
  const game = new Chess(fen);
  let child = null;
  try {
    game.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] || "q" });
    if (game.isCheckmate()) child = 20000;
    else if (game.isGameOver()) child = 0;
    else child = scoreOf((await search(game.fen(), { multipv: 1, depth: 12, movetime: 300 }))[0]);
    child ??= 0;
  } catch {
    child = null;
  }
  const value = child === null ? null : -child;
  playedScores.set(key, value);
  return { score: value, listed: false };
};

const requested = process.env.ACC_LEVELS?.split(",")
  .map((value) => Number(value.trim()))
  .filter((value) => Number.isFinite(value));
const LEVELS = requested?.length ? requested : [800, 1000, 1200, 1400, 1600, 2000, 2400, 2800];
const REPS = Number(process.env.ACC_REPS ?? 60);

console.log(`positions: ${fens.length} · shipped selection path · level budget · reps ${REPS}`);
for (const rating of LEVELS) {
  const params = ratingParams(rating);
  const samples = [];
  for (const fen of fens) {
    if (new Chess(fen).isGameOver()) continue;
    const candidates = await search(fen, {
      multipv: params.multipv,
      depth: params.depth,
      movetime: searchMsFor(rating),
    });
    const reference = await search(fen, { multipv: 8, depth: 12, movetime: 300 });
    if (!candidates.length || !reference.length) continue;
    samples.push({ fen, candidates, reference, best: scoreOf(reference[0]) });
  }

  for (const label of ["shipped"]) {
    Math.random = mulberry(7);
    let n = 0;
    let accOld = 0;
    let accTrue = 0;
    let matches = 0;
    let loss = 0;
    let inaccuracies = 0;
    let mistakes = 0;
    for (let rep = 0; rep < REPS; rep++) {
      for (const sample of samples) {
        const game = new Chess(sample.fen);
        const result = {
          bestMove: sample.candidates[0].uci,
          scoreText: "",
          pv: sample.candidates[0].pv,
          candidates: sample.candidates,
          depth: params.depth,
          nodes: 0,
          nps: 0,
          elapsedMs: 0,
        };
        const uci = selectEngineMove(game, result, false, rating, "balanced");
        if (!uci) continue;
        const { score, listed } = await scorePlayed(sample.fen, uci, sample.reference);
        if (score === null) continue;
        const lost = Math.max(0, sample.best - score);
        const wpBest = winPct(sample.best);
        const wpPlayed = winPct(score);
        n++;
        loss += lost;
        accTrue += accuracyOf(wpBest, wpPlayed);
        // Old method: a move outside the reference's top eight counted as 0 loss.
        accOld += accuracyOf(wpBest, listed ? wpPlayed : wpBest);
        if (uci === sample.reference[0].uci) matches++;
        if (lost > 50) inaccuracies++;
        if (lost > 100) mistakes++;
      }
    }
    if (!n) {
      console.log(`${rating} ${label}: no samples`);
      continue;
    }
    const pct = (count) => ((100 * count) / n).toFixed(0).padStart(3);
    console.log(
      `${String(rating).padStart(4)} ${label.padEnd(16)} accuracy ${(accTrue / n).toFixed(1).padStart(5)}%` +
        ` (old method ${(accOld / n).toFixed(1).padStart(5)}%)` +
        ` · top move ${pct(matches)}% · mean loss ${(loss / n).toFixed(0).padStart(4)} cp` +
        ` · inacc>50 ${pct(inaccuracies)}% · mistake>100 ${pct(mistakes)}% · n=${n}`,
    );
  }
}

console.log("DONE");
const stopped = new Promise((resolve) => engine.once("exit", resolve));
engine.kill();
await stopped;
await rm(temp, { recursive: true, force: true });
