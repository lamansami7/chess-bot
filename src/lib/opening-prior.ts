import { Chess } from "chess.js";

// A small, hand-curated preference, not an opening-frequency database.
// The lines and example moves are described by Chess.com's introductory
// opening guide: https://www.chess.com/article/view/intro-to-book-openings-1
// Multipliers are deliberately modest, hand-chosen, and are NOT frequencies.
// They only affect Stockfish candidates that pass the normal loss window.
const POSITIONS: { moves: string[]; preferences: Record<string, number> }[] = [
  { moves: [], preferences: { e2e4: 1.7, d2d4: 1.5, g1f3: 1.15, c2c4: 1.15 } },
  { moves: ["e4"], preferences: { e7e5: 1.5, c7c5: 1.5, e7e6: 1.2, c7c6: 1.2, d7d5: 1.2 } },
  { moves: ["d4"], preferences: { d7d5: 1.5, g8f6: 1.5 } },
  { moves: ["e4", "e5"], preferences: { g1f3: 1.5 } },
  { moves: ["e4", "e5", "Nf3"], preferences: { b8c6: 1.5 } },
  { moves: ["e4", "e5", "Nf3", "Nc6"], preferences: { f1c4: 1.4, f1b5: 1.4, d2d4: 1.4 } },
  { moves: ["d4", "d5"], preferences: { c2c4: 1.4 } },
  { moves: ["d4", "Nf6"], preferences: { c2c4: 1.4 } },
  { moves: ["d4", "d5", "c4"], preferences: { e7e6: 1.4, c7c6: 1.4 } },
];

// Development matters more than any single book line, and the flat sampling at
// the weaker levels keeps reaching for filler moves — an early a3 or h3 that
// reads as a bug rather than as human weakness. Bringing a minor piece out of
// its home square is the alternative a person reaches for in the same position,
// so those moves get a modest lift during the opening. Moves already listed
// above keep their book value; this only fills the positions the table misses.
const DEVELOPING_MOVES = new Set([
  "g1f3",
  "f1c4",
  "f1b5",
  "f1d3",
  "f1e2",
  "g8f6",
  "b8c6",
  "f8c5",
  "f8b4",
  "f8e7",
]);
const DEVELOPMENT_LIFT = 1.6;
const OPENING_FULLMOVE_LIMIT = 10;

// The first four FEN fields capture board, side, castling and en passant.
// This recognizes equivalent positions without confusing different rights.
const positionKey = (fen: string) => fen.split(" ").slice(0, 4).join(" ");
const preferencesByPosition = new Map(
  POSITIONS.map(({ moves, preferences }) => {
    const game = new Chess();
    for (const move of moves) game.move(move);
    return [positionKey(game.fen()), preferences] as const;
  }),
);

export function openingPreference(fen: string, uci: string): number {
  const preference = preferencesByPosition.get(positionKey(fen))?.[uci];
  if (preference !== undefined) return preference;
  const fullmove = Number(fen.split(" ")[5]) || 1;
  if (fullmove <= OPENING_FULLMOVE_LIMIT && DEVELOPING_MOVES.has(uci)) return DEVELOPMENT_LIFT;
  return 1;
}
