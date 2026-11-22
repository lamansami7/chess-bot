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

/**
 * Advantage, in centipawns, from which a second look for a mate is worth its
 * time. Below it the position is not decided and the probe cannot change the
 * move, which is what most positions in a real game are.
 */
export const MATE_PROBE_MIN_CP = 150;

/**
 * Whether to spend the short probe on this position.
 *
 * The probe used to run before the level's own search on every move, so every
 * move at seven of the eight levels paid its whole 250 ms budget even in a
 * completely quiet position — that was the delay a real game felt. It now runs
 * after that search, and only where a mate could still change the move: no mate
 * in the level's own candidate list, and the search saying the side to move is
 * clearly better. A level whose own search is already deeper than the probe
 * never probes at all.
 */
export function shouldProbeForMate(rating: number, result: EngineResult): boolean {
  if (!mateProbeOptions(rating)) return false;
  if (result.candidates.some((candidate) => candidate.mate !== null)) return false;
  const best = result.candidates[0];
  // An empty or unscored list is the one case where a second look is the only
  // information there is.
  if (!best || best.scoreCp === null) return true;
  return best.scoreCp >= MATE_PROBE_MIN_CP;
}

/**
 * The search used to finish a won position in the fewest moves.
 *
 * A level's own search is deliberately narrow: Beginner asks for ten lines,
 * Master and Grandmaster for five, all inside 750 ms. Proving a shorter mate
 * needs depth far more than it needs width, so in a decided position the same
 * engine is asked for a single line and given its whole budget in depth. That is
 * what proves the shorter conversion in an endgame where the level's own search
 * stops at a longer win. It only ever runs once the game is won, so it cannot
 * change how a level plays an undecided position.
 */
export const MATE_CONVERT_MIN_CP = 300;
/**
 * A mate this long is worth re-searching. A level's own wide search is what
 * reports it, and a wide search reports the first mate it happens to prove
 * rather than the shortest one: measured here, Beginner's four-ply search
 * announced mate in ten where the shortest is nine, and Grandmaster announced
 * mate in thirteen in the same position. A short mate (four or less) is left
 * alone, because re-proving it would cost a search for no shorter answer.
 */
export const MATE_CONVERT_MIN_MATE = 5;
export const MATE_CONVERT = { depth: 32, movetime: 1200 } as const;

/** Longest a level may report before it is re-searched for a shorter mate. */
function reportedMate(result: EngineResult): number | null {
  const mates = result.candidates
    .filter((candidate) => candidate.mate !== null && candidate.mate > 0)
    .map((candidate) => candidate.mate!);
  return mates.length ? Math.min(...mates) : null;
}

/** One-line search for the shortest mate in a decided position, if worth running. */
export function convertSearchOptions(
  result: EngineResult,
): { depth: number; movetime: number; multipv: number } | null {
  const mate = reportedMate(result);
  if (mate !== null) return mate >= MATE_CONVERT_MIN_MATE ? { ...MATE_CONVERT, multipv: 1 } : null;
  const score = result.candidates[0]?.scoreCp ?? null;
  if (score === null || score < MATE_CONVERT_MIN_CP) return null;
  return { ...MATE_CONVERT, multipv: 1 };
}

/**
 * The move the conversion search itself chose, if it can be played.
 *
 * That search is the deepest look the bot takes: one line, its whole budget in
 * depth, in a position it has already decided. Its first move is the plan the
 * deepest line follows, so it is the move that finishes the position. It used to
 * be read only for a mate distance, and a won position that did not yet have a
 * forced mate fell back to the level's own deliberately loose candidate list —
 * while the 1.2 s search that saw better was thrown away. Measured from a
 * queen-up middlegame, Club needed 57 moves to finish it that way.
 */
export function conversionMove(game: Chess, result: EngineResult | null): string | null {
  if (!result) return null;
  const legal = new Set(game.moves({ verbose: true }).map((move) => move.lan));
  return legal.has(result.bestMove) ? result.bestMove : null;
}

/** The shorter of two mates, so a re-search can only improve on what was found. */
export function shorterMate(a: Candidate | null, b: Candidate | null): Candidate | null {
  if (!a) return b;
  if (!b) return a;
  return b.mate! < a.mate! ? b : a;
}

/**
 * A won endgame is converted, not styled.
 *
 * With few pieces left and a large advantage the level's spread of acceptable
 * moves stops meaning anything: the loss window admits almost every legal move,
 * so a weak level can shuffle a won ending for thirty moves instead of finishing
 * it. Where the position is already decided the engine's own move is played at
 * every level — the same rule as mate, applied one move earlier.
 */
export const CONVERSION_CP = 250;
export const CONVERSION_PIECES = 8;

/** Few pieces on the board and a clear advantage: play the engine's move. */
export function isConversionEndgame(fen: string, result: EngineResult): boolean {
  const board = fen.split(" ")[0] ?? "";
  let pieces = 0;
  for (const square of board) if (/[pnbrq]/i.test(square)) pieces += 1;
  if (pieces > CONVERSION_PIECES) return false;
  const score = result.candidates[0]?.scoreCp ?? null;
  return score !== null && score >= CONVERSION_CP;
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
  // A decided endgame is finished with the engine's own move: the level's
  // variety is exactly what lets a won ending run on for move after move.
  if (isConversionEndgame(game.fen(), result)) return finalMove ?? candidates[0]?.uci ?? null;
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
