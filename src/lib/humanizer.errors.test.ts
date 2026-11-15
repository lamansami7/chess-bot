import { describe, expect, it } from "vitest";
import { Chess } from "chess.js";
import type { Candidate } from "./engine";
import { pickHumanMove } from "./humanizer";

const START = new Chess().fen();

function cand(uci: string, scoreCp: number, multipv: number): Candidate {
  return { uci, pv: [uci], scoreCp, mate: null, depth: 18, multipv };
}

const share = (
  fen: string,
  candidates: Candidate[],
  move: string,
  rating: number,
): number => {
  let count = 0;
  for (let i = 0; i < 100; i++) {
    if (pickHumanMove(fen, candidates, rating, "balanced", () => (i + 0.5) / 100)?.uci === move)
      count++;
  }
  return count;
};

describe("level-scaled errors", () => {
  // A 300cp error is plausible at Beginner and absurd at Grandmaster. The cap
  // stops the slip branch from ever reaching a genuinely lost position.
  const candidates = [cand("e2e4", 40, 1), cand("a2a3", -260, 2), cand("h2h3", -900, 3)];

  it("sometimes takes a clearly worse move at Beginner level", () => {
    let slipped = 0;
    for (let i = 0; i < 100; i++) {
      const pick = pickHumanMove(START, candidates, 800, "balanced", () => 0)!;
      expect(pick.uci).not.toBe("h2h3");
      if (pick.uci === "a2a3") slipped++;
    }
    expect(slipped).toBeGreaterThan(0);
  });

  it("never slips at Grandmaster level", () => {
    for (let i = 0; i < 200; i++) {
      expect(pickHumanMove(START, candidates, 2800, "balanced", () => 0)!.uci).toBe("e2e4");
    }
  });

  it("still refuses to throw away a forced mate when a slip is rolled", () => {
    const mate = { ...cand("g1f3", 0, 1), scoreCp: null, mate: 1 };
    expect(pickHumanMove(START, [mate, cand("a2a3", -260, 2)], 800, "balanced", () => 0)!.uci).toBe(
      "g1f3",
    );
  });

  it("blunders more in a busy position than in a nearly empty one", () => {
    // Six legal moves here, about thirty in the middlegame below.
    const quiet = "4k3/8/8/8/8/8/4P3/4K3 w - - 0 40";
    const busy = "r1bqkbnr/pppp1ppp/2n5/4p3/2B1P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 4 4";
    // 0.05 sits between the two level-scaled chances at rating 800.
    const roll = () => 0.05;
    const quietPick = pickHumanMove(
      quiet,
      [cand("e2e3", 0, 1), cand("e1d1", -160, 2)],
      800,
      "balanced",
      roll,
    );
    expect(quietPick!.uci).toBe("e2e3");
    const busyPick = pickHumanMove(
      busy,
      [cand("d2d4", 0, 1), cand("b1a3", -160, 2)],
      800,
      "balanced",
      roll,
    );
    expect(busyPick!.uci).toBe("b1a3");
  });

  it("blunders greedily: a capture is taken more often than a quiet move of equal loss", () => {
    const fen = "4k3/8/8/3p4/8/8/8/3QK3 w - - 0 40";
    const tied = [cand("d1d4", 0, 1), cand("d1d5", -180, 2), cand("d1d2", -180, 3)];
    // First draw triggers the slip, second chooses among the errors.
    let n = 0;
    let grabs = 0;
    for (let i = 0; i < 100; i++) {
      const rng = () => (n++ % 2 === 0 ? 0 : (i + 0.5) / 100);
      if (pickHumanMove(fen, tied, 800, "balanced", rng)!.uci === "d1d5") grabs++;
    }
    expect(grabs).toBeGreaterThan(60);
  });
});

describe("opening tells", () => {
  it("avoids an early rook lift", () => {
    const fen = "4k3/8/8/8/8/8/8/R3K3 w Q - 0 14";
    expect(share(fen, [cand("a1a4", 0, 1), cand("a1b1", 0, 2)], "a1a4", 1600)).toBeLessThan(50);
  });

  it("avoids a bishop drifting back to its own first rank", () => {
    const fen = "4k3/8/8/8/8/4B3/8/6K1 w - - 0 14";
    expect(share(fen, [cand("e3c1", 0, 1), cand("e3c5", 0, 2)], "e3c1", 1600)).toBeLessThan(50);
  });
});
