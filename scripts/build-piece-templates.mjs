// Turns the app's own piece images into the silhouette templates the screenshot
// reader matches against.
//
// The reader has to answer "which of the twelve pieces is on this square?" from
// pixels it has never seen, at whatever size the screenshot happens to be. Art
// differs between sites, but the outline of a knight is still a knight: the
// template is the piece's alpha channel cropped to its own bounding box and
// resampled to a fixed grid, so scale and margin drop out and only the shape is
// left. Colour is decided separately, from the depth of the piece's dark or
// light fill against the square it stands on.
//
//   bun scripts/build-piece-templates.mjs
//
// Writes src/lib/piece-templates.json (a few kilobytes, checked in, so the
// browser never has to decode the PNGs to match a screenshot).

import { readFileSync, writeFileSync } from "node:fs";
import { inflateSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const PIECES = ["wK", "wQ", "wR", "wB", "wN", "wP", "bK", "bQ", "bR", "bB", "bN", "bP"];
const GRID = 12;

/** Minimal RGBA/RGB 8-bit, non-interlaced PNG decoder. */
export function decodePng(buffer) {
  if (buffer.readUInt32BE(0) !== 0x89504e47) throw new Error("not a PNG");
  let offset = 8;
  let width = 0;
  let height = 0;
  let colorType = 6;
  const chunks = [];
  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      if (data[8] !== 8) throw new Error(`unsupported bit depth ${data[8]}`);
      colorType = data[9];
      if (colorType !== 6 && colorType !== 2)
        throw new Error(`unsupported colour type ${colorType}`);
    } else if (type === "IDAT") {
      chunks.push(data);
    } else if (type === "IEND") break;
    offset += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(chunks));
  const channels = colorType === 6 ? 4 : 3;
  const stride = width * channels;
  const out = new Uint8ClampedArray(width * height * 4);
  let previous = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const base = y * (stride + 1);
    const filter = raw[base];
    const line = raw.subarray(base + 1, base + 1 + stride);
    const current = new Uint8Array(stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? current[i - channels] : 0;
      const b = previous[i];
      const c = i >= channels ? previous[i - channels] : 0;
      let value = line[i];
      if (filter === 1) value += a;
      else if (filter === 2) value += b;
      else if (filter === 3) value += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        value += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      current[i] = value & 255;
    }
    for (let x = 0; x < width; x++) {
      const s = x * channels;
      const d = (y * width + x) * 4;
      out[d] = current[s];
      out[d + 1] = current[s + 1];
      out[d + 2] = current[s + 2];
      out[d + 3] = channels === 4 ? current[s + 3] : 255;
    }
    previous = current;
  }
  return { width, height, data: out };
}

const ALPHA_FLOOR = 60;

/** Crop to the visible art, then resample alpha coverage onto a fixed grid. */
export function silhouetteOf(image) {
  const { width, height, data } = image;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4 + 3] <= ALPHA_FLOOR) continue;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < 0) throw new Error("empty piece art");
  const boxWidth = maxX - minX + 1;
  const boxHeight = maxY - minY + 1;
  const grid = [];
  let covered = 0;
  for (let gy = 0; gy < GRID; gy++) {
    for (let gx = 0; gx < GRID; gx++) {
      const x0 = minX + Math.floor((gx * boxWidth) / GRID);
      const x1 = minX + Math.max(x0 - minX + 1, Math.floor(((gx + 1) * boxWidth) / GRID));
      const y0 = minY + Math.floor((gy * boxHeight) / GRID);
      const y1 = minY + Math.max(y0 - minY + 1, Math.floor(((gy + 1) * boxHeight) / GRID));
      let sum = 0;
      let n = 0;
      for (let y = y0; y < Math.min(y1, height); y++) {
        for (let x = x0; x < Math.min(x1, width); x++) {
          sum += data[(y * width + x) * 4 + 3] > ALPHA_FLOOR ? 1 : 0;
          n++;
        }
      }
      const value = n ? sum / n : 0;
      grid.push(Math.round(value * 100) / 100);
      covered += value;
    }
  }
  return {
    grid,
    // How much of its own bounding box the piece fills: pawns are sparse, a
    // king or queen nearly solid. A second, cheap discriminator for the shapes
    // that share a silhouette class.
    fill: Math.round((covered / (GRID * GRID)) * 100) / 100,
    // Bounding-box width over height, rounded to 1% — pawns and kings are
    // narrow, a queen is wide.
    aspect: Math.round((boxWidth / boxHeight) * 100) / 100,
  };
}

const root = fileURLToPath(new URL("..", import.meta.url));
const templates = {};
for (const code of PIECES) {
  const file = join(root, "src/assets/pieces", `${code}.png`);
  templates[code] = silhouetteOf(decodePng(readFileSync(file)));
}
const target = join(root, "src/lib/piece-templates.json");
writeFileSync(target, `${JSON.stringify(templates)}\n`);
console.log(`wrote ${target} (${PIECES.length} pieces, ${GRID}x${GRID} grid)`);
for (const code of PIECES) {
  const t = templates[code];
  console.log(`  ${code} fill ${t.fill} aspect ${t.aspect}`);
}
