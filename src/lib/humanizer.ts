// Human-style move selection over HS Engine candidates.
//
// HS Engine supplies the candidate moves and their evaluations. This module
// turns that list into a human-looking choice for a target rating:
//   - a loss window and softmax temperature let the level pick imperfect moves
//   - Maia-2 move probabilities pull the choice towards moves people play
//   - optional deliberate slips add the loose errors weaker players make
//   - history and opening tells break near-ties in a human direction
//
// The weights below were calibrated against external xboard anchors
// (TSCP 1.81 and micro-Max 4.8, dev-only) so each shipped label plays near its
// stated rating. Maia is a human-move policy model, not an engine.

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

// How hard the human model pulls the *deliberate error* towards the mistakes
// this rating actually makes. A slip is drawn from legal moves the level's own
// search never ranked; the exponent shapes which of those mistakes is chosen.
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
  { rating: 1500, label: "Sharp" },
  { rating: 1600, label: "Advanced" },
  { rating: 1700, label: "Expert" },
  { rating: 1800, label: "Ace" },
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

// Level anchors. Each row sets the search width and depth, the loss window,
// the sampling temperature, the deliberate-error chance and how strongly the
// Maia-2 human policy leads the choice. The ladder was tuned against TSCP 1.81
// and micro-Max 4.8 in offline matches (see scripts/calibrate-engine.mjs).
//
// Weak levels look fewer plies ahead and consider a wider, flatter set of
// replies. Strong levels search deeper and longer, narrow the window and raise
// policyPower, which makes the choice follow Maia's ordering more closely.
// slipChance is concentrated at the bottom: a slip is a legal move the search
// did not rank, so it is a genuine error rather than merely a second-best line.
const ANCHORS = [
  // Each level is tuned so its play sits near its label against the calibration
  // anchors. Depth is an HS Engine depth cap in plies; the clock (searchMsFor)
  // stops the search sooner when needed. Slips are deliberate errors drawn from
  // moves outside the search's own candidate list.
  {
    rating: 800,
    temperature: 145,
    window: 270,
    multipv: 20,
    depth: 6,
    slipChance: 0.13,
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
    temperature: 68,
    window: 145,
    multipv: 12,
    depth: 7,
    slipChance: 0.01,
    policyPower: 14,
  },
  {
    rating: 1400,
    temperature: 72,
    window: 175,
    multipv: 14,
    depth: 7,
    slipChance: 0.018,
    policyPower: 15,
  },
  {
    rating: 1500,
    temperature: 60,
    window: 150,
    multipv: 14,
    depth: 7,
    slipChance: 0.01,
    policyPower: 24,
  },
  {
    rating: 1600,
    temperature: 48,
    window: 100,
    multipv: 16,
    depth: 8,
    slipChance: 0.003,
    policyPower: 60,
  },
  {
    rating: 1700,
    temperature: 30,
    window: 70,
    multipv: 12,
    depth: 10,
    slipChance: 0.001,
    policyPower: 100,
  },
  {
    rating: 1800,
    temperature: 16,
    window: 40,
    multipv: 8,
    depth: 12,
    slipChance: 0,
    policyPower: 200,
  },
] as const;

/**
 * How long a level's own search may run, in milliseconds.
 * Weak levels finish their shallow search well before the clock. The top
 * levels get more time because that is what makes their stated rating real.
 */
const SEARCH_MS = [
  [800, 750],
  [1200, 750],
  [1400, 969],
  [1500, 1078],
  [1600, 1400],
  [1700, 2000],
  [1800, 2600],
] as const;

export function searchMsFor(rating: number): number {
  const r = Math.min(1800, Math.max(800, rating));
  for (let i = 0; i < SEARCH_MS.length - 1; i++) {
    const [loR, loMs] = SEARCH_MS[i]!;
    const [hiR, hiMs] = SEARCH_MS[i + 1]!;
    if (r >= loR && r <= hiR) {
      const f = (r - loR) / (hiR - loR);
      return Math.round(loMs + (hiMs - loMs) * f);
    }
  }
  return 2600;
}

export function ratingParams(rating: number): LevelParams {
  const r = Math.min(1800, Math.max(800, rating));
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
  // Calibration scripts may test a candidate parameter set without editing the
  // shipped ladder. Normal callers leave this undefined.
  overrides?: Partial<LevelParams>,
): HumanPick | null {
  if (!candidates.length) return null;
  const sorted = [...candidates].sort((a, b) => a.multipv - b.multipv);
  // Never trade a known forced mate for variety, and finish in the fewest
  // moves found by the search. Maximum mode never injects human mistakes.
  const mate = sorted
    .filter((c) => c.mate !== null && c.mate > 0)
    .sort((a, b) => a.mate! - b.mate!)[0];
  if (mate || rating > 1800) {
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
  const params = { ...ratingParams(rating), ...overrides };
  const { temperature, window, policyPower } = params;
  const sideToMove = fen.split(" ")[1] === "b" ? "b" : "w";
  // Weaker players stick more closely to the few openings they know, so the
  // hand-curated opening preference counts for more below 1600.
  const openingExponent = rating < 1600 ? 1.6 : 1;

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
  const slipChance = params.slipChance * complexity;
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
  const ratingFactor = (Math.min(1800, Math.max(800, rating)) - 800) / 1000;
  const base = 450 + complexity * 12 + ratingFactor * complexity * 6;
  const jitter = 0.8 + rng() * 0.5;
  return Math.round(Math.min(2200, Math.max(400, base * jitter)));
}
