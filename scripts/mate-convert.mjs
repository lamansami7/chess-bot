// How many moves does a level take to finish a game it is already winning?
//
// The mate ladder (scripts/mate-depth.mjs) starts from positions that are
// already a forced mate. A real game is not like that: the bot gets a big
// material edge at move twenty and then has to convert it against a defender
// that is still playing. That is the part a player actually feels, and the part
// where a level can shuffle a won position for fifty moves instead of finishing
// it.
//
// This harness plays complete games from a handful of clearly won positions. The
// level's own side uses the shipped path — its MultiPV/depth search, then the
// single-line conversion search when the position is decided — and the defender
// answers with the engine's own best move, so the bot has to construct the win
// rather than walk into a cooperative mate.
//
// Two arms are compared on the same positions and the same engine:
//
//   before  a decided position only changes the move when the extra search
//           proves a mate; if it does not, the level's human-style choice plays
//           and the 1.2 s conversion search is thrown away.
//   after   in a decided position the extra search's own move is played, so the
//           deepest line the bot has is the line it follows.
//
// Reported per position: moves to the result (a bot move count), the total time
// the winning side spent, and the mean time per bot move. A game that reaches
// the ply cap is reported as unfinished — that is the "still playing at move
// 48" case.
//
//   bun scripts/mate-convert.mjs
//   MC_LEVELS=1200,2000 MC_OUT=../artifacts/mate-convert.json bun scripts/mate-convert.mjs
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
  shorterMate,
  shortestMate,
  shouldProbeForMate,
} from "../src/lib/move-policy.ts";

const FAST_MOVE_MS = 750; // must match src/routes/index.tsx
// The defender is not the level: it is a fixed, reasonable opponent so every arm
// meets the same resistance instead of the level's own looseness.
const DEFENDER = { depth: 10, movetime: 250, multipv: 1 };

// ---- Stockfish ------------------------------------------------------------
const SOURCE = fileURLToPath(new URL("../public/engine/", import.meta.url));
const temp = await mkdtemp(join(tmpdir(), "mateconvert-"));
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
    timer = setTimeout(() => reject(new Error("engine timeout")), 120000);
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
const search = async (fen, { multipv, depth, movetime, position }) => {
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

const toResult = (candidates) => ({
  bestMove: candidates[0]?.uci ?? "",
  scoreText: "",
  pv: candidates[0]?.pv ?? [],
  candidates,
  depth: 0,
  nodes: 0,
  nps: 0,
  elapsedMs: 0,
});

const legalMoves = (game) => new Set(game.moves({ verbose: true }).map((move) => move.lan));

/** One level reply, exactly as src/routes/index.tsx runs it. */
const levelMove = async (game, rating, mode) => {
  const params = ratingParams(rating);
  const played = game.history({ verbose: true });
  const position = {
    initialFen: played[0]?.before ?? game.fen(),
    moves: played.map((move) => move.lan),
  };
  const started = Date.now();
  const candidates = await search(game.fen(), {
    multipv: params.multipv,
    depth: params.depth,
    movetime: FAST_MOVE_MS,
    position,
  });
  const result = toResult(candidates);
  const convert = convertSearchOptions(result);
  const probe = convert ? null : mateProbeOptions(rating);
  const extra = convert ?? (probe && shouldProbeForMate(rating, result) ? probe : null);
  let move = null;
  if (extra) {
    const found = await search(game.fen(), { ...extra, position });
    const legal = legalMoves(game);
    const mate = shorterMate(
      shortestMate(game, result),
      found.length ? shortestMate(game, toResult(found)) : null,
    );
    if (mate) move = mate.uci;
    // The change under test: a decided position follows the extra search's own
    // move instead of falling back to the level's human-style choice.
    else if (mode === "after" && convert && found[0] && legal.has(found[0].uci))
      move = found[0].uci;
  }
  move ??= selectEngineMove(game, result, false, rating, "balanced");
  return { move, ms: Date.now() - started, converted: Boolean(convert) };
};

const defenderMove = async (game) => {
  const played = game.history({ verbose: true });
  const candidates = await search(game.fen(), {
    ...DEFENDER,
    position: {
      initialFen: played[0]?.before ?? game.fen(),
      moves: played.map((move) => move.lan),
    },
  });
  return candidates[0]?.uci ?? null;
};

// ---- Positions ------------------------------------------------------------
// Each is a legal position where the bot is already winning and it is the bot's
// move. Both a middlegame edge and bare-material endgames are included, because
// the piece-count gate in the shipped policy treats them differently.
const POSITIONS = [
  {
    name: "queen up, middlegame",
    bot: "w",
    fen: "rnb1kbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
  },
  {
    name: "rook up, middlegame",
    bot: "w",
    fen: "1nbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQk - 0 1",
  },
  {
    name: "rook up, ten pieces",
    bot: "w",
    fen: "6k1/5ppp/8/8/8/8/5PPP/1R4K1 w - - 0 1",
  },
  {
    name: "queen and rook up, twelve pieces",
    bot: "w",
    fen: "4k3/5ppp/8/8/8/8/5PPP/2Q2RK1 w - - 0 1",
  },
];

/** A side not to move may not be in check: Stockfish will not answer such a FEN. */
const isLegal = (fen) => {
  try {
    const fields = fen.split(" ");
    fields[1] = fields[1] === "w" ? "b" : "w";
    return !new Chess(fields.join(" ")).inCheck();
  } catch {
    return false;
  }
};

const requested = process.env.MC_LEVELS?.split(",")
  .map((value) => Number(value.trim()))
  .filter((value) => Number.isFinite(value));
const LEVELS = requested?.length ? requested : [1200];
const MODES = process.env.MC_MODES?.split(",") ?? ["before", "after"];
const MAX_PLIES = Number(process.env.MC_PLIES ?? 120);
const OUT = process.env.MC_OUT;

const mulberry = (seed) => () => {
  seed |= 0;
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const summary = [];
for (const rating of LEVELS) {
  const params = ratingParams(rating);
  for (const mode of MODES) {
    const rows = [];
    Math.random = mulberry(20261122 + rating);
    console.log(
      `\n${rating} ${mode} (depth ${params.depth}, multipv ${params.multipv}, window ${params.window})`,
    );
    for (const position of POSITIONS) {
      const game = new Chess(position.fen);
      if (!isLegal(position.fen) || game.isGameOver() || game.turn() !== position.bot) {
        console.log(`  skip ${position.name}: not a legal bot-to-move position`);
        continue;
      }
      engine.stdin.write("ucinewgame\nisready\n");
      await guarded(waitFor("readyok"));
      const startFen = game.fen();
      let botMoves = 0;
      let botMs = 0;
      let converted = 0;
      let plies = 0;
      let stopped = false;
      while (!game.isGameOver() && plies < MAX_PLIES) {
        const move =
          game.turn() === position.bot
            ? await levelMove(game, rating, mode)
            : { move: await defenderMove(game), ms: 0, converted: false };
        if (!move.move) {
          stopped = true;
          break;
        }
        if (game.turn() === position.bot) {
          botMoves += 1;
          botMs += move.ms;
          if (move.converted) converted += 1;
        }
        try {
          game.move({
            from: move.move.slice(0, 2),
            to: move.move.slice(2, 4),
            promotion: move.move[4] || "q",
          });
        } catch {
          stopped = true;
          break;
        }
        plies += 1;
      }
      let result = "unfinished";
      let mateIn = null;
      if (game.isCheckmate()) {
        // The mover delivered it; the losing side is the side to move now.
        result = game.turn() === position.bot ? "bot mated" : "bot mates";
        mateIn = Math.ceil(plies / 2);
      } else if (game.isDraw()) result = "draw";
      const row = {
        position: position.name,
        startFen,
        result,
        plies,
        mateIn,
        botMoves,
        botMs,
        meanMs: botMoves ? Math.round(botMs / botMoves) : null,
        converted,
        stopped,
      };
      rows.push(row);
      console.log(
        `  ${position.name.padEnd(34)} ${result.padEnd(9)} ${String(plies).padStart(3)} plies` +
          ` · bot ${String(botMoves).padStart(2)} moves · ${(botMs / 1000).toFixed(0)}s` +
          ` · ${row.meanMs ?? 0} ms/move · extra search ${converted}/${botMoves}`,
      );
    }
    const finished = rows.filter((row) => row.result === "bot mates");
    summary.push({
      rating,
      mode,
      params,
      rows,
      mated: finished.length,
      positions: rows.length,
      meanMate: finished.length
        ? finished.reduce((sum, row) => sum + row.mateIn, 0) / finished.length
        : null,
      meanMs: rows.length
        ? Math.round(
            rows.reduce((sum, row) => sum + (row.meanMs ?? 0), 0) / Math.max(1, rows.length),
          )
        : null,
    });
    console.log(
      `  => mated ${finished.length}/${rows.length}` +
        (finished.length ? ` · mean mate in ${summary.at(-1).meanMate.toFixed(1)} moves` : "") +
        ` · mean ${summary.at(-1).meanMs} ms/move`,
    );
  }
}

console.log("\nSummary");
console.log("level  mode    mated/positions  mean mate moves  mean ms/move");
for (const row of summary) {
  console.log(
    `${String(row.rating).padStart(4)}  ${row.mode.padEnd(6)}  ${String(row.mated).padStart(2)}/${row.positions}` +
      `             ${(row.meanMate ? row.meanMate.toFixed(1) : "—").padStart(6)}` +
      `        ${String(row.meanMs ?? "—").padStart(5)}`,
  );
}
if (OUT) await writeFile(OUT, `${JSON.stringify(summary, null, 2)}\n`);
console.log("done");
engine.stdin.write("quit\n");
