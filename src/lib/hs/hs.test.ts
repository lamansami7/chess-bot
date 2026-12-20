import { describe, expect, it } from "vitest";
import { Board, START_FEN, moveToUci } from "./board";
import { searchPosition } from "./search";

function perft(board: Board, depth: number): number {
  if (depth === 0) return 1;
  const moves = board.legalMoves();
  if (depth === 1) return moves.length;
  let nodes = 0;
  for (const move of moves) {
    if (!board.makeMove(move)) continue;
    nodes += perft(board, depth - 1);
    board.unmakeMove();
  }
  return nodes;
}

describe("HS Engine board and move generation", () => {
  it("matches perft on the starting position", () => {
    const board = new Board(START_FEN);
    expect(perft(board, 1)).toBe(20);
    expect(perft(board, 2)).toBe(400);
    expect(perft(board, 3)).toBe(8902);
  });

  it("matches perft on Kiwipete (castling, pins, captures)", () => {
    const board = new Board("r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1");
    expect(perft(board, 1)).toBe(48);
    expect(perft(board, 2)).toBe(2039);
  });

  it("matches perft on a position with en passant and promotions", () => {
    const board = new Board("8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1");
    expect(perft(board, 1)).toBe(14);
    expect(perft(board, 2)).toBe(191);
    expect(perft(board, 3)).toBe(2812);
  });

  it("generates castling and promotion moves with the right UCI suffixes", () => {
    const castle = new Board("r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1");
    const castleMoves = castle.legalMoves().map(moveToUci);
    expect(castleMoves).toContain("e1g1");
    expect(castleMoves).toContain("e1c1");

    const promo = new Board("4k3/P7/8/8/8/8/8/4K3 w - - 0 1");
    const promoMoves = promo.legalMoves().map(moveToUci);
    expect(promoMoves).toEqual(expect.arrayContaining(["a7a8q", "a7a8r", "a7a8b", "a7a8n"]));
  });

  it("seeds repetition history from a game", () => {
    const moves = ["g1f3", "g8f6", "f3g1", "f6g8"];
    const finalFen = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 4 3";
    const board = new Board(finalFen);
    board.setPosition(finalFen, { initialFen: START_FEN, moves });
    // After Nf3 Nf6 Ng1 Ng8 the starting position has occurred twice.
    expect(board.isRepetition()).toBe(true);
  });
});

describe("HS Engine search", () => {
  it("finds a mate in one", () => {
    const result = searchPosition("6k1/5ppp/8/8/8/8/5PPP/R5K1 w - - 0 1", {
      movetime: 1000,
      depth: 6,
      multipv: 1,
    });
    expect(result.bestMove).toBe("a1a8");
    expect(result.candidates[0]?.mate).toBe(1);
  });

  it("wins a hanging queen", () => {
    const result = searchPosition("4k3/8/8/3q4/8/8/3R4/4K3 w - - 0 1", {
      movetime: 1000,
      depth: 6,
      multipv: 1,
    });
    expect(result.bestMove).toBe("d2d5");
  });

  it("returns ordered, legal MultiPV lines with a real depth and node count", () => {
    const legal = new Set(new Board(START_FEN).legalMoves().map(moveToUci));
    const result = searchPosition(START_FEN, { movetime: 800, depth: 6, multipv: 3 });
    expect(result.candidates).toHaveLength(3);
    expect(result.candidates.every((line) => legal.has(line.uci))).toBe(true);
    expect(result.depth).toBeGreaterThanOrEqual(5);
    expect(result.nodes).toBeGreaterThan(1000);
    for (let i = 1; i < result.candidates.length; i++) {
      expect(result.candidates[i - 1]!.scoreCp ?? -Infinity).toBeGreaterThanOrEqual(
        result.candidates[i]!.scoreCp ?? -Infinity,
      );
    }
  });
});
