// Browser-only wrapper around the Stockfish web worker served from /engine.
//
// The engine always searches at FULL strength (Skill 20, no strength limit)
// with one line in maximum mode or MultiPV for human-like choice. Move choice
// (rating / style / variety) happens in ./humanizer.ts on top of these
// candidates — that keeps evaluation strong while the *choice* feels human.
//
// Search is depth-capped AND time-capped (`go depth D movetime T`): whichever
// is reached first stops the search. That gives strong play in a bounded,
// fast time budget instead of wandering until the movetime expires.

export type Candidate = {
  /** UCI move, e.g. "e2e4" or "e7e8q". */
  uci: string;
  /** Principal variation from this candidate, as UCI moves. */
  pv: string[];
  /** Score in centipawns from the SIDE TO MOVE's perspective (null if mate). */
  scoreCp: number | null;
  /** Mate distance in moves from the SIDE TO MOVE's perspective (null if cp). */
  mate: number | null;
  /** Depth this candidate was last seen at. */
  depth: number;
  /** MultiPV index (1 = best). */
  multipv: number;
};

export type EngineResult = {
  bestMove: string;
  /** Score from WHITE's perspective, e.g. "+0.35" or "M3". */
  scoreText: string;
  /** Best candidate's PV as UCI moves. */
  pv: string[];
  /** Top candidates, best first. */
  candidates: Candidate[];
  /** Deepest depth reached. */
  depth: number;
  nodes: number;
  nps: number;
  elapsedMs: number;
};

export type AnalyzeOptions = {
  /** Hard time budget in ms. */
  movetime: number;
  /** Number of lines. One gives maximum search strength for the time budget. */
  multipv?: number;
  /** Full position history lets Stockfish evaluate repetition, not just the final board. */
  position?: { initialFen: string; moves: string[] };
  /** Depth cap — search stops as soon as this depth completes. */
  depth: number;
  /**
   * Start from an empty transposition table.
   *
   * A decisive search inherits the wide, shallow tree the level's own search
   * just left in the hash, and on a bare endgame that costs it the proof
   * entirely: measured on one king-and-queen position, the same depth-48 search
   * reported mate in 9 in 2.2 s from a clean table and got no mate at all in 9 s
   * from the inherited one.
   */
  fresh?: boolean;
};

const MULTIPV = 5;

export class Engine {
  private worker: Worker;
  private readyPromise: Promise<void>;
  private resolveReady: (() => void) | null = null;
  private readyTimeout!: ReturnType<typeof setTimeout>;
  private onLine: ((line: string) => void) | null = null;
  private generation = 0;
  private cancelSearch: (() => void) | null = null;
  private draining: Promise<void> = Promise.resolve();
  private resolveDrain: (() => void) | null = null;
  private searching = false;

  constructor() {
    this.worker = new Worker("/engine/stockfish-19-lite-single.js");
    this.readyPromise = new Promise((resolve, reject) => {
      this.resolveReady = resolve;
      this.worker.onerror = () =>
        reject(new Error("Stockfish could not load. Refresh to try again."));
      this.readyTimeout = setTimeout(
        () => reject(new Error("Engine loading timed out. Refresh to try again.")),
        20000,
      );
    });
    this.worker.onmessage = (e) => {
      const line = String(e.data);
      if (line.startsWith("bestmove")) {
        this.searching = false;
        this.resolveDrain?.();
        this.resolveDrain = null;
      }
      if (line.trim() === "readyok") {
        clearTimeout(this.readyTimeout);
        this.resolveReady?.();
      }
      this.onLine?.(line);
    };
    this.worker.postMessage("uci");
    this.worker.postMessage(`setoption name MultiPV value ${MULTIPV}`);
    this.worker.postMessage("setoption name Skill Level value 20");
    this.worker.postMessage("setoption name UCI_LimitStrength value false");
    this.worker.postMessage("setoption name Hash value 128");
    this.worker.postMessage("setoption name Move Overhead value 30");
    this.worker.postMessage("ucinewgame");
    this.worker.postMessage("isready");
  }

  ready(): Promise<void> {
    return this.readyPromise;
  }

  analyze(
    fen: string,
    opts: AnalyzeOptions | number,
    onInfo?: (r: EngineResult) => void,
  ): Promise<EngineResult> {
    const {
      movetime,
      depth,
      multipv = MULTIPV,
      position,
      fresh = false,
    } = typeof opts === "number" ? { movetime: opts, depth: 64 } : opts;
    this.stop();
    const gen = ++this.generation;
    const whiteToMove = fen.split(" ")[1] === "w";
    const started = Date.now();
    const byMultipv = new Map<number, Candidate>();
    let bestDepth = 0;
    let nodes = 0;
    let nps = 0;

    const snapshot = (bestMoveOverride?: string): EngineResult => {
      const candidates = [...byMultipv.values()].sort((a, b) => a.multipv - b.multipv);
      const best = candidates[0];
      const bestMove = bestMoveOverride ?? best?.uci ?? "";
      const pv = best?.pv ?? [];
      let scoreText = "—";
      if (best) {
        if (best.mate !== null) {
          const m = best.mate * (whiteToMove ? 1 : -1);
          scoreText = `M${m}`;
        } else if (best.scoreCp !== null) {
          const v = (best.scoreCp * (whiteToMove ? 1 : -1)) / 100;
          scoreText = (v > 0 ? "+" : "") + v.toFixed(2);
        }
      }
      return {
        bestMove,
        scoreText,
        pv,
        candidates,
        depth: bestDepth,
        nodes,
        nps,
        elapsedMs: Date.now() - started,
      };
    };

    return new Promise((resolve) => {
      let settled = false;
      const finish = (bestMoveOverride?: string) => {
        if (settled || gen !== this.generation) return;
        settled = true;
        this.onLine = null;
        this.cancelSearch = null;
        clearTimeout(safety);
        resolve(snapshot(bestMoveOverride));
      };

      // Safety net: never leave the UI hanging if the worker goes quiet.
      const safety = setTimeout(() => finish(), movetime + 4000);

      this.cancelSearch = () => {
        if (settled) return;
        settled = true;
        clearTimeout(safety);
        resolve(snapshot());
      };

      const handleLine = (line: string) => {
        if (gen !== this.generation) return;
        if (line.startsWith("info") && line.includes(" pv ")) {
          const d = line.match(/depth (\d+)/);
          const mp = line.match(/multipv (\d+)/);
          const cp = line.match(/score cp (-?\d+)/);
          const mate = line.match(/score mate (-?\d+)/);
          const nd = line.match(/nodes (\d+)/);
          const ns = line.match(/nps (\d+)/);
          const pvPart = (line.split(" pv ")[1] ?? "").trim();
          if (!d || !mp || !pvPart) return;
          const depthNow = parseInt(d[1] ?? "0", 10);
          if (depthNow < 1) return;
          const pv = pvPart.split(/\s+/);
          const uci = pv[0] ?? "";
          if (!uci) return;
          const candidate: Candidate = {
            uci,
            pv,
            scoreCp: cp ? parseInt(cp[1] ?? "0", 10) : null,
            mate: mate ? parseInt(mate[1] ?? "0", 10) : null,
            depth: depthNow,
            multipv: parseInt(mp[1] ?? "1", 10),
          };
          byMultipv.set(candidate.multipv, candidate);
          if (depthNow > bestDepth) bestDepth = depthNow;
          if (nd) nodes = parseInt(nd[1] ?? "0", 10);
          if (ns) nps = parseInt(ns[1] ?? "0", 10);
          onInfo?.(snapshot());
        } else if (line.startsWith("bestmove")) {
          clearTimeout(safety);
          const bm = line.split(" ")[1];
          finish(bm && bm !== "(none)" ? bm : undefined);
        }
      };

      void Promise.all([this.readyPromise, this.draining])
        .then(() => {
          if (gen !== this.generation) return;
          this.onLine = handleLine;
          this.searching = true;
          if (fresh) this.worker.postMessage("ucinewgame");
          this.worker.postMessage(`setoption name MultiPV value ${multipv}`);
          const positionCommand = position
            ? `position fen ${position.initialFen}${position.moves.length ? ` moves ${position.moves.join(" ")}` : ""}`
            : `position fen ${fen}`;
          this.worker.postMessage(positionCommand);
          this.worker.postMessage(`go depth ${depth} movetime ${movetime}`);
        })
        .catch(() => finish());
    });
  }

  stop() {
    this.cancelSearch?.();
    this.cancelSearch = null;
    this.generation++;
    this.onLine = null;
    if (this.searching && !this.resolveDrain) {
      this.draining = new Promise((resolve) => {
        this.resolveDrain = resolve;
      });
      this.worker.postMessage("stop");
    }
  }

  destroy() {
    clearTimeout(this.readyTimeout);
    this.stop();
    this.resolveDrain?.();
    this.generation++;
    this.worker.terminate();
  }
}
