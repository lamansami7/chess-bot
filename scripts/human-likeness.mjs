// How human are the moves, and how good are they?
//
// For every shipped level this runs the exact board decision path (chooseBotMove:
// HS Engine search, Maia-2 human policy, rescue and selection) on a fixed set of
// positions. Each chosen move is then scored two ways:
//
//   Human-likeness  What probability does Maia-2, conditioned on the level's
//                   rating, give the move a human would play? Reported as top1
//                   (Maia's first choice), top3, mean probability, and mean rank.
//   Quality         How much does the move lose against a deeper HS Engine
//                   reference (depth 12, 1.2 s, one line)? Reported as Lichess-
//                   style accuracy against the win-percentage curve, mean
//                   centipawn loss, and the share of moves losing >100 cp and
//                   >300 cp.
//
// Expected score if levels are honest ELO numbers comes from scripts/arena or
// the calibration report; this script measures style and move quality.
//
//   bun scripts/human-likeness.mjs .models/maia2_blitz.fp16.onnx
//   HL_LEVELS=800,1200 HL_REPS=3 HL_POSITIONS=16 HL_OUT=report.json bun ...
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { Chess } from "chess.js";
import * as ort from "onnxruntime-web";
import { createMaia } from "@indiefoundry/maia2-onnx";
import { START_FEN } from "../src/lib/hs/board.ts";
import { searchPosition } from "../src/lib/hs/search.ts";
import { RATING_PRESETS } from "../src/lib/humanizer.ts";
import { chooseBotMove } from "../src/lib/bot.ts";

const MODEL_SHA256 = "fdfa2a8d52d88b73373074cd9124f1c1e244e6d8ff4175f2400ca532ecca9e13";
const modelPath = process.argv[2];
if (!modelPath) {
  throw new Error("Usage: bun scripts/human-likeness.mjs <path-to-maia2_blitz.fp16.onnx>");
}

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

const predictionCache = new Map();
async function predict(fen, rating) {
  const key = `${fen}|${rating}`;
  if (!predictionCache.has(key)) {
    const { moves } = await maia.predict(fen, rating, rating);
    const sorted = [...moves].sort((a, b) => b.p - a.p);
    const legal = new Chess(fen).moves({ verbose: true }).length;
    predictionCache.set(key, {
      list: sorted.map(({ uci, p }) => ({ uci, p })),
      rank: new Map(sorted.map((move, i) => [move.uci, i + 1])),
      prob: new Map(sorted.map((move) => [move.uci, move.p])),
      legal,
    });
  }
  return predictionCache.get(key);
}

const mulberry = (seed) => () => {
  seed |= 0;
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const search = async (fen, options) => {
  const result = searchPosition(fen, {
    movetime: options.movetime,
    depth: options.depth,
    multipv: options.multipv,
    position: options.position,
    fresh: true,
  });
  return result.bestMove ? result : null;
};

// ---- Fixed positions ------------------------------------------------------
// Openings from common human play, continued a few moves by HS Engine so the
// set has quiet openings and middlegame positions. It is opening-heavy; it does
// not cover long endgames.
const OPENINGS = [
  ["e2e4", "e7e5", "g1f3", "b8c6", "f1c4", "f8c5"],
  ["e2e4", "c7c5", "g1f3", "d7d6", "d2d4", "c5d4"],
  ["d2d4", "d7d5", "c2c4", "e7e6", "b1c3", "g8f6"],
  ["e2e4", "e7e6", "d2d4", "d7d5", "b1c3", "g8f6"],
  ["c2c4", "g8f6", "b1c3", "e7e5", "g2g3", "d7d5"],
  ["e2e4", "e7e5", "g1f3", "g8f6", "f3e5", "d7d6"],
  ["d2d4", "g8f6", "c2c4", "g7g6", "b1c3", "f8g7"],
  ["e2e4", "c7c6", "d2d4", "d7d5", "b1c3", "d5e4"],
  ["g1f3", "d7d5", "g2g3", "g8f6", "f1g2", "c7c5"],
  ["d2d4", "d7d5", "c2c4", "c7c6", "g1f3", "g8f6"],
  ["e2e4", "e7e5", "b1c3", "g8f6", "f1c4", "f8b4"],
  ["d2d4", "e7e6", "g1f3", "g8f6", "c2c4", "b7b6"],
];

const wanted = process.env.HL_POSITIONS ? Number(process.env.HL_POSITIONS) : 16;
const samples = [{ fen: START_FEN, label: "start" }];
for (const opening of OPENINGS) {
  const game = new Chess();
  for (const uci of opening) game.move({ from: uci.slice(0, 2), to: uci.slice(2, 4) });
  for (let ply = 0; ply < 4 && samples.length < wanted; ply++) {
    if (game.isGameOver()) break;
    const r = searchPosition(game.fen(), { movetime: 120, depth: 8, multipv: 1 });
    if (!r.bestMove) break;
    game.move({
      from: r.bestMove.slice(0, 2),
      to: r.bestMove.slice(2, 4),
      promotion: r.bestMove[4] || "q",
    });
    if (ply === 3) samples.push({ fen: game.fen(), label: `line-${samples.length}` });
  }
  if (samples.length >= wanted) break;
}

const winPct = (cp) => {
  const clamped = Math.max(-1500, Math.min(1500, cp));
  return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * clamped)) - 1);
};
const accuracyOf = (best, played) =>
  Math.max(0, Math.min(100, 103.1668 * Math.exp(-0.04354 * (best - played)) - 3.1669));
const scoreOf = (candidate) => {
  if (!candidate) return null;
  if (candidate.mate !== null && candidate.mate !== undefined) {
    return candidate.mate > 0 ? 20000 - candidate.mate * 100 : -20000 - candidate.mate * 100;
  }
  return candidate.scoreCp ?? 0;
};
const clampScore = (cp) => Math.max(-1500, Math.min(1500, cp));

// ---- Deep HS Engine reference for quality ---------------------------------
console.log(`Preparing ${samples.length} positions with a depth-12 HS Engine reference...`);
const reference = [];
for (const sample of samples) {
  const r = searchPosition(sample.fen, { movetime: 1200, depth: 12, multipv: 1, fresh: true });
  reference.push({
    ...sample,
    bestUci: r.bestMove,
    bestScore: clampScore(scoreOf(r.candidates[0])),
  });
}
const playedScoreCache = new Map();
async function playedScore(fen, uci) {
  const key = `${fen}|${uci}`;
  if (playedScoreCache.has(key)) return playedScoreCache.get(key);
  const game = new Chess(fen);
  let value = null;
  try {
    game.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] || "q" });
    if (game.isCheckmate()) value = 1500;
    else if (game.isGameOver()) value = 0;
    else {
      const r = searchPosition(game.fen(), { movetime: 400, depth: 12, multipv: 1, fresh: true });
      value = clampScore(-scoreOf(r.candidates[0]));
    }
  } catch {
    value = null;
  }
  playedScoreCache.set(key, value);
  return value;
}

const requested = process.env.HL_LEVELS?.split(",")
  .map((value) => Number(value.trim()))
  .filter((value) => Number.isFinite(value));
const LEVELS = requested?.length ? requested : RATING_PRESETS.map((preset) => preset.rating);
const REPS = Number(process.env.HL_REPS ?? 3);
const SEED = Number(process.env.HL_SEED ?? 7);

const rows = [];
console.log(
  `positions=${samples.length} reps=${REPS} · shipped chooseBotMove path · Maia-2 blitz · HS reference depth 12`,
);
console.log(
  "level  moves  top1  top3  meanP  rank     ceiling%  reach  | accuracy  meanLoss  >100cp  >300cp",
);

for (const rating of LEVELS) {
  const rng = mulberry(SEED + rating);
  Math.random = rng;
  let n = 0;
  let top1 = 0;
  let top3 = 0;
  let probSum = 0;
  let rankSum = 0;
  let legalSum = 0;
  let ceiling = 0;
  let reachable = 0;
  let acc = 0;
  let lossSum = 0;
  let over100 = 0;
  let over300 = 0;

  for (let rep = 0; rep < REPS; rep++) {
    for (const ref of reference) {
      const game = new Chess(ref.fen);
      const human = await predict(ref.fen, rating);
      const decision = await chooseBotMove({
        game,
        rating,
        search,
        prediction: Promise.resolve(human.list),
        predictionGraceMs: 2000,
      });
      const uci = decision.move;
      if (!uci) continue;
      const played = await playedScore(ref.fen, uci);
      if (played === null) continue;
      const rank = human.rank.get(uci) ?? human.legal;
      n++;
      if (rank === 1) top1++;
      if (rank <= 3) top3++;
      probSum += human.prob.get(uci) ?? 0;
      rankSum += rank;
      legalSum += human.legal;
      ceiling += human.list[0]?.p ?? 0;
      if (human.list[0] && decision.result?.candidates.some((c) => c.uci === human.list[0].uci))
        reachable++;
      const loss = Math.max(0, ref.bestScore - played);
      acc += accuracyOf(winPct(ref.bestScore), winPct(played));
      lossSum += loss;
      if (loss > 100) over100++;
      if (loss > 300) over300++;
    }
  }

  const pct = (count) => `${((100 * count) / Math.max(1, n)).toFixed(0)}%`;
  const row = {
    rating,
    n,
    top1: top1 / n,
    top3: top3 / n,
    meanP: probSum / n,
    meanRank: rankSum / n,
    meanLegal: legalSum / n,
    ceiling: ceiling / n,
    ceilingShare: probSum / Math.max(1e-9, ceiling),
    reach: reachable / n,
    accuracy: acc / n,
    meanLoss: lossSum / n,
    over100: over100 / n,
    over300: over300 / n,
  };
  rows.push(row);
  console.log(
    `${String(rating).padStart(4)} ${String(n).padStart(6)} ${pct(top1).padStart(5)} ${pct(top3).padStart(5)} ` +
      `${((100 * row.meanP).toFixed(1) + "%").padStart(6)} ${row.meanRank.toFixed(1).padStart(4)}/${row.meanLegal.toFixed(0)} ` +
      `${((100 * row.ceilingShare).toFixed(0) + "%").padStart(8)} ${pct(reachable).padStart(6)}  | ${row.accuracy.toFixed(1).padStart(6)}% ` +
      `${row.meanLoss.toFixed(0).padStart(7)} cp ${pct(over100).padStart(6)} ${pct(over300).padStart(6)}`,
  );
}

if (process.env.HL_OUT) {
  await writeFile(
    process.env.HL_OUT,
    JSON.stringify({ positions: samples.length, reps: REPS, rows }, null, 2),
  );
}
await session.release();
console.log("DONE");
process.exit(0);
