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

  it("stays on the ranked move when no slip is rolled, at every level", () => {
    const terrible = [cand("e2e4", 40, 1), cand("a2a3", -500, 2), cand("h2h3", -900, 3)];
    for (const rating of [800, 1600, 2800]) {
      const pick = pickHumanMove(START, terrible, rating, "balanced", () => 0.5);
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

describe("human-style positional preferences", () => {
  // For tied engine evaluations, sample every bucket deterministically instead
  // of relying on random draws. Neither preference bypasses the loss window.
  const share = (fen: string, candidates: Candidate[], move: string) => {
    let count = 0;
    for (let i = 0; i < 100; i++) {
      if (pickHumanMove(fen, candidates, 1600, "balanced", () => (i + 0.5) / 100)?.uci === move)
        count++;
    }
    return count;
  };

  it("prefers development to an equally evaluated non-central pawn move for both colors", () => {
    expect(share(START, [cand("g1f3", 0, 1), cand("a2a3", 0, 2)], "g1f3")).toBeGreaterThan(50);
    const black = new Chess();
    black.move("e4");
    expect(share(black.fen(), [cand("g8f6", 0, 1), cand("a7a6", 0, 2)], "g8f6")).toBeGreaterThan(
      50,
    );
  });

  it("favors a central pawn push over an equally evaluated flank push", () => {
    expect(share(START, [cand("e2e4", 0, 1), cand("a2a3", 0, 2)], "e2e4")).toBeGreaterThan(50);
  });

  it("prefers castling over an equally evaluated quiet rook move", () => {
    const fen = "r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1";
    expect(share(fen, [cand("e1g1", 0, 1), cand("a1a2", 0, 2)], "e1g1")).toBeGreaterThan(50);
  });

  it("discounts an undefended attacked piece even when it moves to the center", () => {
    const fen = "4k3/8/8/3p4/8/8/P3P3/4K3 w - - 0 1";
    expect(share(fen, [cand("e2e4", 0, 1), cand("a2a3", 0, 2)], "e2e4")).toBeLessThan(50);
  });

  it("discourages a quiet early queen move when a similarly evaluated alternative exists", () => {
    const g = new Chess();
    g.move("e4");
    g.move("e5");
    expect(share(g.fen(), [cand("d1h5", 0, 1), cand("a2a3", 0, 2)], "d1h5")).toBeLessThan(50);
  });

  it("does not treat a clearly worse developing move as attractive", () => {
    const candidates = [cand("a2a3", 100, 1), cand("g1f3", -500, 2)];
    expect(share(START, candidates, "g1f3")).toBe(0);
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
    expect(explainMove(g.fen(), "e4d5")).toMatch(/Captures a pawn/i);
  });

  it("names the actual promoted piece", () => {
    const fen = "7k/P7/6K1/8/8/8/8/8 w - - 0 1";
    expect(explainMove(fen, "a7a8n")).toMatch(/knight/i);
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

describe("human model weighting", () => {
  const candidates = [cand("g1f3", 20, 1), cand("b1c3", 20, 2)];
  const weights = [
    { uci: "g1f3", p: 0.05 },
    { uci: "b1c3", p: 0.95 },
  ];

  it("favors the model's predicted move among comparably strong legal candidates", () => {
    const withoutModel = pickHumanMove(START, candidates, 1600, "balanced", () => 0.5);
    const withModel = pickHumanMove(START, candidates, 1600, "balanced", () => 0.5, weights);
    expect(withoutModel?.uci).toBe("g1f3");
    expect(withModel?.uci).toBe("b1c3");
  });

  it("lets the model decide when it disagrees with the engine's ranking", () => {
    // The model's pick is 60 cp worse but far more likely for a human.
    const disagreeing = [cand("g1f3", 20, 1), cand("b1c3", 80, 2)];
    let seed = 11;
    const rng = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    const share = (withModel: boolean) => {
      let picked = 0;
      const rolls = Array.from({ length: 200 }, rng);
      for (const roll of rolls) {
        if (
          pickHumanMove(
            START,
            disagreeing,
            1600,
            "balanced",
            () => roll,
            withModel ? weights : undefined,
          )?.uci === "b1c3"
        )
          picked++;
      }
      return picked / rolls.length;
    };
    expect(share(false)).toBeLessThan(0.5);
    expect(share(true)).toBeGreaterThan(0.9);
  });

  it("ignores incomplete predictions, rejects poor moves and preserves mate priority", () => {
    expect(
      pickHumanMove(START, candidates, 1600, "balanced", () => 0.5, weights.slice(1))?.uci,
    ).toBe(pickHumanMove(START, candidates, 1600, "balanced", () => 0.5)?.uci);
    const poor = [cand("g1f3", 100, 1), cand("b1c3", -500, 2)];
    expect(pickHumanMove(START, poor, 800, "balanced", () => 0.999, weights)?.uci).toBe("g1f3");
    const mate = { ...cand("g1f3", 0, 1), scoreCp: null, mate: 1 };
    expect(
      pickHumanMove(START, [mate, candidates[1]!], 1600, "balanced", () => 0.999, weights)?.uci,
    ).toBe("g1f3");
  });
});

describe("level-dependent search width", () => {
  it("asks the engine for a wider, shallower search at lower levels", () => {
    const widths = [800, 1000, 1200, 1400, 1600, 1800].map(
      (rating) => ratingParams(rating).multipv,
    );
    for (const width of widths) {
      expect(Number.isInteger(width)).toBe(true);
      expect(width).toBeGreaterThanOrEqual(8);
      expect(width).toBeLessThanOrEqual(20);
    }
    // The weakest level gets the widest list (20 lines) and the top level the
    // narrowest (8). The middle levels vary with their calibrated settings.
    expect(widths[0]).toBeGreaterThan(widths[widths.length - 1]!);
    // Weaker levels look less far ahead as well as wider.
    const depths = [800, 1200, 1600, 1800].map((rating) => ratingParams(rating).depth);
    for (const [index, depth] of depths.entries()) {
      expect(Number.isInteger(depth)).toBe(true);
      if (index > 0) expect(depth).toBeGreaterThan(depths[index - 1]!);
    }
    // Beginner looks six plies ahead: shallow enough to miss plans, deep enough
    // to see a recapture after a grab. It is still the shallowest level.
    expect(depths[0]).toBeLessThanOrEqual(6);
    expect(depths[depths.length - 1]).toBeGreaterThanOrEqual(12);
  });

  it("lets a beginner reach clearly worse moves while a master stays in its window", () => {
    const candidates = [
      cand("e2e4", 60, 1),
      cand("d2d4", 20, 2),
      cand("g1f3", -60, 3),
      cand("b1c3", -140, 4),
      cand("a2a3", -240, 5),
    ];
    let beginnerOffBest = 0;
    const master = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const roll = () => (i + 0.5) / 200;
      if (pickHumanMove(START, candidates, 800, "balanced", roll)!.uci !== "e2e4")
        beginnerOffBest++;
      master.add(pickHumanMove(START, candidates, 1800, "balanced", roll)!.uci);
    }
    expect(beginnerOffBest).toBeGreaterThan(0);
    // The 1800 level's window is 40 cp, so d2d4 (40 cp worse) is playable and
    // g1f3 (120 cp worse) is not: the window is what the top level is held to.
    expect(master.has("g1f3")).toBe(false);
    expect(master.has("b1c3")).toBe(false);
    expect(master.has("a2a3")).toBe(false);
  });
});

describe("natural human move choices", () => {
  const share = (fen: string, candidates: Candidate[], move: string) => {
    let count = 0;
    for (let i = 0; i < 100; i++) {
      if (pickHumanMove(fen, candidates, 1600, "balanced", () => (i + 0.5) / 100)?.uci === move)
        count++;
    }
    return count;
  };

  it("avoids an aimless king shuffle when a simple move is equally good", () => {
    const fen = "4k3/8/8/8/8/8/P7/6K1 w - - 0 12";
    expect(share(fen, [cand("g1h1", 0, 1), cand("a2a3", 0, 2)], "g1h1")).toBeLessThan(50);
  });

  it("avoids retreating a developed piece in the opening", () => {
    const fen = "4k3/8/8/8/8/4N3/P7/6K1 w - - 0 12";
    expect(share(fen, [cand("e3d5", 0, 1), cand("a2a3", 0, 2)], "e3d5")).toBeLessThan(50);
  });
});

describe("level-scaled blunders", () => {
  // A beginner's error is a move the search never ranked, not the tenth-best
  // engine line. Forced mates are returned before this branch, so a won game
  // cannot be thrown away by a slip.
  const candidates = [cand("e2e4", 40, 1), cand("d2d4", 25, 2), cand("g1f3", 10, 3)];

  it("plays a legal move the engine did not rank when a slip is rolled", () => {
    const legal = new Chess(START)
      .moves({ verbose: true })
      .map((move) => move.from + move.to + (move.promotion ?? ""));
    const pick = pickHumanMove(START, candidates, 800, "balanced", () => 0)!;
    expect(legal).toContain(pick.uci);
    expect(candidates.some((c) => c.uci === pick.uci)).toBe(false);
    expect(pick.quality).toBe("Mistake");
    expect(pick.san.length).toBeGreaterThan(0);
    expect(pick.reason.length).toBeGreaterThan(0);
  });

  it("blunders more in a busy position than in a nearly empty one", () => {
    // Seven legal moves here, about thirty in the middlegame below, so 0.12 sits
    // between the two level-scaled chances (0.16 * 0.6 and 0.16 * ~1.0).
    const quiet = "4k3/8/8/8/8/8/4P3/4K3 w - - 0 40";
    const busy = "r1bqkbnr/pppp1ppp/2n5/4p3/2B1P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 4 4";
    const roll = () => 0.12;
    const quietPick = pickHumanMove(quiet, [cand("e2e3", 0, 1)], 800, "balanced", roll)!;
    expect(quietPick.uci).toBe("e2e3");
    const busyPick = pickHumanMove(busy, [cand("d2d4", 0, 1)], 800, "balanced", roll)!;
    expect(busyPick.uci).not.toBe("d2d4");
    expect(new Chess(busy).moves().length).toBeGreaterThan(20);
  });

  it("weights a slip towards the move that leaves the piece hanging", () => {
    // White's queen faces a black rook down the d-file. Most legal moves are
    // safe; the ones that stay on the file lose the queen to the rook, so those
    // should dominate the slip far more often than an even draw would give.
    const fen = "3rk3/8/8/8/8/8/8/3QK3 w - - 0 1";
    const ranked = [cand("e1e2", 0, 1)];
    let slips = 0;
    let hangs = 0;
    for (let i = 0; i < 400; i++) {
      let call = 0;
      const rng = () => (call++ === 0 ? 0 : (i + 0.5) / 400);
      const pick = pickHumanMove(fen, ranked, 800, "balanced", rng)!;
      if (pick.uci === "e1e2") continue;
      slips++;
      const board = new Chess(fen);
      const move = board.move({
        from: pick.uci.slice(0, 2),
        to: pick.uci.slice(2, 4),
        promotion: "q",
      });
      if (board.isAttacked(move.to, "b") && !board.isAttacked(move.to, "w")) hangs++;
    }
    expect(slips).toBe(400);
    expect(hangs / slips).toBeGreaterThan(0.5);
  });

  it("never slips at the top 1800 level", () => {
    for (let i = 0; i < 200; i++) {
      expect(pickHumanMove(START, candidates, 1800, "balanced", () => 0)!.uci).toBe("e2e4");
    }
  });

  it("keeps to the ranked candidates when no slip is rolled", () => {
    const pick = pickHumanMove(START, candidates, 800, "balanced", () => 0.99)!;
    expect(candidates.some((c) => c.uci === pick.uci)).toBe(true);
  });

  it("still refuses to throw away a forced mate when a slip is rolled", () => {
    const mate = { ...cand("g1f3", 0, 1), scoreCp: null, mate: 1 };
    expect(pickHumanMove(START, [mate, cand("a2a3", -260, 2)], 800, "balanced", () => 0)!.uci).toBe(
      "g1f3",
    );
  });
});

describe("move-history human tells", () => {
  const share = (
    fen: string,
    candidates: Candidate[],
    move: string,
    history: { from: string; to: string; color: "w" | "b"; captured?: string }[],
  ) => {
    let count = 0;
    for (let i = 0; i < 100; i++) {
      const pick = pickHumanMove(
        fen,
        candidates,
        1600,
        "balanced",
        () => (i + 0.5) / 100,
        undefined,
        history,
      );
      if (pick?.uci === move) count++;
    }
    return count;
  };

  it("refuses to undo its own last move", () => {
    const fen = "4k3/8/8/8/8/8/PP6/6K1 w - - 0 12";
    const history = [{ from: "a3", to: "a2", color: "w" as const }];
    expect(share(fen, [cand("a2a3", 0, 1), cand("b2b3", 0, 2)], "a2a3", history)).toBeLessThan(50);
  });

  it("takes back on the square it was just captured on", () => {
    const fen = "4k3/8/8/3n4/5N2/8/8/6K1 w - - 0 12";
    const history = [{ from: "f6", to: "d5", color: "b" as const, captured: "p" }];
    expect(share(fen, [cand("f4d5", 0, 1), cand("f4d3", 0, 2)], "f4d5", history)).toBeGreaterThan(
      50,
    );
  });

  it("avoids sending a developed piece back to its starting square", () => {
    const fen = "4k3/8/8/8/8/2N5/8/6K1 w - - 0 12";
    expect(share(fen, [cand("c3b1", 0, 1), cand("c3d5", 0, 2)], "c3b1", [])).toBeLessThan(50);
  });

  it("avoids an early rook lift and a bishop drifting to its back rank", () => {
    const rookish = "4k3/8/8/8/8/8/8/R3K3 w Q - 0 14";
    expect(share(rookish, [cand("a1a4", 0, 1), cand("a1b1", 0, 2)], "a1a4", [])).toBeLessThan(50);
    const bishop = "4k3/8/8/8/8/4B3/8/6K1 w - - 0 14";
    expect(share(bishop, [cand("e3c1", 0, 1), cand("e3c5", 0, 2)], "e3c1", [])).toBeLessThan(50);
  });
});
