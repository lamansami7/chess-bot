import { describe, expect, it } from "vitest";
import { Chess } from "chess.js";
import {
  classify,
  detectBoardBox,
  readBoard,
  sampleCell,
  TEMPLATES,
  toFen,
  type CellGuess,
  type Pixels,
  type PieceCode,
} from "./board-reader";

/** Placement field of a FEN, a8 first. Written out so a kingless position renders too. */
function placement(fen: string): (PieceCode | null)[][] {
  const rows = fen.split(" ")[0]!.split("/");
  return rows.map((row) => {
    const cells: (PieceCode | null)[] = [];
    for (const char of row) {
      if (/\d/.test(char)) {
        for (let i = 0; i < Number(char); i++) cells.push(null);
      } else {
        cells.push(`${char === char.toUpperCase() ? "w" : "b"}${char.toUpperCase()}` as PieceCode);
      }
    }
    return cells;
  });
}

const LIGHT = [235, 236, 208];
const DARK = [115, 149, 82];
const PAGE = [40, 40, 40];

const FILL: Record<"w" | "b", [number, number, number]> = {
  w: [252, 252, 252],
  b: [45, 45, 45],
};
/**
 * Draw a position the way a site does: flat checkerboard, piece art over it,
 * page background around the board. The art is the app's own silhouettes, so
 * this exercises the geometry (board find, cell slicing, orientation) and the
 * colour decision rather than one site's drawing style.
 */
function renderBoard(
  fen: string,
  { width = 480, height = 480, x = 16, y = 16, size = 448, flipped = false } = {},
): Pixels {
  const data = new Uint8ClampedArray(width * height * 4);
  const put = (px: number, py: number, colour: number[]) => {
    if (px < 0 || py < 0 || px >= width || py >= height) return;
    const i = (Math.round(py) * width + Math.round(px)) * 4;
    data[i] = colour[0]!;
    data[i + 1] = colour[1]!;
    data[i + 2] = colour[2]!;
    data[i + 3] = 255;
  };
  for (let py = 0; py < height; py++) for (let px = 0; px < width; px++) put(px, py, PAGE);
  const cell = size / 8;
  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 8; col++) {
      const colour = (row + col) % 2 === 0 ? LIGHT : DARK;
      for (let dy = 0; dy < cell; dy++) {
        for (let dx = 0; dx < cell; dx++) put(x + col * cell + dx, y + row * cell + dy, colour);
      }
    }
  }
  const board = placement(fen);
  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 8; col++) {
      // `flipped` draws the position from Black's side: the art stays upright,
      // only the squares move, exactly as a site does it.
      const code = board[flipped ? 7 - row : row]![flipped ? 7 - col : col];
      if (!code) continue;
      const colour = code.startsWith("w") ? "w" : "b";
      const template = TEMPLATES[code];
      const pieceHeight = cell * 0.78;
      const pieceWidth = pieceHeight * template.aspect;
      const left = x + col * cell + (cell - pieceWidth) / 2;
      const top = y + row * cell + (cell - pieceHeight) / 2;
      const at = (gx: number, gy: number) => template.grid[gy * 12 + gx] ?? 0;
      for (let py = 0; py < pieceHeight; py++) {
        for (let px = 0; px < pieceWidth; px++) {
          const gx = Math.min(11, Math.floor((px / pieceWidth) * 12));
          const gy = Math.min(11, Math.floor((py / pieceHeight) * 12));
          if (at(gx, gy) <= 0.5) continue;
          put(left + px, top + py, FILL[colour]);
        }
      }
    }
  }
  return { width, height, data };
}

const START = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
const MIDDLE = "r1bqk2r/pppp1ppp/2n2n2/2b1p3/2B1P3/2N2N2/PPPP1PPP/R1BQK2R w KQkq - 6 6";

describe("detectBoardBox", () => {
  it("finds the board inside a larger screenshot", () => {
    const img = renderBoard(START, { width: 520, height: 520, x: 36, y: 28, size: 448 });
    const box = detectBoardBox(img);
    expect(Math.abs(box.x - 36)).toBeLessThanOrEqual(4);
    expect(Math.abs(box.y - 28)).toBeLessThanOrEqual(4);
    expect(Math.abs(box.size - 448)).toBeLessThanOrEqual(6);
  });
});

describe("readBoard", () => {
  it("reads the starting position without being told where the board is", () => {
    const read = readBoard(renderBoard(START, { width: 520, height: 520, x: 36, y: 28 }));
    expect(read.fen).toBe(START);
    expect(read.valid).toBe(true);
    // Bishops sit closest to pawns in silhouette, so a couple of squares are
    // reported as worth a second look rather than silently trusted.
    expect(read.unsure.length).toBeLessThanOrEqual(6);
  });

  it("reads a middlegame position square for square", () => {
    const read = readBoard(renderBoard(MIDDLE));
    expect(read.fen.split(" ")[0]).toBe(MIDDLE.split(" ")[0]);
    expect(read.valid).toBe(true);
  });

  it("recognises a board drawn from black's side", () => {
    // Same position with Black at the bottom: the reader has to notice which
    // back rank is at the bottom instead of trusting the pixel order.
    const read = readBoard(renderBoard(MIDDLE, { flipped: true }));
    expect(read.orientation).toBe("black");
    expect(read.fen.split(" ")[0]).toBe(MIDDLE.split(" ")[0]);
  });

  it("reports the colour of the side to move from the caller", () => {
    const read = readBoard(renderBoard(MIDDLE), { turn: "b" });
    expect(read.fen.split(" ")[1]).toBe("b");
  });
});

describe("sampleCell and classify", () => {
  it("calls an empty square empty", () => {
    const img = renderBoard("8/8/8/8/8/8/8/8 w - - 0 1");
    const sample = sampleCell(img, { x: 16, y: 16, size: 448 }, 3, 3);
    expect(sample.coverage).toBeLessThan(0.02);
    expect(classify(sample)).toEqual({ piece: null, confidence: 1 });
  });

  it("never invents a second king for the same side", () => {
    const img = renderBoard(START);
    const read = readBoard(img);
    const whiteKings = read.squares.filter((cell) => cell.piece === "wK").length;
    const blackKings = read.squares.filter((cell) => cell.piece === "bK").length;
    expect(whiteKings).toBe(1);
    expect(blackKings).toBe(1);
  });
});

describe("toFen", () => {
  const empty = (): CellGuess[] =>
    Array.from({ length: 64 }, () => ({ piece: null, confidence: 1 }));

  it("infers castling rights from kings and rooks on their home squares", () => {
    const squares = empty();
    squares[60] = { piece: "wK", confidence: 1 };
    squares[63] = { piece: "wR", confidence: 1 };
    squares[4] = { piece: "bK", confidence: 1 };
    expect(toFen(squares)).toContain(" w K - ");
  });

  it("marks a position with no king as invalid rather than guessing", () => {
    const read = readBoard(renderBoard("8/8/8/8/8/8/8/8 w - - 0 1"));
    expect(read.squares.every((cell) => cell.piece === null)).toBe(true);
    expect(read.valid).toBe(false);
  });
});
