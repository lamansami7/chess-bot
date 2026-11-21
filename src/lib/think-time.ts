/**
 * How long a person would sit on a move before playing it.
 *
 * A constant pause is the loudest machine signal on the board: real players
 * answer a recapture in a second and chew on a sharp position for half a
 * minute. This only controls when the chosen move appears — the search itself
 * keeps its own fixed budget, so strength is untouched.
 *
 * The pause is capped under a second: waiting up to thirteen seconds for a
 * reply makes the board feel stalled, and the point of the bot is to practise,
 * not to watch a clock. Variety survives as a short spread (roughly a fifth of
 * a second to just over a second) rather than long silences.
 */
export type ThinkContext = {
  /** Position the move is played in. */
  fen: string;
  /** Moves leading to this position, oldest first. */
  played: { from: string; to: string; captured?: string }[];
  /** The move the engine settled on, in UCI. */
  move: string;
  rating: number;
};

const span = (min: number, max: number, random: () => number) => min + (max - min) * random();

export function humanThinkDelayMs({
  fen,
  played,
  move,
  rating,
  random = Math.random,
}: ThinkContext & { random?: () => number }): number {
  const last = played.at(-1);
  // Taking back on the square just captured on is the one move nobody thinks
  // about: the recapture is already chosen before the opponent lets go.
  const recapture = Boolean(last?.captured) && last!.to === move.slice(0, 2);

  const base = recapture
    ? span(150, 320, random)
    : fen.includes("+")
      ? // In check you have to look; this is the longest pause left.
        span(300, 650, random)
      : played.length < 6
        ? span(260, 600, random)
        : played.length < 20
          ? span(240, 620, random)
          : span(280, 700, random);

  // Weaker players move quickly, not because they are fast but because they
  // see less to think about.
  const pace = rating <= 1000 ? 0.8 : rating <= 1400 ? 0.9 : rating <= 2000 ? 1 : 1.05;
  return Math.round(Math.min(900, Math.max(150, base * pace)));
}
