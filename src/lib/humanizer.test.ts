import { describe, expect, it } from "vitest";
import { Chess } from "chess.js";
import type { Candidate } from "./engine";
import { explainMove, humanThinkTimeMs, pickHumanMove, qualityOf, ratingParams } from "./humanizer";

const START = new Chess().fen();

function cand(uci: string, scoreCp: number, multipv: number): Candidate {
  return { uci, pv: [uci], scoreCp, mate: null, depth: 18, multipv };
}

describe("ratingParams", () => {
  it("is monotonic: higher rating = colder temperature and tighter window", () => {
    const lo = ratingParams(800);
    const hi = ratingParams(2800);
    expect(hi.temperature).toBeLessThan(lo.temperature);
    expect(hi.window).toBeLessThan(lo.window);
  });

  it("clamps out-of-range ratings", () => {
    expect(ratingParams(100)).toEqual(ratingParams(800));
    expect(ratingParams(9999)).toEqual(ratingParams(2800));
  });
});

describe("pickHumanMove", () => {
  const candidates = [
    cand("e2e4", 40, 1),
    cand("d2d4", 25, 2),
    cand("g1f3", 10, 3),
    cand("b1c3", -80, 4),
  ];

  it("returns null with no candidates", () => {
    expect(pickHumanMove(START, [], 1600, "balanced")).toBeNull();
  });

  it("always returns one of the candidates with a SAN and reason", () => {
    const pick = pickHumanMove(START, candidates, 1600, "balanced", () => 0.5);
    expect(pick).not.toBeNull();
    expect(candidates.some((c) => c.uci === pick!.uci)).toBe(true);
    expect(pick!.san.length).toBeGreaterThan(0);
    expect(pick!.reason.length).toBeGreaterThan(0);
  });

  it("picks the best move when rng always rolls the first bucket", () => {
    const pick = pickHumanMove(START, candidates, 2800, "balanced", () => 0);
    expect(pick!.uci).toBe("e2e4");
    expect(pick!.lossCp).toBe(0);
    expect(pick!.quality).toBe("Best");
  });

  it("never picks a move outside the rating window (even at 800)", () => {
    const terrible = [cand("e2e4", 40, 1), cand("a2a3", -500, 2), cand("h2h3", -900, 3)];
    for (let i = 0; i < 50; i++) {
      const pick = pickHumanMove(START, terrible, 800, "balanced", () => i / 50);
      expect(pick!.uci).toBe("e2e4");
    }
  });

  it("low ratings spread picks across near-best moves, high ratings stick to best", () => {
    const near = [cand("e2e4", 40, 1), cand("d2d4", 20, 2), cand("g1f3", 0, 3)];
    const bestShare = (rating: number) => {
      let best = 0;
      const n = 400;
      for (let i = 0; i < n; i++) {
        if (pickHumanMove(START, near, rating, "balanced", () => i / n)!.uci === "e2e4") best++;
      }
      return best / n;
    };
    // A 2800 player still occasionally takes a 2nd-best move 5cp off best,
    // but overwhelmingly plays the best move; an 800 player spreads widely.
    expect(bestShare(2800)).toBeGreaterThan(0.85);
    expect(bestShare(800)).toBeLessThan(0.7);
    expect(bestShare(800)).toBeLessThan(bestShare(2800));
  });

  it("aggressive style favours captures over quiet moves at equal score", () => {
    // After 1.e4 e5 2.Nf3 Nc6, Nxe5 is a capture; d3 is quiet. Equal scores.
    const g = new Chess();
    g.move("e4");
    g.move("e5");
    g.move("Nf3");
    g.move("Nc6");
    const fen = g.fen();
    const tied = [cand("f3e5", 20, 1), cand("d2d3", 20, 2)];
    const agg = pickHumanMove(fen, tied, 1600, "aggressive", () => 0.5);
    const solid = pickHumanMove(fen, tied, 1600, "solid", () => 0.5);
    expect(agg!.uci).toBe("f3e5");
    expect(solid!.uci).toBe("d2d3");
  });
});

describe("explainMove", () => {
  it("explains pawn pushes, development and castling in human words", () => {
    expect(explainMove(START, "e2e4")).toMatch(/center/i);
    expect(explainMove(START, "g1f3")).toMatch(/Develops/i);
  });

  it("explains captures and checks", () => {
    const g = new Chess();
    g.move("e4");
    g.move("d5");
    expect(explainMove(g.fen(), "e4d5")).toMatch(/Wins a pawn/i);
  });

  it("explains castling", () => {
    const g = new Chess();
    g.move("e4");
    g.move("e5");
    g.move("Nf3");
    g.move("Nc6");
    g.move("Bc4");
    g.move("Bc5");
    expect(explainMove(g.fen(), "e1g1")).toMatch(/Castles kingside/i);
  });
});

describe("qualityOf", () => {
  it("grades losses", () => {
    expect(qualityOf(0)).toBe("Best");
    expect(qualityOf(30)).toBe("Good");
    expect(qualityOf(80)).toBe("Inaccuracy");
    expect(qualityOf(200)).toBe("Mistake");
  });
});

describe("humanThinkTimeMs", () => {
  it("stays within the fast clamp", () => {
    for (let i = 0; i < 20; i++) {
      const t = humanThinkTimeMs(START, 1600, () => i / 20);
      expect(t).toBeGreaterThanOrEqual(400);
      expect(t).toBeLessThanOrEqual(2200);
    }
  });

  it("thinks longer in complex positions than in simple ones", () => {
    const g = new Chess();
    g.move("e4");
    g.move("e5");
    g.move("Nf3");
    g.move("Nc6");
    g.move("Bb5");
    g.move("a6");
    const complex = humanThinkTimeMs(g.fen(), 1600, () => 0.5);
    const simple = humanThinkTimeMs(START, 1600, () => 0.5);
    expect(complex).toBeGreaterThan(simple);
  });
});

describe("maximum strength and mate priority", () => {
  it("always takes the top engine line in maximum mode, regardless of randomness or style", () => {
    const candidates = [cand("e2e4", 30, 1), cand("d2d4", 29, 2)];
    expect(pickHumanMove(START, candidates, 3200, "tricky", () => 0.999)?.uci).toBe("e2e4");
  });
  it("prefers the shortest known winning mate at every level", () => {
    const candidates = [
      { ...cand("d2d4", 0, 1), scoreCp: null, mate: 5 },
      { ...cand("e2e4", 0, 2), scoreCp: null, mate: 2 },
      cand("g1f3", 900, 3),
    ];
    for (const rating of [800, 1600, 2800, 3200]) {
      expect(pickHumanMove(START, candidates, rating, "solid", () => 0.999)?.uci).toBe("e2e4");
    }
  });
  it("does not mistake a losing mate for a winning one", () => {
    const candidates = [cand("e2e4", 30, 1), { ...cand("d2d4", 0, 2), scoreCp: null, mate: -2 }];
    expect(pickHumanMove(START, candidates, 3200, "aggressive")?.uci).toBe("e2e4");
  });
});
