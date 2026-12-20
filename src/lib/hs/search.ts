// HS Engine search: iterative deepening alpha-beta with quiescence, a
// transposition table, null-move pruning, late move reductions and MultiPV.
//
// Written from scratch for this project. It has no dependency on any other
// chess engine.

import type { Candidate, EngineResult } from "../engine";
import {
  BISHOP,
  Board,
  EMPTY,
  FLAG_CAPTURE,
  FLAG_EP,
  FLAG_PROMO,
  KNIGHT,
  PAWN,
  PIECE_VALUE,
  QUEEN,
  ROOK,
  WHITE,
  colorOf,
  moveFlags,
  moveFrom,
  movePromo,
  moveTo,
  moveToUci,
  typeOf,
  type HistorySeed,
} from "./board";
import { evaluate } from "./eval";

const INF = 32000;
const MATE = 30000;
const MATE_BOUND = 29000;
const MAX_PLY = 96;
const ABORT = { aborted: true } as const;

export type HsAnalyzeOptions = {
  movetime: number;
  depth: number;
  multipv?: number;
  position?: HistorySeed;
  fresh?: boolean;
};

export type SearchInfo = (result: EngineResult) => void;

/* -------------------------------------------------------------------------- */
/*                         Transposition table                                */
/* -------------------------------------------------------------------------- */

const TT_SIZE = 1 << 18;
const TT_MASK = TT_SIZE - 1;
const TT_EXACT = 1;
const TT_LOWER = 2;
const TT_UPPER = 3;

type TTEntry = { move: number; score: number; depth: number; flag: number };

class TranspositionTable {
  private readonly lo = new Uint32Array(TT_SIZE);
  private readonly hi = new Uint32Array(TT_SIZE);
  private readonly moves = new Int32Array(TT_SIZE);
  private readonly scores = new Int16Array(TT_SIZE);
  private readonly depths = new Int8Array(TT_SIZE);
  private readonly flags = new Uint8Array(TT_SIZE);
  private readonly used = new Uint8Array(TT_SIZE);

  clear(): void {
    this.used.fill(0);
  }

  probe(lo: number, hi: number, ply: number): TTEntry | null {
    const idx = (lo ^ (hi >>> 13)) & TT_MASK;
    if (!this.used[idx] || this.lo[idx] !== lo || this.hi[idx] !== hi) return null;
    const stored = this.scores[idx]!;
    let score = stored;
    if (stored >= MATE_BOUND) score = stored - ply;
    else if (stored <= -MATE_BOUND) score = stored + ply;
    return {
      move: this.moves[idx]!,
      score,
      depth: this.depths[idx]!,
      flag: this.flags[idx]!,
    };
  }

  store(
    lo: number,
    hi: number,
    depth: number,
    score: number,
    flag: number,
    move: number,
    ply: number,
  ): void {
    const idx = (lo ^ (hi >>> 13)) & TT_MASK;
    if (this.used[idx] && this.lo[idx] === lo && this.hi[idx] === hi && this.depths[idx]! > depth) {
      return;
    }
    let stored = score;
    if (stored >= MATE_BOUND) stored += ply;
    else if (stored <= -MATE_BOUND) stored -= ply;
    stored = Math.max(-32767, Math.min(32767, stored));
    this.used[idx] = 1;
    this.lo[idx] = lo;
    this.hi[idx] = hi;
    this.moves[idx] = move;
    this.scores[idx] = stored;
    this.depths[idx] = Math.max(-128, Math.min(127, depth));
    this.flags[idx] = flag;
  }

  moveFor(lo: number, hi: number): number {
    const idx = (lo ^ (hi >>> 13)) & TT_MASK;
    if (!this.used[idx] || this.lo[idx] !== lo || this.hi[idx] !== hi) return 0;
    return this.moves[idx]!;
  }
}

/* -------------------------------------------------------------------------- */
/*                              Search engine                                 */
/* -------------------------------------------------------------------------- */

type RootMove = {
  move: number;
  uci: string;
  score: number;
  pv: number[];
  depth: number;
};

const CAPTURE_FLAGS = FLAG_CAPTURE | FLAG_EP | FLAG_PROMO;

function hasNonPawnMaterial(board: Board, color: number): boolean {
  const b = board.board;
  for (let sq = 0; sq < 128; sq++) {
    if (sq & 0x88) {
      sq += 7;
      continue;
    }
    const piece = b[sq]!;
    if (!piece || colorOf(piece) !== color) continue;
    const type = typeOf(piece);
    if (type === KNIGHT || type === BISHOP || type === ROOK || type === QUEEN) return true;
  }
  return false;
}

function mateAndCp(score: number): { scoreCp: number | null; mate: number | null } {
  if (score >= MATE_BOUND) return { scoreCp: null, mate: Math.ceil((MATE - score) / 2) };
  if (score <= -MATE_BOUND) return { scoreCp: null, mate: -Math.ceil((MATE + score) / 2) };
  return { scoreCp: score, mate: null };
}

export class HsSearch {
  private readonly board: Board;
  private readonly tt = new TranspositionTable();
  private readonly killers = new Int32Array(MAX_PLY * 2);
  private readonly history = new Int32Array(2 * 128 * 128);
  private readonly pvTable = new Int32Array(MAX_PLY * MAX_PLY);
  private readonly pvLength = new Int32Array(MAX_PLY);
  private readonly moveScores = new Int32Array(256);

  private nodes = 0;
  private deadline = 0;
  private completedDepth = 0;
  private sideToMove = WHITE;
  private rootFen = "";
  private multiPv = 1;
  private maxDepth = 64;
  private info: SearchInfo | undefined;

  constructor(fen: string, position?: HistorySeed) {
    this.board = new Board(fen);
    this.rootFen = this.board.fen();
    this.sideToMove = this.board.side;
    if (position) {
      this.board.setPosition(this.rootFen, position);
      this.sideToMove = this.board.side;
    }
  }

  analyze(options: HsAnalyzeOptions, onInfo?: SearchInfo): EngineResult {
    const started = performance.now();
    const movetime = Math.max(1, options.movetime);
    this.deadline = started + Math.max(2, movetime - 25);
    this.multiPv = Math.max(1, Math.min(32, Math.floor(options.multipv ?? 1)));
    this.maxDepth = Math.max(1, Math.min(64, Math.floor(options.depth)));
    this.info = onInfo;
    this.nodes = 0;
    this.completedDepth = 0;
    this.killers.fill(0);
    this.history.fill(0);
    if (options.fresh) this.tt.clear();

    const legal = this.board.legalMoves();
    const rootMoves: RootMove[] = legal
      .map((move) => ({
        move,
        uci: moveToUci(move),
        score: -INF,
        pv: [move],
        depth: 0,
      }))
      .sort((a, b) => this.initialOrder(b.move) - this.initialOrder(a.move));

    if (!rootMoves.length) {
      const elapsedMs = performance.now() - started;
      return {
        bestMove: "",
        scoreText: "—",
        pv: [],
        candidates: [],
        depth: 0,
        nodes: 0,
        nps: 0,
        elapsedMs: Math.round(elapsedMs),
      };
    }

    // A shallow static fallback guarantees a legal move even if the clock
    // expires before the first completed iteration.
    let bestFallback = rootMoves[0]!;
    let bestFallbackScore = -INF;
    for (const root of rootMoves) {
      if (!this.board.makeMove(root.move)) continue;
      const score = -evaluate(this.board);
      this.board.unmakeMove();
      root.score = score;
      root.depth = 1;
      if (score > bestFallbackScore) {
        bestFallbackScore = score;
        bestFallback = root;
      }
    }

    try {
      for (let depth = 1; depth <= this.maxDepth; depth++) {
        if (this.completedDepth > 0 && performance.now() >= this.deadline) break;
        this.searchRoot(depth, rootMoves);
        rootMoves.sort((a, b) => b.score - a.score);
        this.completedDepth = depth;
        const snapshot = this.snapshot(rootMoves, started);
        this.info?.(snapshot);
        const best = rootMoves[0]!;
        if (Math.abs(best.score) >= MATE_BOUND) {
          // A proven mate can still get shorter at a greater depth, so keep
          // searching only while the clock allows. The iterative loop handles it.
        }
        if (performance.now() >= this.deadline) break;
      }
    } catch (error) {
      if (error !== ABORT) throw error;
    }

    if (this.completedDepth === 0) {
      // No full iteration finished: use the static one-ply scores.
      rootMoves.sort((a, b) => b.score - a.score);
      if (bestFallbackScore > rootMoves[0]!.score) {
        const idx = rootMoves.indexOf(bestFallback);
        if (idx > 0) {
          rootMoves.splice(idx, 1);
          rootMoves.unshift(bestFallback);
        }
      }
    }

    // Attach PVs for the listed candidates from the last completed iteration.
    for (const root of rootMoves) {
      const pv = root.pv;
      if (pv.length === 1) {
        const child = new Board(this.rootFen);
        if (child.makeMove(root.move)) {
          const line = [root.move];
          let current = child;
          for (let i = 0; i < 14; i++) {
            const next = this.tt.moveFor(current.hashLo, current.hashHi);
            if (!next) break;
            if (!current.makeMove(next)) break;
            line.push(next);
          }
          root.pv = line;
        }
      }
    }

    return this.snapshot(rootMoves, started);
  }

  private snapshot(rootMoves: RootMove[], started: number): EngineResult {
    const elapsedMs = Math.max(0, performance.now() - started);
    const listed = rootMoves.slice(0, Math.min(this.multiPv, rootMoves.length));
    const candidates: Candidate[] = listed.map((root, i) => {
      const { scoreCp, mate } = mateAndCp(root.score);
      return {
        uci: root.uci,
        pv: root.pv.map(moveToUci),
        scoreCp,
        mate,
        depth: root.depth || Math.max(1, this.completedDepth),
        multipv: i + 1,
      };
    });
    const top = candidates[0];
    let scoreText = "—";
    if (top) {
      if (top.mate !== null) {
        const m = this.sideToMove === WHITE ? top.mate : -top.mate;
        scoreText = `${m > 0 ? "" : "-"}M${Math.abs(m)}`;
      } else if (top.scoreCp !== null) {
        const cp = this.sideToMove === WHITE ? top.scoreCp : -top.scoreCp;
        scoreText = `${cp > 0 ? "+" : ""}${(cp / 100).toFixed(2)}`;
      }
    }
    const nps = elapsedMs > 0 ? Math.round(this.nodes / (elapsedMs / 1000)) : this.nodes;
    return {
      bestMove: top?.uci ?? "",
      scoreText,
      pv: top?.pv ?? [],
      candidates,
      depth: Math.max(1, this.completedDepth || (top?.depth ?? 1)),
      nodes: this.nodes,
      nps,
      elapsedMs: Math.round(elapsedMs),
    };
  }

  private initialOrder(move: number): number {
    const flags = moveFlags(move);
    let score = 0;
    if (flags & CAPTURE_FLAGS) {
      const victim = this.movedVictim(move);
      score += 100000 + victim * 16;
      if (flags & FLAG_PROMO) score += 800 + PIECE_VALUE[movePromo(move)]!;
    }
    if (flags & 4) score += 300; // castling
    const to = moveTo(move);
    const file = to & 7;
    const rank = to >> 4;
    if (file >= 2 && file <= 5 && rank >= 2 && rank <= 5) score += 12;
    return score;
  }

  private movedVictim(move: number): number {
    const flags = moveFlags(move);
    const to = moveTo(move);
    const from = moveFrom(move);
    let victim = EMPTY;
    if (flags & FLAG_EP) victim = PAWN;
    else victim = typeOf(this.board.board[to]!);
    const attacker = typeOf(this.board.board[from]!);
    return Math.max(0, PIECE_VALUE[victim]! - attacker * 8);
  }

  private searchRoot(depth: number, rootMoves: RootMove[]): void {
    const n = rootMoves.length;
    const k = Math.min(this.multiPv, n);
    // Keep the previous iteration intact until this one finishes: a clock
    // cutoff mid-iteration must leave a consistent ranking, not half-new scores.
    const newScores = new Int32Array(n).fill(-INF);
    const newDepths = new Int32Array(n);
    const newPvs: (number[] | null)[] = new Array(n).fill(null);

    for (let i = 0; i < n; i++) {
      if (this.completedDepth > 0 && performance.now() >= this.deadline) throw ABORT;
      const root = rootMoves[i]!;
      const move = root.move;
      if (!this.board.makeMove(move)) continue;
      let score: number;
      let fullWindow = false;
      if (i < k) {
        score = -this.negamax(depth - 1, -INF, INF, 1, true);
        fullWindow = true;
      } else {
        // Only moves that beat the current k-th best need an exact score.
        const processed = Array.from(newScores.subarray(0, i)).sort((a, b) => b - a);
        const bound = processed[k - 1] ?? -INF;
        score = -this.negamax(depth - 1, -bound - 1, -bound, 1, true);
        if (score > bound) {
          this.board.unmakeMove();
          if (!this.board.makeMove(move)) continue;
          score = -this.negamax(depth - 1, -INF, INF, 1, true);
          fullWindow = true;
        }
      }
      const pv: number[] = [move];
      if (fullWindow) {
        const length = this.pvLength[1] ?? 1;
        for (let j = 1; j < length && j < 20; j++) {
          const m = this.pvTable[MAX_PLY + j]!;
          if (m) pv.push(m);
        }
      } else {
        pv.push(...root.pv.slice(1));
      }
      this.board.unmakeMove();
      newScores[i] = score;
      newDepths[i] = depth;
      if (fullWindow || pv.length > 1) newPvs[i] = pv;
    }

    // Every root move was searched; commit the new iteration atomically.
    for (let i = 0; i < n; i++) {
      const root = rootMoves[i]!;
      if (newScores[i] === -INF) continue;
      root.score = newScores[i]!;
      root.depth = newDepths[i]!;
      const pv = newPvs[i];
      if (pv) root.pv = pv;
    }
  }

  private orderMoves(moves: number[], ttMove: number, ply: number): void {
    const killers0 = this.killers[ply * 2]!;
    const killers1 = this.killers[ply * 2 + 1]!;
    const side = this.board.side;
    const historyOffset = side * 16384;
    for (let i = 0; i < moves.length; i++) {
      const move = moves[i]!;
      let score: number;
      if (move === ttMove) {
        score = 10_000_000;
      } else if (moveFlags(move) & CAPTURE_FLAGS) {
        score = 1_000_000 + this.movedVictim(move);
        if (moveFlags(move) & FLAG_PROMO) score += 400 + PIECE_VALUE[movePromo(move)]!;
      } else if (move === killers0) {
        score = 900_000;
      } else if (move === killers1) {
        score = 800_000;
      } else {
        score = this.history[historyOffset + (moveFrom(move) << 7) + moveTo(move)]!;
      }
      this.moveScores[i] = score;
    }
    // Insertion sort: move lists are short and nearly ordered at internal nodes.
    for (let i = 1; i < moves.length; i++) {
      const move = moves[i]!;
      const score = this.moveScores[i]!;
      let j = i - 1;
      while (j >= 0 && this.moveScores[j]! < score) {
        moves[j + 1] = moves[j]!;
        this.moveScores[j + 1] = this.moveScores[j]!;
        j--;
      }
      moves[j + 1] = move;
      this.moveScores[j + 1] = score;
    }
  }

  private orderCaptures(moves: number[]): void {
    for (let i = 0; i < moves.length; i++) {
      const move = moves[i]!;
      const flags = moveFlags(move);
      let score = 0;
      if (flags & CAPTURE_FLAGS) score = 1_000_000 + this.movedVictim(move) * 16;
      if (flags & FLAG_PROMO) score += 5000 + PIECE_VALUE[movePromo(move)]! * 10;
      this.moveScores[i] = score;
    }
    for (let i = 1; i < moves.length; i++) {
      const move = moves[i]!;
      const score = this.moveScores[i]!;
      let j = i - 1;
      while (j >= 0 && this.moveScores[j]! < score) {
        moves[j + 1] = moves[j]!;
        this.moveScores[j + 1] = this.moveScores[j]!;
        j--;
      }
      moves[j + 1] = move;
      this.moveScores[j + 1] = score;
    }
  }

  private negamax(
    depth: number,
    alpha: number,
    beta: number,
    ply: number,
    canNull: boolean,
  ): number {
    this.nodes++;
    if ((this.nodes & 1023) === 0 && performance.now() >= this.deadline) throw ABORT;
    const board = this.board;
    if (ply >= MAX_PLY - 4) return evaluate(board);
    if (ply > 0) {
      if (board.isRepetition() || board.isDrawByRule()) return 0;
    }
    const inCheck = board.inCheck();
    if (inCheck && ply < 72) depth++;
    this.pvLength[ply] = ply;
    if (depth <= 0) return this.quiesce(alpha, beta, ply);

    const tt = this.tt.probe(board.hashLo, board.hashHi, ply);
    let ttMove = 0;
    if (tt) {
      ttMove = tt.move;
      if (ply > 0 && tt.depth >= depth) {
        if (tt.flag === TT_EXACT) return tt.score;
        if (tt.flag === TT_LOWER && tt.score >= beta) return tt.score;
        if (tt.flag === TT_UPPER && tt.score <= alpha) return tt.score;
      }
    }

    const isPV = beta - alpha > 1;
    const staticEval = inCheck ? -INF : evaluate(board);

    // Reverse futility pruning.
    if (!isPV && !inCheck && depth <= 4 && staticEval - 80 * depth >= beta && Math.abs(beta) < MATE_BOUND) {
      return staticEval;
    }

    // Null-move pruning, never in check or in a pure pawn ending.
    if (
      canNull &&
      !isPV &&
      !inCheck &&
      depth >= 3 &&
      staticEval >= beta &&
      Math.abs(beta) < MATE_BOUND &&
      hasNonPawnMaterial(board, board.side)
    ) {
      const reduction = 2 + (depth >= 6 ? 1 : 0);
      board.makeNull();
      const score = -this.negamax(depth - 1 - reduction, -beta, -beta + 1, ply + 1, false);
      board.unmakeNull();
      if (score >= beta) return score >= MATE_BOUND ? beta : score;
    }

    const moves = board.generateMoves(false);
    this.orderMoves(moves, ttMove, ply);
    let bestScore = -INF;
    let bestMove = 0;
    let legal = 0;
    let flag = TT_UPPER;

    for (let i = 0; i < moves.length; i++) {
      const move = moves[i]!;
      const flags = moveFlags(move);
      const isQuiet = (flags & CAPTURE_FLAGS) === 0;
      // Late move pruning for quiet moves once enough alternatives are checked.
      if (
        !isPV &&
        !inCheck &&
        isQuiet &&
        depth <= 4 &&
        legal >= 4 + depth * 2 &&
        Math.abs(alpha) < MATE_BOUND
      ) {
        continue;
      }
      if (!board.makeMove(move)) continue;
      legal++;
      let score: number;
      if (legal === 1) {
        score = -this.negamax(depth - 1, -beta, -alpha, ply + 1, true);
      } else {
        let reduction = 0;
        if (depth >= 3 && legal > 3 && isQuiet && !inCheck) {
          reduction = 1;
          if (legal > 6) reduction++;
          if (isPV) reduction = Math.max(0, reduction - 1);
        }
        score = -this.negamax(depth - 1 - reduction, -alpha - 1, -alpha, ply + 1, true);
        if (score > alpha && reduction > 0) {
          score = -this.negamax(depth - 1, -alpha - 1, -alpha, ply + 1, true);
        }
        if (score > alpha && score < beta) {
          score = -this.negamax(depth - 1, -beta, -alpha, ply + 1, true);
        }
      }
      board.unmakeMove();

      if (score > bestScore) {
        bestScore = score;
        bestMove = move;
      }
      if (score > alpha) {
        alpha = score;
        flag = TT_EXACT;
        // Store the principal variation from this node.
        this.pvTable[ply * MAX_PLY + ply] = move;
        const childLength = this.pvLength[ply + 1] ?? ply + 1;
        for (let j = ply + 1; j < childLength && j < MAX_PLY; j++) {
          this.pvTable[ply * MAX_PLY + j] = this.pvTable[(ply + 1) * MAX_PLY + j]!;
        }
        this.pvLength[ply] = childLength;
      }
      if (alpha >= beta) {
        flag = TT_LOWER;
        if (isQuiet) {
          const k0 = this.killers[ply * 2]!;
          if (k0 !== move) {
            this.killers[ply * 2 + 1] = k0;
            this.killers[ply * 2] = move;
          }
          const idx = board.side * 16384 + (moveFrom(move) << 7) + moveTo(move);
          const bonus = depth * depth;
          this.history[idx] = Math.min(500_000, this.history[idx]! + bonus);
        }
        break;
      }
    }

    if (legal === 0) {
      return inCheck ? -MATE + ply : 0;
    }

    const ttScore = bestScore;
    if (!(flag === TT_EXACT && bestMove === 0)) {
      this.tt.store(board.hashLo, board.hashHi, depth, ttScore, flag, bestMove, ply);
    }
    return bestScore;
  }

  private quiesce(alpha: number, beta: number, ply: number): number {
    this.nodes++;
    if ((this.nodes & 1023) === 0 && performance.now() >= this.deadline) throw ABORT;
    const board = this.board;
    if (ply >= MAX_PLY - 2) return evaluate(board);
    if (board.isRepetition() || board.isDrawByRule()) return 0;
    const inCheck = board.inCheck();
    let bestScore = -INF;
    let moves: number[];

    if (inCheck) {
      moves = board.generateMoves(false);
      this.orderMoves(moves, 0, ply);
    } else {
      const standPat = evaluate(board);
      if (standPat >= beta) return standPat;
      if (standPat > alpha) alpha = standPat;
      bestScore = standPat;
      // Delta pruning: even a winning capture cannot lift the score enough.
      if (standPat + 1000 < alpha) return alpha;
      moves = board.generateMoves(true);
      this.orderCaptures(moves);
    }

    let legal = 0;
    for (let i = 0; i < moves.length; i++) {
      const move = moves[i]!;
      const flags = moveFlags(move);
      if (!inCheck) {
        // Skip clearly losing captures when far below alpha (simple delta).
        const victim = flags & FLAG_EP ? PAWN : typeOf(board.board[moveTo(move)]!);
        if (!(flags & FLAG_PROMO) && bestScore + PIECE_VALUE[victim]! + 180 < alpha) continue;
      }
      if (!board.makeMove(move)) continue;
      legal++;
      const score = -this.quiesce(-beta, -alpha, ply + 1);
      board.unmakeMove();
      if (score > bestScore) bestScore = score;
      if (score > alpha) alpha = score;
      if (alpha >= beta) break;
    }

    if (inCheck && legal === 0) return -MATE + ply;
    return bestScore;
  }
}

/** One-shot search used by the worker, tests and benchmark scripts. */
export function searchPosition(
  fen: string,
  options: HsAnalyzeOptions,
  onInfo?: SearchInfo,
): EngineResult {
  const search = new HsSearch(fen, options.position);
  return search.analyze(options, onInfo);
}

