import { describe, expect, it } from "vitest";
import { humanThinkDelayMs } from "./think-time";

const quietFen = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
const played = (count: number) =>
  Array.from({ length: count }, (_, i) => ({ from: "a2", to: i % 2 ? "a3" : "a4" }));

describe("human think pause", () => {
  it("stays under a second for every level and position type", () => {
    for (const rating of [800, 1000, 1200, 1600, 2000, 2400, 2800]) {
      for (const plies of [0, 4, 10, 24, 60]) {
        for (const random of [0, 0.5, 0.999]) {
          const pause = humanThinkDelayMs({
            fen: quietFen,
            played: played(plies),
            move: "e2e4",
            rating,
            random: () => random,
          });
          expect(pause).toBeGreaterThanOrEqual(150);
          expect(pause).toBeLessThanOrEqual(900);
        }
      }
    }
  });

  it("answers a recapture faster than a quiet late-game move", () => {
    const context = { played: played(30), rating: 1200, random: () => 0.5 };
    const recapture = humanThinkDelayMs({
      ...context,
      fen: quietFen,
      played: [...context.played, { from: "e4", to: "d5", captured: "p" }],
      move: "d5d4",
    });
    const quiet = humanThinkDelayMs({ ...context, fen: quietFen, move: "e2e4" });
    expect(recapture).toBeLessThan(quiet);
  });
});
