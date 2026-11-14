// A small repeatable tactical regression check, not training or an Elo estimate.
// Exercises the actual shipped WASM at the app's 250 ms search budget.
import { spawn } from "node:child_process";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Chess } from "chess.js";

const cases = [
  { name: "White mate in one", fen: "7k/8/5KQ1/8/8/8/8/8 w - - 0 1", mate: true },
  { name: "Back-rank mate", fen: "6k1/5ppp/8/8/8/8/8/R5K1 w - - 0 1", mate: true },
  { name: "Black mate in one", fen: "8/8/8/8/8/5kq1/8/7K b - - 0 1", mate: true },
  { name: "Win the hanging queen", fen: "6k1/8/8/8/4q3/8/4R3/6K1 w - - 0 1", expected: "e2e4" },
  { name: "Promotion checkmate", fen: "7k/P7/6K1/8/8/8/8/8 w - - 0 1", mate: true },
];
const source = fileURLToPath(new URL("../public/engine/", import.meta.url));
const temp = await mkdtemp(join(tmpdir(), "move-coach-check-"));
let engine;
try {
  await copyFile(join(source, "stockfish-19-lite-single.js"), join(temp, "stockfish.cjs"));
  await copyFile(join(source, "stockfish-19-lite-single.wasm"), join(temp, "stockfish.wasm"));
  engine = spawn(process.execPath, [join(temp, "stockfish.cjs")], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const lines = [];
  const waiters = [];
  let buffered = "";
  let stderr = "";
  engine.stderr.on("data", (chunk) => {
    stderr += String(chunk);
  });
  engine.stdout.on("data", (chunk) => {
    buffered += String(chunk);
    let end;
    while ((end = buffered.indexOf("\n")) >= 0) {
      const line = buffered.slice(0, end).trim();
      buffered = buffered.slice(end + 1);
      lines.push(line);
      for (const waiter of [...waiters]) waiter(line);
    }
  });
  const waitFor = (prefix) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        remove();
        reject(new Error(`Timed out waiting for ${prefix}. ${stderr}`));
      }, 15000);
      const listener = (line) => {
        if (line.startsWith(prefix)) {
          clearTimeout(timer);
          remove();
          resolve(line);
        }
      };
      const remove = () => {
        const i = waiters.indexOf(listener);
        if (i >= 0) waiters.splice(i, 1);
      };
      waiters.push(listener);
    });
  const ready = waitFor("readyok");
  engine.stdin.write(
    "uci\nsetoption name Skill Level value 20\nsetoption name UCI_LimitStrength value false\nsetoption name MultiPV value 1\nsetoption name Hash value 128\nsetoption name Move Overhead value 30\nisready\n",
  );
  await ready;
  let passed = 0;
  for (const test of cases) {
    const game = new Chess(test.fen);
    const finished = waitFor("bestmove");
    const start = performance.now();
    const startLine = lines.length;
    engine.stdin.write(`ucinewgame\nposition fen ${test.fen}\ngo depth 64 movetime 250\n`);
    const line = await finished;
    const elapsedMs = Math.round(performance.now() - start);
    const uci = line.split(" ")[1];
    let correct = false;
    try {
      game.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] || "q" });
      correct = test.mate ? game.isCheckmate() : uci === test.expected;
    } catch {
      /* An illegal move fails the check. */
    }
    if (correct) passed++;
    const info =
      lines
        .slice(startLine)
        .filter((value) => value.startsWith("info depth"))
        .at(-1) ?? "";
    console.log(
      `${correct ? "PASS" : "FAIL"} ${test.name}: ${uci}, ${elapsedMs} ms wall time, depth ${info.match(/depth (\d+)/)?.[1] ?? "?"}`,
    );
  }
  console.log(
    `\n${passed}/${cases.length} tactical checks passed at 250 ms thinking time. Not an Elo rating or a training run.`,
  );
  if (passed !== cases.length) process.exitCode = 1;
} finally {
  if (engine && engine.exitCode === null) {
    const stopped = new Promise((resolve) => engine.once("exit", resolve));
    engine.kill();
    await stopped;
  }
  await rm(temp, { recursive: true, force: true });
}
