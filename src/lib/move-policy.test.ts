import { Chess } from "chess.js";
import { describe, expect, it } from "vitest";
import type { EngineResult } from "./engine";
import {
  isConversionEndgame,
  mateProbeOptions,
  selectEngineMove,
  shouldProbeForMate,
} from "./move-policy";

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
  it("probes for a mate only where the level's own search is shallower", () => {
    expect(mateProbeOptions(800)).toEqual({ depth: 9, movetime: 250, multipv: 2 });
    expect(mateProbeOptions(1200)).not.toBeNull();
    expect(mateProbeOptions(1600)).not.toBeNull();
    expect(mateProbeOptions(2000)).toBeNull();
    expect(mateProbeOptions(2800)).toBeNull();
  });

  it("plays the fastest mate the search found, at every level and in maximum mode", () => {
    const fen = "6k1/5ppp/8/8/8/8/5PPP/1R4K1 w - - 0 1";
    const search: EngineResult = {
      ...result("g1f1", "g1f1"),
      candidates: [
        { uci: "g1f1", pv: ["g1f1"], scoreCp: null, mate: 4, depth: 20, multipv: 1 },
        { uci: "b1b8", pv: ["b1b8"], scoreCp: null, mate: 1, depth: 20, multipv: 2 },
      ],
    };
    for (const rating of [800, 1200, 2000, 2800]) {
      expect(selectEngineMove(new Chess(fen), search, false, rating, "balanced")).toBe("b1b8");
    }
    expect(selectEngineMove(new Chess(fen), search, true, 2800, "balanced")).toBe("b1b8");
  });

  it("never slips away a known mate, even at Beginner's error rate", () => {
    const fen = "6k1/5ppp/8/8/8/8/5PPP/1R4K1 w - - 0 1";
    const search: EngineResult = {
      ...result("b1b8", "b1b8"),
      candidates: [{ uci: "b1b8", pv: ["b1b8"], scoreCp: null, mate: 1, depth: 20, multipv: 1 }],
    };
    for (let i = 0; i < 25; i++) {
      expect(selectEngineMove(new Chess(fen), search, false, 800, "balanced")).toBe("b1b8");
    }
  });

  it("does not play after checkmate or an automatic draw", () => {
    const mate = new Chess("7k/6Q1/5K2/8/8/8/8/8 b - - 0 1");
    expect(selectEngineMove(mate, result("h8h7"), true, 2800, "balanced")).toBeNull();
    const draw = new Chess("7k/8/6K1/8/8/8/8/8 w - - 0 1");
    expect(selectEngineMove(draw, result("g6f6"), true, 2800, "balanced")).toBeNull();
  });
});

describe("when the extra mate look is worth its time", () => {
  const scored = (scoreCp: number | null, mate: number | null = null): EngineResult => ({
    ...result("d2d4"),
    candidates: [{ uci: "d2d4", pv: ["d2d4"], scoreCp, mate, depth: 5, multipv: 1 }],
  });

  it("skips a quiet position, where no mate in its list can change the move", () => {
    expect(shouldProbeForMate(1200, scored(20))).toBe(false);
    expect(shouldProbeForMate(1600, scored(140))).toBe(false);
  });

  it("looks where the level's own search says the position is decided", () => {
    expect(shouldProbeForMate(1200, scored(400))).toBe(true);
    expect(shouldProbeForMate(1600, scored(150))).toBe(true);
  });

  it("never looks when the level's own search is already deeper than the probe", () => {
    expect(shouldProbeForMate(2000, scored(900))).toBe(false);
    expect(shouldProbeForMate(2800, scored(900))).toBe(false);
  });

  it("skips a position whose own search already proved a mate", () => {
    expect(shouldProbeForMate(1200, scored(null, 3))).toBe(false);
  });

  it("looks when the level's search returned nothing to score", () => {
    expect(shouldProbeForMate(1200, { ...result("d2d4"), candidates: [] })).toBe(true);
  });
});

describe("converting a won endgame", () => {
  const wonEndgame = "8/8/4k3/8/8/2K5/8/3Q4 w - - 0 1";
  const engineMove: EngineResult = {
    ...result("d1d5"),
    candidates: [
      { uci: "d1d5", pv: ["d1d5"], scoreCp: 480, mate: null, depth: 10, multipv: 1 },
      { uci: "d1h5", pv: ["d1h5"], scoreCp: 460, mate: null, depth: 10, multipv: 2 },
    ],
  };

  it("plays the engine's own move instead of sampling a weaker one", () => {
    for (let i = 0; i < 25; i++) {
      expect(selectEngineMove(new Chess(wonEndgame), engineMove, false, 800, "balanced")).toBe(
        "d1d5",
      );
    }
  });

  it("leaves the ordinary human choice alone while the position is undecided", () => {
    expect(isConversionEndgame(wonEndgame, engineMove)).toBe(true);
    expect(
      isConversionEndgame("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1", engineMove),
    ).toBe(false);
  });
});
