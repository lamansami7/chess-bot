// Human-like move selection on top of full-strength engine candidates.
//
// Stockfish at Skill 20 always plays the #1 move — perfect and robotic.
// Humans don't: they pick among several near-best moves, favour moves that
// fit their style (tactical, solid, tricky), and occasionally miss.
// This module reproduces that behaviour:
//
//   1. Filter candidates to a rating-dependent loss window (a 2800 player
//      never plays a move that drops 200cp; an 800 player sometimes does).
//   2. Weight the survivors by exp(-loss / temperature) so better moves are
//      more likely but 2nd/3rd best moves still happen naturally.
//   3. Multiply by style preferences (aggressive loves captures/checks,
//      solid loves quiet developing moves, tricky loves checks and breaks).
//   4. Pick weighted-random and explain the move in plain human words.
//
// Everything here is pure and unit-tested (see humanizer.test.ts).

import { Chess } from "chess.js";
import type { Candidate } from "./engine";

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
  { rating: 1200, label: "Club" },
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
  isSacrifice: boolean;
};

function inspectMove(fen: string, uci: string): MoveInfo | null {
  try {
    const g = new Chess(fen);
    const m = g.move({
      from: uci.slice(0, 2),
      to: uci.slice(2, 4),
      promotion: uci[4] || "q",
    });
    const captured = (m as { captured?: string }).captured;
    const moverValue = PIECE_VALUE[m.piece] ?? 0;
    const capturedValue = captured ? (PIECE_VALUE[captured] ?? 0) : 0;
    const rawMoveNumber = (g as unknown as { moveNumber?: unknown }).moveNumber;
    const moveNumber =
      typeof rawMoveNumber === "function"
        ? Number((rawMoveNumber as () => unknown).call(g))
        : Number(rawMoveNumber ?? 1);
    return {
      san: m.san,
      piece: m.piece,
      captured,
      isCheck: m.san.includes("+"),
      isMate: m.san.includes("#"),
      isCastle: m.flags.includes("k") || m.flags.includes("q"),
      isPromotion: m.flags.includes("p"),
      moveNumber: Number.isFinite(moveNumber) ? moveNumber : 1,
      isSacrifice: !!captured && moverValue > capturedValue + 50,
    };
  } catch {
    return null;
  }
}

function styleMultiplier(info: MoveInfo, style: HumanStyle): number {
  const { piece, captured, isCheck, isCastle, isPromotion, moveNumber, isSacrifice } = info;
  let w = 1;
  // Natural developing bonus in the opening (knights/bishops out early).
  if (moveNumber <= 12 && (piece === "n" || piece === "b")) w *= 1.2;
  if (isPromotion) w *= 1.3;

  switch (style) {
    case "aggressive":
      if (captured) w *= 1.7;
      if (isCheck) w *= 1.6;
      if (isSacrifice) w *= 1.5;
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
  const { san, piece, captured, isCheck, isMate, isCastle, isPromotion, moveNumber } = info;
  const pieceName = PIECE_NAME[piece] ?? "piece";

  if (isMate) return "Checkmate — game over.";
  if (isCastle) {
    return uci.slice(2, 4) === "g1" || uci.slice(2, 4) === "g8"
      ? "Castles kingside to safety."
      : "Castles queenside to safety.";
  }
  if (isPromotion) return "Promotes to a queen.";
  if (captured && isCheck) return `Wins a ${PIECE_NAME[captured]} with check.`;
  if (captured) {
    return captured === "p" ? "Wins a pawn." : `Wins a ${PIECE_NAME[captured]}.`;
  }
  if (isCheck) return "Checks the king and gains a tempo.";
  if (moveNumber <= 12 && (piece === "n" || piece === "b")) {
    return `Develops the ${pieceName} toward the center.`;
  }
  if (piece === "p") {
    const fromRank = uci[1];
    const isDoublePush =
      (fen.split(" ")[1] === "w" && fromRank === "2") ||
      (fen.split(" ")[1] === "b" && fromRank === "7");
    return isDoublePush
      ? "Fights for the center with a pawn push."
      : "Pushes the pawn to gain space.";
  }
  if (piece === "k") return "Moves the king toward safety.";
  return `Solid, natural move with the ${pieceName}.`;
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

  const pool = sorted
    .map((c) => {
      const loss = Math.max(0, bestScore - scoreOf(c));
      const info = inspectMove(fen, c.uci);
      const styleW = info ? styleMultiplier(info, style) : 1;
      const weight = Math.exp(-loss / temperature) * styleW;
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
