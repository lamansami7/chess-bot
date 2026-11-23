import { Chess } from "chess.js";
import { describe, expect, it } from "vitest";
import type { Candidate, EngineResult } from "./engine";
import {
  conversionMove,
  convertSearchOptions,
  convertSearchOptionsFor,
  isConversionEndgame,
  mateProbeOptions,
  rescuedCandidate,
  selectEngineMove,
  shorterMate,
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
  it("probes for a mate only above the finishing rating and where the search is shallow", () => {
    // Finishing a won game is a skill the bottom of the ladder does not have.
    expect(mateProbeOptions(800)).toBeNull();
    expect(mateProbeOptions(1200)).toBeNull();
    expect(mateProbeOptions(1400)).toEqual({ depth: 9, movetime: 250, multipv: 2 });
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
    expect(shouldProbeForMate(1400, scored(400))).toBe(true);
    expect(shouldProbeForMate(1600, scored(150))).toBe(true);
  });

  it("never looks below the finishing rating, however decided the position is", () => {
    expect(shouldProbeForMate(800, scored(900))).toBe(false);
    expect(shouldProbeForMate(1200, scored(900))).toBe(false);
  });

  it("never looks when the level's own search is already deeper than the probe", () => {
    expect(shouldProbeForMate(2000, scored(900))).toBe(false);
    expect(shouldProbeForMate(2800, scored(900))).toBe(false);
  });

  it("skips a position whose own search already proved a mate", () => {
    expect(shouldProbeForMate(1400, scored(null, 3))).toBe(false);
  });

  it("looks when the level's search returned nothing to score", () => {
    expect(shouldProbeForMate(1400, { ...result("d2d4"), candidates: [] })).toBe(true);
  });
});

describe("the search that finishes a won position", () => {
  // A 31-piece middlegame, and a bare king and queen against a lone king.
  const MIDDLEGAME = "rnb1kbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
  const BARE = "7k/8/8/8/8/8/5Q2/6K1 w - - 0 1";
  const decided = (scoreCp: number | null, mate: number | null = null): EngineResult => ({
    ...result("d2d4"),
    candidates: [{ uci: "d2d4", pv: ["d2d4"], scoreCp, mate, depth: 10, multipv: 1 }],
  });
  // The bare endgame's own legal move, so a mate score there is playable.
  const decidedBare = (scoreCp: number | null, mate: number | null = null): EngineResult => ({
    ...result("f2f3"),
    candidates: [{ uci: "f2f3", pv: ["f2f3"], scoreCp, mate, depth: 10, multipv: 1 }],
  });

  it("asks for one line and open depth once the game is won", () => {
    expect(convertSearchOptionsFor(MIDDLEGAME, decided(400))).toEqual({
      depth: 32,
      movetime: 1200,
      multipv: 1,
      fresh: true,
    });
    expect(convertSearchOptionsFor(MIDDLEGAME, decided(300))).not.toBeNull();
  });

  it("leaves a won game to the level below the finishing rating", () => {
    expect(convertSearchOptionsFor(MIDDLEGAME, decided(900), 800)).toBeNull();
    expect(convertSearchOptionsFor(MIDDLEGAME, decided(900), 1200)).toBeNull();
    expect(convertSearchOptionsFor(MIDDLEGAME, decided(900), 1400)).not.toBeNull();
  });

  it("still looks when the level's own search scored nothing", () => {
    const empty: EngineResult = { ...result("d2d4"), candidates: [] };
    expect(convertSearchOptionsFor(MIDDLEGAME, empty)).toEqual({
      depth: 32,
      movetime: 1200,
      multipv: 1,
      fresh: true,
    });
    expect(convertSearchOptionsFor(BARE, empty)).toEqual({
      depth: 48,
      movetime: 9000,
      multipv: 1,
      fresh: true,
    });
    // A mate score on a move that cannot be played here must not stop the look.
    const illegalMate: EngineResult = {
      ...result("d2d4"),
      candidates: [{ uci: "d2d4", pv: ["d2d4"], scoreCp: null, mate: 3, depth: 10, multipv: 1 }],
    };
    expect(convertSearchOptionsFor(BARE, illegalMate)).not.toBeNull();
  });

  it("keeps the general budget for callers without a position", () => {
    expect(convertSearchOptions(decided(400))).toEqual({
      depth: 32,
      movetime: 1200,
      multipv: 1,
      fresh: true,
    });
  });

  it("leaves an undecided position to the level's own play", () => {
    expect(convertSearchOptionsFor(MIDDLEGAME, decided(299))).toBeNull();
  });

  it("re-searches a mate the level reported as long, but not a short one", () => {
    expect(convertSearchOptionsFor(MIDDLEGAME, decided(null, 10))).not.toBeNull();
    expect(convertSearchOptionsFor(MIDDLEGAME, decided(null, 5))).not.toBeNull();
    expect(convertSearchOptionsFor(MIDDLEGAME, decided(null, 4))).toBeNull();
  });

  it("gives a bare endgame a longer proof", () => {
    expect(convertSearchOptionsFor(BARE, decidedBare(400))).toEqual({
      depth: 48,
      movetime: 9000,
      multipv: 1,
      fresh: true,
    });
    expect(convertSearchOptionsFor(BARE, decidedBare(null, 10))).not.toBeNull();
    expect(convertSearchOptionsFor(BARE, decidedBare(null, 4))).toBeNull();
  });

  it("treats a bare endgame this lopsided as decided, whatever it scores", () => {
    // A rook or more up with at most three pieces left is won even when the
    // shallow search has not put a number on it yet.
    expect(convertSearchOptionsFor(BARE, decidedBare(120))).toEqual({
      depth: 48,
      movetime: 9000,
      multipv: 1,
      fresh: true,
    });
    // Level material is not a won endgame, so the score still has to say so.
    const kingsOnly = "8/8/8/8/8/4k3/8/4K3 w - - 0 1";
    expect(convertSearchOptionsFor(kingsOnly, decided(120))).toBeNull();
  });

  it("ignores a mate that is being delivered against it", () => {
    expect(convertSearchOptionsFor(MIDDLEGAME, decided(null, -3))).toBeNull();
  });

  it("follows the deep search's own move once the position is decided", () => {
    const game = new Chess("rnb1kbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1");
    const deep: EngineResult = { ...result("b1c3"), candidates: [] };
    expect(conversionMove(game, deep)).toBe("b1c3");
  });

  it("never plays the deep search's move when it is illegal or absent", () => {
    const game = new Chess("rnb1kbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1");
    expect(conversionMove(game, result("d1d8"))).toBeNull();
    expect(conversionMove(game, null)).toBeNull();
    expect(conversionMove(game, { ...result("d1h5"), bestMove: "" })).toBeNull();
  });

  it("keeps whichever mate is shorter", () => {
    const found = (mate: number): Candidate => ({
      uci: "a1a8",
      pv: ["a1a8"],
      scoreCp: null,
      mate,
      depth: 20,
      multipv: 1,
    });
    expect(shorterMate(found(9), found(13))).toEqual(found(9));
    expect(shorterMate(found(13), found(9))).toEqual(found(9));
    expect(shorterMate(null, found(5))).toEqual(found(5));
    expect(shorterMate(found(5), null)).toEqual(found(5));
    expect(shorterMate(null, null)).toBeNull();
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

  it("never samples a weaker move, but may pick any move inside the slack", () => {
    const withWeak: EngineResult = {
      ...engineMove,
      candidates: [
        ...engineMove.candidates,
        { uci: "d1a1", pv: ["d1a1"], scoreCp: 240, mate: null, depth: 10, multipv: 3 },
      ],
    };
    for (let i = 0; i < 25; i++) {
      expect(["d1d5", "d1h5"]).toContain(
        selectEngineMove(new Chess(wonEndgame), withWeak, false, 1600, "balanced"),
      );
    }
  });

  it("lets the model choose which winning move to play", () => {
    const weights = [
      { uci: "d1d5", p: 0.1 },
      { uci: "d1h5", p: 0.9 },
    ];
    for (let i = 0; i < 25; i++) {
      expect(
        selectEngineMove(new Chess(wonEndgame), engineMove, false, 1600, "balanced", weights),
      ).toBe("d1h5");
    }
  });

  it("leaves the ordinary human choice alone while the position is undecided", () => {
    expect(isConversionEndgame(wonEndgame, engineMove)).toBe(true);
    expect(
      isConversionEndgame("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1", engineMove),
    ).toBe(false);
  });
});

describe("the model's move when the level's search never listed it", () => {
  const start = new Chess().fen();
  const search = result("e2e4");
  search.candidates = [
    { uci: "e2e4", pv: ["e2e4"], scoreCp: 30, mate: null, depth: 6, multipv: 1 },
    { uci: "d2d4", pv: ["d2d4"], scoreCp: 20, mate: null, depth: 6, multipv: 2 },
  ];
  const model = (picks: [string, number][]) => picks.map(([uci, p]) => ({ uci, p }));

  it("adds the model's top move with the score the search gave it", async () => {
    const added = await rescuedCandidate(
      new Chess(start),
      search,
      model([
        ["g1f3", 0.4],
        ["e2e4", 0.3],
        ["d2d4", 0.1],
      ]),
      800,
      async () => 20,
    );
    expect(added?.uci).toBe("g1f3");
    expect(added?.scoreCp).toBe(20);
    expect(added?.mate).toBeNull();
  });

  it("refuses a move outside the level's own loss window", async () => {
    // 30 cp best against -400 for the rescued move: refused at 800 (window 280).
    const added = await rescuedCandidate(
      new Chess(start),
      search,
      model([
        ["g1f3", 0.4],
        ["e2e4", 0.3],
        ["d2d4", 0.1],
      ]),
      800,
      async () => -400,
    );
    expect(added).toBeNull();
  });

  it("says nothing when the model's pick is already a candidate, or barely rated", async () => {
    const listed = await rescuedCandidate(
      new Chess(start),
      search,
      model([
        ["e2e4", 0.9],
        ["d2d4", 0.1],
      ]),
      800,
      async () => 30,
    );
    expect(listed).toBeNull();
    const faint = await rescuedCandidate(
      new Chess(start),
      search,
      model([
        ["g1f3", 0.01],
        ["b1c3", 0.02],
        ["e2e4", 0.3],
        ["d2d4", 0.1],
      ]),
      800,
      async () => 30,
    );
    expect(faint).toBeNull();
  });

  it("ignores a prediction that never scored the level's own candidates", async () => {
    // A model that only rated one move says nothing about the others, so it
    // cannot be the reason to play a move the search never listed.
    const added = await rescuedCandidate(
      new Chess(start),
      search,
      model([["g1f3", 1]]),
      800,
      async () => 30,
    );
    expect(added).toBeNull();
  });

  it("plays nothing when the extra search cannot score the move", async () => {
    const added = await rescuedCandidate(
      new Chess(start),
      search,
      model([
        ["g1f3", 0.4],
        ["e2e4", 0.3],
        ["d2d4", 0.1],
      ]),
      800,
      async () => null,
    );
    expect(added).toBeNull();
  });

  it("stays out of a position where the search already has a mate", async () => {
    const mating = result("e2e4");
    mating.candidates = [
      { uci: "e2e4", pv: ["e2e4"], scoreCp: null, mate: 2, depth: 6, multipv: 1 },
    ];
    const added = await rescuedCandidate(
      new Chess(start),
      mating,
      model([
        ["g1f3", 0.4],
        ["e2e4", 0.3],
        ["d2d4", 0.1],
      ]),
      800,
      async () => 30,
    );
    expect(added).toBeNull();
  });
});
