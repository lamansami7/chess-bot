// Heuristic human-style selection from Stockfish candidates. These weights are
// not trained on human games and do not predict a player's actual moves.
// Search scores, a level-dependent loss window and a level-scaled candidate list
// remain the primary guardrails.

import { Chess } from "chess.js";
import type { Candidate } from "./engine";
import { openingPreference } from "./opening-prior";
import type { HumanProbability } from "./maia";

export type HumanStyle = "balanced" | "aggressive" | "solid" | "tricky";

export type MoveQuality = "Best" | "Good" | "Inaccuracy" | "Mistake";

export type HumanPick = {
  uci: string;
  san: string;
  reason: string;
  quality: MoveQuality;
  /** How many centipawns worse than the engine's best move (0 = best). */
  lossCp: number;
};

// How hard the human model pulls the choice towards the moves people actually
// play. At 1 the model nudges the engine's ranking; a higher power makes Maia's
// ordering dominate inside the level's loss window, which is what makes the
// *choice* human rather than merely weak. Tuned against
// scripts/human-likeness.mjs, which scores every level's moves with Maia.
//
// The first twenty plies used to run at 1.5 so the curated opening preference
// could lead there, Maia-2's raw opening picks being noisier than its
// middlegame ones. Measured over 25 positions and 500 moves per level, that left
// the chosen move at 77% to 93% of the probability Maia gives its own first
// choice in the same position. At ten the same run reads 87% to 98%: the model
// now leads from the first move and the curated preference only breaks ties
// inside its ordering.
//
// Ten to twenty-four is where it stops being a nudge. At ten the non-model
// terms could still overturn the model inside its own window: a 1.5x style
// bonus or a 1.8x recapture bonus beats a probability ratio of 1.04, which is
// exactly the sort of near-tie the model exists to settle. At twenty-four the
// model's ordering survives those multipliers unless the two moves are within
// about 2% of each other, so the human tells now decide only what the model
// rates as a tie. Measured over the same 25 positions and 500 moves per level,
// `top1` rose 4 to 9 points at six of the eight levels and the chosen move moved
// from 95.0% of Maia's ceiling to 96.1% on average; per-move accuracy fell by a
// point at five levels and rose at one, which is what letting a human policy
// lead costs.
//
// A higher power alone cannot close the rest: the selector can only choose a
// move the level's search returned, and at low depth the model's first choice is
// sometimes not in that list at all. scripts/human-likeness.mjs reports that
// share as `reach`, and the board now rescues the missing move with one short
// verification search (see move-policy.ts) rather than by weighting harder.
//
// Twenty-four was measured on isolated positions, where the model's first choice
// is nearly always in the list (reach 96%-100%). In whole games
// (scripts/played-games.mjs, five games per level) it is not: the same run had
// reach at 92%-97% for the four lowest levels but only 64%-77% of their moves
// came out as the model's first choice, so up to 31 points were lost with the
// right move sitting in the list. The loss is the other terms in the weight: a
// style bonus of 1.5x or a loss term of exp(-100/145) = 0.5 still beats a
// probability ratio of 0.9 raised to 24, which is 0.08. At sixty-four the same
// ratio weighs 0.0012 and only true ties (within about 1%) are settled by the
// style and history terms, which is what those terms are for.
//
// Sixty-four still left a measurable tail: in the same five games per level, 81
// of Master's 125 moves that were not the model's first choice had that move in
// the candidate list, i.e. the weights still overturned it. The cause is that the
// human weight is the only term that can fall below one for the *chosen* move: a
// history penalty of 0.25 on the model's pick against a style bonus of 1.5 on its
// rival flips a 5% probability gap at sixty-four. At two hundred and fifty-six a
// 5% gap costs a rival sixty times its own weight, so only genuine near-ties (a
// gap under about half a percent) are still decided by the tells.
//
// Two hundred and fifty-six maximised agreement with the model's first choice,
// and that turned out to be the wrong target. Maia's top move carries only about
// 57%-60% of its probability mass at these ratings, so a policy that always
// takes it is *more* repeatable than the people the model was trained on: over
// five games per level the board played Maia's first choice 84% of the time
// where its own ceiling is 57%. That is also what kept the accuracy ladder above
// a real player's — half of every level's moves lost nothing at all, and the rest
// were either that same best move or an outright slip, with almost nothing in
// between. People make small mistakes constantly; a bot that is either perfect
// or blundering is the shape players notice.
//
// So the power is now a level setting (`policyPower` in ANCHORS): near the
// model's own distribution at the bottom of the ladder, where a beginner really
// does flip between two or three ideas, and steep enough at Master and
// Grandmaster that a strong player still plays the best-looking move almost
// every time. Sampling from the model rather than its argmax is what puts graded
// inaccuracies back into the move list.

// How hard the same model pulls the *deliberate error* towards the mistakes
// this rating actually makes.
//
// A slip is drawn from the legal moves the level's own search never ranked, and
// those moves used to be weighted by Maia's probability linearly. That made the
// slip human in frequency but not in shape: at Improver, where one move in nine
// is an intentional error, the slot was often filled by a move Maia rates at a
// fraction of a percent, which is not what an 1000 player does. The exponent
// stays near or below the selection power: a slip must still be a mistake, so
// among unranked moves the model only decides *which* mistake, not whether to
// make one.
const SLIP_POLICY_POWER = 3;
export const STYLE_INFO: Record<HumanStyle, { label: string; blurb: string }> = {
  balanced: { label: "Balanced", blurb: "Natural, all-round play" },
  aggressive: { label: "Aggressive", blurb: "Tactical — captures, checks, sacrifices" },
  solid: { label: "Solid", blurb: "Positional — develops, stays safe" },
  tricky: { label: "Tricky", blurb: "Creates complications and problems" },
};

export const RATING_PRESETS = [
  { rating: 800, label: "Beginner" },
  { rating: 1000, label: "Improver" },
  { rating: 1200, label: "Club" },
  { rating: 1400, label: "Skilled" },
  { rating: 1600, label: "Advanced" },
  { rating: 2000, label: "Expert" },
  { rating: 2400, label: "Master" },
  { rating: 2800, label: "Grandmaster" },
] as const;

const PIECE_VALUE: Record<string, number> = {
  p: 100,
  n: 320,
  b: 330,
  r: 500,
  q: 900,
  k: 0,
};

const PIECE_NAME: Record<string, string> = {
  p: "pawn",
  n: "knight",
  b: "bishop",
  r: "rook",
  q: "queen",
  k: "king",
};

// Squares a piece starts on, used to spot opening retreats.
const PIECE_HOME: Record<"w" | "b", Partial<Record<string, string[]>>> = {
  w: { n: ["b1", "g1"], b: ["c1", "f1"], r: ["a1", "h1"], q: ["d1"] },
  b: { n: ["b8", "g8"], b: ["c8", "f8"], r: ["a8", "h8"], q: ["d8"] },
};

export type LevelParams = {
  /** Softmax temperature in centipawns: higher = flatter, more varied choice. */
  temperature: number;
  /** How many centipawns worse than the best move a candidate may be. */
  window: number;
  /** Engine lines to request; a wider list exposes human-ish alternatives. */
  multipv: number;
  /** Search depth cap in plies; weaker players look less far ahead. */
  depth: number;
  /** Chance per move of an outright error instead of a slightly worse move. */
  slipChance: number;
  /**
   * How sharply the model's probability ordering is followed. 1 samples the
   * model's own distribution (as unpredictable as the people it learned from);
   * a large power always takes its first choice (far more predictable than
   * they are).
   */
  policyPower: number;
};

/** Recent moves, oldest first, used for the history-dependent human tells. */
export type MoveRecord = {
  from: string;
  to: string;
  color: "w" | "b";
  captured?: string | undefined;
};

// Anchors for interpolation: rating → search width, depth and choice spread.
//
// A weak human is not a strong engine picking a worse move from its top five:
// they never consider several of those moves at all, and they do not calculate
// far enough to see the reply. Requesting a wider, shallower search at the low
// end — with a softer loss window and sampling temperature — is what makes weak
// levels produce the loose but plausible moves people actually play. Tuned by
// hand, not measured against human games.
//
// The line counts below are wide on purpose. A shallow search's ten lines are a
// shortlist, not the human range: measured on the human-likeness positions, the
// move Maia-2 rates most likely for the rating was missing from a ten-line list
// 8%-12% of the time, and a move that is never returned can never be played. At
// 20/16/16/12 lines for the four lowest levels that share falls to roughly zero
// (`reach` 100% at Beginner through Skilled in the shipped run), and the extra
// lines cost no accuracy once the model leads and the loss window still filters
// them.
//
// A weak player is also not merely "the same engine with more noise": every
// dozen moves or so they make a genuine error. `slipChance` models that, and it
// is concentrated at the bottom of the ladder — Grandmaster never slips.
//
// A beginner's defining trait is the outright error, and its shape is a piece
// left hanging, so a slip is weighted towards the move that leaves itself
// undefended rather than an aimless shuffle. Beginner used to slip on roughly
// one move in four at depth four with a 400-centipawn window. That lost games it
// should not have: in a reported game it opened 1.a3, 2.Ra2, 4.b4 and then paid
// for the loose style with 8.Nxc7+ and 21.Rxd6+, checks that each dropped a
// piece, and was mated. The level is meant to be the easiest, not a gift: it now
// looks two plies deeper, keeps the same ten lines, cuts its error rate from 0.24
// to 0.07 and narrows the window to 280, which leaves the loose feel and the
// occasional gift while stopping the string of free pieces. On the human-likeness
// harness that moved Beginner from 86% to 94% per-move accuracy with moves losing
// over a pawn down from 14% to 4%; in five self-play games accuracy went from 85%
// to 90% and its slip rate from 19% to 7%. Improver already sat just above it, so the
// bottom two levels are close in strength; every other anchor is untouched.
// Accuracy, not just strength, is what the error model sets. Measured with the
// Lichess-style formula on real Chess.com games, people average about 83% under
// 800, 86% at 800-1200, 88% at 1200-1800 and 90%+ above — a ladder that climbs
// about one point per hundred rating points. The bot's ladder was inverted: with
// the error branch at 4%-7% at the bottom it scored 91.4% at Beginner, higher
// than its Grandmaster, because playing Maia's most likely move over and over is
// cleaner than a real 800 player's game. Widening the window alone cannot fix
// that — the move Maia ranks first at 800 is still a sound move — so the bottom
// of the ladder now makes the errors a person of that rating actually makes,
// more often, while the window widening below lets the model's own move through
// instead of being replaced by an engine move.
//
// `policyPower` follows the same idea: it is the exponent on the model's
// probability, so it sets how far the choice spreads beyond its first pick. The
// ladder runs from sampling the model almost literally at Beginner to taking its
// first choice at Master and Grandmaster. `slipChance` is rebalanced against it —
// a looser policy already produces the small and middle-sized errors a person of
// that rating makes, so the outright-error branch no longer has to carry the
// whole difference between the levels.
const ANCHORS = [
  {
    rating: 800,
    temperature: 145,
    window: 280,
    multipv: 20,
    depth: 6,
    slipChance: 0.16,
    policyPower: 1.5,
  },
  {
    rating: 1000,
    temperature: 140,
    window: 295,
    multipv: 16,
    depth: 5,
    slipChance: 0.05,
    policyPower: 4,
  },
  {
    rating: 1200,
    temperature: 80,
    window: 190,
    multipv: 16,
    depth: 5,
    slipChance: 0.02,
    policyPower: 8,
  },
  {
    rating: 1600,
    temperature: 55,
    window: 130,
    multipv: 16,
    depth: 7,
    slipChance: 0.006,
    policyPower: 40,
  },
  // The top of the ladder used to ask for five lines. In games the model's
  // first choice was then missing from the list 18%-24% of the time at Master
  // and Grandmaster, and there it *was* the shortfall (reach 76%, top1 77%).
  // Nine lines lifted reach to 89%-91% but left the window as the binding
  // constraint: at Grandmaster a 25 cp window refuses any move the model likes
  // that the search rates 26 cp worse, which in a balanced endgame is most of
  // them — measured top1 stayed at 73% while reach rose. Twelve lines and a
  // window wide enough to hold the model's own first choice (40 cp at 2800, 60
  // at 2400) let the weight, not the filter, decide.
  //
  // The strong half of the ladder then played looser than it needed to: on the
  // accuracy sweep Expert gave away more than 50 cp on 17% of its moves and
  // Master on 5%, which in a real game reads as the bot handing over a piece it
  // had just won. Narrowing the window and cooling the temperature (Expert 95→65
  // cp and 38→24, Master 80→60 and 20→14, Grandmaster 45→40) together with the
  // longer, deeper search (searchMsFor) took Expert from 90.0% to 93.3% per-move
  // accuracy, mean loss 27→18 cp and inaccuracies 17%→8%; Master went 93.7% to
  // 95.4% with mean loss 16→12 cp. The human model still chooses the move, so
  // the play stays varied rather than engine-identical — even now the engine's
  // top move is played 29% of the time at Expert and 42% at Master, against the
  // 57%-60% ceiling Maia itself puts on its own first choice.
  {
    rating: 2000,
    temperature: 24,
    window: 65,
    multipv: 12,
    // The two top levels now look deeper as well as longer: their search budget
    // grew (searchMsFor), so the depth cap had to stop binding before the clock.
    depth: 12,
    slipChance: 0.003,
    policyPower: 160,
  },
  {
    rating: 2400,
    temperature: 14,
    window: 60,
    multipv: 12,
    depth: 16,
    slipChance: 0.001,
    policyPower: 256,
  },
  {
    rating: 2800,
    temperature: 9,
    window: 40,
    multipv: 12,
    depth: 64,
    slipChance: 0,
    policyPower: 256,
  },
] as const;

/**
 * How long a level's own search may run, in milliseconds.
 *
 * The search is the part of a move that buys strength; the human model is what
 * makes the choice human. A single fixed budget therefore pinned every level to
 * the same amount of information: Master and Grandmaster were given 750 ms for
 * twelve lines, which in a middlegame is about a dozen plies, nowhere near the
 * depth caps their labels ask for. The budget now climbs with the rating, so the
 * strong levels get the deeper look they promise while the selection weights —
 * temperature, window, policy power and slip chance — stay exactly as they were.
 * The weak levels finish their shallow search long before the clock, so their
 * play does not change.
 */
export function searchMsFor(rating: number): number {
  const r = Math.min(2800, Math.max(800, rating));
  if (r <= 1200) return 750;
  return Math.round(750 + ((r - 1200) / 1600) * 1750);
}

export function ratingParams(rating: number): LevelParams {
  const r = Math.min(2800, Math.max(800, rating));
  for (let i = 0; i < ANCHORS.length - 1; i++) {
    const lo = ANCHORS[i]!;
    const hi = ANCHORS[i + 1]!;
    if (r >= lo.rating && r <= hi.rating) {
      const f = (r - lo.rating) / (hi.rating - lo.rating);
      return {
        temperature: lo.temperature + (hi.temperature - lo.temperature) * f,
        window: lo.window + (hi.window - lo.window) * f,
        multipv: Math.round(lo.multipv + (hi.multipv - lo.multipv) * f),
        depth: Math.round(lo.depth + (hi.depth - lo.depth) * f),
        slipChance: lo.slipChance + (hi.slipChance - lo.slipChance) * f,
        // Geometric, not linear: the power is a multiplier on a probability
        // ratio, so halfway between 4 and 18 should be 8.5 rather than 11.
        policyPower: Math.exp(
          Math.log(lo.policyPower) + (Math.log(hi.policyPower) - Math.log(lo.policyPower)) * f,
        ),
      };
    }
  }
  const last = ANCHORS[ANCHORS.length - 1]!;
  return {
    temperature: last.temperature,
    window: last.window,
    multipv: last.multipv,
    depth: last.depth,
    slipChance: last.slipChance,
    policyPower: last.policyPower,
  };
}

/** Comparable score for a candidate (side-to-move perspective, cp units). */
function scoreOf(c: Candidate): number {
  if (c.mate !== null) return c.mate > 0 ? 20000 - c.mate * 100 : -20000 - c.mate * 100;
  return c.scoreCp ?? 0;
}

type MoveInfo = {
  san: string;
  from: string;
  to: string;
  piece: string;
  captured: string | undefined;
  isCheck: boolean;
  isMate: boolean;
  isCastle: boolean;
  isPromotion: boolean;
  moveNumber: number;
  isHigherValueCapture: boolean;
  isDevelopment: boolean;
  isCentralPawn: boolean;
  isEarlyQueenMove: boolean;
  isUndefendedUnderAttack: boolean;
  isProphylacticKingMove: boolean;
  isOpeningRetreat: boolean;
  isBackRankRetreat: boolean;
  isEarlyRookLift: boolean;
  promotion: string | undefined;
};

function inspectMove(fen: string, uci: string): MoveInfo | null {
  try {
    const g = new Chess(fen);
    const wasInCheck = g.inCheck();
    const m = g.move({
      from: uci.slice(0, 2),
      to: uci.slice(2, 4),
      promotion: uci[4] || "q",
    });
    const captured = m.captured;
    const moverValue = PIECE_VALUE[m.piece] ?? 0;
    const capturedValue = captured ? (PIECE_VALUE[captured] ?? 0) : 0;
    // Use the position before the move: chess.js increments the full-move
    // number after Black moves, which otherwise skews the opening boundary.
    const moveNumber = Number(fen.split(" ")[5] ?? 1);
    const homeRank = m.color === "w" ? "1" : "8";
    const isDevelopment =
      (m.piece === "n" && ["b", "g"].some((file) => m.from === `${file}${homeRank}`)) ||
      (m.piece === "b" && ["c", "f"].some((file) => m.from === `${file}${homeRank}`));
    const opponent = m.color === "w" ? "b" : "w";
    const isCastle = m.flags.includes("k") || m.flags.includes("q");
    const homeSquares = PIECE_HOME[m.color][m.piece] ?? [];
    // Humans rarely spend a tempo on a king move once they have castled (or
    // cannot castle) unless it wins something; engines do it constantly.
    const isProphylacticKingMove = m.piece === "k" && !isCastle && !captured && !wasInCheck;
    // Retreating a piece that already left its home square, without a capture
    // or check, is a quiet move weaker humans rarely choose in the opening.
    const isOpeningRetreat =
      ["n", "b", "r", "q"].includes(m.piece) &&
      !captured &&
      !m.san.includes("+") &&
      !homeSquares.includes(m.from);
    const backRank = m.color === "w" ? "1" : "8";
    // A knight or bishop drifting back to its own first rank after the opening
    // has started is the "take that back" move weak players avoid.
    const isBackRankRetreat =
      (m.piece === "n" || m.piece === "b") && m.to[1] === backRank && !captured && moveNumber > 8;
    // Rook lifts to the fourth, fifth or sixth rank are a strong player's idea;
    // below Expert level they read as a piece wandering with no plan.
    const isEarlyRookLift =
      m.piece === "r" &&
      !isCastle &&
      !captured &&
      moveNumber <= 14 &&
      ["4", "5", "6"].includes(m.to[1] ?? "");
    return {
      san: m.san,
      from: m.from,
      to: m.to,
      piece: m.piece,
      captured,
      isCheck: m.san.includes("+"),
      isMate: m.san.includes("#"),
      isCastle,
      isPromotion: m.flags.includes("p"),
      promotion: m.promotion,
      moveNumber: Number.isFinite(moveNumber) ? moveNumber : 1,
      isHigherValueCapture: !!captured && moverValue > capturedValue + 50,
      isDevelopment,
      isCentralPawn: m.piece === "p" && ["d4", "e4", "d5", "e5"].includes(m.to),
      isEarlyQueenMove: m.piece === "q" && moveNumber <= 8,
      isUndefendedUnderAttack:
        m.piece !== "k" && g.isAttacked(m.to, opponent) && !g.isAttacked(m.to, m.color),
      isProphylacticKingMove,
      isOpeningRetreat,
      isBackRankRetreat,
      isEarlyRookLift,
    };
  } catch {
    return null;
  }
}

function styleMultiplier(info: MoveInfo, style: HumanStyle): number {
  const {
    piece,
    captured,
    isCheck,
    isCastle,
    isPromotion,
    moveNumber,
    isHigherValueCapture,
    isProphylacticKingMove,
  } = info;
  let w = 1;
  // Modest positional preferences only; engine evaluations and the rating
  // window still dominate. A square being attacked is not proof of a blunder.
  if (moveNumber <= 12 && info.isDevelopment) w *= 1.5;
  if (moveNumber <= 12 && info.isCentralPawn) w *= 1.2;
  if (moveNumber <= 12 && isCastle) w *= 1.45;
  if (info.isEarlyQueenMove && !isCheck && !captured) w *= 0.8;
  if (info.isUndefendedUnderAttack) w *= 0.7;
  if (isPromotion) w *= 1.3;
  if (moveNumber <= 15 && isProphylacticKingMove) w *= 0.5;
  if (moveNumber <= 12 && info.isOpeningRetreat) w *= 0.8;
  if (info.isBackRankRetreat) w *= 0.45;
  if (info.isEarlyRookLift) w *= 0.45;

  switch (style) {
    case "aggressive":
      if (captured) w *= 1.7;
      if (isCheck) w *= 1.6;
      if (isHigherValueCapture) w *= 1.5;
      if (piece === "p") w *= 1.25;
      break;
    case "solid":
      if (!captured && !isCheck) w *= 1.35;
      if (isCastle) w *= 1.6;
      if (captured) w *= 0.65;
      if (isCheck) w *= 0.8;
      if (piece === "p") w *= 1.1;
      break;
    case "tricky":
      if (isCheck) w *= 1.5;
      if (captured) w *= 1.25;
      if (piece === "p") w *= 1.3;
      if (!captured && !isCheck) w *= 0.9;
      break;
    case "balanced":
    default:
      break;
  }
  return w;
}

/** Plain-language explanation of why a move makes sense, like a human coach. */
export function explainMove(fen: string, uci: string): string {
  const info = inspectMove(fen, uci);
  if (!info) return "A natural move in this position.";
  const { piece, captured, isCheck, isMate, isCastle, isPromotion, isDevelopment, promotion } =
    info;
  const pieceName = PIECE_NAME[piece] ?? "piece";

  if (isMate) return "Checkmate — game over.";
  if (isCastle) {
    return uci.slice(2, 4) === "g1" || uci.slice(2, 4) === "g8"
      ? "Castles kingside to safety."
      : "Castles queenside to safety.";
  }
  if (isPromotion) return `Promotes to a ${PIECE_NAME[promotion ?? "q"]}.`;
  if (captured && isCheck) return `Captures a ${PIECE_NAME[captured]} with check.`;
  if (captured) return `Captures a ${PIECE_NAME[captured]}.`;
  if (isCheck) return "Checks the king.";
  if (isDevelopment) return `Develops the ${pieceName}.`;
  if (piece === "p") {
    const fromRank = uci[1];
    const isDoublePush =
      (fen.split(" ")[1] === "w" && fromRank === "2") ||
      (fen.split(" ")[1] === "b" && fromRank === "7");
    return isDoublePush
      ? "Fights for the center with a pawn push."
      : "Pushes the pawn to gain space.";
  }
  if (piece === "k") return "Moves the king.";
  return `Moves the ${pieceName}.`;
}

export function qualityOf(lossCp: number): MoveQuality {
  if (lossCp <= 10) return "Best";
  if (lossCp <= 40) return "Good";
  if (lossCp <= 100) return "Inaccuracy";
  return "Mistake";
}

/**
 * Human tells that need the recent move list: people do not undo their own last
 * move, do not send a developed piece back home without a reason, and almost
 * always take back on the square they were just hit on.
 *
 * These are hand-written rules of thumb, not measured frequencies.
 */
function historyMultiplier(
  from: string,
  to: string,
  info: MoveInfo | null,
  sideToMove: "w" | "b",
  history: MoveRecord[],
): number {
  let w = 1;
  // Sending a piece back to its starting square during the opening.
  if (info && info.moveNumber <= 15 && (PIECE_HOME[sideToMove][info.piece] ?? []).includes(to)) {
    w *= 0.45;
  }
  if (!history.length) return w;
  const mine = history.filter((move) => move.color === sideToMove).slice(-4);
  // Straight reversal of one of this side's recent moves: the classic shuffle.
  if (mine.some((move) => move.from === to && move.to === from)) w *= 0.25;
  // Moving the very same piece again, without winning anything.
  const lastOwn = mine.at(-1);
  if (lastOwn && lastOwn.to === from && !info?.captured && !info?.isCheck) w *= 0.6;
  // Recapture: taking back on the square the opponent just captured on.
  const opponentLast = history.at(-1);
  if (
    opponentLast &&
    opponentLast.color !== sideToMove &&
    opponentLast.captured &&
    opponentLast.to === to
  ) {
    w *= 1.8;
  }
  return w;
}

/**
 * Pick a human-like move from engine candidates.
 * `rng` returns [0,1) — inject a seeded function in tests for determinism.
 */
export function pickHumanMove(
  fen: string,
  candidates: Candidate[],
  rating: number,
  style: HumanStyle,
  rng: () => number = Math.random,
  humanProbabilities?: HumanProbability[],
  history: MoveRecord[] = [],
  // A decided position is never the place for an injected error: the caller that
  // has already proved the win turns the slip branch off.
  allowSlip = true,
): HumanPick | null {
  if (!candidates.length) return null;
  const sorted = [...candidates].sort((a, b) => a.multipv - b.multipv);
  // Never trade a known forced mate for variety, and finish in the fewest
  // moves found by the search. Maximum mode never injects human mistakes.
  const mate = sorted
    .filter((c) => c.mate !== null && c.mate > 0)
    .sort((a, b) => a.mate! - b.mate!)[0];
  if (mate || rating > 2800) {
    const chosen = mate ?? sorted[0]!;
    return {
      uci: chosen.uci,
      san: inspectMove(fen, chosen.uci)?.san ?? chosen.uci,
      reason: mate
        ? `The shortest forced checkmate found: mate in ${mate.mate}.`
        : explainMove(fen, chosen.uci),
      quality: "Best",
      lossCp: 0,
    };
  }
  const bestScore = scoreOf(sorted[0]!);
  const { temperature, window, policyPower } = ratingParams(rating);
  const sideToMove = fen.split(" ")[1] === "b" ? "b" : "w";
  // Weaker players stick more closely to the few openings they know, so the
  // hand-curated opening preference counts for more below Expert level.
  const openingExponent = rating < 2000 ? 1.6 : 1;

  const probabilities = new Map(
    (humanProbabilities ?? [])
      .filter(({ p }) => Number.isFinite(p) && p >= 0)
      .map(({ uci, p }) => [uci, p]),
  );
  const maxProbability = Math.max(0, ...probabilities.values());
  // Model influence is applied only when all candidates have valid scores;
  // incomplete or malformed predictions fall back to the existing heuristic.
  const useModel = maxProbability > 0 && sorted.every((c) => probabilities.has(c.uci));
  const pool = sorted
    .map((c) => {
      const loss = Math.max(0, bestScore - scoreOf(c));
      const info = inspectMove(fen, c.uci);
      const styleW = info ? styleMultiplier(info, style) : 1;
      const humanWeight = useModel
        ? Math.pow(Math.max(probabilities.get(c.uci)! / maxProbability, 0.001), policyPower)
        : 1;
      const historyWeight = info
        ? historyMultiplier(c.uci.slice(0, 2), c.uci.slice(2, 4), info, sideToMove, history)
        : 1;
      const weight =
        Math.exp(-loss / temperature) *
        styleW *
        Math.pow(openingPreference(fen, c.uci), openingExponent) *
        historyWeight *
        humanWeight;
      return { candidate: c, loss, weight, info };
    })
    .filter((p) => p.loss <= window || p.candidate.multipv === 1);

  // A real weak player blunders now and then: not a slightly inferior move but
  // an outright error. Forced mates returned above, so a win in hand is never
  // thrown away.
  //
  // The error cannot come from the candidate list. Measured at Beginner's own
  // search settings, only 2 of 25 sampled positions offered any candidate more
  // than two pawns worse than the best move, and just 3 offered one between
  // four and eight pawns: at a shallow depth the engine's whole reported list
  // is reasonable, so raising the chance alone changed nothing. The moves people
  // actually blunder with — the loose knight, the pawn grab that drops a piece,
  // the move with no idea behind it — are the ones the search never ranked. A
  // slip is therefore sampled from the legal moves it left out, greedily: a
  // grabbed piece or a check is what a beginner reaches for by accident. Moves
  // that hang the piece they just moved are weighted four times as heavily,
  // because that is the error a beginner actually makes and pays for.
  let legalMoves: {
    from: string;
    to: string;
    promotion?: string;
    captured?: string;
    san: string;
  }[] = [];
  try {
    legalMoves = new Chess(fen).moves({ verbose: true });
  } catch {
    // keep the empty default
  }
  const legalCount = legalMoves.length || 30;
  const complexity = Math.min(1.5, Math.max(0.6, legalCount / 30));
  const slipChance = ratingParams(rating).slipChance * complexity;
  if (allowSlip && slipChance > 0 && rng() < slipChance) {
    const ranked = new Set(sorted.map((c) => c.uci));
    const loose = legalMoves
      .map((move) => {
        const uci = move.from + move.to + (move.promotion ?? "");
        const hangs = inspectMove(fen, uci)?.isUndefendedUnderAttack ? 4 : 1;
        const greed =
          1 +
          (move.captured ? 1.5 : 0) +
          (move.san.includes("+") || move.san.includes("#") ? 1 : 0);
        // A beginner's error is still a move a beginner would consider, so the
        // human model weights the slip as well: a move it rates plausible for
        // this rating is preferred over a legal move nobody would look at. It
        // only reorders the errors — the error rate itself is untouched.
        const plausible = useModel
          ? Math.pow(Math.max(probabilities.get(uci)! / maxProbability, 0.001), SLIP_POLICY_POWER)
          : 1;
        return { uci, san: move.san, greed: greed * hangs * plausible };
      })
      .filter((move) => !ranked.has(move.uci));
    if (loose.length) {
      const greedTotal = loose.reduce((sum, move) => sum + move.greed, 0);
      let roll = rng() * greedTotal;
      let slip = loose[0]!;
      for (const move of loose) {
        roll -= move.greed;
        if (roll <= 0) {
          slip = move;
          break;
        }
      }
      return {
        uci: slip.uci,
        san: slip.san,
        reason: explainMove(fen, slip.uci),
        quality: "Mistake",
        // The engine never scored this move, so report the level's window as a
        // floor instead of inventing a centipawn figure.
        lossCp: Math.round(window) + 1,
      };
    }
  }

  const total = pool.reduce((s, p) => s + p.weight, 0);
  let r = rng() * total;
  let chosen = pool[0]!;
  for (const p of pool) {
    r -= p.weight;
    if (r <= 0) {
      chosen = p;
      break;
    }
  }

  const san = chosen.info?.san ?? chosen.candidate.uci;
  const lossCp = Math.round(chosen.loss);
  return {
    uci: chosen.candidate.uci,
    san,
    reason: explainMove(fen, chosen.candidate.uci),
    quality: qualityOf(lossCp),
    lossCp,
  };
}

/**
 * How long a human would "think" in this position (ms).
 * Complex positions (many legal moves, captures, checks) take longer.
 * Clamped so play stays fast: 400ms–2200ms.
 */
export function humanThinkTimeMs(
  fen: string,
  rating: number,
  rng: () => number = Math.random,
): number {
  let complexity = 30;
  try {
    const g = new Chess(fen);
    const moves = g.moves({ verbose: true });
    const captures = moves.filter((m) => (m as { captured?: string }).captured).length;
    const checks = moves.filter((m) => m.san.includes("+") || m.san.includes("#")).length;
    complexity = moves.length + captures * 2 + checks * 3;
  } catch {
    // fall through with default complexity
  }
  const ratingFactor = (Math.min(2800, Math.max(800, rating)) - 800) / 2000;
  const base = 450 + complexity * 12 + ratingFactor * complexity * 6;
  const jitter = 0.8 + rng() * 0.5;
  return Math.round(Math.min(2200, Math.max(400, base * jitter)));
}
