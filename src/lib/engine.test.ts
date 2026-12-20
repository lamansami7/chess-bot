import { afterEach, describe, expect, it, vi } from "vitest";
import { Engine, type EngineResult } from "./engine";

type Reply =
  | { id: number; type: "ready" }
  | { id: number; type: "info"; result: EngineResult }
  | { id: number; type: "result"; result: EngineResult }
  | { id: number; type: "error"; message: string };

class FakeWorker {
  static all: FakeWorker[] = [];
  onmessage: ((event: MessageEvent<Reply>) => void) | null = null;
  onerror: (() => void) | null = null;
  postMessage = vi.fn();
  terminate = vi.fn();
  constructor() {
    FakeWorker.all.push(this);
  }
  emit(data: Reply) {
    this.onmessage?.({ data } as MessageEvent<Reply>);
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  FakeWorker.all = [];
});

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
}

function result(bestMove: string, scoreText = "+0.30"): EngineResult {
  return {
    bestMove,
    scoreText,
    pv: [bestMove],
    candidates: [
      { uci: bestMove, pv: [bestMove], scoreCp: 30, mate: null, depth: 8, multipv: 1 },
    ],
    depth: 8,
    nodes: 1234,
    nps: 50000,
    elapsedMs: 250,
  };
}

async function boot() {
  vi.stubGlobal("Worker", FakeWorker);
  const engine = new Engine();
  const worker = FakeWorker.all[0]!;
  expect(worker.postMessage).toHaveBeenCalledWith({ id: 0, type: "ping" });
  worker.emit({ id: 0, type: "ready" });
  await engine.ready();
  return { engine, worker };
}

describe("HS Engine worker wrapper", () => {
  it("sends a search request, forwards progress and resolves the result", async () => {
    const { engine, worker } = await boot();
    const onInfo = vi.fn();
    const search = engine.analyze(
      "8/8/8/8/8/5k2/8/5RK1 w - - 0 1",
      { movetime: 900, depth: 64, multipv: 1 },
      onInfo,
    );
    await flush();
    expect(worker.postMessage).toHaveBeenLastCalledWith({
      id: 1,
      type: "search",
      fen: "8/8/8/8/8/5k2/8/5RK1 w - - 0 1",
      options: { movetime: 900, depth: 64, multipv: 1 },
    });
    worker.emit({ id: 1, type: "info", result: result("f1f3") });
    worker.emit({ id: 1, type: "result", result: result("f1f3", "M2") });
    expect(onInfo).toHaveBeenCalledWith(result("f1f3"));
    const final = await search;
    expect(final.bestMove).toBe("f1f3");
    expect(final.scoreText).toBe("M2");
    engine.destroy();
  });

  it("sends the full position history for repetition-aware search", async () => {
    const { engine, worker } = await boot();
    const initialFen = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
    const moves = ["g1f3", "g8f6", "f3g1", "f6g8"];
    const search = engine.analyze("8/8/8/8/8/5k2/8/5RK1 w - - 0 1", {
      movetime: 250,
      depth: 64,
      multipv: 1,
      position: { initialFen, moves },
    });
    await flush();
    expect(worker.postMessage).toHaveBeenLastCalledWith({
      id: 1,
      type: "search",
      fen: "8/8/8/8/8/5k2/8/5RK1 w - - 0 1",
      options: { movetime: 250, depth: 64, multipv: 1, position: { initialFen, moves } },
    });
    worker.emit({ id: 1, type: "result", result: result("f1f2") });
    await expect(search).resolves.toHaveProperty("bestMove", "f1f2");
    engine.destroy();
  });

  it("terminates a busy worker on stop and starts a fresh one for the next search", async () => {
    const { engine, worker } = await boot();
    const oldSearch = engine.analyze("8/8/8/8/8/5k2/8/5RK1 w - - 0 1", 900);
    await flush();
    engine.stop();
    expect(worker.terminate).toHaveBeenCalled();
    await expect(oldSearch).resolves.toHaveProperty("bestMove", "");

    const next = engine.analyze("8/8/8/8/8/5k2/8/5RK1 w - - 0 1", 900);
    const fresh = FakeWorker.all[1]!;
    expect(FakeWorker.all).toHaveLength(2);
    fresh.emit({ id: 0, type: "ready" });
    await flush();
    const request = fresh.postMessage.mock.calls.at(-1)?.[0] as { id: number } | undefined;
    expect(request?.id).toBe(2);
    // Replies from the terminated worker must not settle the new search.
    worker.emit({ id: 1, type: "result", result: result("a1a2") });
    fresh.emit({ id: request!.id, type: "result", result: result("f1f2") });
    await expect(next).resolves.toHaveProperty("bestMove", "f1f2");
    engine.destroy();
  });

  it("rejects on a worker error reply and returns an empty result after destroy", async () => {
    const { engine, worker } = await boot();
    const failing = engine.analyze("8/8/8/8/8/5k2/8/5RK1 w - - 0 1", 900);
    await flush();
    worker.emit({ id: 1, type: "error", message: "bad fen" });
    await expect(failing).rejects.toThrow("bad fen");
    engine.destroy();
    await expect(engine.analyze("8/8/8/8/8/5k2/8/5RK1 w - - 0 1", 900)).resolves.toMatchObject({
      bestMove: "",
      candidates: [],
    });
  });
});
