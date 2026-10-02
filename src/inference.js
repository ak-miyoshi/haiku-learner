// The model and library are fetched only after the user explicitly starts local
// embedding generation. Text is passed to a local WASM model in the browser.
const TRANSFORMERS_URL = "https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.7.2/+esm";
// This revision includes both tokenizer.json and the quantized ONNX weights.
export const DEFAULT_EMBEDDING_MODEL = "sirasagi62/ruri-v3-30m-ONNX";
export const MODEL_REVISION = "cdf9391f1ff2198daa8f63f7ccf97d7b3e7415a0";

export async function createLocalEmbedder({ model = DEFAULT_EMBEDDING_MODEL, progress = () => {} } = {}) {
  const { env, pipeline } = await import(/* @vite-ignore */ TRANSFORMERS_URL);
  env.allowRemoteModels = true;
  env.allowLocalModels = false;
  env.useBrowserCache = true;
  env.backends.onnx.wasm.numThreads = 1;
  const extractor = await pipeline("feature-extraction", model, {
    revision: MODEL_REVISION,
    device: "wasm",
    dtype: "q8",
    progress_callback: (event) => progress({ phase: "model", ...event }),
  });
  return async (texts, onProgress = () => {}) => {
    const vectors = [];
    for (let i = 0; i < texts.length; i += 1) {
      const result = await extractor(texts[i], { pooling: "mean", normalize: true });
      const vector = Array.from(result.data);
      if (!vector.length || vector.some((value) => !Number.isFinite(value))) throw new Error("モデルが不正な埋め込みを返しました");
      vectors.push(vector);
      await onProgress({ completed: i + 1, total: texts.length, vector });
    }
    return vectors;
  };
}
