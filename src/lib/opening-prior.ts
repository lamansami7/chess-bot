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
  return preferencesByPosition.get(positionKey(fen))?.[uci] ?? 1;
}
