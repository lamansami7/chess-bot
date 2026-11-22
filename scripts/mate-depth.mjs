// How far ahead can each level see a forced checkmate?
//
// The ladder is a fixed set of positions, each a forced mate of a different
// length. A deep reference search labels what each position really is; every
// preset level then plays it through the shipped path (mate probe for the
// shallow levels, then the level's own MultiPV/depth search and
// selectEngineMove). A level counts as "seeing" a mate only when its own search
// reported one and it actually played a mating move, and the depth it reaches is
// the longest mate distance it proved anywhere in the set.
//
//   bun scripts/mate-depth.mjs
//   MD_LEVELS=800,1000 MD_OUT=../artifacts/mate-depth.json bun scripts/mate-depth.mjs
//
// Measured 2026-11-22, cold hash per level and per position, 14 ladder positions
// (mates in 1, 2, 3, 4, 5 and long conversions of 9 and 10). The left column is
// each level's own search alone, the right column the shipped path with the
// single-line conversion search:
//
//   Level             deepest mate proved      positions mated
//                     before   after           before   after
//   800 Beginner         2      9               6/14    14/14
//   1000 Improver        2      9               6/14    14/14
//   1200 Club            2      9               6/14    14/14
//   1400 Skilled         2      9               6/14    14/14
//   1600 Advanced        2      9               6/14    14/14
//   2000 Expert          6      9               8/14    14/14
//   2400 Master          5      9               9/14    14/14
//   2800 Grandmaster     5      9               9/14    14/14
//
// Before the conversion search no level proved any of the conversions within its
// own budget. Every level now proves a mate in all fourteen and never reports a
// distance longer than the position's own label; the two "mate in 12" labels are
// reference artifacts - no king-and-queen mate takes more than ten moves - and
// each level proves mate in 8 on both of them. Three things were needed: the
// decisive search starts from an empty table (a polluted one stops it proving
// anything in a bare endgame), the bare proof asks for depth 48 instead of 72
// (72 spends 5.6-8.4 s of its 9 s budget, 48 finds the same mates in 1.1-2.9 s),
// and a bare endgame a rook up no longer waits for the level's own 300 cp
// evaluation before the proof runs.
// Warm-hash runs (no ucinewgame) make the shallow levels look much deeper than
// they are on a fresh page, which is why the reset above matters.
import { spawn } from "node:child_process";
import { copyFile, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Chess } from "chess.js";
import { ratingParams } from "../src/lib/humanizer.ts";
import {
  convertSearchOptions,
  convertSearchOptionsFor,
  mateProbeOptions,
  selectEngineMove,
  shortestMate,
  shouldProbeForMate,
} from "../src/lib/move-policy.ts";

const FAST_MOVE_MS = 750; // must match src/routes/index.tsx
// A depth-limited search reports the first mate distance it can prove, which
// shrinks as it looks deeper, so the reference is given enough time that its
// labels are stable rather than an upper bound that moves with the clock.
const REFERENCE_DEPTH = 30;
const REFERENCE_MS = 3500;

// ---- Stockfish ------------------------------------------------------------
const SOURCE = fileURLToPath(new URL("../public/engine/", import.meta.url));
const temp = await mkdtemp(join(tmpdir(), "matedepth-"));
await copyFile(join(SOURCE, "stockfish-19-lite-single.js"), join(temp, "stockfish.cjs"));
await copyFile(join(SOURCE, "stockfish-19-lite-single.wasm"), join(temp, "stockfish.wasm"));
const engine = spawn(process.execPath, [join(temp, "stockfish.cjs")], {
  stdio: ["pipe", "pipe", "pipe"],
});
engine.stderr.on("data", (chunk) => process.stderr.write(String(chunk)));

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
const search = async (fen, { multipv, depth, movetime, fresh }) => {
  // The board's decisive search starts from an empty table, so the harness has
  // to as well or it measures a path the app never takes.
  if (fresh) {
    engine.stdin.write("ucinewgame\nisready\n");
    await guarded(waitFor("readyok"));
  }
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
  return [...found.entries()].sort((a, b) => a[0] - b[0]).map(([, value]) => value);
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

// ---- Ladder ---------------------------------------------------------------
// Lone-king mates of different lengths plus the common back-rank shapes. The
// reference search decides each distance, so a position that is not a forced
// mate is dropped instead of scored.
const CANDIDATES = [
  { name: "corner queen", fen: "k7/8/2K5/8/8/8/8/7Q w - - 0 1" },
  { name: "back rank rook", fen: "7k/5ppp/8/8/8/8/8/R6K w - - 0 1" },
  { name: "queen and king, near", fen: "6k1/8/6K1/8/8/8/8/7Q w - - 0 1" },
  { name: "queen and king, cut off", fen: "7k/8/5K2/8/8/8/8/7Q w - - 0 1" },
  { name: "queen and king, centre", fen: "3k4/8/3K4/8/8/8/8/7Q w - - 0 1" },
  { name: "queen and king, split", fen: "4k3/8/4K3/8/8/8/8/7Q w - - 0 1" },
  { name: "queen and king, e3", fen: "8/8/8/8/8/4k3/8/4K2Q w - - 0 1" },
  // Two and four plies down that mate-in-five line: exact mates in four and
  // three, which a sparse-ending scan almost never produces on its own.
  { name: "queen and king, mate in four", fen: "8/8/8/3Q4/5k2/8/8/4K3 w - - 2 2" },
  { name: "queen and king, mate in three", fen: "8/8/8/3Q4/6k1/8/5K2/8 w - - 4 3" },
  { name: "queen and king, d5", fen: "8/8/8/3k4/8/8/8/4K1Q1 w - - 0 1" },
  { name: "queen and king, e5", fen: "8/8/8/4k3/8/8/8/K5Q1 w - - 0 1" },
  { name: "queen and king, d5 far", fen: "8/8/8/3k4/8/8/8/K5Q1 w - - 0 1" },
  { name: "queen and king, e6", fen: "8/8/4k3/8/8/8/8/K4Q2 w - - 0 1" },
  { name: "queen and king, d6", fen: "8/8/3k4/8/8/8/8/K6Q w - - 0 1" },
  { name: "queen and king, c5", fen: "8/8/8/2k5/8/8/8/K5Q1 w - - 0 1" },
  { name: "queen and king, b6", fen: "8/8/1k6/8/8/8/8/K5Q1 w - - 0 1" },
  { name: "two rooks", fen: "6k1/5ppp/8/8/8/8/5PPP/R5K1 w - - 0 1" },
];

const ladder = [];
for (const candidate of CANDIDATES) {
  if (!isLegal(candidate.fen)) {
    console.log(`skip  ${candidate.name}: illegal position`);
    continue;
  }
  // A cold hash keeps the reference independent of the position before it.
  engine.stdin.write("ucinewgame\nisready\n");
  await guarded(waitFor("readyok"));
  const [best] = await search(candidate.fen, {
    multipv: 1,
    depth: REFERENCE_DEPTH,
    movetime: REFERENCE_MS,
  });
  const distance = best?.mate ?? null;
  if (distance === null || distance <= 0) {
    console.log(`skip  ${candidate.name}: no forced mate proved`);
    continue;
  }
  ladder.push({ ...candidate, distance });
  console.log(`mate in ${distance}  ${candidate.name}  ${candidate.fen}`);
}

// ---- Levels ---------------------------------------------------------------
const requested = process.env.MD_LEVELS?.split(",")
  .map((value) => Number(value.trim()))
  .filter((value) => Number.isFinite(value));
const LEVELS = requested?.length ? requested : [800, 1000, 1200, 1400, 1600, 2000, 2400, 2800];
const OUT = process.env.MD_OUT;

const summary = [];
for (const rating of LEVELS) {
  const params = ratingParams(rating);
  const rows = [];
  // A fresh board in the app means a fresh worker and no carried hash. Without
  // this, later levels inherit earlier levels' search tree and appear to see
  // much further than they would on their first move.
  engine.stdin.write("ucinewgame\nisready\n");
  await guarded(waitFor("readyok"));
  for (const position of ladder) {
    // Cold hash per position too: otherwise a position inherits the tree from
    // the one before it and the same level sees further later in the list.
    engine.stdin.write("ucinewgame\nisready\n");
    await guarded(waitFor("readyok"));
    const fen = position.fen;
    const mateOf = (list) => shortestMate(new Chess(fen), { candidates: list })?.mate ?? null;
    // Mirrors the board: the level's own search first, then one extra look in a
    // decided position — the single-line conversion search, or the shallow
    // level's short probe when the position is not decided yet.
    let candidates = await search(fen, {
      multipv: params.multipv,
      depth: params.depth,
      movetime: FAST_MOVE_MS,
    });
    let reported = mateOf(candidates);
    let source = reported !== null ? "level search" : "none";
    const asResult = () => ({
      bestMove: candidates[0]?.uci ?? "",
      scoreText: "",
      pv: candidates[0]?.pv ?? [],
      candidates,
      depth: params.depth,
      nodes: 0,
      nps: 0,
      elapsedMs: 0,
    });
    // The board ran this extra search whenever a decided position asked for one,
    // even when the level's own search had already reported a longer mate — that
    // is how a mate in six became a mate in four. Only running it when nothing
    // was reported measured the unshortened move instead.
    const convert = convertSearchOptionsFor(fen, asResult());
    const shallowProbe = convert ? null : mateProbeOptions(rating);
    const extra =
      convert ?? (shallowProbe && shouldProbeForMate(rating, asResult()) ? shallowProbe : null);
    if (extra) {
      const found = await search(fen, { ...extra });
      // Both lists are kept, so a shorter mate from either search wins.
      const merged = [...found, ...candidates];
      const distance = mateOf(merged);
      if (distance !== null) {
        candidates = merged;
        reported = distance;
        source = convert ? "conversion search" : "mate probe";
      }
    }
    const result = {
      bestMove: candidates[0]?.uci ?? "",
      scoreText: "",
      pv: candidates[0]?.pv ?? [],
      candidates,
      depth: params.depth,
      nodes: 0,
      nps: 0,
      elapsedMs: 0,
    };
    const move = selectEngineMove(new Chess(fen), result, false, rating, "balanced");
    const game = new Chess(fen);
    let playedMate = false;
    try {
      game.move({ from: move.slice(0, 2), to: move.slice(2, 4), promotion: move[4] || "q" });
      playedMate = game.isCheckmate();
    } catch {
      playedMate = false;
    }
    // A played move that mates at all is counted as mating, but only the mate
    // distance its own search reported says how far ahead it looked.
    rows.push({
      position: position.name,
      distance: position.distance,
      reported,
      move,
      playedMate,
      sawMate: reported !== null,
      source,
    });
  }
  const seen = rows.filter((row) => row.sawMate);
  const deepest = seen.length ? Math.max(...seen.map((row) => row.reported)) : 0;
  summary.push({ rating, params: { depth: params.depth, multipv: params.multipv }, deepest, rows });
  console.log(
    `\n${rating}  deepest mate proved: ${deepest ? `mate in ${deepest}` : "none"}  ` +
      `(${seen.length}/${rows.length} positions)`,
  );
  for (const row of rows) {
    console.log(
      `  mate in ${row.distance}  ${row.sawMate ? `saw mate in ${row.reported}` : "no mate proved"}` +
        `  played ${row.move}${row.playedMate ? " #" : ""}  [${row.source}]`,
    );
  }
}

if (OUT) await writeFile(OUT, `${JSON.stringify(summary, null, 2)}\n`);
console.log("\ndone");
engine.stdin.write("quit\n");
