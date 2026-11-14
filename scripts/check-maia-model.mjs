// Optional smoke test for the exact external model bytes. Download the model
// separately; it is deliberately not committed to this repository.
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import * as ort from "onnxruntime-web";
import { createMaia } from "@indiefoundry/maia2-onnx";

const path = process.argv[2];
if (!path) throw new Error("Usage: node scripts/check-maia-model.mjs <path-to-maia2-blitz.onnx>");
const bytes = await readFile(path);
const hash = createHash("sha256").update(bytes).digest("hex");
if (hash !== "fdfa2a8d52d88b73373074cd9124f1c1e244e6d8ff4175f2400ca532ecca9e13") {
  throw new Error("Unexpected model hash");
}
ort.env.wasm.numThreads = 1;
const session = await ort.InferenceSession.create(bytes, { executionProviders: ["wasm"] });
const maia = createMaia({
  Tensor: ort.Tensor,
  session: {
    async run(feeds) {
      const out = await session.run({
        board: feeds.boards,
        elo_self: feeds.elo_self,
        elo_oppo: feeds.elo_oppo,
      });
      return { logits_move: out.policy, logits_value: out.value };
    },
  },
});
// Golden reference predictions from IndieFoundry/maia2-onnx's golden-blitz.json.
const checks = [
  {
    fen: "r1bq1rk1/pp2bppp/2n1pn2/3p4/2PP4/2N2N2/PP2BPPP/R2QKB1R w KQ - 0 9",
    best: "c4d5",
    p: 0.2482,
  },
  {
    fen: "r2q1rk1/pp1bbppp/2n1pn2/3p4/3P4/2PBPN2/PP1N1PPP/R2Q1RK1 b - - 3 10",
    best: "a7a6",
    p: 0.288,
  },
];
for (const { fen, best, p } of checks) {
  const result = await maia.predict(fen, 1500, 1500);
  const top = result.moves[0];
  if (!top || top.uci !== best || Math.abs(top.p - p) > 0.01) {
    throw new Error(`Prediction mismatch: expected ${best} ~${p}, got ${JSON.stringify(top)}`);
  }
  console.log(`PASS ${fen.split(" ")[1]}: ${top.uci} (${top.p.toFixed(4)})`);
}
await session.release();
console.log(
  "Model integrity and two reference predictions passed. This is not a human-likeness benchmark.",
);
