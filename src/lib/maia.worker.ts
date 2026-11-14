import * as ort from "onnxruntime-web/wasm";
import wasmUrl from "onnxruntime-web/ort-wasm-simd-threaded.wasm?url";
import { createMaia, type Maia, type TensorLike } from "@indiefoundry/maia2-onnx";

// Third-party conversion of the publicly available Maia-2 blitz weights.
// Verify the bytes to prevent accidentally using a different model version.
const MODEL_URL = "https://dxg7.github.io/maia-chess-models/maia2_blitz.fp16.onnx";
const MODEL_SHA256 = "fdfa2a8d52d88b73373074cd9124f1c1e244e6d8ff4175f2400ca532ecca9e13";
ort.env.wasm.numThreads = 1;
ort.env.wasm.wasmPaths = { wasm: new URL(wasmUrl, self.location.href).href };

let model: Promise<Maia> | undefined;
async function loadModel(): Promise<Maia> {
  const response = await fetch(MODEL_URL, { credentials: "omit" });
  if (!response.ok) throw new Error("Model download failed");
  const bytes = await response.arrayBuffer();
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  const hex = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
  if (hex !== MODEL_SHA256) throw new Error("Model integrity check failed");
  const session = await ort.InferenceSession.create(new Uint8Array(bytes), {
    executionProviders: ["wasm"],
  });
  // This conversion uses board/policy/value rather than the names expected by
  // the encoder library. Tensor shapes and weights otherwise match Maia-2.
  return createMaia({
    session: {
      async run(feeds: Record<string, TensorLike>) {
        const out = await session.run({
          board: feeds["boards"] as ort.Tensor,
          elo_self: feeds["elo_self"] as ort.Tensor,
          elo_oppo: feeds["elo_oppo"] as ort.Tensor,
        });
        return { logits_move: out["policy"]!, logits_value: out["value"]! };
      },
    },
    Tensor: ort.Tensor,
  });
}

self.onmessage = async (event: MessageEvent<{ id: number; fen: string; rating: number }>) => {
  const { id, fen, rating } = event.data;
  try {
    model ??= loadModel();
    const prediction = await (await model).predict(fen, rating, rating);
    self.postMessage({ id, moves: prediction.moves.map(({ uci, p }) => ({ uci, p })) });
  } catch {
    model = undefined;
    self.postMessage({ id, error: "Human model unavailable" });
  }
};
