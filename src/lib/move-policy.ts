import { Chess } from "chess.js";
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

/**
 * The rating from which a level finishes a won game like a strong player.
 *
 * Below this the bot used to convert like a master: the extra mate probe and the
 * single-line conversion search run at every level, so a Beginner game was
 * decided early and cleaned up in twenty-something moves with 91% accuracy, while
 * real players of that rating average about 83% and routinely fail to convert at
 * all. Finishing a won game is a skill, and it is one the bottom of the ladder
 * should not have. Below 1400 nothing extra runs: the level plays what its own
 * shallow search and the human model give it, which is slower, looser and much
 * closer to how a game between two 800s actually ends.
 */
export const MATE_CONVERT_MIN_RATING = 1400;

/** Probe settings for this level, or null when its own search is already deeper. */
export function mateProbeOptions(
  rating: number,
): { depth: number; movetime: number; multipv: number } | null {
  if (rating < MATE_CONVERT_MIN_RATING) return null;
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
 * A level's own search is deliberately narrow: Beginner asks for twenty lines,
 * Master and Grandmaster for twelve, all inside the level's search budget
 * (searchMsFor). Proving a shorter mate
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
/**
 * A bare endgame gets a longer proof.
 *
 * A king and queen against a lone king is a forced mate in at most ten moves,
 * but proving the exact shortest line needs depth that the ordinary search does
 * not reach. Measured on the mate ladder, the 1.2 s search missed two of the
 * bare king-and-queen conversions at Master and one at Grandmaster; 3.2 s still
 * missed two and one; 9 s proves every one of them at both levels (14/14
 * positions each). Few pieces means few legal moves, so the extra time buys
 * depth rather than width, and it is only ever spent in a decided position with
 * at most three pieces besides the kings — the last few moves of a game that is
 * already won.
 *
 * The depth cap, not the clock, decides whether that proof finishes. At depth 72
 * the search spends 5.6–8.4 s of the 9 s budget on this machine, and under a
 * little load it ran out before proving anything: Beginner's e5 position and
 * Master's d5 position both came back with no mate at all. The same three bare
 * positions measured at depth 40 and 48 report the identical shortest mates as
 * depth 72 — mate in 9, 9 and 8 — in 1.1–2.9 s, while depth 32 is not enough
 * (mate in 11, 10 and 9). The longest bare-endgame mate is 16 moves, 31 plies,
 * so 48 still leaves room above the requirement and the clock stays a safety
 * net rather than the limit.
 */
export const MATE_CONVERT_BARE = { depth: 48, movetime: 9000 } as const;
/** Pieces besides the kings at which the longer proof is worth its time. */
export const MATE_CONVERT_BARE_PIECES = 3;

/** Pieces besides the kings left on the board. */
function pieceCount(fen: string): number {
  let pieces = 0;
  for (const square of fen.split(" ")[0] ?? "") if (/[pnbrq]/i.test(square)) pieces += 1;
  return pieces;
}

/** Material lead of the side to move, in centipawns of the usual piece values. */
function materialLead(fen: string): number {
  const values: Record<string, number> = { p: 100, n: 320, b: 330, r: 500, q: 900 };
  const [board = "", side = "w"] = fen.split(" ");
  let lead = 0;
  for (const piece of board) {
    const value = values[piece.toLowerCase()] ?? 0;
    if (!value) continue;
    lead += piece === piece.toUpperCase() ? value : -value;
  }
  return side === "w" ? lead : -lead;
}

/**
 * A rook or more up with at most three pieces left is won whatever the shallow
 * search says.
 *
 * The conversion search was unlocked by the level's own evaluation (300 cp), and
 * a bare king and queen against a lone king can sit under that: measured on the
 * mate ladder, Beginner's shallow search scored it below the gate, so the deep
 * proof never ran and the position came back with no mate at all while every
 * other level proved mate in nine. Material that lopsided does not need an
 * evaluation, so the budget is chosen from the board instead.
 */
export const MATE_CONVERT_BARE_LEAD = 400;

/**
 * Longest a level may report before it is re-searched for a shorter mate.
 *
 * Only a mate the board can actually play counts. A candidate can carry a mate
 * score while the move itself is not legal in this position — the search's own
 * bookkeeping, not a win — and reading that as "a short mate is already in
 * hand" skipped the deeper look entirely: measured on the mate ladder, that is
 * how Master and Grandmaster still played on in a bare king-and-queen ending.
 */
function reportedMateAny(result: EngineResult): number | null {
  const mates = result.candidates
    .filter((candidate) => candidate.mate !== null && candidate.mate > 0)
    .map((candidate) => candidate.mate!);
  return mates.length ? Math.min(...mates) : null;
}

function reportedMate(fen: string, result: EngineResult): number | null {
  const legal = new Set(new Chess(fen).moves({ verbose: true }).map((move) => move.lan));
  const mates = result.candidates
    .filter((candidate) => candidate.mate !== null && candidate.mate > 0)
    .filter((candidate) => legal.has(candidate.uci))
    .map((candidate) => candidate.mate!);
  return mates.length ? Math.min(...mates) : null;
}

/**
 * One-line search for the shortest mate in a decided position, if worth running.
 *
 * The board calls the fen-aware variant below; this one keeps the general 1.2 s
 * budget for callers that only have the engine's report.
 */
export function convertSearchOptions(
  result: EngineResult,
): { depth: number; movetime: number; multipv: number; fresh: boolean } | null {
  return convertSearchOptionsFor(null, result);
}

/** The same search, but bare endgames get the longer proof. */
export function convertSearchOptionsFor(
  fen: string | null,
  result: EngineResult,
  rating = 2800,
): { depth: number; movetime: number; multipv: number; fresh: boolean } | null {
  // Converting a win is a skill the bottom of the ladder does not have.
  if (rating < MATE_CONVERT_MIN_RATING) return null;
  const budget =
    fen !== null && pieceCount(fen) <= MATE_CONVERT_BARE_PIECES ? MATE_CONVERT_BARE : MATE_CONVERT;
  // The proof starts from an empty table: the level's own wide, shallow search
  // has just filled the hash, and in a bare endgame that is enough to stop the
  // deep search finding the mate at all (see AnalyzeOptions.fresh).
  const ask = { ...budget, multipv: 1, fresh: true };
  const mate = fen === null ? reportedMateAny(result) : reportedMate(fen, result);
  if (mate !== null) return mate >= MATE_CONVERT_MIN_MATE ? ask : null;
  // A mate the opponent is delivering is not a won position: nothing to convert.
  if (result.candidates.some((candidate) => candidate.mate !== null && candidate.mate < 0))
    return null;
  const score = result.candidates[0]?.scoreCp ?? null;
  // Nothing usable to go on — an empty list or a line without a score — is the
  // one case where the deeper search is the only information there is.
  if (!result.candidates.length || score === null) return ask;
  // A bare endgame this lopsided is decided by the material on the board, not by
  // a shallow evaluation that may not have seen it yet.
  const bare = fen !== null && pieceCount(fen) <= MATE_CONVERT_BARE_PIECES;
  if (bare && materialLead(fen) >= MATE_CONVERT_BARE_LEAD) return ask;
  if (score < MATE_CONVERT_MIN_CP) return null;
  return ask;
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

/**
 * A move the human model prefers that the level's own search never listed.
 *
 * Every level chooses from the lines its own search returned, and at low depth
 * that list is missing the move Maia-2 rates most likely for the rating more
 * often than the weighting alone suggests: measured on the human-likeness
 * positions, the model's first choice was absent from the candidate list 0%–12%
 * of the time depending on the level, and that absence — not the weighting — was
 * the ceiling on how often the bot could play the human move. The selector can
 * only choose a move it was given, so no amount of weight fixes this.
 *
 * The move is not played on the model's word alone. The caller verifies it with
 * one short search of that move alone, and the candidate is added only when the
 * position it leads to is inside the level's own loss window. A move that hangs
 * material is therefore refused exactly like any other, and a deliberate slip
 * still outranks it, so the level's character does not change.
 */
export const HUMAN_RESCUE_MIN_P = 0.25;

/**
 * How much of a decided position's advantage the model may give back.
 *
 * A won endgame is finished by the deep search's own move, and in games that is
 * the largest single reason a move is not the one Maia ranks first for the
 * rating: measured over one Club game (74 moves, Maia's pick available on every
 * move), 10 of the 21 moves that were not her first choice came from this
 * branch, and 17 of the 21 were moves Maia rates below 30% of her own top pick —
 * engine conversions, not close calls. The deep search still decides whether the
 * position is won and finds the mate; the model only chooses *which* winning
 * move to play, and only among moves that give back at most this much.
 *
 * Forty was too tight to matter: at Beginner through Advanced, 172 of the 782
 * moves that were not the model's first choice still came from this branch,
 * because the level's shallow list usually holds only one move this close to its
 * best. Sixty still left Beginner's measured top1 at 73% with the model's pick
 * available on 94% of its moves, because a won position is where the shallow
 * list's scores scatter widest and only one or two lines sit within 60 cp of the
 * best. A hundred and twenty covers the ordinary winning alternative in a won
 * endgame — every move inside that band is still winning — while a move that
 * actually hands material back stays excluded.
 */
export const DECIDED_HUMAN_SLACK = 120;

/**
 * The model's favourite among the moves that keep a decided position won.
 *
 * Null when there is nothing to choose between (a single move inside the slack,
 * or no usable scores), so the caller keeps the deep search's own move.
 */
export function winningHumanMove(
  game: Chess,
  result: EngineResult,
  probabilities: HumanProbability[],
  rating: number,
  style: HumanStyle = "balanced",
): string | null {
  const legal = new Set(game.moves({ verbose: true }).map((move) => move.lan));
  const candidates = result.candidates.filter((candidate) => legal.has(candidate.uci));
  const best = candidates[0];
  if (!best || best.scoreCp === null || best.mate !== null) return null;
  const kept = candidates.filter(
    (candidate) =>
      candidate.mate === null &&
      candidate.scoreCp !== null &&
      best.scoreCp! - candidate.scoreCp <= DECIDED_HUMAN_SLACK,
  );
  if (kept.length < 2) return null;
  const history = game.history({ verbose: true }).map((move) => ({
    from: move.from,
    to: move.to,
    color: move.color,
    captured: move.captured,
  }));
  const pick = pickHumanMove(
    game.fen(),
    kept,
    rating,
    style,
    Math.random,
    probabilities,
    history,
    false,
  );
  return pick?.uci ?? null;
}

/**
 * The model's favourite among the moves that deliver the shortest mate found.
 *
 * Several moves usually mate in the same number of moves, and which one an
 * engine lists first says nothing about which one a person would play. The
 * distance is fixed by the caller, so this can never lengthen the mate.
 */
export function humanMateChoice(
  game: Chess,
  candidates: Candidate[],
  probabilities: HumanProbability[],
  distance: number,
): string | null {
  const legal = new Set(game.moves({ verbose: true }).map((move) => move.lan));
  const rated = new Map(
    probabilities.filter((entry) => Number.isFinite(entry.p)).map((entry) => [entry.uci, entry.p]),
  );
  const mates = candidates.filter(
    (candidate) => candidate.mate === distance && legal.has(candidate.uci),
  );
  if (mates.length < 2) return null;
  let best: Candidate | null = null;
  let bestP = -1;
  for (const candidate of mates) {
    const p = rated.get(candidate.uci);
    // A partial prediction cannot rank the moves it never scored.
    if (p === undefined) return null;
    if (p > bestP) {
      bestP = p;
      best = candidate;
    }
  }
  return best?.uci ?? null;
}

export function unlistedHumanMove(
  game: Chess,
  result: EngineResult,
  probabilities: HumanProbability[],
): string | null {
  const legal = new Set(game.moves({ verbose: true }).map((move) => move.lan));
  const listed = new Set(result.candidates.map((candidate) => candidate.uci));
  const rated = new Map(
    probabilities.filter((entry) => Number.isFinite(entry.p)).map((entry) => [entry.uci, entry.p]),
  );
  // A partial prediction says nothing about the moves it left out, so it cannot
  // be the reason to play one of them: the model only leads when it scored every
  // candidate the level's search returned, exactly as the selector requires.
  if (!result.candidates.length || !result.candidates.every((c) => rated.has(c.uci))) return null;
  const best = probabilities
    .filter((entry) => Number.isFinite(entry.p) && legal.has(entry.uci))
    .sort((a, b) => b.p - a.p)[0];
  if (!best || listed.has(best.uci) || best.p < HUMAN_RESCUE_MIN_P) return null;
  return best.uci;
}

/** Whether a move, once verified, is inside this level's own loss window. */
export function withinLevelWindow(lossCp: number, rating: number): boolean {
  return lossCp <= ratingParams(rating).window;
}

/**
 * The rescued move as an extra candidate, or null when there is nothing to add.
 *
 * `verify` returns the score for the side to move after playing `uci`, or null
 * when it could not be established (a mate line, or no answer). The comparison
 * is against the level's own best score, so the rescued move is held to exactly
 * the standard its other candidates were.
 */
export async function rescuedCandidate(
  game: Chess,
  result: EngineResult,
  probabilities: HumanProbability[],
  rating: number,
  verify: (uci: string) => Promise<number | null>,
): Promise<Candidate | null> {
  const uci = unlistedHumanMove(game, result, probabilities);
  const best = result.candidates[0];
  if (!uci || !best || best.mate !== null || best.scoreCp === null) return null;
  const score = await verify(uci);
  if (score === null) return null;
  if (!withinLevelWindow(best.scoreCp - score, rating)) return null;
  return {
    uci,
    pv: [uci],
    scoreCp: score,
    mate: null,
    depth: best.depth,
    multipv: result.candidates.length + 1,
  };
}

/** Use the engine's final decision, not a provisional info line from an earlier iteration. */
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
  if (mate)
    return humanMateChoice(game, candidates, humanProbabilities ?? [], mate.mate!) ?? mate.uci;
  if (maximum && finalMove) return finalMove;
  // A decided endgame is finished with a winning move, not a shuffling one. The
  // model picks among the moves that keep the win; the deep conversion search
  // still supplies the plan when nothing else is close to it.
  if (rating >= MATE_CONVERT_MIN_RATING && isConversionEndgame(game.fen(), result))
    return (
      winningHumanMove(game, result, humanProbabilities ?? [], rating) ??
      finalMove ??
      candidates[0]?.uci ??
      null
    );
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
