// Browser-only wrapper around the Stockfish web worker served from /engine.
export type EngineResult = { bestMove: string; scoreText: string; pv: string[] };

export class Engine {
  private worker: Worker;
  private onLine: ((line: string) => void) | null = null;

  constructor() {
    this.worker = new Worker("/engine/stockfish-19-lite-single.js");
    this.worker.onmessage = (e) => this.onLine?.(String(e.data));
    this.worker.postMessage("uci");
    this.worker.postMessage("setoption name Skill Level value 20");
    this.worker.postMessage("setoption name Hash value 256");
    this.worker.postMessage("setoption name UCI_LimitStrength value false");
    this.worker.postMessage("setoption name Move Overhead value 50");
    this.worker.postMessage("ucinewgame");
    this.worker.postMessage("isready");
  }

  analyze(fen: string, movetime: number, onInfo: (r: EngineResult) => void): Promise<EngineResult> {
    this.worker.postMessage("stop");
    const whiteToMove = fen.split(" ")[1] === "w";
    let last: EngineResult = { bestMove: "", scoreText: "", pv: [] };
    return new Promise((resolve) => {
      this.onLine = (line) => {
        if (line.startsWith("info") && line.includes(" pv ")) {
          const cp = line.match(/score cp (-?\d+)/);
          const mate = line.match(/score mate (-?\d+)/);
          const pv = (line.split(" pv ")[1] ?? "").trim().split(" ");
          let scoreText = last.scoreText;
          if (cp) {
            const v = (parseInt(cp[1] ?? "0") / 100) * (whiteToMove ? 1 : -1);
            scoreText = (v > 0 ? "+" : "") + v.toFixed(2);
          } else if (mate) {
            const m = parseInt(mate[1] ?? "0") * (whiteToMove ? 1 : -1);
            scoreText = `M${m}`;
          }
          last = { bestMove: pv[0] ?? "", scoreText, pv };
          onInfo(last);
        } else if (line.startsWith("bestmove")) {
          const bm = line.split(" ")[1];
          last = { ...last, bestMove: bm && bm !== "(none)" ? bm : "" };
          this.onLine = null;
          resolve(last);
        }
      };
      this.worker.postMessage(`position fen ${fen}`);
      this.worker.postMessage(`go movetime ${movetime}`);
    });
  }

  stop() {
    this.worker.postMessage("stop");
  }

  destroy() {
    this.worker.terminate();
  }
}
