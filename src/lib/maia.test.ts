import { afterEach, describe, expect, it, vi } from "vitest";
import { MaiaEngine } from "./maia";

class FakeWorker {
  static current: FakeWorker;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  postMessage = vi.fn();
  terminate = vi.fn();
  constructor() {
    FakeWorker.current = this;
  }
  emit(data: unknown) {
    this.onmessage?.({ data });
  }
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("Maia worker wrapper", () => {
  it("matches predictions to request IDs and ignores late replies", async () => {
    vi.stubGlobal("Worker", FakeWorker);
    const engine = new MaiaEngine();
    const worker = FakeWorker.current;
    const a = engine.predict("fen-a", 1600);
    const b = engine.predict("fen-b", 2000);
    expect(worker.postMessage).toHaveBeenCalledWith({ id: 1, fen: "fen-a", rating: 1600 });
    worker.emit({ id: 2, moves: [{ uci: "e2e4", p: 0.7 }] });
    await expect(b).resolves.toEqual([{ uci: "e2e4", p: 0.7 }]);
    worker.emit({ id: 1, error: "failed" });
    await expect(a).rejects.toThrow("unavailable");
    worker.emit({ id: 1, moves: [] });
    engine.destroy();
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  it("times out and rejects pending requests without leaking the worker", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("Worker", FakeWorker);
    const engine = new MaiaEngine();
    const result = engine.predict("fen", 1600);
    const assertion = expect(result).rejects.toThrow("unavailable");
    await vi.advanceTimersByTimeAsync(30000);
    await assertion;
    expect(FakeWorker.current.terminate).toHaveBeenCalledTimes(1);
    await expect(engine.predict("fen", 1600)).rejects.toThrow("unavailable");
  });
});
