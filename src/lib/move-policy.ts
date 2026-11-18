import type { Chess } from "chess.js";
import type { EngineResult } from "./engine";
import { pickHumanMove, type HumanStyle } from "./humanizer";
import type { HumanProbability } from "./maia";

/** Use Stockfish's final decision, not a provisional info line from an earlier iteration. */
export function selectEngineMove(
  game: Chess,
  result: EngineResult,
  maximum: boolean,
  rating: number,
  style: HumanStyle,
  humanProbabilities?: HumanProbability[],
): string | null {
  if (game.isGameOver()) return null;
  const legal = new Set(game.moves({ verbose: true }).map((move) => move.lan));
  const candidates = result.candidates.filter((candidate) => legal.has(candidate.uci));
  const finalMove = legal.has(result.bestMove) ? result.bestMove : null;
  if (maximum && finalMove) return finalMove;
  // The human tells (recaptures, no shuffling) need the recent move list.
  const history = game.history({ verbose: true }).map((move) => ({
    from: move.from,
    to: move.to,
    color: move.color,
    captured: move.captured,
  }));
  // Sampling inside the loss window still lands an 800-level bot on roughly 92%
  // accuracy, which no beginner reaches. Below 900 the bot sometimes never sees
  // the engine's top move at all, so its misses are real misses rather than
  // near-best alternatives.
  let pool = candidates;
  if (!maximum && rating <= 900 && candidates.length > 1 && Math.random() < 0.25) {
    const top = pool.filter((candidate) => candidate.uci === result.bestMove);
    const rest = pool.filter((candidate) => candidate.uci !== result.bestMove);
    if (top.length && rest.length) pool = rest;
  }
  const pick = pickHumanMove(
    game.fen(),
    pool,
    maximum ? 3200 : rating,
    style,
    Math.random,
    humanProbabilities,
    history,
  );
  return pick?.uci ?? finalMove;
}
