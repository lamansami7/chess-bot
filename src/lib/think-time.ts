/**
 * How long a person would sit on a move before playing it.
 *
 * A constant pause is the loudest machine signal on the board: real players
 * answer a recapture in a second and chew on a sharp position for half a
 * minute. This only controls when the chosen move appears — the search itself
 * keeps its own fixed budget, so strength is untouched.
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
    ? span(700, 1500, random)
    : fen.includes("+")
      ? // In check you have to look; this is where people burn clock.
        span(2200, 5200, random)
      : played.length < 6
        ? span(2400, 5600, random)
        : played.length < 20
          ? span(3200, 8000, random)
          : span(4200, 13000, random);

  // Weaker players move quickly, not because they are fast but because they
  // see less to think about.
  const pace = rating <= 1000 ? 0.55 : rating <= 1400 ? 0.8 : rating <= 2000 ? 1 : 1.1;
  return Math.round(Math.min(15000, Math.max(600, base * pace)));
}
