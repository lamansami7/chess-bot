import { Chess } from "chess.js";

// Main-line grandmaster openings (SAN). Book moves are played instantly.
// Lines cover both colours and the most common replies, so the bot's
// opening feels varied and human instead of repeating one line.
const LINES = [
  // 1.e4 e5
  "e4 e5 Nf3 Nc6 Bb5 a6 Ba4 Nf6 O-O Be7 Re1 b5 Bb3 d6 c3 O-O h3",
  "e4 e5 Nf3 Nc6 Bc4 Bc5 c3 Nf6 d3 d6 O-O O-O",
  "e4 e5 Nf3 Nc6 Bc4 Bc5 c3 Nf6 d4 exd4 cxd4 Bb4 Nc3 O-O",
  "e4 e5 Nf3 Nc6 d4 exd4 Nxd4 Bc5 Nf3 Nf6",
  "e4 e5 Nf3 Nf6 Nxe5 d6 Nf3 Nxe4 d4 d5",
  "e4 e5 Nf3 Nc6 Bb5 Nf6 O-O Nxe4 d4 b5 Bb3 d6",
  "e4 e5 Nf3 d6 d4 Nf6 Nc3 Nxe4",
  // 1.e4 c5 (Sicilian)
  "e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 a6 Be3 e5 Nb3 Be6",
  "e4 c5 Nf3 Nc6 d4 cxd4 Nxd4 Nf6 Nc3 e5 Ndb5 d6",
  "e4 c5 Nf3 e6 d4 cxd4 Nxd4 Nc6 Nc3 Qc7",
  "e4 c5 Nf3 Nc6 d4 cxd4 Nxd4 Nf6 Nc3 g6",
  // 1.e4 e6 / c6 / d5 / g6 / Nf6
  "e4 e6 d4 d5 Nc3 Nf6 Bg5 Be7 e5 Nfd7",
  "e4 e6 d4 d5 Nc3 Nf6 e5 Nfd7 f4 c5 Nf3 Nc6",
  "e4 c6 d4 d5 Nc3 dxe4 Nxe4 Bf5 Ng3 Bg6 h4 h6",
  "e4 c6 d4 d5 Nc3 dxe4 Nxe4 Bf5 Ng3 Bg6 Nf3 Nf6",
  "e4 d5 exd5 Qxd5 Nc3 Qa5 d4 Nf6 Nf3 c6",
  "e4 g6 d4 Bg7 Nc3 d6 Be3 a6",
  "e4 Nf6 e5 Nd5 d4 d6 Nf3 dxe5 Nxe5",
  "e4 Nf6 e5 Nd5 d4 d6 Nf3 dxe5 Nxe5 c6",
  // 1.d4 d5
  "d4 d5 c4 e6 Nc3 Nf6 Bg5 Be7 e3 O-O Nf3 h6",
  "d4 d5 c4 c6 Nf3 Nf6 Nc3 dxc4 a4 Bf5",
  "d4 d5 c4 dxc4 Nf3 Nf6 e3 e6 Bxc4 c5 O-O a6",
  "d4 d5 Bf4 Nf6 e3 c5 c3 Nc6 Nd2 e6",
  "d4 d5 c4 e6 g3 d5 Bg2 Be7 Nf3 O-O O-O dxc4",
  // 1.d4 Nf6
  "d4 Nf6 c4 g6 Nc3 Bg7 e4 d6 Nf3 O-O Be2 e5 O-O Nc6",
  "d4 Nf6 c4 g6 Nc3 d5 cxd5 Nxd5 e4 Nxc3 bxc3 Bg7",
  "d4 Nf6 c4 e6 Nc3 Bb4 e3 O-O Bd3 d5 Nf3 c5",
  "d4 Nf6 c4 e6 Nf3 b6 g3 Ba6 b3 Bb4",
  "d4 Nf6 c4 c5 d5 e6 Nc3 exd5 cxd5 d6",
  "d4 Nf6 c4 c5 d5 e6 Nc3 exd5 cxd5 d6 Nf3 g6",
  "d4 Nf6 c4 e6 g3 d5 Bg2 Be7 Nf3 O-O O-O dxc4",
  // 1.d4 f5 / others
  "d4 f5 g3 Nf6 Bg2 g6 Nf3 Bg7 O-O O-O",
  "d4 f5 c4 Nf6 Nc3 e6 Nf3 d5",
  "d4 d5 Bf4 Nf6 e3 e6 Nf3 c5 c3 Nc6 Nbd2 Bd6",
  // Flank openings
  "c4 e5 Nc3 Nf6 Nf3 Nc6 g3 d5 cxd5 Nxd5",
  "c4 c5 Nc3 Nc6 g3 g6 Bg2 Bg7",
  "Nf3 d5 g3 Nf6 Bg2 c6 O-O Bg4",
  "Nf3 d5 g3 Nf6 Bg2 c6 O-O Bg4 Ne5 Bf5",
];

const key = (fen: string) => fen.split(" ").slice(0, 4).join(" ");
const book = new Map<string, string[]>();
for (const line of LINES) {
  const g = new Chess();
  for (const san of line.split(" ")) {
    const k = key(g.fen());
    let m;
    try {
      m = g.move(san);
    } catch {
      break;
    }
    const uci = m.from + m.to + (m.promotion ?? "");
    const list = book.get(k) ?? [];
    if (!list.includes(uci)) list.push(uci);
    book.set(k, list);
  }
}

export function bookMove(fen: string): string | null {
  const list = book.get(key(fen));
  if (!list?.length) return null;
  return list[Math.floor(Math.random() * list.length)]!;
}

export function isBookPosition(fen: string): boolean {
  return book.has(key(fen));
}
