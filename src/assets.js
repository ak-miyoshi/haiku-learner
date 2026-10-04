import { getKigoCount } from "./phrase-input.js";

const DATA_BASE = new URL("../public/data/", import.meta.url);
const DEMO_DIMENSION = 32;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const DATA_FILENAME = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/;

function validateMetadata(metadata) {
  if (!metadata || metadata.demo !== false || !SHA256_HEX.test(metadata.datasetId)
      || typeof metadata.embeddingModel !== "string" || !metadata.embeddingModel
      || typeof metadata.embeddingRevision !== "string" || !metadata.embeddingRevision
      || metadata.phrasesFile !== "phrases.json"
      || !DATA_FILENAME.test(metadata.indexFile) || !metadata.indexFile.endsWith(".json")
      || !DATA_FILENAME.test(metadata.embeddingFile) || !metadata.embeddingFile.endsWith(".bin")
      || !SHA256_HEX.test(metadata.phrasesSha256) || !SHA256_HEX.test(metadata.indexSha256)
      || !SHA256_HEX.test(metadata.embeddingSha256)
      || !Number.isInteger(metadata.dimensions) || metadata.dimensions < 1
      || !Number.isInteger(metadata.vectorCount) || metadata.vectorCount < 2
      || metadata.dimensions * metadata.vectorCount > 10_000_000
      || metadata.dtype !== "float32-le" || metadata.normalization !== "L2"
      || metadata.inputFormat !== "上五\n中七\n下五") {
    throw new Error("データセット情報が不正です");
  }
}

async function expectedDatasetId(metadata) {
  // Keep the key order and fields aligned with compute_dataset_id in build_dataset.py.
  const identity = {
    dtype: metadata.dtype,
    embeddingModel: metadata.embeddingModel,
    embeddingRevision: metadata.embeddingRevision,
    embeddingSha256: metadata.embeddingSha256,
    indexSha256: metadata.indexSha256,
    inputFormat: metadata.inputFormat,
    normalization: metadata.normalization,
    phrasesSha256: metadata.phrasesSha256,
    schema: "haiku-dataset-v2",
  };
  return sha256(new TextEncoder().encode(JSON.stringify(identity)));
}

async function sha256(buffer) {
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, "0")).join("");
}

function demoVector(text) {
  const vector = new Float32Array(DEMO_DIMENSION);
  let hash = 2166136261;
  for (const character of text) {
    hash ^= character.codePointAt(0);
    hash = Math.imul(hash, 16777619);
    const slot = (hash >>> 0) % DEMO_DIMENSION;
    vector[slot] += (hash & 1) === 0 ? 1 : -1;
  }
  let norm = Math.hypot(...vector);
  if (!norm) {
    vector[0] = 1;
    norm = 1;
  }
  for (let i = 0; i < vector.length; i += 1) vector[i] /= norm;
  return vector;
}

export function makeDemoDataset(phrases, maxRows = 60) {
  const byPosition = { upper: [], middle: [], lower: [] };
  for (const phrase of phrases) byPosition[phrase.position].push(phrase);
  const index = [];
  const vectors = [];
  for (const upper of byPosition.upper) {
    for (const middle of byPosition.middle) {
      for (const lower of byPosition.lower) {
        const kigo = [...upper.kigo, ...middle.kigo, ...lower.kigo];
        if (kigo.length !== 1) continue;
        const lines = [upper.text, middle.text, lower.text];
        const text = lines.join("\n");
        index.push({
          id: `${upper.id}|${middle.id}|${lower.id}`,
          lines,
          kigo,
          embeddingIndex: index.length,
        });
        vectors.push(demoVector(text));
        if (index.length >= maxRows) break;
      }
      if (index.length >= maxRows) break;
    }
    if (index.length >= maxRows) break;
  }
  const flat = new Float32Array(index.length * DEMO_DIMENSION);
  vectors.forEach((vector, row) => flat.set(vector, row * DEMO_DIMENSION));
  return {
    index,
    vectors: flat,
    metadata: {
      datasetId: "demo-v1",
      embeddingModel: "deterministic-demo-vector-not-semantic",
      embeddingRevision: "local-demo",
      dimensions: DEMO_DIMENSION,
      vectorCount: index.length,
      dtype: "float32-le",
      demo: true,
    },
  };
}

function decodeFloat32(buffer, count) {
  if (buffer.byteLength !== count * Float32Array.BYTES_PER_ELEMENT) {
    throw new Error("埋め込みファイルのサイズがメタデータと一致しません");
  }
  const view = new DataView(buffer);
  const vectors = new Float32Array(count);
  for (let i = 0; i < count; i += 1) vectors[i] = view.getFloat32(i * 4, true);
  return vectors;
}

function validateVectors(index, vectors, metadata) {
  if (metadata.dtype !== "float32-le" || !Number.isInteger(metadata.dimensions) || metadata.dimensions < 1) {
    throw new Error("埋め込み形式または次元数が不正です");
  }
  if (index.length !== metadata.vectorCount || vectors.length !== index.length * metadata.dimensions) {
    throw new Error("句索引と埋め込み数が一致しません");
  }
  const ids = new Set();
  for (let row = 0; row < index.length; row += 1) {
    if (typeof index[row].id !== "string" || ids.has(index[row].id)) throw new Error("句IDが空または重複しています");
    ids.add(index[row].id);
    if (!Array.isArray(index[row].lines) || index[row].lines.length !== 3 || !Array.isArray(index[row].kigo)
        || getKigoCount(index[row]) !== 1 || index[row].kigo.length > 1) {
      throw new Error(`句の行または季語数が不正です: row ${row}`);
    }
    if (index[row].embeddingIndex !== row) throw new Error("句IDと埋め込み行の対応が不正です");
    let normSquared = 0;
    const start = row * metadata.dimensions;
    for (let col = 0; col < metadata.dimensions; col += 1) {
      const value = vectors[start + col];
      if (!Number.isFinite(value)) throw new Error(`埋め込みに有限でない値があります: row ${row}`);
      normSquared += value * value;
    }
    if (Math.abs(Math.sqrt(normSquared) - 1) > 0.002) throw new Error(`埋め込みが正規化されていません: row ${row}`);
  }
}

export async function loadDataset(database) {
  if (database) {
    const saved = await new Promise((resolve, reject) => {
      const request = database.transaction(["customDataset"], "readonly").objectStore("customDataset").get("current");
      request.onsuccess = () => resolve(request.result?.value ?? null);
      request.onerror = () => reject(request.error);
    });
    if (!saved) throw new Error("句データがありません。設定からフレーズを登録してください。");
    validateVectors(saved.index, saved.vectors, saved.metadata);
    return { index: saved.index, vectors: new Float32Array(saved.vectors), metadata: saved.metadata, phrases: saved.phrases };
  }
  throw new Error("ローカルデータベースを開けません");
}
