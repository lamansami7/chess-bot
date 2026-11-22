// Does every level take the fastest checkmate, and how fast does the move land?
//
// Each preset level is handed the same forced-mate positions and plays them the
// way the board does: the level's own MultiPV/depth with the 750 ms budget, then
// selectEngineMove() (which is the humanizer). Two things are measured per level
// and position:
//
//   fast    did the move it played force mate in the position's minimum number
//           of moves? The minimum comes from a deep reference search; the mate
//           distance of the move actually played is measured afterwards on the
//           resulting position, so a level gets no credit for a longer mate or an
//           unrelated move.
//   speed   milliseconds before the move appears: the level search and the
//           presentation pause the board adds (see src/lib/think-time.ts),
//           which start together and therefore overlap.
//
// Positions that are not forced mates are reported and skipped rather than
// counted as successes.
//
//   bun scripts/mate-speed.mjs
//   MS_LEVELS=800,1000 MS_OUT=../artifacts/mate-speed.json bun scripts/mate-speed.mjs
import { spawn } from "node:child_process";
import { copyFile, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Chess } from "chess.js";
import { ratingParams } from "../src/lib/humanizer.ts";
import {
  convertSearchOptionsFor,
  mateProbeOptions,
  selectEngineMove,
  shortestMate,
  shouldProbeForMate,
} from "../src/lib/move-policy.ts";
import { humanThinkDelayMs } from "../src/lib/think-time.ts";

const FAST_MOVE_MS = 750; // must match src/routes/index.tsx
// The reference has to be stronger than the path it grades, or its "optimal" is
// only an upper bound: a depth-18, 800 ms label called one bare king-and-queen
// position mate in nine while every level then mated it in eight, and the script
// scored that as a miss for being faster than the label.
const REFERENCE_DEPTH = 30;
const REFERENCE_MS = 3500;
const DISTANCE_DEPTH = 16;
const DISTANCE_MS = 600;

// ---- Stockfish ------------------------------------------------------------
const SOURCE = fileURLToPath(new URL("../public/engine/", import.meta.url));
const temp = await mkdtemp(join(tmpdir(), "matespeed-"));
await copyFile(join(SOURCE, "stockfish-19-lite-single.js"), join(temp, "stockfish.cjs"));
await copyFile(join(SOURCE, "stockfish-19-lite-single.wasm"), join(temp, "stockfish.wasm"));
const engine = spawn(process.execPath, [join(temp, "stockfish.cjs")], {
  stdio: ["pipe", "pipe", "pipe"],
});

engine.stderr.on("data", (chunk) => process.stderr.write(String(chunk)));
engine.on("exit", (code) => console.error(`engine exited ${code}`));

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
    timer = setTimeout(() => reject(new Error("engine timeout")), 30000);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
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

/** Search a position and return its candidates in MultiPV order. */
const search = async (fen, { multipv, depth, movetime, position, fresh }) => {
  // The board's decisive search starts from an empty table, so the harness has
  // to as well or it measures a path the app never takes.
  if (fresh) {
    engine.stdin.write("ucinewgame\nisready\n");
    await guarded(waitFor("readyok"));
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
  const started = Date.now();
  await guarded(done);
  const elapsed = Date.now() - started;
  const found = new Map();
  for (const line of lines.slice(start)) {
    if (!line.startsWith("info depth") || !line.includes(" pv ")) continue;
    const index = Number(line.match(/multipv (\d+)/)?.[1] ?? 1);
    const uci = (line.split(" pv ")[1] ?? "").split(" ")[0];
    const cp = line.match(/score cp (-?\d+)/);
    const mate = line.match(/score mate (-?\d+)/);
    if (!uci) continue;
    found.set(index, {
      uci,
      pv: [uci],
      scoreCp: cp ? Number(cp[1]) : null,
      mate: mate ? Number(mate[1]) : null,
      depth: Number(line.match(/depth (\d+)/)?.[1] ?? depth),
      multipv: index,
    });
  }
  const candidates = [...found.entries()].sort((a, b) => a[0] - b[0]).map(([, value]) => value);
  return { candidates, elapsed };
};

/** A position where the side not to move is in check is not a legal position. */
const isLegal = (fen) => {
  try {
    const fields = fen.split(" ");
    fields[1] = fields[1] === "w" ? "b" : "w";
    return !new Chess(fields.join(" ")).inCheck() && !new Chess(fen).isGameOver();
  } catch {
    return false;
  }
};

// ---- Positions ------------------------------------------------------------
// Back-rank mates, lone-king mates of different lengths, and a couple of
// middle-game mates. The reference search decides what each one really is.
const POSITIONS = [
  { name: "back rank (1)", fen: "7k/5ppp/8/8/8/8/8/R6K w - - 0 1" },
  { name: "back rank (1b)", fen: "6k1/5ppp/8/8/8/8/5PPP/1R4K1 w - - 0 1" },
  { name: "rook + king (1)", fen: "k7/8/1K6/8/8/8/8/7R w - - 0 1" },
  { name: "queen + king (short)", fen: "8/8/8/8/8/4k3/8/4K2Q w - - 0 1" },
  { name: "queen + king (mid)", fen: "8/8/8/8/3k4/8/8/3QK3 w - - 0 1" },
  { name: "queen + king (open)", fen: "8/8/8/3k4/8/8/8/4K1Q1 w - - 0 1" },
  { name: "queen + king (corner)", fen: "2k5/8/2K5/8/8/8/8/7Q w - - 0 1" },
  { name: "two rooks", fen: "6k1/5ppp/8/8/8/8/5PPP/R5K1 w - - 0 1" },
  {
    name: "quiet position (no mate)",
    fen: "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
  },
];

/** Forced mate distance of a position (side to move), or null. */
const mateDistance = async (fen) => {
  try {
    const { candidates } = await search(fen, {
      multipv: 1,
      depth: REFERENCE_DEPTH,
      movetime: REFERENCE_MS,
    });
    const mate = candidates[0]?.mate ?? null;
    return mate !== null && mate > 0 ? mate : null;
  } catch {
    return null;
  }
};

/** Mate distance forced by a move, or Infinity if it does not force mate. */
const distanceAfter = async (fen, uci) => {
  const game = new Chess(fen);
  try {
    game.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] || "q" });
  } catch {
    return Infinity;
  }
  if (game.isCheckmate()) return 1;
  if (game.isGameOver()) return Infinity;
  try {
    const { candidates } = await search(game.fen(), {
      multipv: 1,
      depth: DISTANCE_DEPTH,
      movetime: DISTANCE_MS,
    });
    // Side to move is the defender; a mate score for them means we are lost.
    const mate = candidates[0]?.mate ?? null;
    return mate !== null && mate < 0 ? 1 - mate : Infinity;
  } catch {
    return Infinity;
  }
};

const requested = process.env.MS_LEVELS?.split(",")
  .map((value) => Number(value.trim()))
  .filter((value) => Number.isFinite(value));
const LEVELS = requested?.length ? requested : [800, 1000, 1200, 1400, 1600, 2000, 2400, 2800];
const OUT = process.env.MS_OUT;

const mulberry = (seed) => () => {
  seed |= 0;
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

// ---- Measure --------------------------------------------------------------
const positions = [];
for (const position of POSITIONS) {
  // The engine never answers an illegal setup (a king left in check by the
  // side that just "moved"), so validate before searching.
  if (!isLegal(position.fen)) {
    console.log(`skip  ${position.name}: illegal position`);
    continue;
  }
  const optimal = await mateDistance(position.fen);
  if (optimal === null) {
    console.log(`skip  ${position.name}: no forced mate found`);
    continue;
  }
  positions.push({ ...position, optimal });
  console.log(`mate  ${position.name}: mate in ${optimal}`);
}

const summary = [];
for (const rating of LEVELS) {
  const params = ratingParams(rating);
  Math.random = mulberry(20261122 + rating);
  const level = {
    rating,
    params,
    rows: [],
    fastest: 0,
    mating: 0,
    searchMs: [],
    probeMs: [],
    totalMs: [],
  };
  for (const position of positions) {
    const fen = position.fen;
    const played = new Chess(fen).history({ verbose: true });
    const toResult = (candidates, elapsed) => ({
      bestMove: candidates[0]?.uci ?? "",
      scoreText: "",
      pv: candidates[0]?.pv ?? [],
      candidates,
      depth: params.depth,
      nodes: 0,
      nps: 0,
      elapsedMs: elapsed,
    });
    // Mirrors the board: the level's own search runs first, and the short mate
    // probe only where that search found no mate and the position is decided.
    let result = null;
    let elapsed = 0;
    let probeMs = 0;
    const probe = mateProbeOptions(rating);
    try {
      const found = await search(fen, {
        multipv: params.multipv,
        depth: params.depth,
        movetime: FAST_MOVE_MS,
      });
      elapsed = found.elapsed;
      result = toResult(found.candidates, found.elapsed);
    } catch (error) {
      console.log(`  ${position.name}: ${error.message}`);
      continue;
    }
    // One extra look, the way the board does it: the single-line conversion
    // search in a decided position, otherwise the shallow level's short probe.
    // The board asks the fen-aware variant, so a bare endgame gets the longer
    // proof the app actually spends there rather than the general 1.2 s budget.
    const convert = convertSearchOptionsFor(fen, result);
    const shallow = convert ? null : probe && shouldProbeForMate(rating, result) ? probe : null;
    const extra = convert ?? shallow;
    if (extra) {
      const started = Date.now();
      try {
        const found = await search(fen, { ...extra });
        probeMs = Date.now() - started;
        // Keep both lists so the shorter mate wins even when the level's own
        // search had already reported a longer one.
        const converted = toResult(found.candidates, elapsed);
        if (shortestMate(new Chess(fen), converted))
          result = { ...result, candidates: [...found.candidates, ...result.candidates] };
      } catch {
        probeMs = Date.now() - started;
      }
    }
    const move = selectEngineMove(new Chess(fen), result, false, rating, "balanced");
    const pause = move ? humanThinkDelayMs({ fen, played, move, rating }) : 0;
    const distance = move ? await distanceAfter(fen, move) : Infinity;
    const row = {
      position: position.name,
      optimal: position.optimal,
      move,
      distance: Number.isFinite(distance) ? distance : null,
      // Beating the reference is not a slower mate: a shorter line is the point.
      fastest: distance <= position.optimal,
      sawMate: result.candidates.some((candidate) => candidate.mate !== null && candidate.mate > 0),
      searchMs: elapsed,
      probeMs,
      pauseMs: pause,
      // The board starts the human pause with the search, so they overlap.
      totalMs: Math.max(probeMs + elapsed, pause),
    };
    level.rows.push(row);
    if (row.fastest) level.fastest += 1;
    if (Number.isFinite(distance)) level.mating += 1;
    level.searchMs.push(row.searchMs);
    level.probeMs.push(row.probeMs);
    level.totalMs.push(row.totalMs);
  }
  const mean = (values) =>
    Math.round(values.reduce((a, b) => a + b, 0) / Math.max(1, values.length));
  const quickest = level.rows.filter((row) => row.fastest).map((row) => row.totalMs);
  const entry = {
    rating,
    params,
    positions: positions.length,
    fastestMates: level.fastest,
    matingMoves: level.mating,
    meanSearchMs: mean(level.searchMs),
    meanProbeMs: mean(level.probeMs),
    meanTotalMs: mean(level.totalMs),
    fastestTotalMs: quickest.length
      ? Math.round(quickest.reduce((a, b) => a + b, 0) / quickest.length)
      : null,
    rows: level.rows,
  };
  summary.push(entry);
  const misses = level.rows
    .filter((row) => !row.fastest)
    .map((row) => `${row.position}: ${row.move ?? "—"} (mate in ${row.distance ?? "none"})`)
    .join(", ");
  console.log(
    `\n${rating}  fastest ${level.fastest}/${positions.length}  ` +
      `mean probe ${entry.meanProbeMs} ms  mean search ${entry.meanSearchMs} ms  ` +
      `mean total ${entry.meanTotalMs} ms  ` +
      `fastest moves ${entry.fastestTotalMs} ms` +
      (misses ? `\n  missed: ${misses}` : ""),
  );
}

if (OUT) await writeFile(OUT, `${JSON.stringify(summary, null, 2)}\n`);
console.log("\ndone");
engine.stdin.write("quit\n");
