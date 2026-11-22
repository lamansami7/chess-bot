import type { Chess } from "chess.js";
import type { Candidate, EngineResult } from "./engine";
import { pickHumanMove, ratingParams, type HumanStyle } from "./humanizer";
import type { HumanProbability } from "./maia";

/**
 * The shortest forced mate the search reported for a legal move, if any.
 *
 * A mate score outranks every centipawn line, so when one exists it is already
 * the engine's first candidate; taking the smallest distance across the list
 * means no level plays a longer mate than its own search can see.
 */
export function shortestMate(game: Chess, result: EngineResult): Candidate | null {
  const legal = new Set(game.moves({ verbose: true }).map((move) => move.lan));
  const mates = result.candidates
    .filter(
      (candidate) => candidate.mate !== null && candidate.mate > 0 && legal.has(candidate.uci),
    )
    .sort((a, b) => a.mate! - b.mate!);
  return mates[0] ?? null;
}

/**
 * A short fixed search that runs before a shallow level's own search.
 *
 * A level's depth is what makes it weak: Beginner looks four plies ahead, so a
 * mate that is seven plies away is simply not in its candidate list and it can
 * play on instead of finishing. Measured on forced mates, Club's five-ply
 * search found a mate in five in one run and missed it in the next. This probe
 * is deliberately shallow enough to stay fast (tens of milliseconds) and deep
 * enough to prove a mate in four or five at every level.
 */
export const MATE_PROBE = { depth: 9, movetime: 250 } as const;

/** Probe settings for this level, or null when its own search is already deeper. */
export function mateProbeOptions(
  rating: number,
): { depth: number; movetime: number; multipv: number } | null {
  return ratingParams(rating).depth < MATE_PROBE.depth
    ? { depth: MATE_PROBE.depth, movetime: MATE_PROBE.movetime, multipv: 2 }
    : null;
}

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
  // Delivering mate is never left to style, rating or variety: every level
  // plays the fastest mate its search found, in maximum mode too.
  const mate = shortestMate(game, result);
  if (mate) return mate.uci;
  if (maximum && finalMove) return finalMove;
  // The human tells (recaptures, no shuffling) need the recent move list.
  const history = game.history({ verbose: true }).map((move) => ({
    from: move.from,
    to: move.to,
    color: move.color,
    captured: move.captured,
  }));
  const pick = pickHumanMove(
    game.fen(),
    candidates,
    maximum ? 3200 : rating,
    style,
    Math.random,
    humanProbabilities,
    history,
  );
  return pick?.uci ?? finalMove;
}
