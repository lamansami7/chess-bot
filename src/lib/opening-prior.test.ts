import { Chess } from "chess.js";
import { describe, expect, it } from "vitest";
import type { Candidate } from "./engine";
import { pickHumanMove } from "./humanizer";
import { openingPreference } from "./opening-prior";

const candidate = (uci: string, scoreCp: number, multipv: number): Candidate => ({
  uci,
  scoreCp,
  multipv,
  pv: [uci],
  mate: null,
  depth: 12,
});

describe("curated opening preferences", () => {
  it("identifies common examples for both sides by position", () => {
    const game = new Chess();
    expect(openingPreference(game.fen(), "e2e4")).toBeGreaterThan(1);
    expect(openingPreference(game.fen(), "d2d4")).toBeGreaterThan(1);
    game.move("e4");
    expect(openingPreference(game.fen(), "c7c5")).toBeGreaterThan(1);
    expect(openingPreference(game.fen(), "e7e5")).toBeGreaterThan(1);
    game.move("e5");
    expect(openingPreference(game.fen(), "g1f3")).toBeGreaterThan(1);
    game.move("Nf3");
    game.move("Nc6");
    expect(openingPreference(game.fen(), "f1c4")).toBeGreaterThan(1);
    expect(openingPreference(game.fen(), "f1b5")).toBeGreaterThan(1);
    expect(openingPreference(game.fen(), "d2d4")).toBeGreaterThan(1);
  });

  it("does not bias unlisted moves or positions", () => {
    const game = new Chess();
    expect(openingPreference(game.fen(), "a2a3")).toBe(1);
    game.move("a3");
    expect(openingPreference(game.fen(), "e7e5")).toBe(1);
  });

  it("biases only returned candidates and respects the loss window", () => {
    const fen = new Chess().fen();
    const tied = [candidate("e2e4", 0, 1), candidate("h2h4", 0, 2)];
    let common = 0;
    for (let i = 0; i < 100; i++) {
      if (pickHumanMove(fen, tied, 1600, "balanced", () => (i + 0.5) / 100)?.uci === "e2e4")
        common++;
    }
    expect(common).toBeGreaterThan(60);
    const badCommonMove = [candidate("a2a3", 100, 1), candidate("e2e4", -500, 2)];
    expect(pickHumanMove(fen, badCommonMove, 800, "balanced", () => 0.999)?.uci).toBe("a2a3");
    expect(pickHumanMove(fen, [candidate("a2a3", 0, 1)], 1600, "balanced")?.uci).toBe("a2a3");
  });

  it("never overrides a known winning mate", () => {
    const game = new Chess();
    const mate = { ...candidate("a2a3", 0, 2), scoreCp: null, mate: 3 };
    expect(pickHumanMove(game.fen(), [candidate("e2e4", 30, 1), mate], 1600, "balanced")?.uci).toBe(
      "a2a3",
    );
  });
});
