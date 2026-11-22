import { describe, expect, it } from "vitest";
import { humanThinkDelayMs, withinDeadline } from "./think-time";

const quietFen = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
const played = (count: number) =>
  Array.from({ length: count }, (_, i) => ({ from: "a2", to: i % 2 ? "a3" : "a4" }));

describe("human think pause", () => {
  it("keeps every reply well under a third of a second", () => {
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
          expect(pause).toBeGreaterThanOrEqual(50);
          expect(pause).toBeLessThanOrEqual(320);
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

  it("never waits past the deadline for a slow value beside the search", async () => {
    const slow = new Promise<string>((resolve) => setTimeout(() => resolve("late"), 200));
    await expect(withinDeadline(slow, 10)).resolves.toBeUndefined();
    await expect(withinDeadline(Promise.resolve("now"), 200)).resolves.toBe("now");
    await expect(withinDeadline(Promise.reject(new Error("failed")), 200)).resolves.toBeUndefined();
  });

  it("plays a mating move with no pause at all, at every level", () => {
    const mateInOne = "7k/5ppp/8/8/8/8/8/R6K w - - 0 1";
    for (const rating of [800, 1600, 2800]) {
      for (const random of [0, 0.5, 0.999]) {
        expect(
          humanThinkDelayMs({
            fen: mateInOne,
            played: played(30),
            move: "a1a8",
            rating,
            random: () => random,
          }),
        ).toBe(0);
      }
    }
  });
});
