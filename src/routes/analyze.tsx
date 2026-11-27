import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { Chess } from "chess.js";
import { Chessboard } from "react-chessboard";
import { ArrowLeft, ArrowRight, Crown, ImageUp, Sparkles, Upload } from "lucide-react";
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
  const [turn, setTurn] = useState<"w" | "b">("w");
  /**
   * Whose move the player says it is.
   *
   * A screenshot says nothing about that, and everything downstream depends on
   * it: suggesting a move when the opponent is on the clock is wrong. So the
   * reader asks once the board is up, and the answer decides the turn and
   * whether the engine runs at all.
   */
  const [mover, setMover] = useState<"me" | "opponent" | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [previewFen, setPreviewFen] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [dragOver, setDragOver] = useState(false);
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
    setPreviewFen("");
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
  }

  function flipOrientation() {
    if (!pixels) return;
    const next = orientation === "white" ? "black" : "white";
    setOrientation(next);
    applyRead(pixels, { orientation: next, ...(box ? { box } : {}) });
  }

  /**
   * Answer the turn question: set the side to move, and if it is the player's
   * move, start the suggestion straight away instead of making them press a
   * second button.
   */
  function answerMover(who: "me" | "opponent") {
    if (!squares.length) return;
    // The board is drawn from the player's side, so the side at the bottom is
    // who they are; the flip button above fixes the rare screenshot that is not.
    const mine: "w" | "b" = orientation === "white" ? "w" : "b";
    const nextTurn: "w" | "b" = who === "me" ? mine : mine === "w" ? "b" : "w";
    setMover(who);
    setTurn(nextTurn);
    setSelected(null);
    setSuggestions([]);
    setPreviewFen("");
    if (who === "me") void suggest(toFen(squares, nextTurn));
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
      const first = list[0];
      setPreviewFen(first ? applyUci(position, first.uci) : position);
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "The engine could not analyse this position.",
      );
    } finally {
      setBusy(false);
    }
  }

  function applyUci(position: string, uci: string) {
    const game = new Chess(position);
    try {
      game.move({
        from: uci.slice(0, 2),
        to: uci.slice(2, 4),
        promotion: uci[4] || "q",
      });
      return game.fen();
    } catch {
      return position;
    }
  }

  const shownFen = previewFen || fen;
  const arrows =
    suggestions.length && previewFen === applyUci(fen, suggestions[0]!.uci)
      ? suggestions.slice(0, 2).map((suggestion, index) => ({
          startSquare: suggestion.uci.slice(0, 2),
          endSquare: suggestion.uci.slice(2, 4),
          color: index === 0 ? "oklch(0.84 0.14 125 / 0.85)" : "oklch(0.84 0.14 125 / 0.4)",
        }))
      : [];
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
        <section className="panel analyze-stage-panel">
          <p className="eyebrow">STEP 01 — THE SCREENSHOT</p>
          <h1 className="analyze-title">Drop in a game screenshot.</h1>

          {!preview ? (
            <label
              className={`shot-drop ${dragOver ? "drag" : ""}`}
              onDragOver={(event) => {
                event.preventDefault();
                setDragOver(true);
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(event) => {
                event.preventDefault();
                setDragOver(false);
                const file = event.dataTransfer.files[0];
                if (file) void loadFile(file);
              }}
            >
              <input
                type="file"
                accept="image/*"
                className="sr-only"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file) void loadFile(file);
                }}
              />
              <ImageUp size={30} />
              <strong>Choose an image, or drop it here</strong>
              <small>
                PNG or JPEG · you can also paste with Ctrl/⌘ V · the board is detected for you
              </small>
            </label>
          ) : (
            <>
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
              <div className="shot-actions">
                <label className="btn-ghost">
                  <input
                    type="file"
                    accept="image/*"
                    className="sr-only"
                    onChange={(event) => {
                      const file = event.target.files?.[0];
                      if (file) void loadFile(file);
                    }}
                  />
                  <Upload size={16} /> Another image
                </label>
                <button type="button" className="btn-ghost" onClick={flipOrientation}>
                  Flip board
                </button>
              </div>
            </>
          )}
          {error && (
            <p role="alert" className="focus-error">
              {error}
            </p>
          )}
        </section>

        <section className="panel analyze-check-panel">
          <p className="eyebrow">STEP 02 — CHECK THE POSITION</p>
          <h2 className="analyze-title">Fix anything the reader got wrong.</h2>
          <p className="field-note">
            Pick a square, then pick the piece. Squares the reader was least sure about are ringed —
            they are only a guess.
          </p>
          {squares.length ? (
            <>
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
              <div className="shot-meta">
                <code className="shot-fen">{fen}</code>
              </div>
              {missingKings && (
                <p className="field-note warn">
                  A king is missing or duplicated — check the highlighted squares before asking for
                  moves.
                </p>
              )}
            </>
          ) : (
            <p className="field-note">Upload a screenshot and the position appears here.</p>
          )}
        </section>

        <section className="panel analyze-result-panel" ref={boardRef}>
          <p className="eyebrow">STEP 03 — THE BOARD</p>
          <h2 className="analyze-title">
            {mover === "opponent" ? "Waiting for their move." : "What to play next."}
          </h2>
          {squares.length > 0 && (
            <>
              <div className="shot-turn" role="group" aria-label="Who is moving now?">
                <span>Who&rsquo;s moving now?</span>
                <div className="shot-turn-choices">
                  <button
                    type="button"
                    className={`shot-chip ${mover === "me" ? "on" : ""}`}
                    aria-pressed={mover === "me"}
                    onClick={() => answerMover("me")}
                  >
                    Me
                  </button>
                  <button
                    type="button"
                    className={`shot-chip ${mover === "opponent" ? "on" : ""}`}
                    aria-pressed={mover === "opponent"}
                    onClick={() => answerMover("opponent")}
                  >
                    My opponent
                  </button>
                </div>
              </div>
              {mover === "me" && (
                <p className="field-note">
                  Your move. The board is drawn from your side — flip it above if that is not you.
                </p>
              )}
              {mover === "opponent" && (
                <p className="field-note wait">
                  Their move. Nothing to suggest until they play — send the next screenshot when
                  they have moved.
                </p>
              )}
              {mover === null && (
                <p className="field-note">
                  Tell me whose move it is and I&rsquo;ll suggest one. The board is drawn from your
                  side — flip it above if that is not you.
                </p>
              )}
              {mover === "me" && (
                <button
                  type="button"
                  className="btn-primary"
                  onClick={() => void suggest()}
                  disabled={busy}
                >
                  {busy
                    ? "Thinking…"
                    : suggestions.length
                      ? "Suggest another move"
                      : "Suggest my move"}{" "}
                  <ArrowRight size={17} />
                </button>
              )}
            </>
          )}
          <div className="analyze-board">
            {squares.length ? (
              <Chessboard
                options={{
                  position: shownFen,
                  boardOrientation: orientation,
                  pieces,
                  arrows,
                  darkSquareStyle: { backgroundColor: "var(--sq-dark)" },
                  lightSquareStyle: { backgroundColor: "var(--sq-light)" },
                }}
              />
            ) : (
              <div className="analyze-board-empty">
                <Sparkles size={22} />
                <span>Your board will appear here.</span>
              </div>
            )}
          </div>
          {suggestions.length ? (
            <ol className="shot-suggestions">
              {suggestions.map((suggestion, index) => (
                <li key={suggestion.uci}>
                  <button
                    type="button"
                    className="shot-suggestion"
                    onClick={() => setPreviewFen(applyUci(fen, suggestion.uci))}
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
              {busy
                ? "Looking at the position…"
                : mover === "opponent"
                  ? "Your opponent is on the clock, so there is nothing to play yet. Upload the next screenshot after they move and the board is read again."
                  : "Confirm the position, say whose move it is, and the best moves appear here. The engine runs on your device — nothing is uploaded, and the image never leaves the page."}
            </p>
          )}
        </section>
      </main>
    </div>
  );
}

/** True when the position cannot be right: no king for a side, or two of one. */
function readBoardLooksWrong(squares: CellGuess[]): boolean {
  const count = (code: PieceCode) => squares.filter((cell) => cell.piece === code).length;
  return count("wK") !== 1 || count("bK") !== 1;
}
