import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { Chess, type Square } from "chess.js";
import { Chessboard } from "react-chessboard";
import type { Engine } from "@/lib/engine";
import {
  ArrowRight,
  Check,
  Crown,
  Flag,
  RotateCcw,
  Settings2,
  Shield,
  Sparkles,
  Swords,
  Zap,
} from "lucide-react";
import { bookMove } from "@/lib/openings";
import { selectEngineMove } from "@/lib/move-policy";
import { pickHumanMove, RATING_PRESETS, STYLE_INFO, type HumanStyle } from "@/lib/humanizer";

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
          "Get natural, human-like move suggestions from a fast, strong engine. Set up your analysis and explore the strongest moves.",
      },
      { property: "og:title", content: "Move Coach — Find your next brilliant move" },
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
// One low-latency search budget; no extra pacing or speed menus.
const FAST_MOVE_MS = 250;

function Index() {
  const [setupSide, setSetupSide] = useState<Side>("w");
  const [maximum, setMaximum] = useState(true);
  const [mySide, setMySide] = useState<Side | null>(null);
  const [orientation, setOrientation] = useState<"white" | "black">("white");
  const [game, setGame] = useState(() => new Chess());
  const [rating, setRating] = useState(2800);
  const [style, setStyle] = useState<HumanStyle>("balanced");
  const [thinking, setThinking] = useState(false);
  const [engineError, setEngineError] = useState("");
  const [searchError, setSearchError] = useState("");
  const [engineReady, setEngineReady] = useState(false);
  const engineRef = useRef<Engine | null>(null);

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
    };
  }, []);

  const fen = game.fen();
  const myTurn = mySide !== null && game.turn() === mySide;

  useEffect(() => {
    setSearchError("");
    if (!engineReady || !myTurn || game.isGameOver()) return;
    let cancelled = false;

    const book = maximum ? null : bookMove(fen);
    if (book) {
      autoPlay(book);
      return () => {
        cancelled = true;
      };
    }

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
      const played = game.history({ verbose: true });
      const result = await eng.analyze(fen, {
        movetime: FAST_MOVE_MS,
        depth: 64,
        multipv: maximum ? 1 : 5,
        position: {
          initialFen: played[0]?.before ?? fen,
          moves: played.map((move) => move.lan),
        },
      });
      if (cancelled) return;
      const move = selectEngineMove(game, result, maximum, rating, style);
      setThinking(false);
      if (!move) {
        setSearchError(
          "No engine line was returned. Try loading the position again or refreshing the page.",
        );
        return;
      }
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
  }, [fen, myTurn, rating, style, maximum, engineReady]);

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
            Stockfish 19 · Local analysis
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
              Your board. Instant momentum. A powerful chess engine in your corner. Set up your
              session, then focus on what matters: the next move.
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
                <Shield size={16} /> Private, in-browser engine
              </span>
              <span>
                <Zap size={16} /> No account needed
              </span>
            </div>
          </section>
          <section className="setup-card" aria-label="Session setup">
            <div className="flex items-start justify-between">
              <div>
                <p className="eyebrow">MAKE IT YOUR GAME</p>
                <h2>Your session, your rules.</h2>
              </div>
              <Settings2 className="text-muted-foreground" size={21} />
            </div>
            <fieldset>
              <legend>
                <span className="step-number">01</span> Which side are you playing?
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
                      <small>{side === "w" ? "I make the first move" : "My opponent starts"}</small>
                    </span>
                    {setupSide === side && <Check size={16} />}
                  </button>
                ))}
              </div>
            </fieldset>
            <fieldset>
              <legend>
                <span className="step-number">02</span> How strong should the engine be?
              </legend>
              <div className="choice-grid two">
                <button
                  aria-pressed={maximum}
                  className={`choice ${maximum ? "selected" : ""}`}
                  onClick={() => setMaximum(true)}
                >
                  <Crown size={20} />
                  <span>
                    <strong>Maximum strength</strong>
                    <small>Best line. Shortest found mate.</small>
                  </span>
                </button>
                <button
                  aria-pressed={!maximum}
                  className={`choice ${!maximum ? "selected" : ""}`}
                  onClick={() => setMaximum(false)}
                >
                  <Swords size={20} />
                  <span>
                    <strong>Human-like</strong>
                    <small>Choose a level and style</small>
                  </span>
                </button>
              </div>
              {!maximum && (
                <div className="human-options">
                  <label htmlFor="rating">
                    Playing level <strong>{rating}</strong>
                  </label>
                  <input
                    id="rating"
                    type="range"
                    min="800"
                    max="2800"
                    step="100"
                    value={rating}
                    onChange={(e) => setRating(+e.target.value)}
                  />
                  <div className="flex flex-wrap gap-2">
                    {RATING_PRESETS.map((p) => (
                      <button
                        key={p.rating}
                        className={`mini-choice ${rating === p.rating ? "selected" : ""}`}
                        onClick={() => setRating(p.rating)}
                      >
                        {p.label}
                      </button>
                    ))}
                  </div>
                  <div className="choice-grid two mt-3">
                    {(Object.keys(STYLE_INFO) as HumanStyle[]).map((s) => (
                      <button
                        key={s}
                        className={`choice ${style === s ? "selected" : ""}`}
                        onClick={() => setStyle(s)}
                        aria-pressed={style === s}
                      >
                        <span>
                          <strong>{STYLE_INFO[s].label}</strong>
                          <small>{STYLE_INFO[s].blurb}</small>
                        </span>
                      </button>
                    ))}
                  </div>
                  <p className="field-note">
                    Levels are approximate styles, not certified Elo ratings.
                  </p>
                </div>
              )}
            </fieldset>
            <fieldset>
              <legend>
                <span className="step-number">03</span> Move speed
              </legend>
              <div className="choice selected">
                <Zap size={20} />
                <span>
                  <strong>As fast as possible</strong>
                  <small>Automatic moves · about 0.25s of engine thinking</small>
                </span>
                <Check size={16} className="ml-auto" />
              </div>
              <p className="field-note">
                The engine plays your move on this board automatically. No confirmation button.
                Startup and device speed can add time; faster searches can miss deeper tactics.
              </p>
            </fieldset>
            <button
              className="btn-primary start-button"
              onClick={() => {
                setMySide(setupSide);
                setOrientation(setupSide === "w" ? "white" : "black");
              }}
            >
              Let’s find your next move <ArrowRight size={19} />
            </button>
            <p className="setup-footnote">
              <Shield size={13} /> Built for practice and analysis. Follow fair-play rules in live
              games.
            </p>
          </section>
        </main>
        <footer className="studio-footer">
          <span>A little more thought. A much better move.</span>
          <span>POWERED BY STOCKFISH 19</span>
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
                  {mySide === "w" ? "You" : "Opponent"}
                  <small>White</small>
                </th>
                <th scope="col">
                  {mySide === "b" ? "You" : "Opponent"}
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
          {lastMove
            ? ` · ${lastMove.color === mySide ? "You" : "Opponent"} played ${lastMove.san}`
            : ""}
        </p>
        {(engineError || searchError) && (
          <p role="alert" className="focus-error">
            {engineError || searchError}
          </p>
        )}
      </section>
    </main>
  );
}
