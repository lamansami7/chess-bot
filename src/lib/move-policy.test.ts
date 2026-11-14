import { Chess } from "chess.js";
import { describe, expect, it } from "vitest";
import type { EngineResult } from "./engine";
import { selectEngineMove } from "./move-policy";

function result(bestMove: string, provisional = "d2d4"): EngineResult {
  return {
    bestMove,
    scoreText: "+0.30",
    pv: [provisional],
    candidates: [
      { uci: provisional, pv: [provisional], scoreCp: 30, mate: null, depth: 12, multipv: 1 },
    ],
    depth: 12,
    nodes: 5000,
    nps: 100000,
    elapsedMs: 250,
  };
}
describe("strong, legal final move selection", () => {
  it("uses the final bestmove even when the last info line differs", () => {
    expect(selectEngineMove(new Chess(), result("e2e4"), true, 2800, "tricky")).toBe("e2e4");
  });
  it("still plays a legal final move if the engine did not emit candidate info", () => {
    expect(
      selectEngineMove(new Chess(), { ...result("e2e4"), candidates: [] }, true, 2800, "balanced"),
    ).toBe("e2e4");
  });
  it("rejects illegal engine output and uses a legal candidate instead", () => {
    expect(selectEngineMove(new Chess(), result("e2e8"), true, 2800, "balanced")).toBe("d2d4");
  });
  it("returns null if neither the final move nor candidates are legal", () => {
    expect(
      selectEngineMove(new Chess(), result("e2e8", "a1a8"), true, 2800, "balanced"),
    ).toBeNull();
  });
  it("preserves promotion suffixes", () => {
    const game = new Chess("7k/P7/6K1/8/8/8/8/8 w - - 0 1");
    expect(selectEngineMove(game, result("a7a8q"), true, 2800, "balanced")).toBe("a7a8q");
  });
  it("does not play after checkmate or an automatic draw", () => {
    const mate = new Chess("7k/6Q1/5K2/8/8/8/8/8 b - - 0 1");
    expect(selectEngineMove(mate, result("h8h7"), true, 2800, "balanced")).toBeNull();
    const draw = new Chess("7k/8/6K1/8/8/8/8/8 w - - 0 1");
    expect(selectEngineMove(draw, result("g6f6"), true, 2800, "balanced")).toBeNull();
  });
});
