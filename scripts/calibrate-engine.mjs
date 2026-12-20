// Offline calibration harness: HS Engine (shared chooseBotMove path) against an
// external xboard engine. The anchors are dev-only and are not in the repo.
//
//   MAIA_MODEL=/path/to/maia2_blitz.fp16.onnx HS_RATING=1200 \
//     OPP=tscp OPP_PATH=/path/to/tscp OPP_DEPTH=3 GAMES=8 MAX_PLIES=110 \
//     bun scripts/calibrate-engine.mjs
//
// Other knobs: HS_RAW=1, HS_MS, HS_DEPTH, HS_MULTIPV, NO_MAIA=1, SLIP, WINDOW,
// POWER, TEMPERATURE, MULTIPV, OPP=umax, OPP_TIME=1, SHARD/SHARDS, OUT=file.
// The README explains the anchor ladder and its limits.
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { Chess } from "chess.js";
import * as ort from "onnxruntime-web";
import { createMaia } from "@indiefoundry/maia2-onnx";
import { searchPosition } from "../src/lib/hs/search.ts";
import { START_FEN, moveToUci } from "../src/lib/hs/board.ts";
import { searchMsFor } from "../src/lib/humanizer.ts";
import { chooseBotMove } from "../src/lib/bot.ts";

const ENV = process.env;
const num = (k, d) => (ENV[k] === undefined ? d : Number(ENV[k]));
const bool = (k, d = false) => (ENV[k] === undefined ? d : !["0", "false", "no"].includes(ENV[k].toLowerCase()));

const OPENINGS = [
  ["e2e4", "e7e5", "g1f3", "b8c6"],
  ["e2e4", "c7c5", "g1f3", "d7d6"],
  ["d2d4", "d7d5", "c2c4", "e7e6"],
  ["d2d4", "g8f6", "c2c4", "g7g6"],
  ["e2e4", "e7e6", "d2d4", "d7d5"],
  ["e2e4", "c7c6", "d2d4", "d7d5"],
  ["g1f3", "d7d5", "g2g3", "g8f6"],
  ["c2c4", "e7e5", "b1c3", "g8f6"],
  ["e2e4", "e7e5", "f1c4", "g8f6"],
  ["d2d4", "g8f6", "b1c3", "d7d5"],
  ["e2e4", "e7e5", "b1c3", "g8f6"],
  ["d2d4", "e7e6", "g1f3", "g8f6"],
];

const mulberry = (seed) => () => {
  seed |= 0;
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

let maia;
async function loadMaia() {
  if (maia !== undefined) return maia;
  const path = ENV.MAIA_MODEL;
  if (!path) return (maia = null);
  try {
    const bytes = await readFile(path);
    ort.env.wasm.numThreads = 1;
    const session = await ort.InferenceSession.create(bytes, { executionProviders: ["wasm"] });
    maia = createMaia({
      Tensor: ort.Tensor,
      session: {
        async run(feeds) {
          const out = await session.run({ board: feeds.boards, elo_self: feeds.elo_self, elo_oppo: feeds.elo_oppo });
          return { logits_move: out.policy, logits_value: out.value };
        },
      },
    });
  } catch (error) {
    console.error("Maia load failed:", error.message);
    maia = null;
  }
  return maia;
}
const maiaCache = new Map();
async function maiaPredict(fen, rating) {
  const m = await loadMaia();
  if (!m) return null;
  const key = `${fen}|${rating}`;
  if (!maiaCache.has(key)) {
    const { moves } = await m.predict(fen, rating, rating);
    maiaCache.set(key, moves.map(({ uci, p }) => ({ uci, p })));
  }
  return maiaCache.get(key);
}

// Use the exact shipped decision path. The only calibration differences are the
// testing knobs (raw search, overrides, model off) and using the in-process
// search instead of the browser worker.
async function chooseHsMove(game, cfg, _rng) {
  const fen = game.fen();
  const rating = cfg.rating;
  const hist = game.history({ verbose: true });
  const position = { initialFen: hist[0]?.before ?? START_FEN, moves: hist.map((m) => m.lan) };
  const overrides = {
    ...(cfg.overrides ?? {}),
    ...(cfg.depth !== undefined ? { depth: cfg.depth } : {}),
    ...(cfg.multipv !== undefined ? { multipv: cfg.multipv } : {}),
  };
  const tuning = Object.keys(overrides).length > 0;
  const movetime = cfg.movetime ?? (tuning ? 750 : searchMsFor(rating));

  if (cfg.raw) {
    const result = searchPosition(fen, {
      movetime,
      depth: cfg.depth,
      multipv: cfg.multipv ?? 1,
      position,
      fresh: true,
    });
    return result.bestMove;
  }

  const prediction = cfg.noMaia ? undefined : maiaPredict(fen, rating);
  const decision = await chooseBotMove({
    game,
    rating,
    search: async (target, options) => {
      const found = searchPosition(target, {
        movetime: options.movetime,
        depth: options.depth,
        multipv: options.multipv,
        position: options.position,
        fresh: true,
      });
      return found.bestMove ? found : null;
    },
    prediction,
    predictionGraceMs: num("MAIA_GRACE", 150),
    overrides,
    movetime: cfg.movetime ?? (tuning ? 750 : undefined),
  });
  return decision.move;
}

// ---- External xboard anchor -------------------------------------------------
function lineSource(proc) {
  let buf = "";
  const queue = [];
  let waiter = null;
  proc.stdout.on("data", (chunk) => {
    buf += String(chunk);
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).replace(/\r/g, "");
      buf = buf.slice(i + 1);
      if (waiter) {
        const w = waiter;
        waiter = null;
        w(line);
      } else queue.push(line);
    }
  });
  return () => {
    if (queue.length) return Promise.resolve(queue.shift());
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("anchor timeout")), 30000);
      waiter = (line) => {
        clearTimeout(timeout);
        resolve(line);
      };
    });
  };
}

function startAnchor(cfg) {
  const isTscp = cfg.kind === "tscp";
  if (!cfg.path) throw new Error("Set OPP_PATH to the external xboard engine binary.");
  const path = cfg.path;
  const proc = spawn(path, [], { stdio: ["pipe", "pipe", "pipe"] });
  proc.stderr.on("data", (d) => process.stderr.write(d));
  const nextLine = lineSource(proc);
  proc.stdin.write("xboard\nforce\n");
  if (cfg.depth !== undefined && cfg.depth > 0) proc.stdin.write(`sd ${cfg.depth}\n`);
  if (cfg.time !== undefined && cfg.time > 0) proc.stdin.write(`st ${cfg.time}\n`);
  return {
    proc,
    nextLine,
    first: true,
    async move(historyUci) {
      if (this.first) {
        if (historyUci.length) this.proc.stdin.write(historyUci.join("\n") + "\n");
        this.proc.stdin.write("go\n");
        this.first = false;
      } else {
        this.proc.stdin.write(historyUci[historyUci.length - 1] + "\n");
      }
      for (;;) {
        const line = await this.nextLine();
        const m = line.match(/^move\s+([a-h][1-8][a-h][1-8][qrbn]?)/);
        if (m) return m[1];
        if (/^(1-0|0-1|1\/2-1\/2|resign|Illegal)/i.test(line.trim())) return null;
      }
    },
    kill() {
      try {
        this.proc.stdin.write("quit\n");
      } catch {}
      this.proc.kill();
    },
  };
}

function normalizeUci(uci, game) {
  if (uci.length === 4) {
    const p = game.get(uci.slice(0, 2));
    const destRank = uci[3];
    if (p?.type === "p" && (destRank === "8" || destRank === "1")) return uci + "q";
  }
  return uci;
}

function parseHsv(value) {
  // format: rating,depth,movetime,slip,window,power,multipv
  if (!value) return undefined;
  const [rating, depth, movetime, slip, window, power, multipv] = value.split(",").map(Number);
  return {
    rating, depth, movetime, overrides: {
      ...(Number.isFinite(slip) ? { slipChance: slip } : {}),
      ...(Number.isFinite(window) ? { window } : {}),
      ...(Number.isFinite(power) ? { policyPower: power } : {}),
      ...(Number.isFinite(multipv) ? { multipv } : {}),
    },
  };
}

async function playGame(gameIndex, cfg) {
  const rng = mulberry(cfg.seed + gameIndex * 7919);
  const hsColor = cfg.hsColor ?? (gameIndex % 2 === 0 ? "w" : "b");
  const game = new Chess();
  const opening = cfg.opening ?? OPENINGS[gameIndex % OPENINGS.length];
  const historyUci = [];
  for (const uci of opening) {
    game.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] || "q" });
    historyUci.push(uci);
  }
  const anchor = startAnchor(cfg.anchor);
  let moves = 0;
  try {
    while (!game.isGameOver() && game.history().length < cfg.maxPlies) {
      const turn = game.turn();
      let uci;
      if (turn === hsColor) {
        uci = await chooseHsMove(game, cfg.hs, rng);
        if (!uci) return { result: "void", reason: "HS no move", plies: game.history().length, hsColor, plies0: historyUci.length };
      } else {
        uci = await anchor.move(historyUci);
        if (!uci) return { result: "void", reason: "anchor no move", plies: game.history().length, hsColor };
        uci = normalizeUci(uci, game);
      }
      try {
        game.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] || "q" });
      } catch (error) {
        return { result: "void", reason: `illegal ${turn} ${uci}: ${error.message}`, plies: game.history().length, hsColor };
      }
      historyUci.push(uci);
      moves++;
    }
    let score;
    let reason;
    if (game.isCheckmate()) {
      const winner = game.turn() === "w" ? "b" : "w";
      score = winner === hsColor ? 1 : 0;
      reason = "mate";
    } else if (game.isGameOver()) {
      score = 0.5;
      reason = "draw";
    } else {
      score = 0.5;
      reason = "move cap";
    }
    return { score, result: reason, plies: game.history().length, hsColor, pgn: game.history().join(" ") };
  } finally {
    anchor.kill();
  }
}

async function main() {
  const total = num("GAMES", 4);
  const shard = num("SHARD", 0);
  const shards = num("SHARDS", 1);
  const seed = num("SEED", 1);
  const hsConfig = parseHsv(ENV.HS) ?? {
    rating: num("HS_RATING", 1600),
    depth: ENV.HS_DEPTH ? num("HS_DEPTH") : undefined,
    movetime: ENV.HS_MS ? num("HS_MS") : undefined,
    raw: bool("HS_RAW"),
    noMaia: bool("NO_MAIA"),
    rescue: bool("RESCUE", true),
    maximum: bool("MAXIMUM"),
    overrides: {
      ...(ENV.SLIP !== undefined ? { slipChance: num("SLIP") } : {}),
      ...(ENV.WINDOW !== undefined ? { window: num("WINDOW") } : {}),
      ...(ENV.POWER !== undefined ? { policyPower: num("POWER") } : {}),
      ...(ENV.MULTIPV !== undefined ? { multipv: num("MULTIPV") } : {}),
      ...(ENV.TEMPERATURE !== undefined ? { temperature: num("TEMPERATURE") } : {}),
    },
  };
  if (ENV.HS_DEPTH && hsConfig.depth === undefined) hsConfig.depth = num("HS_DEPTH");
  if (ENV.HS_MS && hsConfig.movetime === undefined) hsConfig.movetime = num("HS_MS");
  const cfg = {
    seed,
    maxPlies: num("MAX_PLIES", 140),
    hs: hsConfig,
    anchor: {
      kind: ENV.OPP ?? "tscp",
      depth: ENV.OPP_DEPTH !== undefined ? num("OPP_DEPTH") : 4,
      time: ENV.OPP_TIME !== undefined ? num("OPP_TIME") : undefined,
      path: ENV.OPP_PATH,
    },
  };
  if (ENV.MAIA_MODEL) await loadMaia();
  let sum = 0;
  let n = 0;
  let draws = 0;
  let wins = 0;
  let losses = 0;
  const t0 = Date.now();
  for (let g = shard; g < total; g += shards) {
    const r = await playGame(g, cfg);
    if (r.score === undefined) {
      console.log(`game ${g}: VOID ${r.reason}`);
      continue;
    }
    n++;
    sum += r.score;
    if (r.score === 1) wins++;
    else if (r.score === 0) losses++;
    else draws++;
    console.log(
      `game ${g} HS(${r.hsColor}) vs ${cfg.anchor.kind} d${cfg.anchor.depth ?? "-"}: score ${r.score} ${r.result} plies=${r.plies} ${(r.pgn ?? "").slice(-90)}`,
    );
  }
  const elapsed = ((Date.now() - t0) / 1000).toFixed(0);
  console.log(`SUMMARY shard=${shard}/${shards} games=${n} score=${sum}/${n} (${((100 * sum) / Math.max(1, n)).toFixed(1)}%) W-D-L=${wins}-${draws}-${losses} elapsed=${elapsed}s`);
  if (ENV.OUT) {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(ENV.OUT, JSON.stringify({ cfg, n, sum, wins, draws, losses }, null, 2));
  }
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
