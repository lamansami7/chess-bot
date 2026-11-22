import { Chess } from "chess.js";

/**
 * How long a person would sit on a move before playing it.
 *
 * This only controls when the chosen move appears — the search itself keeps its
 * own fixed budget, so strength is untouched. Play should feel immediate rather
 * than deliberate: at the weaker levels the search finishes in a few
 * milliseconds, so this pause used to be the whole of the bot's response time.
 *
 * Two rules keep it short. A mating move is not something anyone hesitates
 * over, so checkmate lands with no pause at all. Everything else keeps a small
 * spread (well under a third of a second) so replies still vary by position
 * instead of appearing on a metronome: a recapture is quickest, a check and a
 * late-game position the slowest.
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

/**
 * The value of `promise`, or `undefined` once `ms` have passed.
 *
 * A reply may only ever be held up by the search, which is bounded by its own
 * budget. Anything that runs beside it — the human-move model — gets a short
 * grace past that budget and is ignored rather than waited on when it is slower,
 * because it is a preference on top of the engine's choice, not the choice.
 */
export function withinDeadline<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    const settle = (value: T | undefined) => {
      clearTimeout(timer);
      resolve(value);
    };
    void promise.then(settle, () => settle(undefined));
  });
}

/** True when the move ends the game by checkmate. */
function isMatingMove(fen: string, move: string): boolean {
  try {
    const game = new Chess(fen);
    game.move({ from: move.slice(0, 2), to: move.slice(2, 4), promotion: move[4] || "q" });
    return game.isCheckmate();
  } catch {
    return false;
  }
}

export function humanThinkDelayMs({
  fen,
  played,
  move,
  rating,
  random = Math.random,
}: ThinkContext & { random?: () => number }): number {
  // The fastest possible reply is the one that ends the game: mate is played
  // the moment it is chosen.
  if (isMatingMove(fen, move)) return 0;

  const last = played.at(-1);
  // Taking back on the square just captured on is the one move nobody thinks
  // about: the recapture is already chosen before the opponent lets go.
  const recapture = Boolean(last?.captured) && last!.to === move.slice(0, 2);

  const base = recapture
    ? span(60, 140, random)
    : fen.includes("+")
      ? // In check you have to look; this is the longest pause left.
        span(120, 260, random)
      : played.length < 6
        ? span(110, 240, random)
        : played.length < 20
          ? span(90, 230, random)
          : span(100, 260, random);

  // Weaker players move quickly, not because they are fast but because they
  // see less to think about.
  const pace = rating <= 1000 ? 0.8 : rating <= 1400 ? 0.9 : rating <= 2000 ? 1 : 1.05;
  return Math.round(Math.min(320, Math.max(50, base * pace)));
}
