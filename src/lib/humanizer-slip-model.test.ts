import { describe, expect, it } from "vitest";
import { Chess } from "chess.js";
import type { Candidate } from "./engine";
import { pickHumanMove } from "./humanizer";

function cand(uci: string, scoreCp: number, multipv: number): Candidate {
  return { uci, pv: [uci], scoreCp, mate: null, depth: 18, multipv };
}

describe("model-weighted slips", () => {
  it("weights a slip towards the moves the model rates plausible", () => {
    // Same position with and without model probabilities. Only one unranked
    // move is plausible for the rating, so the errors should cluster on it
    // instead of spreading evenly over every legal move.
    const fen = "4k3/8/8/8/8/8/P7/6K1 w - - 0 12";
    const ranked = [cand("a2a3", 0, 1)];
    const probabilities = new Chess(fen)
      .moves({ verbose: true })
      .map((move) => ({ uci: move.from + move.to + (move.promotion ?? ""), p: 0 }));
    for (const entry of probabilities) {
      if (entry.uci === "a2a3") entry.p = 0.5;
      if (entry.uci === "g1f1") entry.p = 0.4;
    }
    const count = (model: typeof probabilities | undefined) => {
      let hits = 0;
      for (let i = 0; i < 100; i++) {
        let call = 0;
        const rng = () => (call++ === 0 ? 0 : (i + 0.5) / 100);
        if (pickHumanMove(fen, ranked, 800, "balanced", rng, model)?.uci === "g1f1") hits++;
      }
      return hits;
    };
    // Without the model every legal move is equally likely to be the error.
    expect(count(undefined)).toBeLessThan(50);
    // With it, the plausible error dominates.
    expect(count(probabilities)).toBeGreaterThan(80);
  });
});
