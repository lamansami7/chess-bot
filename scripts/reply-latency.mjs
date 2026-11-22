// How long a real reply takes, with the mate probe before and after the search.
//
// Per move the board runs: the level's own search (its depth and MultiPV, 750 ms
// cap), then one extra search in a decided position — the single-line conversion
// search, or below Expert the short mate probe — and the presentation pause the
// player actually sees, which starts with the search and overlaps it. The probe
// used to run *first* on every single move, so seven of the eight levels paid its
// full 250 ms budget even in quiet positions. It now runs after the search, and
// only where that search found no mate and says the position is decided. This
// replays both orders on the same positions at every level, on the same engine
// build the browser loads.
//
// Positions are taken from a Stockfish self-play game (plies 16–32, i.e. the
// middle game a player spends most moves in) plus two decided endgames.
//
// The human-move model is not measured here: it is browser-only. It now runs
// beside the search and the board waits at most MAIA_GRACE_MS (150 ms) past the
// search for it, so it cannot add more than that to any reply.
//
//   bun scripts/reply-latency.mjs
//   RL_LEVELS=800,2000 RL_OUT=../artifacts/reply-latency.json bun scripts/reply-latency.mjs
import { spawn } from "node:child_process";
import { copyFile, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Chess } from "chess.js";
import { ratingParams } from "../src/lib/humanizer.ts";
import {
  convertSearchOptions,
  mateProbeOptions,
  selectEngineMove,
  shortestMate,
  shouldProbeForMate,
} from "../src/lib/move-policy.ts";
import { humanThinkDelayMs } from "../src/lib/think-time.ts";

const FAST_MOVE_MS = 750; // must match src/routes/index.tsx

// ---- Stockfish ------------------------------------------------------------
const SOURCE = fileURLToPath(new URL("../public/engine/", import.meta.url));
const temp = await mkdtemp(join(tmpdir(), "replylat-"));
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
const search = async (fen, { multipv, depth, movetime }) => {
  const start = lines.length;
  const done = waitFor("bestmove");
  engine.stdin.write(
    `setoption name MultiPV value ${multipv}\nposition fen ${fen}\ngo depth ${depth} movetime ${movetime}\n`,
  );
  const started = Date.now();
  await guarded(done);
  const elapsed = Date.now() - started;
  const found = new Map();
  for (const line of lines.slice(start)) {
    if (!line.startsWith("info depth") || !line.includes(" pv ")) continue;
    const index = Number(line.match(/multipv (\d+)/)?.[1] ?? 1);
    const uci = (line.split(" pv ")[1] ?? "").split(" ")[0];
    if (!uci) continue;
    const cp = line.match(/score cp (-?\d+)/);
    const mate = line.match(/score mate (-?\d+)/);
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

const toResult = (candidates, elapsed) => ({
  bestMove: candidates[0]?.uci ?? "",
  scoreText: "",
  pv: candidates[0]?.pv ?? [],
  candidates,
  depth: 0,
  nodes: 0,
  nps: 0,
  elapsedMs: elapsed,
});

// ---- Positions ------------------------------------------------------------
// A self-play game supplies the middle-game positions a real game is mostly made
// of; both endgames are decided, which is where the probe still runs.
const SELF_PLAY_PLIES = 32;
const SNAPSHOT_PLIES = [16, 20, 24, 28, 32];
const selfPlay = async () => {
  const game = new Chess();
  const positions = [];
  for (let ply = 1; ply <= SELF_PLAY_PLIES; ply++) {
    if (game.isGameOver()) break;
    const { candidates } = await search(game.fen(), { multipv: 1, depth: 9, movetime: 400 });
    const uci = candidates[0]?.uci;
    if (!uci) break;
    game.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] || "q" });
    if (SNAPSHOT_PLIES.includes(ply)) {
      positions.push({ name: `middle game, ply ${ply}`, fen: game.fen() });
    }
  }
  return positions;
};

const ENDGAMES = [
  { name: "won endgame, queen", fen: "8/8/4k3/8/8/2K5/8/3Q4 w - - 0 1" },
  { name: "won endgame, rook", fen: "8/5pk1/8/8/8/8/5PP1/4R1K1 w - - 0 1" },
];

const requested = process.env.RL_LEVELS?.split(",")
  .map((value) => Number(value.trim()))
  .filter((value) => Number.isFinite(value));
const LEVELS = requested?.length ? requested : [800, 1000, 1200, 1400, 1600, 2000, 2400, 2800];
const OUT = process.env.RL_OUT;

const mulberry = (seed) => () => {
  seed |= 0;
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const positions = [...(await selfPlay()), ...ENDGAMES];
console.log(`positions: ${positions.length}`);
for (const position of positions) console.log(`  ${position.name}: ${position.fen}`);

// ---- Measure both orders --------------------------------------------------
// old: probe first, search only when the probe finds no mate (the behaviour
//      before this change).
// new: search first, probe only where it can change the move.
const reply = async (rating, fen, order) => {
  const params = ratingParams(rating);
  const probe = mateProbeOptions(rating);
  let result = null;
  let searchMs = 0;
  let probeMs = 0;
  let probed = false;

  if (order === "old" && probe) {
    probed = true;
    const started = Date.now();
    try {
      const found = await search(fen, { ...probe });
      if (shortestMate(new Chess(fen), found)) result = toResult(found.candidates, 0);
    } catch {
      /* measured either way */
    }
    probeMs = Date.now() - started;
  }
  if (!result) {
    const found = await search(fen, {
      multipv: params.multipv,
      depth: params.depth,
      movetime: FAST_MOVE_MS,
    });
    searchMs = found.elapsed;
    result = toResult(found.candidates, found.elapsed);
  }
  if (order === "new") {
    // One extra search the way the board runs it: the single-line conversion
    // search in a decided position, otherwise the shallow level's short probe.
    const convert = convertSearchOptions(result);
    const extra = convert ?? (probe && shouldProbeForMate(rating, result) ? probe : null);
    if (extra) {
      probed = true;
      const started = Date.now();
      try {
        const found = await search(fen, { ...extra });
        const converted = toResult(found.candidates, 0);
        if (shortestMate(new Chess(fen), converted))
          result = { ...result, candidates: [...found.candidates, ...result.candidates] };
      } catch {
        /* measured either way */
      }
      probeMs = Date.now() - started;
    }
  }

  const move = selectEngineMove(new Chess(fen), result, false, rating, "balanced");
  const played = new Chess(fen).history({ verbose: true });
  const pauseMs = move ? humanThinkDelayMs({ fen, played, move, rating }) : 0;
  // Before this change the pause was added after the search; now the board starts
  // it with the search, so a reply lands after whichever is longer, not after both.
  const thinkingMs = searchMs + probeMs;
  return {
    move,
    searchMs,
    probeMs,
    pauseMs,
    probed,
    totalMs: order === "old" ? thinkingMs + pauseMs : Math.max(thinkingMs, pauseMs),
  };
};

const summary = [];
for (const rating of LEVELS) {
  const level = { rating, params: ratingParams(rating), rows: [] };
  for (const position of positions) {
    // Both orders see the same random stream, so the humaniser's sampling does
    // not make the comparison depend on choice luck.
    Math.random = mulberry(20261122 + rating);
    const oldReply = await reply(rating, position.fen, "old");
    Math.random = mulberry(20261122 + rating);
    const newReply = await reply(rating, position.fen, "new");
    level.rows.push({ position: position.name, old: oldReply, new: newReply });
  }
  const stat = (values) => {
    const sorted = [...values].sort((a, b) => a - b);
    const mean = Math.round(sorted.reduce((a, b) => a + b, 0) / Math.max(1, sorted.length));
    const median = sorted[Math.floor(sorted.length / 2)] ?? 0;
    return { mean, median, max: sorted.at(-1) ?? 0 };
  };
  const oldStats = stat(level.rows.map((row) => row.old.totalMs));
  const newStats = stat(level.rows.map((row) => row.new.totalMs));
  const probesOld = level.rows.filter((row) => row.old.probed).length;
  const probesNew = level.rows.filter((row) => row.new.probed).length;
  const entry = {
    rating,
    params: level.params,
    positions: positions.length,
    probesOld,
    probesNew,
    old: oldStats,
    new: newStats,
    sameMove: level.rows.filter((row) => row.old.move === row.new.move).length,
    rows: level.rows,
  };
  summary.push(entry);
  console.log(
    `\n${rating}  probes run ${probesOld}/${positions.length} -> ${probesNew}/${positions.length}` +
      `  mean reply ${oldStats.mean} ms -> ${newStats.mean} ms` +
      `  median ${oldStats.median} -> ${newStats.median}  worst ${oldStats.max} -> ${newStats.max}` +
      `  same move ${entry.sameMove}/${positions.length}`,
  );
}

if (OUT) await writeFile(OUT, `${JSON.stringify(summary, null, 2)}\n`);
console.log("\ndone");
engine.stdin.write("quit\n");
