import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { Chess } from "chess.js";
import { Chessboard } from "react-chessboard";
import { ArrowLeft, Crown } from "lucide-react";
import { explainMove } from "@/lib/humanizer";
import type { Engine } from "@/lib/engine";

const pieceImgs = import.meta.glob("@/assets/pieces/*.png", {
  eager: true,
  import: "default",
}) as Record<string, string>;
const pieces = Object.fromEntries(
  Object.entries(pieceImgs).map(([path, src]) => [
    path.split("/").pop()!.replace(".png", ""),
    () => <img src={src} alt="" draggable={false} style={{ width: "100%", height: "100%" }} />,
  ]),
);

export const Route = createFileRoute("/analyze")({
  head: () => ({
    meta: [
      { title: "Move Coach — Chess board" },
      {
        name: "description",
        content: "A big chess board with a suggestion for your next move, in the browser.",
      },
    ],
  }),
  component: Analyze,
});

type Suggestion = { uci: string; san: string; evalText: string; reason: string };

/** The same position with the side to move the player answered. */
function withTurn(fen: string, turn: "w" | "b") {
  const parts = fen.split(" ");
  if (parts[1] === turn) return fen;
  parts[1] = turn;
  // An en passant square only belongs to the side that just moved.
  parts[3] = "-";
  return parts.join(" ");
}

function Analyze() {
  const [position, setPosition] = useState(() => new Chess().fen());
  const [orientation, setOrientation] = useState<"white" | "black">("white");
  /** The side the player has, once they answer. */
  const [side, setSide] = useState<"white" | "black" | null>(null);
  const [turn, setTurn] = useState<"w" | "b">("w");
  /**
   * Whose move the player says it is.
   *
   * It decides the side to move and whether the engine runs at all: suggesting
   * a move when the opponent is on the clock is wrong. The reader asks once,
   * and the answer is kept as moves are played.
   */
  const [mover, setMover] = useState<"me" | "opponent" | null>(null);
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const engineRef = useRef<Engine | null>(null);

  useEffect(
    () => () => {
      engineRef.current?.destroy();
      engineRef.current = null;
    },
    [],
  );

  const fen = useMemo(() => withTurn(position, turn), [position, turn]);

  /** Answer which side the player has; it also fixes how the board is drawn. */
  function chooseSide(next: "white" | "black") {
    setSide(next);
    setOrientation(next);
  }

  /**
   * Answer the turn question once: set the side to move, and if it is the
   * player's move, start the suggestion straight away.
   */
  function answerMover(who: "me" | "opponent") {
    const mine: "w" | "b" = orientation === "white" ? "w" : "b";
    const nextTurn: "w" | "b" = who === "me" ? mine : mine === "w" ? "b" : "w";
    setMover(who);
    setTurn(nextTurn);
    setSuggestions([]);
    if (who === "me") void suggest(withTurn(position, nextTurn));
  }

  /** Play one move on the board, for whichever side is to move. */
  function playMove(from: string, to: string) {
    if (side === null || mover === null) return false;
    const game = new Chess(fen);
    try {
      game.move({ from, to, promotion: "q" });
    } catch {
      return false;
    }
    commitPosition(game);
    return true;
  }

  /** Keep a position reached on the board, then ask for the next move. */
  function commitPosition(game: Chess) {
    const next = game.fen();
    setPosition(next);
    setTurn(game.turn());
    setSuggestions([]);
    const mine: "w" | "b" = orientation === "white" ? "w" : "b";
    const nextMover: "me" | "opponent" = game.turn() === mine ? "me" : "opponent";
    setMover(nextMover);
    if (nextMover === "me") void suggest(next);
  }

  async function suggest(next: string = fen) {
    setBusy(true);
    setError("");
    try {
      const { Engine } = await import("@/lib/engine");
      engineRef.current ??= new Engine();
      const engine = engineRef.current;
      await engine.ready();
      const result = await engine.analyze(next, { movetime: 1400, depth: 20, multipv: 3 });
      const list = result.candidates.slice(0, 3).map((candidate) => {
        const probe = new Chess(next);
        let san = candidate.uci;
        try {
          san = probe.move({
            from: candidate.uci.slice(0, 2),
            to: candidate.uci.slice(2, 4),
            promotion: candidate.uci[4] || "q",
          }).san;
        } catch {
          // keep the UCI move when chess.js refuses it
        }
        return {
          uci: candidate.uci,
          san,
          evalText:
            candidate.mate !== null
              ? `#${candidate.mate > 0 ? candidate.mate : `-${Math.abs(candidate.mate)}`}`
              : ((candidate.scoreCp ?? 0) / 100).toFixed(2),
          reason: explainMove(next, candidate.uci),
        };
      });
      setSuggestions(list);
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "The engine could not analyse this position.",
      );
    } finally {
      setBusy(false);
    }
  }

  const arrows = suggestions.slice(0, 2).map((suggestion, index) => ({
    startSquare: suggestion.uci.slice(0, 2),
    endSquare: suggestion.uci.slice(2, 4),
    color: index === 0 ? "oklch(0.84 0.14 125 / 0.85)" : "oklch(0.84 0.14 125 / 0.4)",
  }));

  return (
    <div className="studio-shell">
      <header className="studio-header">
        <a href="/" className="brand">
          <span className="brand-icon">
            <Crown size={23} />
          </span>{" "}
          move<span className="text-primary">coach</span>
          <span className="brand-tag">CHESS STUDIO</span>
        </a>
        <a href="/" className="analyze-back">
          <ArrowLeft size={16} /> Back to play
        </a>
      </header>

      <main className="analyze-layout">
        <section className="panel analyze-result-panel">
          <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 14 }}>
            <div
              style={{
                width: "100%",
                maxWidth: "min(820px, 74vh)",
                borderRadius: 4,
                overflow: "hidden",
                boxShadow: "0 14px 50px oklch(0 0 0 / 0.2)",
              }}
            >
              <Chessboard
                options={{
                  position: fen,
                  boardOrientation: orientation,
                  onPieceDrop: ({ sourceSquare, targetSquare }) =>
                    targetSquare ? playMove(sourceSquare, targetSquare) : false,
                  allowDragging: mover !== null,
                  pieces,
                  arrows,
                  darkSquareStyle: { backgroundColor: "var(--sq-dark)" },
                  lightSquareStyle: { backgroundColor: "var(--sq-light)" },
                }}
              />
            </div>

            {side === null ? (
              <div
                style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 8 }}
              >
                <h2 className="analyze-title">Which side are you playing?</h2>
                <div
                  className="shot-turn-choices"
                  role="group"
                  aria-label="Which side are you playing?"
                >
                  <button type="button" className="shot-chip" onClick={() => chooseSide("white")}>
                    White
                  </button>
                  <button type="button" className="shot-chip" onClick={() => chooseSide("black")}>
                    Black
                  </button>
                </div>
              </div>
            ) : mover === null ? (
              <div
                style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 8 }}
              >
                <h2 className="analyze-title">Who&rsquo;s moving?</h2>
                <div className="shot-turn-choices" role="group" aria-label="Who is moving?">
                  <button type="button" className="shot-chip" onClick={() => answerMover("me")}>
                    Me
                  </button>
                  <button
                    type="button"
                    className="shot-chip"
                    onClick={() => answerMover("opponent")}
                  >
                    My opponent
                  </button>
                </div>
              </div>
            ) : mover === "opponent" ? (
              <p className="field-note wait">
                Their move. Drag one of their pieces to play it, then I&rsquo;ll suggest yours.
              </p>
            ) : null}

            {busy && <p className="field-note">Looking at the position…</p>}

            {mover === "me" &&
              !busy &&
              (suggestions.length ? (
                <ol className="shot-suggestions" style={{ width: "100%", maxWidth: 820 }}>
                  {suggestions.map((suggestion, index) => (
                    <li key={suggestion.uci}>
                      <button
                        type="button"
                        className="shot-suggestion"
                        onClick={() =>
                          playMove(suggestion.uci.slice(0, 2), suggestion.uci.slice(2, 4))
                        }
                      >
                        <span className="shot-suggestion-rank">{index + 1}</span>
                        <strong>{suggestion.san}</strong>
                        <span className="shot-suggestion-eval">{suggestion.evalText}</span>
                        <small>{suggestion.reason}</small>
                      </button>
                    </li>
                  ))}
                </ol>
              ) : (
                <p className="field-note">
                  No move to suggest for this position. You can still move the pieces on the board.
                </p>
              ))}

            {error && (
              <p role="alert" className="focus-error">
                {error}
              </p>
            )}
          </div>
        </section>
      </main>
    </div>
  );
}
