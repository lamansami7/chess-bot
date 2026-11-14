// Heuristic human-style selection from Stockfish candidates. These weights are
// not trained on human games and do not predict a player's actual moves.
// Search scores and a level-dependent loss window remain the primary guardrails.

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

// Anchors for interpolation: [rating, temperature, loss window (cp)]
const ANCHORS: Array<[number, number, number]> = [
  [800, 150, 300],
  [1200, 90, 200],
  [1600, 55, 130],
  [2000, 32, 80],
  [2400, 18, 45],
  [2800, 9, 25],
];

export function ratingParams(rating: number): { temperature: number; window: number } {
  const r = Math.min(2800, Math.max(800, rating));
  for (let i = 0; i < ANCHORS.length - 1; i++) {
    const [r0, t0, w0] = ANCHORS[i]!;
    const [r1, t1, w1] = ANCHORS[i + 1]!;
    if (r >= r0 && r <= r1) {
      const f = (r - r0) / (r1 - r0);
      return { temperature: t0 + (t1 - t0) * f, window: w0 + (w1 - w0) * f };
    }
  }
  const last = ANCHORS[ANCHORS.length - 1]!;
  return { temperature: last[1], window: last[2] };
}

/** Comparable score for a candidate (side-to-move perspective, cp units). */
function scoreOf(c: Candidate): number {
  if (c.mate !== null) return c.mate > 0 ? 20000 - c.mate * 100 : -20000 - c.mate * 100;
  return c.scoreCp ?? 0;
}

type MoveInfo = {
  san: string;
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
  promotion: string | undefined;
};

function inspectMove(fen: string, uci: string): MoveInfo | null {
  try {
    const g = new Chess(fen);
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
    return {
      san: m.san,
      piece: m.piece,
      captured,
      isCheck: m.san.includes("+"),
      isMate: m.san.includes("#"),
      isCastle: m.flags.includes("k") || m.flags.includes("q"),
      isPromotion: m.flags.includes("p"),
      promotion: m.promotion,
      moveNumber: Number.isFinite(moveNumber) ? moveNumber : 1,
      isHigherValueCapture: !!captured && moverValue > capturedValue + 50,
      isDevelopment,
      isCentralPawn: m.piece === "p" && ["d4", "e4", "d5", "e5"].includes(m.to),
      isEarlyQueenMove: m.piece === "q" && moveNumber <= 8,
      isUndefendedUnderAttack:
        m.piece !== "k" && g.isAttacked(m.to, opponent) && !g.isAttacked(m.to, m.color),
    };
  } catch {
    return null;
  }
}

function styleMultiplier(info: MoveInfo, style: HumanStyle): number {
  const { piece, captured, isCheck, isCastle, isPromotion, moveNumber, isHigherValueCapture } =
    info;
  let w = 1;
  // Modest positional preferences only; engine evaluations and the rating
  // window still dominate. A square being attacked is not proof of a blunder.
  if (moveNumber <= 12 && info.isDevelopment) w *= 1.35;
  if (moveNumber <= 12 && info.isCentralPawn) w *= 1.2;
  if (moveNumber <= 12 && isCastle) w *= 1.3;
  if (info.isEarlyQueenMove && !isCheck && !captured) w *= 0.8;
  if (info.isUndefendedUnderAttack) w *= 0.7;
  if (isPromotion) w *= 1.3;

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
  const { temperature, window } = ratingParams(rating);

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
        ? Math.pow(Math.max(probabilities.get(c.uci)! / maxProbability, 0.001), 0.8)
        : 1;
      const weight =
        Math.exp(-loss / temperature) * styleW * openingPreference(fen, c.uci) * humanWeight;
      return { candidate: c, loss, weight, info };
    })
    .filter((p) => p.loss <= window || p.candidate.multipv === 1);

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
