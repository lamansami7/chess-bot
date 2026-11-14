import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { Chess, type Square } from "chess.js";
import { Chessboard } from "react-chessboard";
import type { Engine, EngineResult } from "@/lib/engine";
import { bookMove } from "@/lib/openings";
import {
  explainMove,
  humanThinkTimeMs,
  pickHumanMove,
  RATING_PRESETS,
  STYLE_INFO,
  type HumanPick,
  type HumanStyle,
} from "@/lib/humanizer";

const pieceImgs = import.meta.glob("@/assets/pieces/*.png", {
  eager: true,
  import: "default",
}) as Record<string, string>;
const pieces = Object.fromEntries(
  Object.entries(pieceImgs).map(([path, src]) => {
    const key = path.split("/").pop()!.replace(".png", "");
    return [
      key,
      () => <img src={src} alt={key} draggable={false} style={{ width: "100%", height: "100%" }} />,
    ];
  }),
);

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "Move Coach — human-like chess move helper" },
      {
        name: "description",
        content:
          "Get natural, human-like move suggestions from a fast, strong engine. Pick a rating and style, then play the suggested move on chess.com.",
      },
      { property: "og:title", content: "Move Coach — human-like chess move helper" },
      {
        property: "og:description",
        content: "Natural move suggestions from a fast, strong engine. Pick a rating and style.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: Index,
});

type Side = "w" | "b";
type SpeedKey = "blitz" | "rapid" | "deep";

const SPEEDS: Record<SpeedKey, { label: string; hint: string; movetime: number; depth: number }> = {
  blitz: { label: "Blitz — fast", hint: "~1s per move", movetime: 900, depth: 18 },
  rapid: { label: "Rapid — strong", hint: "~2–3s per move", movetime: 2200, depth: 20 },
  deep: { label: "Deep — strongest", hint: "~5s per move", movetime: 4500, depth: 22 },
};

type Suggestion = HumanPick & {
  scoreText: string;
  pvSan: string;
  depth: number;
  nps: number;
  whiteCp: number | null;
  whiteMate: number | null;
  isBook: boolean;
  alternatives: string[];
};

function toSan(fen: string, uci: string): string {
  try {
    const g = new Chess(fen);
    return g.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] || "q" }).san;
  } catch {
    return uci;
  }
}

function pvToSan(fen: string, pv: string[]): string {
  const g = new Chess(fen);
  const sans: string[] = [];
  for (const uci of pv.slice(0, 6)) {
    try {
      sans.push(
        g.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] || "q" }).san,
      );
    } catch {
      break;
    }
  }
  return sans.join(" ");
}

function whiteScoreOf(
  fen: string,
  r: EngineResult,
): { whiteCp: number | null; whiteMate: number | null } {
  const best = r.candidates[0];
  if (!best) return { whiteCp: null, whiteMate: null };
  const whiteToMove = fen.split(" ")[1] === "w";
  if (best.mate !== null) return { whiteCp: null, whiteMate: best.mate * (whiteToMove ? 1 : -1) };
  if (best.scoreCp !== null)
    return { whiteCp: best.scoreCp * (whiteToMove ? 1 : -1), whiteMate: null };
  return { whiteCp: null, whiteMate: null };
}

function evalPct(whiteCp: number | null, whiteMate: number | null): number {
  if (whiteMate !== null) return whiteMate > 0 ? 96 : whiteMate < 0 ? 4 : 50;
  if (whiteCp === null) return 50;
  return Math.min(98, Math.max(2, 50 + 50 * Math.tanh(whiteCp / 500)));
}

function Index() {
  const [mySide, setMySide] = useState<Side | null>(null);
  const [orientation, setOrientation] = useState<"white" | "black">("white");
  const [game, setGame] = useState(() => new Chess());
  const [rating, setRating] = useState(1800);
  const [style, setStyle] = useState<HumanStyle>("balanced");
  const [speed, setSpeed] = useState<SpeedKey>("blitz");
  const [suggestion, setSuggestion] = useState<Suggestion | null>(null);
  const [live, setLive] = useState<EngineResult | null>(null);
  const [thinking, setThinking] = useState(false);
  const [engineReady, setEngineReady] = useState(false);
  const [fenInput, setFenInput] = useState("");
  const [fenError, setFenError] = useState("");
  const [copied, setCopied] = useState(false);
  const engineRef = useRef<Engine | null>(null);

  useEffect(() => {
    let alive = true;
    import("@/lib/engine").then(({ Engine }) => {
      if (!alive) return;
      const eng = new Engine();
      engineRef.current = eng;
      void eng.ready().then(() => alive && setEngineReady(true));
    });
    return () => {
      alive = false;
      engineRef.current?.destroy();
      engineRef.current = null;
    };
  }, []);

  const fen = game.fen();
  const myTurn = mySide !== null && game.turn() === mySide;
  const speedCfg = SPEEDS[speed];

  useEffect(() => {
    setSuggestion(null);
    setLive(null);
    if (!myTurn || game.isGameOver()) return;
    let cancelled = false;

    const book = bookMove(fen);
    if (book) {
      setSuggestion({
        uci: book,
        san: toSan(fen, book),
        reason: explainMove(fen, book),
        quality: "Best",
        lossCp: 0,
        scoreText: "Book",
        pvSan: toSan(fen, book),
        depth: 0,
        nps: 0,
        whiteCp: null,
        whiteMate: null,
        isBook: true,
        alternatives: [],
      });
      return () => {
        cancelled = true;
      };
    }

    const run = async (): Promise<void> => {
      const eng = engineRef.current;
      if (!eng) {
        setTimeout(() => !cancelled && void run(), 200);
        return;
      }
      setThinking(true);
      const result = await eng.analyze(
        fen,
        { movetime: speedCfg.movetime, depth: speedCfg.depth },
        (r) => !cancelled && setLive(r),
      );
      if (cancelled) return;
      const pick = pickHumanMove(fen, result.candidates, rating, style);
      // Human pacing: wait until a natural "think" time has passed before
      // revealing the move, so it feels like a person thinking, not a robot.
      const humanWait = humanThinkTimeMs(fen, rating);
      const remaining = Math.max(0, humanWait - result.elapsedMs);
      if (remaining > 0) await new Promise((r) => setTimeout(r, remaining));
      if (cancelled) return;
      setThinking(false);
      if (!pick) return;
      const { whiteCp, whiteMate } = whiteScoreOf(fen, result);
      setSuggestion({
        ...pick,
        scoreText: result.scoreText,
        pvSan: pvToSan(fen, result.pv),
        depth: result.depth,
        nps: result.nps,
        whiteCp,
        whiteMate,
        isBook: false,
        alternatives: result.candidates
          .filter((c) => c.uci !== pick.uci)
          .slice(0, 3)
          .map((c) => toSan(fen, c.uci)),
      });
    };
    void run();
    return () => {
      cancelled = true;
      engineRef.current?.stop();
      setThinking(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fen, myTurn, speed, rating, style]);

  function tryMove(from: string, to: string, promotion = "q") {
    const g = new Chess();
    g.loadPgn(game.pgn());
    try {
      g.move({ from, to, promotion });
    } catch {
      return false;
    }
    setGame(g);
    return true;
  }

  function playSuggestion() {
    if (!suggestion) return;
    tryMove(suggestion.uci.slice(0, 2), suggestion.uci.slice(2, 4), suggestion.uci[4] || "q");
  }

  function undo() {
    const g = new Chess();
    g.loadPgn(game.pgn());
    g.undo();
    setGame(g);
  }

  function loadFen() {
    const value = fenInput.trim();
    if (!value) return;
    try {
      const g = new Chess(value);
      setGame(g);
      setFenError("");
      setFenInput("");
    } catch {
      setFenError("That FEN doesn't look valid — check it and try again.");
    }
  }

  async function copyFen() {
    try {
      await navigator.clipboard.writeText(fen);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setFenInput(fen);
    }
  }

  const arrows =
    myTurn && suggestion
      ? [
          {
            startSquare: suggestion.uci.slice(0, 2),
            endSquare: suggestion.uci.slice(2, 4),
            color: "var(--arrow)",
          },
        ]
      : [];

  const evalSource =
    suggestion ?? (live ? { ...whiteScoreOf(fen, live), scoreText: live.scoreText } : null);
  const evalBarPct = evalSource ? evalPct(evalSource.whiteCp, evalSource.whiteMate) : 50;
  const evalLabel = evalSource
    ? evalSource.whiteMate !== null
      ? `M${evalSource.whiteMate}`
      : evalSource.whiteCp !== null
        ? `${evalSource.whiteCp > 0 ? "+" : ""}${(evalSource.whiteCp / 100).toFixed(2)}`
        : evalSource.scoreText
    : "—";

  if (!mySide) {
    return (
      <main className="flex min-h-screen items-center justify-center px-6">
        <div className="panel w-full max-w-md p-8 text-center">
          <p className="eyebrow">Move Coach</p>
          <h1 className="mt-3 font-display text-4xl">Who moves first?</h1>
          <p className="mt-3 text-muted-foreground">The player who starts plays White.</p>
          <div className="mt-8 grid gap-3">
            <button
              className="btn-primary"
              onClick={() => {
                setMySide("w");
                setOrientation("white");
              }}
            >
              I start (I'm White)
            </button>
            <button
              className="btn-ghost"
              onClick={() => {
                setMySide("b");
                setOrientation("black");
              }}
            >
              My opponent starts (I'm Black)
            </button>
          </div>
          <p className="mt-6 text-sm text-muted-foreground">
            You'll get a natural, human-like move suggestion — pick a rating and style after this,
            then play the suggested move on chess.com.
          </p>
        </div>
      </main>
    );
  }

  const history = game.history();
  const status = game.isCheckmate()
    ? "Checkmate"
    : game.isDraw()
      ? "Draw"
      : game.isStalemate()
        ? "Stalemate"
        : myTurn
          ? "Your move"
          : "Opponent's move";

  const qualityColor =
    suggestion?.quality === "Best"
      ? "text-primary"
      : suggestion?.quality === "Good"
        ? "text-sky-300"
        : suggestion?.quality === "Inaccuracy"
          ? "text-amber-300"
          : "text-red-300";

  return (
    <main className="mx-auto grid min-h-screen max-w-6xl items-start content-start gap-8 px-4 py-8 lg:grid-cols-[minmax(0,1fr)_360px]">
      <div className="mx-auto w-full max-w-[640px]">
        <Chessboard
          options={{
            position: fen,
            boardOrientation: orientation,
            onPieceDrop: ({ sourceSquare, targetSquare }) =>
              targetSquare ? tryMove(sourceSquare as Square, targetSquare as Square) : false,
            arrows,
            pieces,
            darkSquareStyle: { backgroundColor: "var(--sq-dark)" },
            lightSquareStyle: { backgroundColor: "var(--sq-light)" },
          }}
        />
        <div className="mt-3 flex items-center gap-3">
          <div
            className="h-2 flex-1 overflow-hidden rounded-full bg-secondary"
            aria-label={`Evaluation ${evalLabel}`}
          >
            <div
              className="h-full bg-primary transition-all duration-500"
              style={{ width: `${evalBarPct}%` }}
            />
          </div>
          <span className="w-16 text-right text-sm tabular-nums text-muted-foreground">
            {evalLabel}
          </span>
        </div>
        <p className="mt-2 text-center text-xs text-muted-foreground">
          Eval bar: left = White better, right = Black better.{" "}
          {engineReady ? "Engine ready." : "Loading engine…"}
        </p>
      </div>

      <aside className="flex flex-col gap-4">
        <div className="panel p-6">
          <p className="eyebrow">{status}</p>
          {game.isGameOver() ? (
            <p className="mt-2 font-display text-3xl">Game over</p>
          ) : myTurn ? (
            <>
              <p className="mt-2 text-sm text-muted-foreground">
                {thinking ? `Thinking like a ${rating} player…` : "Suggested move"}
              </p>
              <p className="font-display text-6xl text-primary">
                {suggestion?.san || (thinking ? "…" : "—")}
              </p>
              {suggestion && (
                <>
                  <p className={`mt-1 text-sm font-semibold ${qualityColor}`}>
                    {suggestion.isBook ? "Book move" : suggestion.quality}
                    {suggestion.lossCp > 0 ? ` · ${suggestion.lossCp}cp off best` : ""}
                  </p>
                  <p className="mt-2 text-sm text-muted-foreground">{suggestion.reason}</p>
                  {!suggestion.isBook && suggestion.pvSan && (
                    <p className="mt-2 text-xs text-muted-foreground">Line: {suggestion.pvSan}</p>
                  )}
                  {!suggestion.isBook && suggestion.alternatives.length > 0 && (
                    <p className="mt-1 text-xs text-muted-foreground">
                      Also considered: {suggestion.alternatives.join(", ")}
                    </p>
                  )}
                  <p className="mt-2 text-xs text-muted-foreground">
                    Eval {suggestion.scoreText}
                    {suggestion.depth > 0 ? ` · depth ${suggestion.depth}` : ""}
                    {suggestion.nps > 0 ? ` · ${(suggestion.nps / 1000).toFixed(0)}k nps` : ""}
                  </p>
                  <button className="btn-primary mt-4 w-full" onClick={playSuggestion}>
                    Play this move
                  </button>
                  <p className="mt-2 text-xs text-muted-foreground">
                    Play it on chess.com, then drag your opponent's reply here.
                  </p>
                </>
              )}
            </>
          ) : (
            <p className="mt-2 text-muted-foreground">
              Your move was played. Make it on chess.com, then drag your opponent's piece here to
              enter their reply.
            </p>
          )}
        </div>

        <div className="panel p-6">
          <p className="eyebrow">Play like</p>
          <div className="mt-3 flex flex-wrap gap-2">
            {RATING_PRESETS.map((p) => (
              <button
                key={p.rating}
                onClick={() => setRating(p.rating)}
                className={`rounded-lg border px-3 py-1.5 text-sm font-semibold transition ${
                  rating === p.rating
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-border bg-secondary text-secondary-foreground hover:bg-accent"
                }`}
              >
                {p.label} {p.rating}
              </button>
            ))}
          </div>
          <label className="mt-4 block text-sm text-muted-foreground">
            Rating: <span className="font-semibold text-foreground">{rating}</span> — lower ratings
            play more human mistakes, higher ratings play near-perfect.
          </label>
          <input
            type="range"
            min={800}
            max={2800}
            step={100}
            value={rating}
            onChange={(e) => setRating(+e.target.value)}
            className="mt-2 w-full accent-primary"
          />
          <div className="mt-4 grid grid-cols-2 gap-2">
            {(Object.keys(STYLE_INFO) as HumanStyle[]).map((s) => (
              <button
                key={s}
                onClick={() => setStyle(s)}
                className={`rounded-lg border px-3 py-2 text-left transition ${
                  style === s
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-border bg-secondary text-secondary-foreground hover:bg-accent"
                }`}
              >
                <span className="block text-sm font-semibold">{STYLE_INFO[s].label}</span>
                <span className="block text-xs opacity-80">{STYLE_INFO[s].blurb}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="panel p-6">
          <p className="eyebrow">Speed</p>
          <div className="mt-3 grid gap-2">
            {(Object.keys(SPEEDS) as SpeedKey[]).map((k) => (
              <button
                key={k}
                onClick={() => setSpeed(k)}
                className={`rounded-lg border px-3 py-2 text-left transition ${
                  speed === k
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-border bg-secondary text-secondary-foreground hover:bg-accent"
                }`}
              >
                <span className="block text-sm font-semibold">{SPEEDS[k].label}</span>
                <span className="block text-xs opacity-80">{SPEEDS[k].hint}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="panel p-6">
          <p className="eyebrow">Sync with chess.com</p>
          <div className="mt-3 flex gap-2">
            <button className="btn-ghost flex-1 !px-3 !py-2 text-sm" onClick={() => void copyFen()}>
              {copied ? "Copied!" : "Copy FEN"}
            </button>
            <button
              className="btn-ghost flex-1 !px-3 !py-2 text-sm"
              onClick={() => setOrientation((o) => (o === "white" ? "black" : "white"))}
            >
              Flip board
            </button>
          </div>
          <input
            type="text"
            value={fenInput}
            onChange={(e) => setFenInput(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && loadFen()}
            placeholder="Paste a FEN to load a position…"
            className="mt-3 w-full rounded-lg border border-input bg-background px-3 py-2 text-sm"
          />
          {fenError && <p className="mt-2 text-xs text-red-300">{fenError}</p>}
          <button className="btn-primary mt-2 w-full !py-2 text-sm" onClick={loadFen}>
            Load position
          </button>
          <p className="mt-2 text-xs text-muted-foreground">
            Loading a FEN starts a fresh move list.
          </p>
        </div>

        <div className="panel max-h-56 overflow-auto p-6 text-sm">
          <p className="eyebrow mb-2">Moves</p>
          <ol className="grid grid-cols-[auto_1fr_1fr] gap-x-4 gap-y-1">
            {Array.from({ length: Math.ceil(history.length / 2) }).map((_, i) => (
              <li key={i} className="contents">
                <span className="text-muted-foreground">{i + 1}.</span>
                <span>{history[i * 2]}</span>
                <span>{history[i * 2 + 1] ?? ""}</span>
              </li>
            ))}
          </ol>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <button className="btn-ghost" onClick={undo} disabled={!history.length}>
            Undo
          </button>
          <button
            className="btn-ghost"
            onClick={() => {
              setGame(new Chess());
              setMySide(null);
            }}
          >
            New game
          </button>
        </div>
      </aside>
    </main>
  );
}
