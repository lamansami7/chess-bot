import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { Chess } from "chess.js";
import { Chessboard } from "react-chessboard";
import { ArrowLeft, Crown, Upload } from "lucide-react";
import {
  LOW_CONFIDENCE,
  PIECE_CODES,
  detectBoardBox,
  readBoard,
  squareName,
  toFen,
  type BoardBox,
  type CellGuess,
  type PieceCode,
  type Pixels,
} from "@/lib/board-reader";
import { explainMove } from "@/lib/humanizer";
import type { Engine } from "@/lib/engine";

const pieceImgs = import.meta.glob("@/assets/pieces/*.png", {
  eager: true,
  import: "default",
}) as Record<string, string>;
const pieceSrcs = Object.fromEntries(
  Object.entries(pieceImgs).map(([path, src]) => [path.split("/").pop()!.replace(".png", ""), src]),
) as Record<PieceCode, string>;
const pieces = Object.fromEntries(
  Object.entries(pieceImgs).map(([path, src]) => [
    path.split("/").pop()!.replace(".png", ""),
    () => <img src={src} alt="" draggable={false} style={{ width: "100%", height: "100%" }} />,
  ]),
);

export const Route = createFileRoute("/analyze")({
  head: () => ({
    meta: [
      { title: "Move Coach — Read a screenshot" },
      {
        name: "description",
        content:
          "Upload a screenshot of a chess game and get the position and the best next moves, in the browser.",
      },
    ],
  }),
  component: Analyze,
});

type Suggestion = { uci: string; san: string; evalText: string; reason: string };

/** Long edge of the working copy of the screenshot, in pixels. */
const MAX_EDGE = 1400;

function Analyze() {
  const [pixels, setPixels] = useState<Pixels | null>(null);
  const [preview, setPreview] = useState<string>("");
  const [box, setBox] = useState<BoardBox | null>(null);
  const [squares, setSquares] = useState<CellGuess[]>([]);
  const [orientation, setOrientation] = useState<"white" | "black">("white");
  /** The side the player has, once they answer. */
  const [side, setSide] = useState<"white" | "black" | null>(null);
  const [turn, setTurn] = useState<"w" | "b">("w");
  /**
   * Whose move the player says it is.
   *
   * A screenshot says nothing about that, and everything downstream depends on
   * it: suggesting a move when the opponent is on the clock is wrong. So the
   * reader asks once, as soon as the board is up, and the answer decides the
   * turn and whether the engine runs at all.
   */
  const [mover, setMover] = useState<"me" | "opponent" | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  /** The position reached on the board after moves, when there are any. */
  const [liveFen, setLiveFen] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const engineRef = useRef<Engine | null>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const boardRef = useRef<HTMLElement>(null);
  /** Counts finished reads of a new image, so the board can be brought up once. */
  const [reads, setReads] = useState(0);
  const dragRef = useRef<{ mode: "move" | "resize"; x: number; y: number; box: BoardBox } | null>(
    null,
  );

  useEffect(
    () => () => {
      engineRef.current?.destroy();
      engineRef.current = null;
    },
    [],
  );

  const fen = useMemo(() => toFen(squares, turn), [squares, turn]);

  /** Read a screenshot into squares, keeping the board box the caller chose. */
  function applyRead(
    image: Pixels,
    options: { box?: BoardBox; orientation?: "white" | "black"; turn?: "w" | "b" } = {},
  ) {
    const read = readBoard(image, {
      orientation: options.orientation ?? orientation,
      turn: options.turn ?? turn,
      ...(options.box ? { box: options.box } : {}),
    });
    setBox(read.box);
    setSquares(read.squares);
    setOrientation(read.orientation);
    setSuggestions([]);
    setLiveFen(null);
    setSelected(null);
  }

  async function loadFile(file: File) {
    setError("");
    if (!file.type.startsWith("image/")) {
      setError("That file is not an image. Try a PNG or JPEG screenshot.");
      return;
    }
    try {
      const bitmap = await createImageBitmap(file);
      const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const context = canvas.getContext("2d");
      if (!context) throw new Error("This browser cannot read images");
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const data = context.getImageData(0, 0, canvas.width, canvas.height);
      const image: Pixels = { width: canvas.width, height: canvas.height, data: data.data };
      setPixels(image);
      setPreview(canvas.toDataURL("image/png"));
      // A new screenshot is a new position, so the turn has to be asked again.
      setMover(null);
      setSide(null);
      setTurn("w");
      const detected = detectBoardBox(image);
      applyRead(image, { box: detected });
      setReads((count) => count + 1);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "That image could not be read.");
    }
  }

  // Uploading a picture should land on the board, not on the screenshot: the
  // board is what the whole page is about, and on a laptop it starts below the
  // fold. Runs only for a new image, not for re-reading the same one.
  useEffect(() => {
    if (!reads) return;
    const target = boardRef.current;
    if (!target) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    target.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "start" });
  }, [reads]);

  // Pasting a screenshot is the fastest path when the image is already on the
  // clipboard, so it is accepted anywhere on the page.
  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      const file = Array.from(event.clipboardData?.files ?? [])[0];
      if (file) void loadFile(file);
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  });

  function toImage(event: React.PointerEvent) {
    const stage = stageRef.current;
    if (!stage || !pixels) return { x: 0, y: 0, ratio: 1 };
    const rect = stage.getBoundingClientRect();
    const ratio = pixels.width / rect.width;
    return {
      x: (event.clientX - rect.left) * ratio,
      y: (event.clientY - rect.top) * ratio,
      ratio,
    };
  }

  function onPointerDown(event: React.PointerEvent, mode: "move" | "resize") {
    if (!box) return;
    event.preventDefault();
    event.stopPropagation();
    (event.target as HTMLElement).setPointerCapture(event.pointerId);
    const point = toImage(event);
    dragRef.current = { mode, x: point.x, y: point.y, box };
  }

  function onPointerMove(event: React.PointerEvent) {
    const drag = dragRef.current;
    if (!drag || !pixels) return;
    const point = toImage(event);
    const dx = point.x - drag.x;
    const dy = point.y - drag.y;
    if (drag.mode === "move") {
      setBox({
        x: Math.max(0, Math.min(pixels.width - drag.box.size, drag.box.x + dx)),
        y: Math.max(0, Math.min(pixels.height - drag.box.size, drag.box.y + dy)),
        size: drag.box.size,
      });
    } else {
      const size = Math.max(
        80,
        Math.min(
          pixels.width - drag.box.x,
          pixels.height - drag.box.y,
          drag.box.size + Math.max(dx, dy),
        ),
      );
      setBox({ ...drag.box, size });
    }
  }

  function onPointerUp() {
    const drag = dragRef.current;
    dragRef.current = null;
    if (!drag || !pixels || !box) return;
    // One read per gesture: sampling 64 squares costs a few hundred milliseconds,
    // which is fine on release and not fine on every pointer move.
    if (
      Math.abs(box.x - drag.box.x) +
        Math.abs(box.y - drag.box.y) +
        Math.abs(box.size - drag.box.size) >
      2
    ) {
      applyRead(pixels, { box });
    }
  }

  function setSquarePiece(index: number, piece: PieceCode | null) {
    setSquares((current) => {
      const next = current.map((cell) => ({ ...cell }));
      next[index] = { piece, confidence: 1 };
      return next;
    });
    setSelected(null);
    setSuggestions([]);
    setLiveFen(null);
  }

  /** Answer which side the player has; it also fixes how the board is drawn. */
  function chooseSide(next: "white" | "black") {
    setSide(next);
    setOrientation(next);
    if (!pixels) return;
    applyRead(pixels, { orientation: next, ...(box ? { box } : {}) });
  }

  /**
   * Answer the turn question once: set the side to move, and if it is the
   * player's move, start the suggestion straight away instead of making them
   * press another button.
   */
  function answerMover(who: "me" | "opponent") {
    if (!squares.length) return;
    // The board is drawn from the player's side, because the side question has
    // already fixed the orientation.
    const mine: "w" | "b" = orientation === "white" ? "w" : "b";
    const nextTurn: "w" | "b" = who === "me" ? mine : mine === "w" ? "b" : "w";
    setMover(who);
    setTurn(nextTurn);
    setSelected(null);
    setSuggestions([]);
    if (who === "me") void suggest(toFen(squares, nextTurn));
  }

  /** Play one move on the board, for whichever side is to move. */
  function playMove(from: string, to: string) {
    if (side === null || mover === null) return false;
    let game: Chess | null = null;
    try {
      game = new Chess(liveFen ?? fen);
    } catch {
      // Not a legal chess position, so chess.js cannot load it. Let the piece
      // move anyway; the board has to stay usable, and a square can be fixed
      // below.
      game = null;
    }
    if (game) {
      try {
        game.move({ from, to, promotion: "q" });
      } catch {
        return false;
      }
      commitPosition(game);
      return true;
    }
    return moveBrokenPosition(from, to);
  }

  /** Move a piece on a position chess.js refuses to load, so the board works. */
  function moveBrokenPosition(from: string, to: string) {
    const a = squares.findIndex((_, index) => squareName(index) === from);
    const b = squares.findIndex((_, index) => squareName(index) === to);
    if (a < 0 || b < 0) return false;
    const piece = squares[a]?.piece;
    if (!piece) return false;
    const promoted =
      piece === "wP" && to.endsWith("8") ? "wQ" : piece === "bP" && to.endsWith("1") ? "bQ" : piece;
    const next = squares.map((cell) => ({ ...cell }));
    next[a] = { piece: null, confidence: 1 };
    next[b] = { piece: promoted, confidence: 1 };
    const nextTurn: "w" | "b" = turn === "w" ? "b" : "w";
    setSquares(next);
    setTurn(nextTurn);
    setLiveFen(null);
    setSelected(null);
    setSuggestions([]);
    const mine: "w" | "b" = orientation === "white" ? "w" : "b";
    setMover(nextTurn === mine ? "me" : "opponent");
    return true;
  }

  /** Keep a position reached on the board, then ask for the next move. */
  function commitPosition(game: Chess) {
    const next = game.fen();
    setLiveFen(next);
    setTurn(game.turn());
    setSuggestions([]);
    setSelected(null);
    const mine: "w" | "b" = orientation === "white" ? "w" : "b";
    const nextMover: "me" | "opponent" = game.turn() === mine ? "me" : "opponent";
    setMover(nextMover);
    if (nextMover === "me") void suggest(next);
  }

  async function suggest(position: string = fen) {
    if (!squares.length) return;
    setBusy(true);
    setError("");
    try {
      const { Engine } = await import("@/lib/engine");
      engineRef.current ??= new Engine();
      const engine = engineRef.current;
      await engine.ready();
      const result = await engine.analyze(position, { movetime: 1400, depth: 20, multipv: 3 });
      const list = result.candidates.slice(0, 3).map((candidate) => {
        const probe = new Chess(position);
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
          reason: explainMove(position, candidate.uci),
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

  const shownFen = liveFen ?? fen;
  // A misread screenshot can leave a position chess.js will not load (a king
  // missing, say). The board still has to work, so this decides whether moves
  // follow the rules or are free.
  const positionIsLegal = useMemo(() => {
    try {
      new Chess(shownFen);
      return true;
    } catch {
      return false;
    }
  }, [shownFen]);
  const arrows = suggestions.slice(0, 2).map((suggestion, index) => ({
    startSquare: suggestion.uci.slice(0, 2),
    endSquare: suggestion.uci.slice(2, 4),
    color: index === 0 ? "oklch(0.84 0.14 125 / 0.85)" : "oklch(0.84 0.14 125 / 0.4)",
  }));

  const boxStyle =
    box && pixels
      ? {
          left: `${(box.x / pixels.width) * 100}%`,
          top: `${(box.y / pixels.height) * 100}%`,
          width: `${(box.size / pixels.width) * 100}%`,
          height: `${(box.size / pixels.height) * 100}%`,
        }
      : undefined;
  const displayOrder = Array.from({ length: 64 }, (_, i) => (orientation === "white" ? i : 63 - i));
  const missingKings = squares.length > 0 && readBoardLooksWrong(squares);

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
        {!squares.length ? (
          <section
            className="panel analyze-stage-panel"
            style={{ gridColumn: "1 / -1", width: "100%", maxWidth: 700, margin: "0 auto" }}
          >
            <h1 className="analyze-title">Upload your game.</h1>
            <p className="field-note">
              A screenshot of a chess game, PNG or JPEG. Pick it here and the same position opens on
              a big chess board.
            </p>
            <div
              className="shot-actions"
              onDragOver={(event) => {
                event.preventDefault();
              }}
              onDrop={(event) => {
                event.preventDefault();
                const file = event.dataTransfer.files[0];
                if (file) void loadFile(file);
              }}
            >
              <label className="btn-primary inline-flex items-center gap-2">
                <input
                  type="file"
                  accept="image/*"
                  className="sr-only"
                  onChange={(event) => {
                    const file = event.target.files?.[0];
                    if (file) void loadFile(file);
                    event.target.value = "";
                  }}
                />
                <Upload size={17} /> Upload
              </label>
            </div>
            <p className="field-note">Dropping or pasting the screenshot works too.</p>
            {error && (
              <p role="alert" className="focus-error">
                {error}
              </p>
            )}
          </section>
        ) : (
          <>
            <section className="panel analyze-result-panel" ref={boardRef}>
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "center",
                  gap: 14,
                }}
              >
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
                      position: shownFen,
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
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      alignItems: "center",
                      gap: 8,
                    }}
                  >
                    <h2 className="analyze-title">Which side are you playing?</h2>
                    <div
                      className="shot-turn-choices"
                      role="group"
                      aria-label="Which side are you playing?"
                    >
                      <button
                        type="button"
                        className="shot-chip"
                        onClick={() => chooseSide("white")}
                      >
                        White
                      </button>
                      <button
                        type="button"
                        className="shot-chip"
                        onClick={() => chooseSide("black")}
                      >
                        Black
                      </button>
                    </div>
                  </div>
                ) : mover === null ? (
                  <div
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      alignItems: "center",
                      gap: 8,
                    }}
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
                      {positionIsLegal
                        ? "No move to suggest for this position. You can still move the pieces on the board."
                        : "Something in this position is not legal chess, so there is no suggestion. You can still drag the pieces, or fix a square below."}
                    </p>
                  ))}

                {error && (
                  <p role="alert" className="focus-error">
                    {error}
                  </p>
                )}
              </div>
            </section>

            <details className="panel analyze-stage-panel analyze-result-panel">
              <summary style={{ fontSize: 13, color: "var(--muted-foreground)" }}>
                Something wrong? Check the screenshot and fix a square
              </summary>
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: 12,
                  marginTop: 14,
                }}
              >
                <div
                  className="shot-stage"
                  ref={stageRef}
                  onPointerMove={onPointerMove}
                  onPointerUp={onPointerUp}
                >
                  <img src={preview} alt="Uploaded game screenshot" />
                  {boxStyle && (
                    <div
                      className="shot-box"
                      style={boxStyle}
                      role="presentation"
                      onPointerDown={(event) => onPointerDown(event, "move")}
                    >
                      <span
                        className="shot-handle"
                        onPointerDown={(event) => onPointerDown(event, "resize")}
                      />
                    </div>
                  )}
                </div>
                <p className="field-note">
                  Drag the square onto the board if the detection landed off, and pull its corner to
                  size it. The position is read again when you let go.
                </p>
                <div className="shot-grid" aria-label="Read position">
                  {displayOrder.map((index) => {
                    const cell = squares[index]!;
                    const unsure = cell.piece !== null && cell.confidence < LOW_CONFIDENCE;
                    return (
                      <button
                        type="button"
                        key={squareName(index)}
                        aria-label={`${squareName(index)}: ${cell.piece ?? "empty"}`}
                        aria-pressed={selected === index}
                        className={`shot-cell ${((index >> 3) + (index & 7)) % 2 === 0 ? "light" : "dark"} ${
                          selected === index ? "selected" : ""
                        } ${unsure ? "unsure" : ""}`}
                        onClick={() => setSelected(index)}
                      >
                        {cell.piece && <img src={pieceSrcs[cell.piece]} alt={cell.piece} />}
                      </button>
                    );
                  })}
                </div>
                <div className="shot-palette" aria-label="Pieces">
                  <button
                    type="button"
                    className="shot-chip"
                    onClick={() => selected !== null && setSquarePiece(selected, null)}
                    disabled={selected === null}
                  >
                    Empty
                  </button>
                  {PIECE_CODES.map((code) => (
                    <button
                      type="button"
                      key={code}
                      className="shot-chip piece"
                      aria-label={code}
                      onClick={() => selected !== null && setSquarePiece(selected, code)}
                      disabled={selected === null}
                    >
                      <img src={pieceSrcs[code]} alt={code} />
                    </button>
                  ))}
                </div>
                <code className="shot-fen">{shownFen}</code>
                {missingKings && (
                  <p className="field-note warn">
                    A king is missing or duplicated — check the highlighted squares before asking
                    for moves.
                  </p>
                )}
                <div className="shot-actions">
                  <label className="shot-chip inline-flex items-center gap-2">
                    <input
                      type="file"
                      accept="image/*"
                      className="sr-only"
                      onChange={(event) => {
                        const file = event.target.files?.[0];
                        if (file) void loadFile(file);
                        event.target.value = "";
                      }}
                    />
                    Upload another picture
                  </label>
                </div>
              </div>
            </details>
          </>
        )}
      </main>
    </div>
  );
}

/** True when the position cannot be right: no king for a side, or two of one. */
function readBoardLooksWrong(squares: CellGuess[]): boolean {
  const count = (code: PieceCode) => squares.filter((cell) => cell.piece === code).length;
  return count("wK") !== 1 || count("bK") !== 1;
}
