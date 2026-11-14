export type HumanProbability = { uci: string; p: number };

/** Browser-only worker wrapper. A failed or timed-out request frees the worker. */
export class MaiaEngine {
  private worker = new Worker(new URL("./maia.worker.ts", import.meta.url), { type: "module" });
  private nextId = 0;
  private pending = new Map<
    number,
    {
      resolve: (moves: HumanProbability[]) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private closed = false;

  constructor() {
    this.worker.onmessage = (
      event: MessageEvent<{ id: number; moves?: HumanProbability[]; error?: string }>,
    ) => {
      const request = this.pending.get(event.data.id);
      if (!request) return;
      clearTimeout(request.timer);
      this.pending.delete(event.data.id);
      if (event.data.error || !event.data.moves?.length)
        request.reject(new Error("Human model unavailable"));
      else request.resolve(event.data.moves);
    };
    this.worker.onerror = () => this.destroy();
  }

  predict(fen: string, rating: number): Promise<HumanProbability[]> {
    if (this.closed) return Promise.reject(new Error("Human model unavailable"));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.destroy(), 30000);
      this.pending.set(id, { resolve, reject, timer });
      this.worker.postMessage({ id, fen, rating });
    });
  }

  destroy() {
    if (this.closed) return;
    this.closed = true;
    this.worker.terminate();
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(new Error("Human model unavailable"));
    }
    this.pending.clear();
  }
}
