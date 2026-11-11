import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { Chess, type Square } from "chess.js";
import { Chessboard } from "react-chessboard";
import type { Engine, EngineResult } from "@/lib/engine";
import { bookMove } from "@/lib/openings";

const pieceImgs = import.meta.glob("@/assets/pieces/*.png", { eager: true, import: "default" }) as Record<string, string>;
const pieces = Object.fromEntries(
  Object.entries(pieceImgs).map(([path, src]) => {
    const key = path.split("/").pop()!.replace(".png", "");
    return [key, () => <img src={src} alt={key} draggable={false} style={{ width: "100%", height: "100%" }} />];
  }),
);

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "Move Coach — Stockfish chess move helper" },
      { name: "description", content: "Enter the moves of your game and get Stockfish's best move instantly." },
      { property: "og:title", content: "Move Coach — Stockfish chess move helper" },
      { property: "og:description", content: "Enter the moves of your game and get Stockfish's best move instantly." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: Index,
});

type Side = "w" | "b";

function Index() {
  const [mySide, setMySide] = useState<Side | null>(null);
  const [game, setGame] = useState(() => new Chess());
  const [depth, setDepth] = useState(1000);
  const [result, setResult] = useState<EngineResult | null>(null);
  const [thinking, setThinking] = useState(false);
  const engineRef = useRef<Engine | null>(null);

  useEffect(() => {
    let alive = true;
    import("@/lib/engine").then(({ Engine }) => {
      if (alive) engineRef.current = new Engine();
    });
    return () => {
      alive = false;
      engineRef.current?.destroy();
    };
  }, []);

  const fen = game.fen();
  const myTurn = mySide !== null && game.turn() === mySide;

  useEffect(() => {
    setResult(null);
    if (!myTurn || game.isGameOver()) return;
    let cancelled = false;
    const applyMove = (mv: string) =>
      setGame((prev) => {
        if (prev.fen() !== fen) return prev;
        const g = new Chess();
        g.loadPgn(prev.pgn());
        try {
          g.move({ from: mv.slice(0, 2), to: mv.slice(2, 4), promotion: mv[4] || "q" });
        } catch {
          return prev;
        }
        return g;
      });
    const book = bookMove(fen);
    if (book) {
      setResult({ bestMove: book, scoreText: "Book", pv: [book] });
      const t = setTimeout(() => !cancelled && applyMove(book), 350);
      return () => {
        cancelled = true;
        clearTimeout(t);
      };
    }
    const run = () => {
      const eng = engineRef.current;
      if (!eng) return void setTimeout(run, 200);
      setThinking(true);
      eng
        .analyze(fen, depth, (r) => !cancelled && setResult(r))
        .then((r) => {
          if (!cancelled) {
            setResult(r);
            setThinking(false);
            if (r.bestMove) applyMove(r.bestMove);
          }
        });
    };
    run();
    return () => {
      cancelled = true;
      engineRef.current?.stop();
    };
  }, [fen, myTurn, depth]);

  const bestSan = useMemo(() => {
    if (!result?.bestMove) return "";
    try {
      const g = new Chess(fen);
      const m = g.move({
        from: result.bestMove.slice(0, 2),
        to: result.bestMove.slice(2, 4),
        promotion: result.bestMove[4] || "q",
      });
      return m.san;
    } catch {
      return "";
    }
  }, [result, fen]);

  function tryMove(from: string, to: string) {
    const g = new Chess();
    g.loadPgn(game.pgn());
    try {
      g.move({ from, to, promotion: "q" });
    } catch {
      return false;
    }
    setGame(g);
    return true;
  }

  function playBest() {
    if (result?.bestMove) tryMove(result.bestMove.slice(0, 2), result.bestMove.slice(2, 4));
  }

  function undo() {
    const g = new Chess();
    g.loadPgn(game.pgn());
    g.undo();
    setGame(g);
  }

  const arrows =
    myTurn && result?.bestMove
      ? [{ startSquare: result.bestMove.slice(0, 2), endSquare: result.bestMove.slice(2, 4), color: "var(--arrow)" }]
      : [];

  if (!mySide) {
    return (
      <main className="flex min-h-screen items-center justify-center px-6">
        <div className="panel w-full max-w-md p-8 text-center">
          <p className="eyebrow">Move Coach</p>
          <h1 className="mt-3 font-display text-4xl">Who moves first?</h1>
          <p className="mt-3 text-muted-foreground">The player who starts plays White.</p>
          <div className="mt-8 grid gap-3">
            <button className="btn-primary" onClick={() => setMySide("w")}>
              I start (I'm White)
            </button>
            <button className="btn-ghost" onClick={() => setMySide("b")}>
              My opponent starts (I'm Black)
            </button>
          </div>
        </div>
      </main>
    );
  }

  const history = game.history();
  const status = game.isCheckmate()
    ? "Checkmate"
    : game.isDraw()
      ? "Draw"
      : myTurn
        ? "Your move"
        : "Opponent's move";

  return (
    <main className="mx-auto grid min-h-screen max-w-6xl items-start content-start gap-8 px-4 py-8 lg:grid-cols-[minmax(0,1fr)_340px]">
      <div className="mx-auto w-full max-w-[640px]">
        <Chessboard
          options={{
            position: fen,
            boardOrientation: mySide === "w" ? "white" : "black",
            onPieceDrop: ({ sourceSquare, targetSquare }) =>
              targetSquare ? tryMove(sourceSquare as Square, targetSquare as Square) : false,
            arrows,
            pieces,
            darkSquareStyle: { backgroundColor: "var(--sq-dark)" },
            lightSquareStyle: { backgroundColor: "var(--sq-light)" },
          }}
        />
      </div>

      <aside className="flex flex-col gap-4">
        <div className="panel p-6">
          <p className="eyebrow">{status}</p>
          {game.isGameOver() ? (
            <p className="mt-2 font-display text-3xl">Game over</p>
          ) : myTurn ? (
            <>
              <p className="mt-2 text-sm text-muted-foreground">Best move</p>
              <p className="font-display text-6xl text-primary">{bestSan || "…"}</p>
              <p className="mt-2 text-sm text-muted-foreground">
                Eval {result?.scoreText || "—"} {thinking ? "· thinking…" : `· ${depth / 1000}s`}
              </p>
              <button className="btn-primary mt-4 w-full" onClick={playBest} disabled={!bestSan}>
                Play this move
              </button>
            </>
          ) : (
            <p className="mt-2 text-muted-foreground">
              Your move was played. Make it on chess.com, then drag your opponent's piece here to enter their reply.
            </p>
          )}
        </div>

        <div className="panel p-6">
          <label className="text-sm text-muted-foreground">Think time ({depth / 1000}s per move — more time = stronger)</label>
          <input
            type="range"
            min={300}
            max={5000}
            step={100}
            value={depth}
            onChange={(e) => setDepth(+e.target.value)}
            className="mt-2 w-full accent-primary"
          />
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
