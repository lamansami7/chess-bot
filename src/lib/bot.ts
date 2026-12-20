// The bot's move decision, shared by the board and the benchmark scripts.
//
// Keeping this in one place means the calibration and human-likeness numbers
// are measured on the same path a player actually faces.

import { Chess } from "chess.js";
import type { AnalyzeOptions, EngineResult } from "./engine";
import { ratingParams, searchMsFor, type HumanStyle, type LevelParams } from "./humanizer";
import type { HumanProbability } from "./maia";
import {
  conversionMove,
  convertSearchOptionsFor,
  humanMateChoice,
  mateProbeOptions,
  rescuedCandidate,
  selectEngineMove,
  shorterMate,
  shortestMate,
  shouldProbeForMate,
  winningHumanMove,
} from "./move-policy";
import { withinDeadline } from "./think-time";

export type BotSearch = (fen: string, options: AnalyzeOptions) => Promise<EngineResult | null>;

export type BotDecision = {
  move: string | null;
  /** The level's own candidate list, including any verified rescued move. */
  result: EngineResult | null;
  probabilities?: HumanProbability[];
  /** True when a mate or conversion search settled the move. */
  decided: boolean;
  mateIn?: number | null;
};

export type ChooseBotMoveArgs = {
  game: Chess;
  rating: number;
  style?: HumanStyle;
  search: BotSearch;
  /** A prediction already started by the caller, so it overlaps the search. */
  prediction?: Promise<HumanProbability[]> | undefined;
  predictionGraceMs?: number;
  /** Calibration only: use these level values instead of the ladder's. */
  overrides?: Partial<LevelParams>;
  /** Calibration only: override the main search budget in milliseconds. */
  movetime?: number;
};

/**
 * Choose the bot's move for the position in `game`.
 *
 * Mirrors the whole ladder: the level's own HS Engine search, the human model
 * when available, a deeper look at mates and won positions, one verified search
 * for a human move the level's list missed, and finally the level's selection.
 */
export async function chooseBotMove({
  game,
  rating,
  style = "balanced",
  search,
  prediction,
  predictionGraceMs = 150,
  overrides,
  movetime,
}: ChooseBotMoveArgs): Promise<BotDecision> {
  const fen = game.fen();
  const params = { ...ratingParams(rating), ...overrides };
  const played = game.history({ verbose: true });
  const position = {
    initialFen: played[0]?.before ?? fen,
    moves: played.map((move) => move.lan),
  };

  const searchPromise = search(fen, {
    movetime: movetime ?? searchMsFor(rating),
    multipv: params.multipv,
    depth: params.depth,
    position,
  }).catch(() => null);

  const predicted = prediction ? await withinDeadline(prediction, predictionGraceMs) : undefined;
  const result = await searchPromise;
  if (!result) throw new Error("Analysis failed");
  const probabilities = predicted?.length ? predicted : undefined;

  // A decided position gets a deeper single-line look: the short mate probe at
  // shallow levels, or the conversion search once the game is won.
  const convert = convertSearchOptionsFor(game.fen(), result, rating);
  const probe = convert ? null : mateProbeOptions(rating);
  const mateSearch = convert ?? (probe && shouldProbeForMate(rating, result) ? probe : null);
  let decidedMove: string | null = null;

  if (mateSearch) {
    const found = await search(fen, { ...mateSearch, position }).catch(() => null);
    const mate = shorterMate(
      shortestMate(game, result),
      found ? shortestMate(game, found) : null,
    );
    if (mate) {
      const mateMove =
        humanMateChoice(
          game,
          [...result.candidates, ...(found?.candidates ?? [])],
          probabilities ?? [],
          mate.mate!,
        ) ?? mate.uci;
      return {
        move: mateMove,
        result: found ?? result,
        ...(probabilities ? { probabilities } : {}),
        decided: true,
        mateIn: mate.mate,
      };
    }
    if (convert) {
      decidedMove =
        winningHumanMove(game, result, probabilities ?? [], rating) ??
        conversionMove(game, found);
    }
  }

  if (decidedMove) {
    return {
      move: decidedMove,
      result,
      ...(probabilities ? { probabilities } : {}),
      decided: true,
      // A known forced mate in the level's own list is already handled by
      // selectEngineMove; keep this path for conversion plans.
      mateIn: shortestMate(game, result)?.mate ?? null,
    };
  }

  // A human favourite the level's shallow search never listed is checked with
  // one short search of its own before it can join the candidates.
  const rescued =
    !probabilities
      ? null
      : await rescuedCandidate(game, result, probabilities, rating, async (uci) => {
          const child = new Chess(fen);
          try {
            child.move({
              from: uci.slice(0, 2),
              to: uci.slice(2, 4),
              promotion: uci[4] || "q",
            });
          } catch {
            return null;
          }
          if (child.isCheckmate()) return 20000;
          if (child.isGameOver()) return 0;
          const found = await search(child.fen(), {
            depth: params.depth,
            movetime: 200,
            multipv: 1,
          }).catch(() => null);
          const line = found?.candidates[0];
          if (!line || line.mate !== null || line.scoreCp === null) return null;
          return -line.scoreCp;
        });

  const considered = rescued
    ? { ...result, candidates: [...result.candidates, rescued] }
    : result;
  const move = selectEngineMove(
    game,
    considered,
    false,
    rating,
    style,
    probabilities,
  );

  return {
    move,
    result: considered,
    ...(probabilities ? { probabilities } : {}),
    decided: false,
    mateIn: shortestMate(game, considered)?.mate ?? null,
  };
}
