import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { Chess, type Square } from "chess.js";
import { Chessboard } from "react-chessboard";
import type { Engine } from "@/lib/engine";
import type { MaiaEngine, HumanProbability } from "@/lib/maia";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Crown,
  Flag,
  LayoutGrid,
  RotateCcw,
  Shield,
  Sparkles,
  Zap,
} from "lucide-react";
import { chooseBotMove } from "@/lib/bot";
import { RATING_PRESETS } from "@/lib/humanizer";
import { humanThinkDelayMs } from "@/lib/think-time";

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
      { title: "Move Coach — Find your next brilliant move" },
      {
        name: "description",
        content:
          "Play chess against HS Engine, an original in-browser chess engine that plays human-looking moves at honest rating levels.",
      },
      { property: "og:title", content: "Move Coach — Find your next brilliant move" },
      {
        property: "og:description",
        content: "Explore eight human-style playing levels for practice and analysis.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: Index,
});

type Side = "w" | "b";
// The search budget grows with the level (searchMsFor). The pause before the
// move appears is separate and varies per position — see think-time.ts.
// The human-move model runs beside the search; a move waits this long past the
// search for it and is played on the heuristic when the model is slower.
const MAIA_GRACE_MS = 150;

function Index() {
  // The first thing the site asks is what kind of session this is: a game
  // against the bot, or a free board to explore.
  const [mode, setMode] = useState<"choose" | "setup">("choose");
  const [setupSide, setSetupSide] = useState<Side>("w");
  const [mySide, setMySide] = useState<Side | null>(null);
  const [orientation, setOrientation] = useState<"white" | "black">("white");
  const [game, setGame] = useState(() => new Chess());
  const [rating, setRating] = useState(1400);
  const [thinking, setThinking] = useState(false);
  const [engineError, setEngineError] = useState("");
  const [searchError, setSearchError] = useState("");
  const [engineReady, setEngineReady] = useState(false);
  const engineRef = useRef<Engine | null>(null);
  const maiaRef = useRef<MaiaEngine | null>(null);
  const maiaFailed = useRef(false);
  const [maiaStatus, setMaiaStatus] = useState<"idle" | "loading" | "ready" | "fallback">("idle");

  useEffect(() => {
    let alive = true;
    void import("@/lib/engine")
      .then(async ({ Engine }) => {
        if (!alive) return;
        const eng = new Engine();
        engineRef.current = eng;
        await eng.ready();
        if (alive) setEngineReady(true);
      })
      .catch((error: unknown) => {
        if (alive)
          setEngineError(
            error instanceof Error ? error.message : "Engine unavailable. Refresh to try again.",
          );
      });
    return () => {
      alive = false;
      engineRef.current?.destroy();
      engineRef.current = null;
      maiaRef.current?.destroy();
      maiaRef.current = null;
    };
  }, []);

  const fen = game.fen();
  const myTurn = mySide !== null && game.turn() === mySide;

  useEffect(() => {
    setSearchError("");
    if (!engineReady || !myTurn || game.isGameOver()) return;
    let cancelled = false;

    // Functional update plus a position guard prevents a late result from
    // moving on a reset/imported board. Preserve PGN history and repetitions.
    function autoPlay(uci: string) {
      if (cancelled) return;
      setGame((current) => {
        if (current.fen() !== fen || current.turn() !== mySide || current.isGameOver())
          return current;
        const next = new Chess();
        next.loadPgn(current.pgn());
        next.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] || "q" });
        return next;
      });
    }

    const run = async (): Promise<void> => {
      const eng = engineRef.current;
      if (!eng) return;
      setThinking(true);
      const startedAt = Date.now();
      const played = game.history({ verbose: true });

      // Start the human-move prediction first; HS Engine searches beside it.
      // A slow or missing model never blocks the move for long: chooseBotMove
      // waits at most MAIA_GRACE_MS past the search for it.
      let prediction: Promise<HumanProbability[]> | undefined;
      if (!maiaFailed.current) {
        if (!maiaRef.current) setMaiaStatus("loading");
        try {
          const { MaiaEngine } = await import("@/lib/maia");
          if (cancelled) return;
          maiaRef.current ??= new MaiaEngine();
          const maia = maiaRef.current;
          prediction = maia.predict(fen, rating).then(
            (moves) => {
              // Report the model status even if this move was already played:
              // the effect that started the download is cancelled when the
              // position changes, but the model keeps loading in this worker.
              if (maiaRef.current === maia) setMaiaStatus("ready");
              return moves;
            },
            (): HumanProbability[] => {
              // A failed prediction is a failed model, not a failed move.
              if (maiaRef.current === maia) {
                maiaFailed.current = true;
                maiaRef.current = null;
                maia.destroy();
                setMaiaStatus("fallback");
              }
              return [];
            },
          );
        } catch {
          maiaFailed.current = true;
          maiaRef.current?.destroy();
          maiaRef.current = null;
          setMaiaStatus("fallback");
        }
      }

      const decision = await chooseBotMove({
        game,
        rating,
        search: (target, options) => eng.analyze(target, options).catch(() => null),
        prediction,
        predictionGraceMs: MAIA_GRACE_MS,
      });
      if (cancelled) return;
      const move = decision.move;
      if (!move) {
        setThinking(false);
        setSearchError(
          "No engine line was returned. Try loading the position again or refreshing the page.",
        );
        return;
      }
      // The pause is presentation only: it overlaps the search, so the piece
      // lands when both are done. Tests drive the board synchronously.
      const pause =
        import.meta.env.MODE === "test" ? 0 : humanThinkDelayMs({ fen, played, move, rating });
      const remaining = pause - (Date.now() - startedAt);
      if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining));
      if (cancelled) return;
      setThinking(false);
      autoPlay(move);
    };
    void run().catch(() => {
      if (!cancelled) {
        setThinking(false);
        setSearchError("Analysis failed. Refresh the page to restart the engine.");
      }
    });
    return () => {
      cancelled = true;
      engineRef.current?.stop();
      setThinking(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fen, myTurn, rating, engineReady]);

  function tryMove(from: string, to: string, promotion = "q") {
    if (!mySide || game.turn() === mySide || game.isGameOver()) return false;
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

  function undo() {
    const g = new Chess();
    g.loadPgn(game.pgn());
    g.undo();
    // Undo a complete exchange so auto-play does not immediately redo the
    // same engine move and prevent the opponent reply from being corrected.
    if (g.turn() === mySide && g.history().length) g.undo();
    setGame(g);
  }

  const historyScrollRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const list = historyScrollRef.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [fen, mySide]);

  const brand = (
    <a href="/" className="brand">
      <span className="brand-icon">
        <Crown size={23} />
      </span>{" "}
      move<span className="text-primary">coach</span>
      <span className="brand-tag">CHESS STUDIO</span>
    </a>
  );
  const history = game.history({ verbose: true });
  const rows: { number: string; white?: string; black?: string }[] = [];
  for (const move of history) {
    const number = move.before.split(" ")[5] ?? "1";
    let row = rows.at(-1);
    if (!row || row.number !== number) {
      row = { number };
      rows.push(row);
    }
    if (move.color === "w") row.white = move.san;
    else row.black = move.san;
  }

  if (!mySide)
    return (
      <div className="studio-shell">
        <header className="studio-header">
          {brand}
          <span className="engine-badge">
            <span className="status-dot" />
            HS Engine · Local analysis
          </span>
        </header>
        {engineError && (
          <p role="alert" className="panel p-4 mt-4 text-sm text-red-300">
            {engineError}
          </p>
        )}
        <main className="setup-layout">
          <section className="setup-intro">
            <div className="intro-kicker">
              <span /> A BETTER MOVE STARTS HERE
            </div>
            <h1>
              Play with purpose.
              <br />
              <em>Think a move ahead.</em>
            </h1>
            <p className="intro-copy">
              Your board. Instant momentum. HS Engine is an original chess engine built for this
              site. Pick a level that matches your strength, then focus on the next move.
            </p>
            <div className="decor-board" aria-hidden="true">
              {Array.from({ length: 64 }, (_, i) => (
                <div key={i} className={(Math.floor(i / 8) + i) % 2 ? "dark-tile" : "light-tile"}>
                  {({ 18: "♚", 27: "♘", 36: "♕" } as Record<number, string>)[i]}
                </div>
              ))}
              <div className="board-caption">
                <Sparkles size={16} /> Every position has a possibility.
              </div>
            </div>
            <div className="intro-features">
              <span>
                <Shield size={16} /> HS Engine runs in your browser
              </span>
              <span>
                <Zap size={16} /> No account needed
              </span>
            </div>
          </section>
          {mode === "choose" ? (
            <section className="setup-card" aria-label="Choose how to start">
              <div className="flex items-start justify-between">
                <div>
                  <p className="eyebrow">FIRST MOVE</p>
                  <h2>Start a game?</h2>
                </div>
                <Crown className="text-muted-foreground" size={21} />
              </div>
              <div className="mode-grid">
                <button
                  type="button"
                  className="choice mode-choice"
                  onClick={() => setMode("setup")}
                >
                  <Sparkles size={19} />
                  <strong>Start a new game</strong>
                  <small>Pick your side and a human-style level, then play from move one.</small>
                </button>
              </div>
            </section>
          ) : (
            <section className="setup-card" aria-label="Session setup">
              <div className="flex items-start justify-between">
                <div>
                  <p className="eyebrow">MAKE IT YOUR GAME</p>
                  <h2>Your session, your rules.</h2>
                </div>
                <button type="button" className="mode-back" onClick={() => setMode("choose")}>
                  <ArrowLeft size={15} /> Back
                </button>
              </div>
              <fieldset>
                <legend>
                  <span className="step-number">01</span> Which side should the bot play?
                </legend>
                <div className="choice-grid two">
                  {(["w", "b"] as Side[]).map((side) => (
                    <button
                      key={side}
                      aria-pressed={setupSide === side}
                      className={`choice side-choice ${setupSide === side ? "selected" : ""}`}
                      onClick={() => setSetupSide(side)}
                    >
                      <span className={side === "w" ? "white-king" : "black-king"}>♚</span>
                      <span>
                        <strong>{side === "w" ? "White" : "Black"}</strong>
                        <small>
                          {side === "w" ? "You start first" : "Your opponent starts first"}
                        </small>
                      </span>
                      {setupSide === side && <Check size={16} />}
                    </button>
                  ))}
                </div>
              </fieldset>
              <fieldset>
                <legend>
                  <span className="step-number">02</span> Choose a human-style level
                </legend>
                <div className="choice-grid two" aria-label="Human-style levels">
                  {RATING_PRESETS.map((preset) => (
                    <button
                      type="button"
                      key={preset.rating}
                      aria-pressed={rating === preset.rating}
                      className={`choice level-choice ${rating === preset.rating ? "selected" : ""}`}
                      onClick={() => setRating(preset.rating)}
                    >
                      <span>
                        <strong>{preset.label}</strong>
                        <small>≈ {preset.rating} strength</small>
                      </span>
                      {rating === preset.rating && <Check size={16} />}
                    </button>
                  ))}
                </div>
                <p className="field-note">
                  Eight playing levels, from 800 to 1800. HS Engine is an original chess engine built
                  for this site. Each level was tuned against standard chess engines so that its
                  play is close to the number shown. These are computer-engine strength estimates,
                  not FIDE ratings, and no level guarantees a win.
                </p>
              </fieldset>
              <p className="field-note">
                Moves are played automatically after a short pause that varies by position — a quick
                recapture, longer when the position is sharp. Maia-2, a model trained on human games,
                helps choose between HS Engine's candidate moves, so the play looks less like a
                machine. The first use downloads a 43 MB model from dxg7.github.io, plus a browser
                runtime; it runs on your device. If the model is unavailable, the built-in opening
                and move-style rules are used instead. Maia groups all levels below 1100 together;
                HS Engine's own search still changes at every level. The 1700 and 1800 levels think
                for about 2.0 and 2.6 seconds per move.
              </p>
              <button
                className="btn-primary start-button"
                onClick={() => {
                  setMySide(setupSide);
                  setOrientation(setupSide === "w" ? "white" : "black");
                }}
              >
                Let’s find your next move <ArrowRight size={19} />
              </button>
              <a href="/analyze" className="btn-ghost screenshot-link">
                <LayoutGrid size={17} /> Open the chess board
              </a>
              <p className="setup-footnote">
                <Shield size={13} /> For practice and post-game analysis only. Do not use engine
                assistance during live games where it is prohibited.
              </p>
            </section>
          )}
        </main>
        <footer className="studio-footer">
          <span>A little more thought. A much better move.</span>
          <span>POWERED BY HS ENGINE</span>
        </footer>
      </div>
    );

  const lastMove = history.at(-1);
  const result = game.isCheckmate()
    ? game.turn() === "w"
      ? "0–1"
      : "1–0"
    : game.isDraw()
      ? "½–½"
      : null;
  const status = game.isGameOver()
    ? game.isCheckmate()
      ? "Checkmate"
      : "Draw"
    : !engineReady
      ? "Loading engine"
      : thinking
        ? "Engine thinking"
        : "Enter your opponent’s move";

  return (
    <main className="focus-game" aria-label="Chess game">
      <section className="focus-board" aria-label="Chessboard">
        <Chessboard
          options={{
            position: fen,
            boardOrientation: orientation,
            onPieceDrop: ({ sourceSquare, targetSquare }) =>
              targetSquare ? tryMove(sourceSquare as Square, targetSquare as Square) : false,
            pieces,
            darkSquareStyle: { backgroundColor: "var(--sq-dark)" },
            lightSquareStyle: { backgroundColor: "var(--sq-light)" },
          }}
        />
      </section>
      <section className="focus-moves" aria-label="Move history">
        <div
          className="focus-move-list"
          ref={historyScrollRef}
          tabIndex={0}
          aria-label="Scrollable move history"
        >
          <table>
            <caption className="sr-only">Move history</caption>
            <thead>
              <tr>
                <th scope="col">
                  <span className="sr-only">Move number</span>#
                </th>
                <th scope="col">
                  {mySide === "w" ? "Bot" : "You"}
                  <small>White</small>
                </th>
                <th scope="col">
                  {mySide === "b" ? "Bot" : "You"}
                  <small>Black</small>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row, i) => (
                <tr key={row.number}>
                  <th scope="row">{row.number}.</th>
                  <td
                    className={
                      i === rows.length - 1 && lastMove?.color === "w" ? "latest-move" : undefined
                    }
                  >
                    {row.white || "—"}
                  </td>
                  <td
                    className={
                      i === rows.length - 1 && lastMove?.color === "b" ? "latest-move" : undefined
                    }
                  >
                    {row.black || "—"}
                  </td>
                </tr>
              ))}
            </tbody>
            {result && (
              <tfoot>
                <tr>
                  <td colSpan={3} className="focus-result">
                    {result}
                    <span className="sr-only"> {status}</span>
                  </td>
                </tr>
              </tfoot>
            )}
          </table>
        </div>
        <div className="focus-controls">
          <button
            aria-label="Undo last turn"
            title="Undo last turn"
            onClick={undo}
            disabled={!history.length}
          >
            <RotateCcw size={16} />
          </button>
          <button
            aria-label="New session"
            title="New session"
            onClick={() => {
              if (window.confirm("End this game and return to setup?")) {
                maiaRef.current?.destroy();
                maiaRef.current = null;
                maiaFailed.current = false;
                setMaiaStatus("idle");
                setGame(new Chess());
                setMySide(null);
              }
            }}
          >
            <Flag size={16} />
          </button>
        </div>
        <p className="sr-only" role="status">
          {status}
          {lastMove ? ` · ${lastMove.color === mySide ? "Bot" : "You"} played ${lastMove.san}` : ""}
        </p>
        {maiaStatus !== "idle" && (
          <p role="status" className="focus-model-status">
            {maiaStatus === "loading"
              ? "Loading the human-move model (first download may take a while)…"
              : maiaStatus === "ready"
                ? "Human-move model active"
                : "Human-move model unavailable; using the built-in heuristic."}
          </p>
        )}
        {(engineError || searchError) && (
          <p role="alert" className="focus-error">
            {engineError || searchError}
          </p>
        )}
      </section>
    </main>
  );
}
