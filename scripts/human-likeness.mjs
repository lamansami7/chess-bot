// How human do the levels actually move?
//
// For every preset rating this mirrors what the app does on a move: a search at
// that level's MultiPV and depth with the shipped 750 ms budget, Maia-2's blitz
// policy, then selectEngineMove() — the same
// function the board calls. Every chosen move is then scored by Maia-2 itself,
// conditioned on the level's rating, and against a depth-12 reference search.
//
// Reported per level:
//   top1   share of moves that are Maia's most likely human move in that position
//   top3   share inside Maia's three most likely human moves
//   p      the Maia probability Maia gives the chosen move (averaged)
//   rank   the chosen move's position in Maia's ordering of the legal moves
//
// Context to read those against: a "perfect Maia imitator" would have top1 100%
// and p equal to the ceiling (the mean probability of Maia's own top move), and
// a uniformly random legal move would have p ≈ 1/legal. Both are printed.
//
// Maia influences selection from the first move, exactly as in the app, at the
// shipped weight, and a move it prefers that the level's own search never listed
// is verified with the same short search the board runs before it joins the
// candidates. The trailing `rescued` count is how many moves came in that way.
//
// The model is the pinned Maia-2 blitz conversion; its bytes are verified here,
// so these numbers can only come from that model. It is not an Elo estimate and
// human-move matching does not prove the bot is indistinguishable from a person.
//
//   bun scripts/human-likeness.mjs ../.models/maia2_blitz.fp16.onnx
//   HL_LEVELS=800,1000 bun scripts/human-likeness.mjs <model>
//   HL_REPS=20 ...
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Chess } from "chess.js";
import * as ort from "onnxruntime-web";
import { createMaia } from "@indiefoundry/maia2-onnx";
import { ratingParams } from "../src/lib/humanizer.ts";
import { rescuedCandidate, selectEngineMove } from "../src/lib/move-policy.ts";

const MODEL_SHA256 = "fdfa2a8d52d88b73373074cd9124f1c1e244e6d8ff4175f2400ca532ecca9e13";
const modelPath = process.argv[2];
if (!modelPath) {
  throw new Error("Usage: bun scripts/human-likeness.mjs <path-to-maia2_blitz.fp16.onnx>");
}

// ---- Stockfish ------------------------------------------------------------
const SOURCE = fileURLToPath(new URL("../public/engine/", import.meta.url));
const temp = await mkdtemp(join(tmpdir(), "humanlikeness-"));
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

// ---- Positions ------------------------------------------------------------
const openings = [
  ["e2e4", "e7e5", "g1f3", "b8c6", "f1c4", "f8c5"],
  ["e2e4", "c7c5", "g1f3", "d7d6", "d2d4", "c5d4"],
  ["d2d4", "d7d5", "c2c4", "e7e6", "b1c3", "g8f6"],
  ["e2e4", "e7e6", "d2d4", "d7d5", "b1c3", "g8f6"],
  ["c2c4", "g8f6", "b1c3", "e7e5", "g2g3", "d7d5"],
  ["e2e4", "e7e5", "g1f3", "g8f6", "f3e5", "d7d6"],
];
const samples = [{ fen: new Chess().fen(), ply: 0 }];
for (const opening of openings) {
  const game = new Chess();
  for (const move of opening) game.move(move);
  for (let ply = 0; ply < 8; ply++) {
    if (game.isGameOver()) break;
    const linesHere = await search(game.fen(), { multipv: 3, depth: 6, movetime: 120 });
    if (!linesHere.length) break;
    const uci = linesHere[0].uci;
    game.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] || "q" });
    if (ply % 2 === 1) samples.push({ fen: game.fen(), ply: game.history().length });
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
  if (listed) return scoreOf(listed);
  const key = `${fen}|${uci}`;
  if (playedScores.has(key)) return playedScores.get(key);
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
  return value;
};

const requested = process.env.HL_LEVELS?.split(",")
  .map((value) => Number(value.trim()))
  .filter((value) => Number.isFinite(value));
const LEVELS = requested?.length ? requested : [800, 1000, 1200, 1400, 1600, 2000, 2400, 2800];
const REPS = Number(process.env.HL_REPS ?? 10);

console.log(
  `positions: ${samples.length} · shipped selection path · Maia-2 blitz · reference depth 12 · reps ${REPS}`,
);
console.log(
  "level  top1  top3  mean p  mean rank      accuracy  mean loss  >100cp | engine-best top1/mean p | Maia ceiling p",
);

for (const rating of LEVELS) {
  const params = ratingParams(rating);
  const prepared = [];
  const prepStart = Date.now();
  for (const { fen, ply } of samples) {
    if (new Chess(fen).isGameOver()) continue;
    const candidates = await search(fen, {
      multipv: params.multipv,
      depth: params.depth,
      movetime: 750,
    });
    const reference = await search(fen, { multipv: 8, depth: 12, movetime: 300 });
    if (!candidates.length || !reference.length) continue;
    const human = await predict(fen, rating);
    prepared.push({ fen, ply, candidates, reference, human, best: scoreOf(reference[0]) });
  }
  if (process.env.HL_DEBUG) console.log(`prep ${Date.now() - prepStart} ms`);
  const repsStart = Date.now();

  Math.random = mulberry(7);
  let n = 0;
  let top1 = 0;
  let top3 = 0;
  let probSum = 0;
  let rankSum = 0;
  let legalSum = 0;
  let acc = 0;
  let loss = 0;
  let mistakes = 0;
  let engineTop1 = 0;
  let engineProb = 0;
  let rescuedMoves = 0;
  let ceiling = 0;
  // How often Maia's most likely human move was even available to the selector.
  let reachable = 0;

  for (let rep = 0; rep < REPS; rep++) {
    for (const sample of prepared) {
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
      // The app consults Maia on every move; the selector sets the weight.
      const probabilities = sample.human.sorted.map(({ uci, p }) => ({ uci, p }));
      // A model preference the level's narrow search never listed gets one
      // short search of its own, exactly as the board does, and joins the
      // candidates only if it lands inside the level's loss window.
      let considered = result;
      const rescued = await rescuedCandidate(game, result, probabilities, rating, async (uci) => {
        const child = new Chess(sample.fen);
        try {
          child.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] || "q" });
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
      });
      if (rescued) {
        rescuedMoves++;
        considered = { ...result, candidates: [...result.candidates, rescued] };
      }
      const uci = selectEngineMove(game, considered, false, rating, "balanced", probabilities);
      if (!uci) continue;
      const score = await scorePlayed(sample.fen, uci, sample.reference);
      if (score === null) continue;

      const legal = new Chess(sample.fen).moves({ verbose: true }).length;
      const rank = sample.human.rank.get(uci) ?? legal;
      n++;
      if (rank === 1) top1++;
      if (rank <= 3) top3++;
      probSum += sample.human.prob.get(uci) ?? 0;
      rankSum += rank;
      legalSum += legal;
      acc += accuracyOf(winPct(sample.best), winPct(score));
      loss += Math.max(0, sample.best - score);
      if (sample.best - score > 100) mistakes++;

      const engineMove = sample.reference[0].uci;
      if (engineMove === sample.human.sorted[0].uci) engineTop1++;
      engineProb += sample.human.prob.get(engineMove) ?? 0;
      ceiling += sample.human.sorted[0].p;
      if (sample.candidates.some((c) => c.uci === sample.human.sorted[0].uci)) reachable++;
    }
  }

  const pct = (count) => `${((100 * count) / n).toFixed(0)}%`.padStart(4);
  if (process.env.HL_DEBUG) console.log(`reps ${Date.now() - repsStart} ms`);
  console.log(
    `${String(rating).padStart(4)} ${pct(top1)} ${pct(top3)} ${((100 * probSum) / n)
      .toFixed(1)
      .padStart(5)}% ${(rankSum / n).toFixed(1).padStart(5)}/${(legalSum / n).toFixed(0)}` +
      ` ${(acc / n).toFixed(1).padStart(9)}% ${(loss / n).toFixed(0).padStart(9)} cp` +
      ` ${pct(mistakes).padStart(7)} | ${pct(engineTop1)} ${((100 * engineProb) / n)
        .toFixed(1)
        .padStart(5)}%` +
      ` | ${((100 * ceiling) / n).toFixed(1).padStart(14)}% reach ${pct(reachable)} · n=${n}` +
      ` · rescued ${rescuedMoves}`,
  );
}

console.log("DONE");
const stopped = new Promise((resolve) => engine.once("exit", resolve));
engine.kill();
await stopped;
await session.release();
await rm(temp, { recursive: true, force: true });
