// Reads a chess position out of a screenshot.
//
// Nothing here recognises text or talks to a service: the board is located as a
// checkerboard, each square's piece is matched by its silhouette against the
// twelve templates built from the app's own art (scripts/build-piece-templates.mjs),
// and its colour is decided from how dark or light the piece's fill is against
// the square behind it. Everything is pure: pixels in, pieces out, no canvas.
//
// It is deliberately not clever about board themes it has never seen. A site
// draws its pieces with a different outline, a coordinate label lands on a
// square, or the screenshot is a puzzle with arrows on it — and one square comes
// out wrong. That is why the caller always shows the result as an editable
// board: the reader proposes a position, the player confirms it.

import { Chess } from "chess.js";
import rawTemplates from "./piece-templates.json";

export type Pixels = { width: number; height: number; data: ArrayLike<number> };

export type PieceCode =
  "wK" | "wQ" | "wR" | "wB" | "wN" | "wP" | "bK" | "bQ" | "bR" | "bB" | "bN" | "bP";

export const PIECE_CODES: PieceCode[] = [
  "wK",
  "wQ",
  "wR",
  "wB",
  "wN",
  "wP",
  "bK",
  "bQ",
  "bR",
  "bB",
  "bN",
  "bP",
];

export type Silhouette = { grid: number[]; fill: number; aspect: number };
export type Templates = Record<PieceCode, Silhouette>;

export const TEMPLATES = rawTemplates as Templates;

export type BoardBox = { x: number; y: number; size: number };
export type CellGuess = { piece: PieceCode | null; confidence: number };

export type BoardRead = {
  box: BoardBox;
  orientation: "white" | "black";
  /** Board order, a8 first, h1 last. */
  squares: CellGuess[];
  fen: string;
  /** True when chess.js accepts the position (both kings present, no pawn on a back rank). */
  valid: boolean;
  /** Square indexes the matcher is least sure about, weakest first. */
  unsure: number[];
};

const GRID = 12;
// A piece is "not the square" as soon as it differs by this much. It is low on
// purpose: a white piece on a cream square is only about 20 levels brighter than
// the paint, and the outline that makes it obvious to a person is not the whole
// shape. Flat painted squares make the low threshold safe — an empty square's
// pixels do not differ from themselves.
const FG_DISTANCE = 14;
const EMPTY_COVERAGE = 0.055;
/** Below this the match is treated as a guess the player should check. */
export const LOW_CONFIDENCE = 0.28;

const luminance = (r: number, g: number, b: number) => 0.299 * r + 0.587 * g + 0.114 * b;

function pixel(img: Pixels, x: number, y: number): [number, number, number] {
  const cx = Math.min(img.width - 1, Math.max(0, Math.round(x)));
  const cy = Math.min(img.height - 1, Math.max(0, Math.round(y)));
  const i = (cy * img.width + cx) * 4;
  return [img.data[i] ?? 0, img.data[i + 1] ?? 0, img.data[i + 2] ?? 0];
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

/** Mean colour of the cell's border ring: what the square is painted, not the piece. */
function squareColour(img: Pixels, box: BoardBox, col: number, row: number) {
  const cell = box.size / 8;
  const x0 = box.x + col * cell;
  const y0 = box.y + row * cell;
  const inset = cell * 0.08;
  const samples: [number, number, number][] = [];
  const steps = 7;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    samples.push(pixel(img, x0 + inset + t * (cell - 2 * inset), y0 + inset));
    samples.push(pixel(img, x0 + inset + t * (cell - 2 * inset), y0 + cell - inset));
    samples.push(pixel(img, x0 + inset, y0 + inset + t * (cell - 2 * inset)));
    samples.push(pixel(img, x0 + cell - inset, y0 + inset + t * (cell - 2 * inset)));
  }
  return [
    median(samples.map((s) => s[0])),
    median(samples.map((s) => s[1])),
    median(samples.map((s) => s[2])),
  ] as const;
}

export type CellSample = {
  /** Fraction of the cell covered by something that is not the square's paint. */
  coverage: number;
  /** Silhouette coverage on a GRID×GRID grid fitted to the piece's bounds. */
  grid: number[];
  fill: number;
  aspect: number;
  /**
   * Luminance of the piece's brightest tenth, and of the square behind it.
   *
   * The top decile rather than the median on purpose: art is drawn with a dark
   * outline and sites draw it at 40-60 px, so a white piece with a heavy edge can
   * be half outline by pixel count. Its *bright* pixels are still the fill, and a
   * black piece has none, which is exactly the question being asked.
   */
  pieceLum: number;
  squareLum: number;
};

export function sampleCell(img: Pixels, box: BoardBox, col: number, row: number): CellSample {
  const cell = box.size / 8;
  const x0 = box.x + col * cell;
  const y0 = box.y + row * cell;
  const [br, bg, bb] = squareColour(img, box, col, row);
  const squareLum = luminance(br, bg, bb);
  const inset = cell * 0.1;
  const side = cell - 2 * inset;
  const steps = 24;
  const mask: boolean[] = [];
  const lums: number[] = [];
  const xs: number[] = [];
  const ys: number[] = [];
  let hits = 0;
  for (let gy = 0; gy < steps; gy++) {
    for (let gx = 0; gx < steps; gx++) {
      const px = x0 + inset + ((gx + 0.5) * side) / steps;
      const py = y0 + inset + ((gy + 0.5) * side) / steps;
      const [r, g, b] = pixel(img, px, py);
      const distance = Math.max(Math.abs(r - br), Math.abs(g - bg), Math.abs(b - bb));
      const lit = luminance(r, g, b);
      const litGap = Math.abs(lit - squareLum);
      const fg = distance > FG_DISTANCE || litGap > FG_DISTANCE * 0.8;
      mask.push(fg);
      if (fg) {
        hits++;
        lums.push(lit);
        xs.push(gx);
        ys.push(gy);
      }
    }
  }
  const coverage = hits / (steps * steps);
  if (!hits) {
    return {
      coverage: 0,
      grid: new Array(GRID * GRID).fill(0),
      fill: 0,
      aspect: 1,
      pieceLum: squareLum,
      squareLum,
    };
  }
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const grid: number[] = [];
  let covered = 0;
  for (let gy = 0; gy < GRID; gy++) {
    for (let gx = 0; gx < GRID; gx++) {
      const t0 = Math.floor(minX + (gx * (maxX - minX + 1)) / GRID);
      const t1 = Math.max(t0 + 1, Math.floor(minX + ((gx + 1) * (maxX - minX + 1)) / GRID));
      const u0 = Math.floor(minY + (gy * (maxY - minY + 1)) / GRID);
      const u1 = Math.max(u0 + 1, Math.floor(minY + ((gy + 1) * (maxY - minY + 1)) / GRID));
      let sum = 0;
      let n = 0;
      for (let y = u0; y < u1; y++) {
        for (let x = t0; x < t1; x++) {
          sum += mask[y * steps + x] ? 1 : 0;
          n++;
        }
      }
      const value = n ? sum / n : 0;
      grid.push(value);
      covered += value;
    }
  }
  const sortedLums = [...lums].sort((a, b) => a - b);
  const brightest =
    sortedLums[Math.min(sortedLums.length - 1, Math.floor(sortedLums.length * 0.9))]!;
  return {
    coverage,
    grid,
    fill: covered / (GRID * GRID),
    aspect: (maxX - minX + 1) / (maxY - minY + 1),
    pieceLum: brightest,
    squareLum,
  };
}

function distance(sample: CellSample, template: Silhouette): number {
  let sum = 0;
  for (let i = 0; i < GRID * GRID; i++)
    sum += Math.abs((sample.grid[i] ?? 0) - (template.grid[i] ?? 0));
  const shape = sum / (GRID * GRID);
  const fill = Math.abs(sample.fill - template.fill);
  const aspect = Math.abs(
    Math.log(Math.max(sample.aspect, 0.05) / Math.max(template.aspect, 0.05)),
  );
  return shape + 0.6 * fill + 0.25 * aspect;
}

/** Best piece for a cell sample, plus how far clear of the runner-up it is. */
export function classify(sample: CellSample, templates: Templates = TEMPLATES): CellGuess {
  if (sample.coverage < EMPTY_COVERAGE) return { piece: null, confidence: 1 };
  // The fill tells colour far more reliably than the outline does: a white
  // piece is nearly white inside whatever square it stands on, a black one is
  // nearly black. Only when the two are too close to call does the matcher
  // consider all twelve shapes and let the shape alone decide.
  const gap = sample.pieceLum - sample.squareLum;
  const candidates: PieceCode[] =
    Math.abs(gap) < 8
      ? PIECE_CODES
      : PIECE_CODES.filter((code) => (gap > 0 ? code.startsWith("w") : code.startsWith("b")));
  let best: { code: PieceCode; d: number } | null = null;
  let runnerUp = Infinity;
  for (const code of candidates) {
    const d = distance(sample, templates[code]);
    if (!best || d < best.d) {
      if (best) runnerUp = Math.min(runnerUp, best.d);
      best = { code, d };
    } else {
      runnerUp = Math.min(runnerUp, d);
    }
  }
  if (!best) return { piece: null, confidence: 0 };
  const margin = Number.isFinite(runnerUp) ? (runnerUp - best.d) / Math.max(runnerUp, 1e-6) : 1;
  return { piece: best.code, confidence: Math.max(0, Math.min(1, margin)) };
}

/**
 * How much a square box looks like a chessboard: two flat colours alternating.
 *
 *
 * The colour of a square is read from its border ring, not its middle, because
 * the middle is where the piece is. Scoring cell middles made a box that was
 * half a square out beat the real board: every misaligned "cell" averaged the
 * same mix of paint and piece, so its parities looked uniform, while the true
 * board looked noisy — a queen in one square and a pawn in the next. The ring is
 * paint either way, so the two parities separate exactly when the grid lands on
 * the squares.
 */
export function boardScore(img: Pixels, box: BoardBox): number {
  const even: number[] = [];
  const odd: number[] = [];
  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 8; col++) {
      const [r, g, b] = squareColour(img, box, col, row);
      const value = luminance(r, g, b);
      if ((row + col) % 2 === 0) even.push(value);
      else odd.push(value);
    }
  }
  const a = median(even);
  const b = median(odd);
  const spread = (values: number[], centre: number) =>
    values.reduce((sum, value) => sum + Math.abs(value - centre), 0) / Math.max(1, values.length);
  return Math.abs(a - b) - 0.5 * (spread(even, a) + spread(odd, b));
}

/**
 * Contrast across a vertical or horizontal line, sampled along it.
 *
 * Internal square boundaries are paint against paint — light on one side, dark
 * on the other — so they are the sharpest feature a board has, and pieces never
 * cross them. That makes them a far finer ruler than the whole-board score: the
 * coarse box only has to be close enough for the search below to find each
 * boundary within a third of a cell.
 */
function lineContrast(img: Pixels, x: number, y: number, length: number, vertical: boolean) {
  const steps = 12;
  let sum = 0;
  for (let i = 0; i < steps; i++) {
    const t = 0.08 + (0.84 * i) / (steps - 1);
    const along = t * length;
    const [r1, g1, b1] = vertical ? pixel(img, x - 2, y + along) : pixel(img, x + along, y - 2);
    const [r2, g2, b2] = vertical ? pixel(img, x + 2, y + along) : pixel(img, x + along, y + 2);
    sum += Math.abs(luminance(r1, g1, b1) - luminance(r2, g2, b2));
  }
  return sum / steps;
}

/**
 * Snap a box to the board's own edges.
 *
 * Fits a straight line to the seven internal boundaries in each direction and
 * reads the cell size off its slope. Two pixels of drift is not cosmetic: the
 * last rank's sampling ring ends up under the piece, the square's colour is then
 * the piece's colour, and every square in that rank comes out wrong.
 */
function snapToEdges(img: Pixels, box: BoardBox): BoardBox {
  const cell = box.size / 8;
  const radius = Math.max(2, Math.round(cell / 3));
  const fit = (vertical: boolean) => {
    const points: { k: number; at: number }[] = [];
    for (let k = 1; k <= 7; k++) {
      const base = vertical ? box.x + k * cell : box.y + k * cell;
      let bestAt = base;
      let bestScore = -1;
      for (let offset = -radius; offset <= radius; offset++) {
        const at = base + offset;
        const score = vertical
          ? lineContrast(img, at, box.y, box.size, true)
          : lineContrast(img, box.x, at, box.size, false);
        if (score > bestScore) {
          bestScore = score;
          bestAt = at;
        }
      }
      points.push({ k, at: bestAt });
    }
    // Least squares on at = origin + k * step.
    const n = points.length;
    const meanK = points.reduce((sum, p) => sum + p.k, 0) / n;
    const meanAt = points.reduce((sum, p) => sum + p.at, 0) / n;
    let num = 0;
    let den = 0;
    for (const point of points) {
      num += (point.k - meanK) * (point.at - meanAt);
      den += (point.k - meanK) ** 2;
    }
    const step = den ? num / den : cell;
    return { origin: meanAt - step * meanK, step };
  };
  const horizontal = fit(true);
  const verticalLine = fit(false);
  const step = (horizontal.step + verticalLine.step) / 2;
  return {
    x: Math.round(horizontal.origin),
    y: Math.round(verticalLine.origin),
    size: Math.round(step * 8),
  };
}

const inside = (img: Pixels, box: BoardBox) =>
  box.size >= 24 &&
  box.x >= 0 &&
  box.y >= 0 &&
  box.x + box.size <= img.width &&
  box.y + box.size <= img.height;

/**
 * Walk a candidate box uphill on the checkerboard score.
 *
 * The score is sharply peaked — a box 6% too small scores below zero because its
 * rings straddle square edges — so picking the best coarse box and nudging it is
 * not enough: the truth is often between coarse samples, and the nearest samples
 * are in a bad basin. Halving the step from an eighth of the box side down to one
 * pixel lets each start settle into its own local best, and the caller keeps the
 * best of several starts.
 */
function climb(img: Pixels, start: BoardBox): { box: BoardBox; score: number } {
  let best = { box: start, score: boardScore(img, start) };
  let step = Math.max(2, Math.round(start.size / 8));
  while (step >= 1) {
    for (let guard = 0; guard < 40; guard++) {
      let improved = false;
      for (const [dx, dy, ds] of [
        [step, 0, 0],
        [-step, 0, 0],
        [0, step, 0],
        [0, -step, 0],
        [0, 0, step],
        [0, 0, -step],
      ] as const) {
        const candidate = {
          x: best.box.x + dx,
          y: best.box.y + dy,
          size: best.box.size + ds,
        };
        if (!inside(img, candidate)) continue;
        const score = boardScore(img, candidate);
        if (score > best.score + 1e-6) {
          best = { box: candidate, score };
          improved = true;
        }
      }
      if (!improved) break;
    }
    step = Math.floor(step / 2);
  }
  return best;
}

/** Find the board: the square that best splits into two alternating paint colours. */
export function detectBoardBox(img: Pixels): BoardBox {
  const limit = Math.min(img.width, img.height);
  const coarse: { box: BoardBox; score: number }[] = [];
  const coarseSizes = 7;
  for (let i = 0; i < coarseSizes; i++) {
    const size = Math.round(limit * (0.4 + (0.58 * i) / (coarseSizes - 1)));
    if (size > limit) continue;
    const step = Math.max(6, Math.round(size / 5));
    for (let y = 0; y + size <= img.height; y += step) {
      for (let x = 0; x + size <= img.width; x += step) {
        const box = { x, y, size };
        coarse.push({ box, score: boardScore(img, box) });
      }
    }
  }
  coarse.sort((a, b) => b.score - a.score);
  // The score is sharp — a box 6% too small scores below zero because its rings
  // straddle square edges — so a seed has to land within a few percent of the
  // board before climbing can find it. Screenshots put the board in the middle
  // and large, so centred boxes at plausible sizes are the starts that actually
  // converge; the coarse grid is kept in case the board sits against an edge.
  const seeds: BoardBox[] = coarse.slice(0, 4).map((entry) => entry.box);
  for (const fraction of [0.98, 0.9, 0.82, 0.72]) {
    const size = Math.round(limit * fraction);
    seeds.push({
      x: Math.round((img.width - size) / 2),
      y: Math.round((img.height - size) / 2),
      size,
    });
  }
  let best: { box: BoardBox; score: number } | null = null;
  for (const seed of seeds) {
    if (!inside(img, seed)) continue;
    const climbed = climb(img, seed);
    if (!best || climbed.score > best.score) best = climbed;
  }
  if (!best) return { x: 0, y: 0, size: limit };
  // The climb gets within a pixel or three; the boundaries themselves get it
  // exact. Then one last sweep at the final size, where the score is flat enough
  // that the edge fit decides.
  const snapped = snapToEdges(img, best.box);
  if (!inside(img, snapped)) return best.box;
  let refined = { box: snapped, score: boardScore(img, snapped) };
  for (let dx = -2; dx <= 2; dx++) {
    for (let dy = -2; dy <= 2; dy++) {
      for (let ds = -2; ds <= 2; ds++) {
        const candidate = {
          x: snapped.x + dx,
          y: snapped.y + dy,
          size: snapped.size + ds,
        };
        if (!inside(img, candidate)) continue;
        const score = boardScore(img, candidate);
        if (score > refined.score + 1e-6) refined = { box: candidate, score };
      }
    }
  }
  return refined.box;
}

/**
 * Castling rights a position implies.
 *
 * The board cannot say whether the king or a rook has already moved, so this is
 * an assumption: a king and rook on their original squares are allowed to castle.
 * It can offer a castle that the game has already lost the right to, which the
 * player can see and ignore; the alternative — never allowing it — would refuse
 * a move that is legal in almost every screenshot of an opening.
 */
function inferCastling(squares: CellGuess[]): string {
  let rights = "";
  const at = (file: number, row: number) => squares[row * 8 + file]?.piece ?? null;
  if (at(4, 7) === "wK") {
    if (at(7, 7) === "wR") rights += "K";
    if (at(0, 7) === "wR") rights += "Q";
  }
  if (at(4, 0) === "bK") {
    if (at(7, 0) === "bR") rights += "k";
    if (at(0, 0) === "bR") rights += "q";
  }
  return rights || "-";
}

/** Placement field in board order (a8 first), plus the castling field. */
export function toFen(
  squares: CellGuess[],
  turn: "w" | "b" = "w",
  castling: string = inferCastling(squares),
): string {
  const rows: string[] = [];
  for (let row = 0; row < 8; row++) {
    let line = "";
    let empty = 0;
    for (let file = 0; file < 8; file++) {
      const piece = squares[row * 8 + file]?.piece ?? null;
      if (!piece) {
        empty++;
        continue;
      }
      if (empty) {
        line += empty;
        empty = 0;
      }
      const letter = piece[1]!.toLowerCase();
      line += piece.startsWith("w") ? letter.toUpperCase() : letter;
    }
    if (empty) line += empty;
    rows.push(line);
  }
  return `${rows.join("/")} ${turn} ${castling} - 0 1`;
}

/**
 * At most one king per side.
 *
 * A knight's head or a queen's crown on a busy square can match the king, and
 * two kings are impossible: the weaker match is re-labelled with its best
 * non-king shape.
 */
function fixKings(squares: CellGuess[]): CellGuess[] {
  const fixed = squares.map((cell) => ({ ...cell }));
  for (const prefix of ["w", "b"] as const) {
    const kings = fixed
      .map((cell, index) => ({ cell, index }))
      .filter(({ cell }) => cell.piece === `${prefix}K`);
    if (kings.length <= 1) continue;
    kings.sort((a, b) => a.cell.confidence - b.cell.confidence);
    for (const { index } of kings.slice(1)) {
      fixed[index] = { piece: `${prefix}Q`, confidence: 0.1 };
    }
  }
  return fixed;
}

export type ReadOptions = {
  box?: BoardBox;
  orientation?: "white" | "black";
  turn?: "w" | "b";
  templates?: Templates;
};

/** Read the position in an image. Text, arrows and coordinates are ignored. */
export function readBoard(img: Pixels, options: ReadOptions = {}): BoardRead {
  const box = options.box ?? detectBoardBox(img);
  const templates = options.templates ?? TEMPLATES;
  const cells: CellGuess[] = [];
  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 8; col++) {
      cells.push(classify(sampleCell(img, box, col, row), templates));
    }
  }
  // Which way round the board is drawn: the side with white's back rank at the
  // bottom. Scored on where the pieces of each colour sit, not on a label.
  let orientation = options.orientation;
  if (!orientation) {
    const score = (flipped: boolean) => {
      let value = 0;
      for (let row = 0; row < 8; row++) {
        for (let col = 0; col < 8; col++) {
          const piece = cells[row * 8 + col]?.piece;
          if (!piece) continue;
          const bottom = flipped ? row < 2 : row > 5;
          const top = flipped ? row > 5 : row < 2;
          if (piece.startsWith("w") && bottom) value++;
          if (piece.startsWith("b") && top) value++;
        }
      }
      return value;
    };
    orientation = score(false) >= score(true) ? "white" : "black";
  }
  const flipped = orientation === "black";
  const squares: CellGuess[] = new Array(64);
  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 8; col++) {
      // Board row 0 is rank 8, which is the image's top row when White is at the
      // bottom and its bottom row when the board is drawn from Black's side.
      const boardCol = flipped ? 7 - col : col;
      const boardRow = flipped ? 7 - row : row;
      squares[boardRow * 8 + boardCol] = cells[row * 8 + col]!;
    }
  }
  const withKings = fixKings(squares);
  const fen = toFen(withKings, options.turn ?? "w");
  let valid = false;
  try {
    new Chess(fen);
    valid = true;
  } catch {
    valid = false;
  }
  const unsure = withKings
    .map((cell, index) => ({ index, confidence: cell.piece ? cell.confidence : 1 }))
    .filter(({ confidence }) => confidence < LOW_CONFIDENCE)
    .sort((a, b) => a.confidence - b.confidence)
    .map(({ index }) => index);
  return { box, orientation, squares: withKings, fen, valid, unsure };
}

/** Board index (a8 = 0) from a square name like "e4". */
export function squareIndex(square: string): number {
  const file = square.charCodeAt(0) - 97;
  const rank = Number(square[1]);
  return (8 - rank) * 8 + file;
}

/** Square name from a board index (a8 = 0). */
export function squareName(index: number): string {
  const file = index % 8;
  const row = Math.floor(index / 8);
  return `${String.fromCharCode(97 + file)}${8 - row}`;
}
