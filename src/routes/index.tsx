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
import {
  conversionMove,
  convertSearchOptionsFor,
  humanMateChoice,
  mateProbeOptions,
  winningHumanMove,
  rescuedCandidate,
  selectEngineMove,
  shorterMate,
  shortestMate,
  shouldProbeForMate,
} from "@/lib/move-policy";
import { RATING_PRESETS, ratingParams } from "@/lib/humanizer";
import { humanThinkDelayMs, withinDeadline } from "@/lib/think-time";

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
        content: "Explore eight human-style playing levels for practice and analysis.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: Index,
});

type Side = "w" | "b";
// One low-latency search budget. The pause before the move appears is separate
// and varies per position — see think-time.ts — so search strength is unchanged.
const FAST_MOVE_MS = 750;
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
  const [rating, setRating] = useState(2000);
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
      const position = {
        initialFen: played[0]?.before ?? fen,
        moves: played.map((move) => move.lan),
      };
      // The level's own search decides the move and is the whole cost of most
      // replies, so it starts first. It used to be preceded by a short mate
      // probe on every move, which meant seven of the eight levels paid 250 ms
      // per move in positions where nothing was decided at all.
      const search = eng
        .analyze(fen, {
          movetime: FAST_MOVE_MS,
          // Weaker levels get a wider, shallower search: their looseness comes
          // from looking less far ahead and considering human-ish alternatives,
          // not just Stockfish's top five ideas.
          multipv: ratingParams(rating).multipv,
          depth: ratingParams(rating).depth,
          position,
        })
        .catch(() => null);
      // The human model runs from the first move; the selector weights it
      // lightly in the opening, where its raw pick is noisier than the curated
      // preference, and heavily once the middlegame starts. The prediction runs
      // alongside the search and the board never waits more than MAIA_GRACE_MS
      // past the search for it.
      let prediction: Promise<HumanProbability[]> | undefined;
      if (!maiaFailed.current) {
        if (!maiaRef.current) setMaiaStatus("loading");
        try {
          const { MaiaEngine } = await import("@/lib/maia");
          if (cancelled) return;
          maiaRef.current ??= new MaiaEngine();
          prediction = maiaRef.current.predict(fen, rating).then(
            (moves) => {
              if (!cancelled) setMaiaStatus("ready");
              return moves;
            },
            (): HumanProbability[] => {
              // A failed prediction is a failed model, not a failed move.
              if (!cancelled) {
                maiaFailed.current = true;
                maiaRef.current?.destroy();
                maiaRef.current = null;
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
      const result = await search;
      if (cancelled) return;
      if (!result) throw new Error("Analysis failed");
      const predicted = prediction ? await withinDeadline(prediction, MAIA_GRACE_MS) : undefined;
      if (cancelled) return;
      const probabilities = predicted?.length ? predicted : undefined;
      // No level leaves a win on the board. A decided position gets one extra
      // search built for proving mate in the fewest moves — a single line with
      // its whole budget in depth, because width is what stopped the level's own
      // search from seeing the shorter conversion. Anything less than decided
      // falls back to the shallow levels' short probe, and nothing runs at all in
      // an ordinary position. In a bare endgame that search gets a longer budget,
      // because proving an exact king-and-queen mate needs depth the ordinary one
      // does not always reach.
      const convert = convertSearchOptionsFor(game.fen(), result, rating);
      const probe = convert ? null : mateProbeOptions(rating);
      const mateSearch = convert ?? (probe && shouldProbeForMate(rating, result) ? probe : null);
      let decidedMove: string | null = null;
      if (mateSearch) {
        const found = await eng.analyze(fen, { ...mateSearch, position }).catch(() => null);
        if (cancelled) return;
        // The extra search may only ever improve the answer: when the level's own
        // search already reported a mate, the shorter of the two is played.
        const mate = shorterMate(
          shortestMate(game, result),
          found ? shortestMate(game, found) : null,
        );
        if (mate) {
          // Every move that mates in the same number of moves is equally fast;
          // which one is played is the model's call, not the engine's ordering.
          const mateMove =
            humanMateChoice(
              game,
              [...result.candidates, ...(found?.candidates ?? [])],
              probabilities ?? [],
              mate.mate!,
            ) ?? mate.uci;
          setThinking(false);
          autoPlay(mateMove);
          return;
        }
        // A decided position follows the deepest line the bot has, and the model
        // only chooses which winning move inside that line's slack to play, so a
        // won endgame is still finished but not in engine-shaped moves.
        if (convert)
          decidedMove =
            winningHumanMove(game, result, probabilities ?? [], rating) ??
            conversionMove(game, found);
      }
      // The model's own first choice is sometimes not in the level's list at
      // all, because its search is narrow and shallow. One short search of that
      // move alone decides whether it is inside the level's window; only then
      // does it join the candidates, and the usual selection still has its say.
      const rescued =
        decidedMove || probabilities === undefined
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
              const found = await eng
                .analyze(child.fen(), {
                  depth: ratingParams(rating).depth,
                  movetime: 200,
                  multipv: 1,
                })
                .catch(() => null);
              const line = found?.candidates[0];
              if (!line || line.mate !== null || line.scoreCp === null) return null;
              return -line.scoreCp;
            });
      if (cancelled) return;
      const considered = rescued
        ? { ...result, candidates: [...result.candidates, rescued] }
        : result;
      const move =
        decidedMove ??
        (probabilities === undefined
          ? selectEngineMove(game, considered, false, rating, "balanced")
          : selectEngineMove(game, considered, false, rating, "balanced", probabilities));
      if (!move) {
        setThinking(false);
        setSearchError(
          "No engine line was returned. Try loading the position again or refreshing the page.",
        );
        return;
      }
      // Sit on the move for as long as a person would, but count the search as
      // part of that time: the clock starts when the bot starts thinking, so the
      // pause overlaps the search rather than being added after it. It decides
      // only when the piece lands, never which piece.
      // The pause is presentation only; tests drive the board synchronously.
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
          {mode === "choose" ? (
            <section className="setup-card" aria-label="Choose how to start">
              <div className="flex items-start justify-between">
                <div>
                  <p className="eyebrow">FIRST MOVE</p>
                  <h2>Start a game, or open a board?</h2>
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
                <a href="/analyze" className="choice mode-choice">
                  <LayoutGrid size={19} />
                  <strong>Open a chess board</strong>
                  <small>
                    A big board with a suggestion for your next move. Move either side’s pieces.
                  </small>
                </a>
              </div>
              <p className="field-note">
                Both run on your device. No account, no sign-up, no server.
              </p>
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
                        <small>Approx. {preset.rating}</small>
                      </span>
                      {rating === preset.rating && <Check size={16} />}
                    </button>
                  ))}
                </div>
                <p className="field-note">
                  Eight approximate playing levels, not certified Elo ratings or a simulation of a
                  real person. The engine favors common openings, development, central play and king
                  safety. Stronger levels favor highly rated moves; no level guarantees a win.
                </p>
              </fieldset>
              <p className="field-note">
                Moves are played automatically after a short pause that varies by position — a quick
                recapture, longer when the position is sharp. From the first move, Maia-2 adds a
                human-game-trained preference, weighted more heavily once the opening is over. The
                first use downloads a 43 MB model from dxg7.github.io, plus a browser runtime; it
                runs on your device. If unavailable, the built-in heuristic is used instead. Maia's
                rating input groups all levels below 1100 together and all levels 2000 and above
                together; the engine settings still vary by level.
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
