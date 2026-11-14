import type { Chess } from "chess.js";
import type { EngineResult } from "./engine";
import { pickHumanMove, type HumanStyle } from "./humanizer";

/** Use Stockfish's final decision, not a provisional info line from an earlier iteration. */
export function selectEngineMove(
  game: Chess,
  result: EngineResult,
  maximum: boolean,
  rating: number,
  style: HumanStyle,
): string | null {
  if (game.isGameOver()) return null;
  const legal = new Set(game.moves({ verbose: true }).map((move) => move.lan));
  const candidates = result.candidates.filter((candidate) => legal.has(candidate.uci));
  const finalMove = legal.has(result.bestMove) ? result.bestMove : null;
  if (maximum && finalMove) return finalMove;
  const pick = pickHumanMove(game.fen(), candidates, maximum ? 3200 : rating, style);
  return pick?.uci ?? finalMove;
}
