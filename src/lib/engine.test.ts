import { afterEach, describe, expect, it, vi } from "vitest";
import { Engine } from "./engine";

class FakeWorker {
  static current: FakeWorker;
  onmessage: ((event: { data: string }) => void) | null = null;
  postMessage = vi.fn();
  terminate = vi.fn();
  constructor() {
    FakeWorker.current = this;
  }
  emit(data: string) {
    this.onmessage?.({ data });
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function boot() {
  vi.stubGlobal("Worker", FakeWorker);
  const engine = new Engine();
  const worker = FakeWorker.current;
  worker.emit("readyok");
  await engine.ready();
  return { engine, worker };
}
const fen = "8/8/8/8/8/5k2/8/5RK1 w - - 0 1";

describe("Stockfish worker", () => {
  it("uses a single principal variation in maximum mode and parses mate", async () => {
    const { engine, worker } = await boot();
    const search = engine.analyze(fen, { movetime: 900, depth: 64, multipv: 1 });
    await Promise.resolve();
    await Promise.resolve();
    expect(worker.postMessage).toHaveBeenCalledWith("setoption name MultiPV value 1");
    expect(worker.postMessage).toHaveBeenCalledWith("go depth 64 movetime 900");
    worker.emit("info depth 18 multipv 1 score mate 2 nodes 1234 nps 5000 pv f1f3 f3e4");
    worker.emit("bestmove f1f3");
    const result = await search;
    expect(result.bestMove).toBe("f1f3");
    expect(result.scoreText).toBe("M2");
    expect(result.depth).toBe(18);
    engine.destroy();
  });

  it("sends the entire game history for repetition-aware search", async () => {
    const { engine, worker } = await boot();
    const initialFen = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
    const moves = ["g1f3", "g8f6", "f3g1", "f6g8"];
    const search = engine.analyze(fen, {
      movetime: 250,
      depth: 64,
      multipv: 1,
      position: { initialFen, moves },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(worker.postMessage).toHaveBeenCalledWith(
      `position fen ${initialFen} moves ${moves.join(" ")}`,
    );
    worker.emit("bestmove e2e4");
    await search;
    engine.destroy();
  });

  it("settles cancelled searches and drains old bestmove before a new search", async () => {
    const { engine, worker } = await boot();
    const oldSearch = engine.analyze(fen, 900);
    await Promise.resolve();
    await Promise.resolve();
    engine.stop();
    await expect(oldSearch).resolves.toHaveProperty("bestMove", "");
    const next = engine.analyze(fen, 900);
    worker.emit("bestmove a1a2"); // must not settle the new search
    await Promise.resolve();
    await Promise.resolve();
    worker.emit("info depth 10 multipv 1 score cp 40 pv f1f2");
    worker.emit("bestmove f1f2");
    await expect(next).resolves.toHaveProperty("bestMove", "f1f2");
    engine.destroy();
  });
});
