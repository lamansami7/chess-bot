import { act, type ComponentType } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { analyze, selectMove, predict, destroyMaia } = vi.hoisted(() => ({
  analyze: vi.fn(),
  selectMove: vi.fn(),
  predict: vi.fn(),
  destroyMaia: vi.fn(),
}));
vi.mock("@/lib/maia", () => ({
  MaiaEngine: class {
    predict = predict;
    destroy = destroyMaia;
  },
}));
vi.mock("@/lib/move-policy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/move-policy")>();
  selectMove.mockImplementation(actual.selectEngineMove);
  return { ...actual, selectEngineMove: selectMove };
});
vi.mock("@/lib/engine", () => ({
  Engine: class {
    ready = () => Promise.resolve();
    analyze = analyze;
    stop = vi.fn();
    destroy = vi.fn();
  },
}));
vi.mock("react-chessboard", () => ({
  Chessboard: ({
    options,
  }: {
    options: { onPieceDrop: (move: { sourceSquare: string; targetSquare: string }) => boolean };
  }) => (
    <div data-testid="board">
      <button onClick={() => options.onPieceDrop({ sourceSquare: "e7", targetSquare: "e5" })}>
        Opponent e5
      </button>
      {(
        [
          ["b8", "c6", "Nc6"],
          ["g8", "f6", "Nf6"],
          ["f8", "e7", "Be7"],
          ["e8", "g8", "O-O"],
        ] as const
      ).map(([from, to, san]) => (
        <button
          key={san}
          onClick={() => options.onPieceDrop({ sourceSquare: from, targetSquare: to })}
        >
          Opponent {san}
        </button>
      ))}
    </div>
  ),
}));
import { Route } from "@/routes/index";
const Session = Route.options.component as ComponentType;
let container: HTMLDivElement;
let root: Root;
const button = (text: string) => {
  const found = [...container.querySelectorAll("button")].find(
    (b) => b.textContent?.includes(text) || b.getAttribute("aria-label")?.includes(text),
  );
  if (!found) throw new Error(`Button not found: ${text}`);
  return found;
};
const click = async (text: string) => {
  await act(async () => {
    button(text).click();
  });
};

beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  selectMove.mockClear();
  predict.mockReset().mockResolvedValue([{ uci: "b1c3", p: 1 }]);
  destroyMaia.mockClear();
  analyze.mockReset().mockImplementation(async (fen: string) => {
    const firstMove = fen.split(" ")[5] === "1";
    const uci = firstMove ? "e2e4" : "g1f3";
    return {
      bestMove: uci,
      scoreText: "+0.30",
      pv: [uci],
      candidates: [{ uci, pv: [uci], scoreCp: 30, mate: null, depth: 20, multipv: 1 }],
      depth: 20,
      nodes: 1000,
      nps: 100000,
      elapsedMs: 250,
    };
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(<Session />);
  });
});
afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
});

describe("session setup and focused game", () => {
  it("collects settings before starting, then shows only the board and both players’ moves", async () => {
    // The first screen asks what kind of session this is before any settings.
    expect(container.textContent).toContain("Start a new game");
    expect(container.textContent).toContain("Open a chess board");
    expect(container.querySelector('[data-testid="board"]')).toBeNull();
    expect(analyze).not.toHaveBeenCalled();
    await click("Start a new game");
    expect(container.textContent).toContain("Which side should the bot play?");
    expect(container.textContent).toContain("Choose a human-style level");
    await click("Let’s find your next move");
    expect(analyze).toHaveBeenCalledWith(expect.any(String), {
      movetime: 750,
      depth: 10,
      multipv: 12,
      position: { initialFen: expect.any(String), moves: [] },
    });

    expect(container.querySelector('[data-testid="board"]')).not.toBeNull();
    expect(container.textContent).not.toContain("How long should it think?");
    expect(container.textContent).toContain("Move history");
    expect(container.querySelector("header")).toBeNull();
    expect(container.querySelector("footer")).toBeNull();
    expect(container.querySelector(".move-panel")).toBeNull();
    expect(container.querySelector(".evaluation-row")).toBeNull();
    expect(container.querySelector(".session-summary")).toBeNull();
    expect(container.querySelector("input")).toBeNull();
    expect(container.textContent).not.toContain("Position tools");
    expect(container.textContent).not.toContain("Played automatically");
    expect(container.textContent).not.toContain("Recommended move");
    expect([...container.querySelectorAll("thead th")].map((cell) => cell.textContent)).toEqual([
      "Move number#",
      "BotWhite",
      "YouBlack",
    ]);
    expect(
      [...container.querySelectorAll("button")].some((b) => b.textContent?.includes("Play e4")),
    ).toBe(false);
    expect(container.querySelector("tbody")?.textContent).toContain("e4");
    await click("Opponent e5");
    expect(container.querySelector("tbody")?.textContent).toContain("Nf3");
    const moveRows = container.querySelectorAll("tbody tr");
    expect([...moveRows[0]!.querySelectorAll("td")].map((cell) => cell.textContent)).toEqual([
      "e4",
      "e5",
    ]);
    expect(container.querySelector(".latest-move")?.textContent).toBe("Nf3");
    expect(analyze).toHaveBeenCalledTimes(2);
    expect(analyze.mock.calls[1]?.[1].position.moves).toEqual(["e2e4", "e7e5"]);
    await click("Undo");
    expect(container.querySelector("tbody")?.textContent).toContain("e4");
    expect(container.querySelector("tbody")?.textContent).not.toContain("Nf3");
    expect(container.querySelector("tbody")?.textContent).not.toContain("e5");
    expect(analyze).toHaveBeenCalledTimes(2);
  });
  it("discards a pending automatic move when the session ends", async () => {
    let finish!: (result: unknown) => void;
    analyze.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await click("Start a new game");
    await click("Let’s find your next move");
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    await click("New session");
    await act(async () => {
      finish({
        candidates: [{ uci: "e2e4", pv: ["e2e4"], scoreCp: 30, mate: null, depth: 10, multipv: 1 }],
        pv: ["e2e4"],
        elapsedMs: 250,
      });
    });
    expect(container.textContent).toContain("Which side should the bot play?");
    expect(container.querySelector('[data-testid="board"]')).toBeNull();
    confirm.mockRestore();
  });
  it("waits for the user's move when the bot plays Black", async () => {
    await click("Start a new game");
    await click("Your opponent starts first");
    await click("Let’s find your next move");
    expect(analyze).not.toHaveBeenCalled();
    expect(container.querySelector("#fen")).toBeNull();
    expect(container.querySelector(".focus-moves")).not.toBeNull();
    expect(container.querySelectorAll("tbody tr")).toHaveLength(0);
    expect([...container.querySelectorAll("thead th")].map((cell) => cell.textContent)).toEqual([
      "Move number#",
      "YouWhite",
      "BotBlack",
    ]);
  });
  it("offers exactly eight human-style levels and selects one at a time", async () => {
    await click("Start a new game");
    const levels = container.querySelector('[aria-label="Human-style levels"]')!;
    expect(levels.querySelectorAll("button")).toHaveLength(8);
    expect(levels.querySelectorAll('[aria-pressed="true"]')).toHaveLength(1);
    expect(button("Expert").getAttribute("aria-pressed")).toBe("true");
    await click("Grandmaster");
    expect(button("Grandmaster").getAttribute("aria-pressed")).toBe("true");
    expect(button("Expert").getAttribute("aria-pressed")).toBe("false");
    expect(container.textContent).not.toContain("Maximum strength");
    expect(container.textContent).toContain("not certified Elo");
    expect(container.textContent).toContain("Do not use engine assistance during live games");
    await click("Let’s find your next move");
    expect(analyze).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ multipv: 12 }),
    );
    expect(selectMove).toHaveBeenCalled();
    // The human model runs from the first move, so a prediction may ride along.
    expect(selectMove.mock.lastCall?.slice(2, 5)).toEqual([false, 2800, "balanced"]);
  });
  it("uses human model predictions from the first move and keeps the position history", async () => {
    // A slip is a genuine 0.8%-per-move chance at this level, so the whole game
    // is played with one fixed roll: without it this test fails once in a while
    // on a legal move nobody predicted.
    const random = vi.spyOn(Math, "random").mockReturnValue(0.999);
    const moves = ["e2e4", "g1f3", "f1c4", "d2d3", "e1g1", "b1c3"];
    analyze.mockImplementation(async (_fen: string, options: { position: { moves: string[] } }) => {
      const uci = moves[options.position.moves.length / 2]!;
      return {
        bestMove: uci,
        candidates: [{ uci, pv: [uci], scoreCp: 0, mate: null, depth: 10, multipv: 1 }],
      };
    });
    await click("Start a new game");
    await click("Let’s find your next move");
    for (const move of [
      "Opponent e5",
      "Opponent Nc6",
      "Opponent Nf6",
      "Opponent Be7",
      "Opponent O-O",
    ])
      await click(move);
    expect(predict).toHaveBeenCalled();
    expect(selectMove).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      false,
      2000,
      "balanced",
      [{ uci: "b1c3", p: 1 }],
    );
    expect(container.textContent).toContain("Human-move model active");
    expect(container.querySelector("tbody")?.textContent).toContain("Nc3");
    random.mockRestore();
  });

  it("falls back to the engine heuristic when the human model fails", async () => {
    const random = vi.spyOn(Math, "random").mockReturnValue(0.999);
    predict.mockRejectedValue(new Error("offline"));
    const moves = ["e2e4", "g1f3", "f1c4", "d2d3", "e1g1", "b1c3"];
    analyze.mockImplementation(async (_fen: string, options: { position: { moves: string[] } }) => {
      const uci = moves[options.position.moves.length / 2]!;
      return {
        bestMove: uci,
        candidates: [{ uci, pv: [uci], scoreCp: 0, mate: null, depth: 10, multipv: 1 }],
      };
    });
    await click("Start a new game");
    await click("Let’s find your next move");
    for (const move of [
      "Opponent e5",
      "Opponent Nc6",
      "Opponent Nf6",
      "Opponent Be7",
      "Opponent O-O",
    ])
      await click(move);
    expect(container.textContent).toContain("Human-move model unavailable");
    expect(container.querySelector("tbody")?.textContent).toContain("Nc3");
    expect(destroyMaia).toHaveBeenCalled();
    random.mockRestore();
  });
  it("discards a late human-model result after a reset", async () => {
    let finish!: (moves: { uci: string; p: number }[]) => void;
    predict.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const moves = ["e2e4", "g1f3", "f1c4", "d2d3", "e1g1", "b1c3"];
    analyze.mockImplementation(async (_fen: string, options: { position: { moves: string[] } }) => {
      const uci = moves[options.position.moves.length / 2]!;
      return {
        bestMove: uci,
        candidates: [{ uci, pv: [uci], scoreCp: 0, mate: null, depth: 10, multipv: 1 }],
      };
    });
    await click("Start a new game");
    await click("Let’s find your next move");
    for (const move of [
      "Opponent e5",
      "Opponent Nc6",
      "Opponent Nf6",
      "Opponent Be7",
      "Opponent O-O",
    ])
      await click(move);
    expect(container.textContent).toContain("Loading the human-move model");
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    await click("New session");
    await act(async () => {
      finish([{ uci: "b1c3", p: 1 }]);
    });
    expect(container.querySelector('[data-testid="board"]')).toBeNull();
    expect(container.textContent).not.toContain("Human-move model active");
    confirm.mockRestore();
  });
});
