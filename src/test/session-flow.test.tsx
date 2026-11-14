import { act, type ComponentType } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { analyze } = vi.hoisted(() => ({ analyze: vi.fn() }));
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
    expect(container.textContent).toContain("Which side are you playing?");
    expect(container.textContent).toContain("As fast as possible");
    expect(container.querySelector('[data-testid="board"]')).toBeNull();
    expect(analyze).not.toHaveBeenCalled();
    await click("Let’s find your next move");
    expect(analyze).toHaveBeenCalledWith(expect.any(String), {
      movetime: 250,
      depth: 64,
      multipv: 1,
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
      "YouWhite",
      "OpponentBlack",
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
    expect(container.textContent).toContain("Which side are you playing?");
    expect(container.querySelector('[data-testid="board"]')).toBeNull();
    confirm.mockRestore();
  });
  it("waits for the opponent when the user chooses Black", async () => {
    await click("My opponent starts");
    await click("Let’s find your next move");
    expect(analyze).not.toHaveBeenCalled();
    expect(container.querySelector("#fen")).toBeNull();
    expect(container.querySelector(".focus-moves")).not.toBeNull();
    expect(container.querySelectorAll("tbody tr")).toHaveLength(0);
    expect([...container.querySelectorAll("thead th")].map((cell) => cell.textContent)).toEqual([
      "Move number#",
      "OpponentWhite",
      "YouBlack",
    ]);
  });
  it("exposes human level and style choices only when human-like mode is selected", async () => {
    expect(container.querySelector("#rating")).toBeNull();
    await click("Human-like");
    expect(container.querySelector("#rating")).not.toBeNull();
    expect(container.textContent).toContain("Aggressive");
    await click("Maximum strength");
    expect(container.querySelector("#rating")).toBeNull();
  });
});
