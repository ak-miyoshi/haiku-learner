import { createLocalEmbedder, DEFAULT_EMBEDDING_MODEL, MODEL_REVISION } from "./inference.js";
import { getKigoCount } from "./phrase-input.js";

function combinations(phrases) {
  if (!Array.isArray(phrases) || phrases.length < 3 || phrases.length > 500) throw new Error("フレーズは3〜500件にしてください");
  const groups = { upper: [], middle: [], lower: [] };
  const ids = new Set();
  for (const phrase of phrases) {
    if (!phrase || !["upper", "middle", "lower"].includes(phrase.position) || typeof phrase.text !== "string" || !phrase.text.trim()
      || typeof phrase.id !== "string" || !phrase.id || ids.has(phrase.id)) throw new Error("フレーズの位置・本文・IDを確認してください");
    ids.add(phrase.id);
    if (phrase.kigoCount === undefined) {
      if (!Array.isArray(phrase.kigo)) throw new Error("フレーズには季語の数が必要です");
    } else if (!Number.isSafeInteger(phrase.kigoCount) || phrase.kigoCount < 0
        || (phrase.kigo !== undefined && (!Array.isArray(phrase.kigo) || phrase.kigo.length > phrase.kigoCount))) throw new Error("季語の数は0以上の整数にしてください");
    for (const item of phrase.kigo ?? []) if (!item || typeof item.term !== "string" || !["春", "夏", "秋", "冬", "新年"].includes(item.season)) throw new Error("季語にはtermと既定の季節名が必要です");
    groups[phrase.position].push(phrase);
  }
  if (Object.values(groups).some((group) => !group.length)) throw new Error("上五・中七・下五をそれぞれ1件以上入力してください");
  const rows = [];
  for (const upper of groups.upper) for (const middle of groups.middle) for (const lower of groups.lower) {
    if (getKigoCount(upper) + getKigoCount(middle) + getKigoCount(lower) !== 1) continue;
    const kigo = [...(upper.kigo ?? []), ...(middle.kigo ?? []), ...(lower.kigo ?? [])];
    const lines = [upper.text.trim(), middle.text.trim(), lower.text.trim()];
    const row = { id: `${upper.id}|${middle.id}|${lower.id}`, lines, kigo, embeddingIndex: rows.length };
    if ([upper, middle, lower].some((phrase) => phrase.kigoCount !== undefined)) row.kigoCount = 1;
    rows.push(row);
    if (rows.length > 100_000) throw new Error("有効句が10万件を超えます。フレーズ数を減らしてください");
  }
  if (rows.length < 2) throw new Error("季語がちょうど1つの句の組み合わせが2件以上必要です");
  return rows;
}

export function parseEmbeddingCsv(text, rowCount) {
  const lines = text.trim().split(/\r?\n/);
  if (lines.length !== rowCount || !lines[0]) throw new Error("CSVは句の生成順に1句1行の有限な数値行列を指定してください");
  const dimensions = lines[0].split(",").length;
  if (dimensions > 4096 || rowCount * dimensions > 10_000_000) throw new Error("埋め込みCSVが大きすぎます");
  const rows = lines.map((line) => line.split(",").map((cell) => {
    const trimmed = cell.trim();
    if (!trimmed) throw new Error("CSVに空のセルがあります");
    return Number(trimmed);
  }));
  if (rows.some((row) => row.length !== dimensions || row.some((value) => !Number.isFinite(value)))) throw new Error("CSVは句の生成順に1句1行の有限な数値行列を指定してください");
  return { vectors: new Float32Array(rows.flat()), dimensions: rows[0].length };
}

export function parseNpy(buffer, rowCount) {
  const bytes = new Uint8Array(buffer);
  if (bytes.length < 10 || String.fromCharCode(...bytes.slice(0, 6)) !== "\x93NUMPY") throw new Error("NPYヘッダーが不正です");
  const major = bytes[6];
  if (![1, 2, 3].includes(major)) throw new Error("未対応のNPYバージョンです");
  if (bytes.length < (major === 1 ? 10 : 12)) throw new Error("NPYヘッダーが途中で終わっています");
  const headerLength = major === 1 ? bytes[8] | (bytes[9] << 8) : new DataView(buffer).getUint32(8, true);
  const headerStart = major === 1 ? 10 : 12;
  if (headerLength > 1_000_000 || headerStart + headerLength > bytes.length) throw new Error("NPYヘッダー長が不正です");
  const header = new TextDecoder().decode(bytes.slice(headerStart, headerStart + headerLength));
  const dtype = /['"]descr['"]\s*:\s*['"]([^'"]+)/.exec(header)?.[1];
  const shapeText = /['"]shape['"]\s*:\s*\(([^)]+)\)/.exec(header)?.[1];
  const shape = shapeText?.split(",").map((item) => Number(item.trim())).filter(Number.isFinite);
  if (!(dtype === "<f4" && shape?.length === 2 && shape[0] === rowCount
      && shape[1] > 0 && shape[1] <= 4096 && rowCount * shape[1] <= 10_000_000
      && headerStart + headerLength + rowCount * shape[1] * 4 === buffer.byteLength)) {
    throw new Error("NPYはlittle-endian float32の2次元配列で、行数が句数と一致する必要があります");
  }
  const values = new Float32Array(rowCount * shape[1]);
  const view = new DataView(buffer, headerStart + headerLength);
  for (let i = 0; i < values.length; i += 1) values[i] = view.getFloat32(i * 4, true);
  if (values.some((value) => !Number.isFinite(value))) throw new Error("NPYに有限でない値があります");
  return { vectors: values, dimensions: shape[1] };
}

async function fingerprint(phrases, index, vectors, model) {
  const vectorBytes = new Uint8Array(vectors.buffer, vectors.byteOffset, vectors.byteLength);
  const vectorHash = await crypto.subtle.digest("SHA-256", vectorBytes);
  const vectorId = [...new Uint8Array(vectorHash)].map((value) => value.toString(16).padStart(2, "0")).join("");
  const data = new TextEncoder().encode(JSON.stringify({ phrases, index, vectorId, model }));
  const hash = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(hash)].map((value) => value.toString(16).padStart(2, "0")).join("");
}

async function sourceFingerprint(phrases, index, model) {
  const bytes = new TextEncoder().encode(JSON.stringify({ phrases, index, model }));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, "0")).join("");
}

function datasetRequest(database, key) {
  return new Promise((resolve, reject) => {
    const request = database.transaction(["customDataset"], "readonly").objectStore("customDataset").get(key);
    request.onsuccess = () => resolve(request.result?.value ?? null);
    request.onerror = () => reject(request.error);
  });
}

function savePending(database, pending, remove = false) {
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(["customDataset"], "readwrite");
    const store = transaction.objectStore("customDataset");
    if (remove) store.delete("pendingEmbedding");
    else store.put({ key: "pendingEmbedding", value: pending });
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
}

export async function validatePortableDataset(dataset) {
  if (!dataset || !Array.isArray(dataset.phrases) || !Array.isArray(dataset.index) || !Array.isArray(dataset.vectors)
      || !dataset.metadata || !Number.isInteger(dataset.metadata.dimensions) || dataset.metadata.dimensions < 1 || dataset.metadata.dimensions > 4096
      || dataset.index.length !== dataset.metadata.vectorCount || dataset.index.length * dataset.metadata.dimensions > 10_000_000
      || dataset.vectors.length !== dataset.index.length * dataset.metadata.dimensions) throw new Error("バックアップ内の句データ構造が不正です");
  const expectedIndex = combinations(dataset.phrases);
  if (JSON.stringify(expectedIndex) !== JSON.stringify(dataset.index)) throw new Error("句索引がフレーズ一覧と一致しません");
  const vectors = new Float32Array(dataset.vectors);
  for (let row = 0; row < dataset.index.length; row += 1) {
    const item = dataset.index[row];
    if (item.embeddingIndex !== row || typeof item.id !== "string" || !Array.isArray(item.lines) || item.lines.length !== 3
        || !Array.isArray(item.kigo) || getKigoCount(item) !== 1 || item.kigo.length > 1) throw new Error("バックアップ内の句索引が不正です");
    let norm = 0;
    for (let col = 0; col < dataset.metadata.dimensions; col += 1) {
      const value = vectors[row * dataset.metadata.dimensions + col];
      if (!Number.isFinite(value)) throw new Error("バックアップ内の埋め込みに不正値があります");
      norm += value * value;
    }
    if (Math.abs(Math.sqrt(norm) - 1) > 0.02) throw new Error("バックアップ内の埋め込みが正規化されていません");
  }
  const computed = await fingerprint(dataset.phrases, dataset.index, vectors, dataset.metadata.embeddingModel);
  if (computed !== dataset.metadata.datasetId) throw new Error("句データの指紋が一致しません");
  return { ...dataset, vectors };
}

export async function prepareUserDataset({ database, phrases, embeddingFile, onProgress = () => {} }) {
  const index = combinations(phrases);
  const previous = await datasetRequest(database, "current");
  let matrix;
  let embeddingModel;
  if (embeddingFile) {
    if (embeddingFile.size > 200 * 1024 * 1024) throw new Error("埋め込みファイルは200 MiB以下にしてください");
    matrix = embeddingFile.name.toLowerCase().endsWith(".npy")
      ? parseNpy(await embeddingFile.arrayBuffer(), index.length)
      : parseEmbeddingCsv(await embeddingFile.text(), index.length);
    embeddingModel = "user-uploaded";
  } else {
    const modelName = `${DEFAULT_EMBEDDING_MODEL}@${MODEL_REVISION}`;
    const sourceId = await sourceFingerprint(phrases, index, modelName);
    const priorPending = await datasetRequest(database, "pendingEmbedding");
    const pending = priorPending?.sourceId === sourceId && priorPending.model === modelName
      ? priorPending : { sourceId, model: modelName, dimensions: 0, rows: [], phrases, index };
    const pendingRows = new Map(pending.rows);
    const oldById = new Map(previous?.metadata.embeddingModel === modelName
      ? previous.index.map((row) => [row.id, row]) : []);
    const dimensions = previous?.metadata.embeddingModel === modelName ? previous.metadata.dimensions : 0;
    if (index.length * (dimensions || 256) > 10_000_000) throw new Error("埋め込み行列が大きすぎます（最大1,000万要素）");
    const targetDimensions = dimensions || pending.dimensions || 256;
    const vectors = new Float32Array(index.length * targetDimensions);
    const missing = [];
    for (const row of index) {
      const old = oldById.get(row.id);
      if (old && JSON.stringify([old.lines, old.kigo]) === JSON.stringify([row.lines, row.kigo]) && dimensions) {
        vectors.set(previous.vectors.subarray(old.embeddingIndex * dimensions, (old.embeddingIndex + 1) * dimensions), row.embeddingIndex * targetDimensions);
      } else if (pendingRows.has(row.id)) {
        const vector = pendingRows.get(row.id);
        if (vector.length !== targetDimensions) throw new Error("再開用埋め込みの次元数が不正です");
        vectors.set(vector, row.embeddingIndex * targetDimensions);
        pending.dimensions ||= vector.length;
      } else missing.push(row);
    }
    let checkpointCount = 0;
    if (missing.length && priorPending?.sourceId !== sourceId) await savePending(database, pending);
    const embed = missing.length ? await createLocalEmbedder({ progress: onProgress }) : async () => [];
    const computed = await embed(missing.map((row) => row.lines.join("\n")), async (progress) => {
      onProgress(progress);
      if (!progress.vector) return;
      const target = missing[progress.completed - 1];
      pending.dimensions = progress.vector.length;
      pendingRows.set(target.id, progress.vector);
      checkpointCount += 1;
      if (checkpointCount % 20 === 0 || progress.completed === progress.total) {
        pending.rows = [...pendingRows];
        await savePending(database, pending);
      }
    });
    const actualDimensions = computed[0]?.length || dimensions || pending.dimensions || targetDimensions;
    if (!actualDimensions || (dimensions && dimensions !== actualDimensions)) throw new Error("既存埋め込みとモデルの次元数が一致しません");
    const merged = vectors;
    computed.forEach((vector, position) => merged.set(vector, missing[position].embeddingIndex * actualDimensions));
    matrix = { vectors: merged, dimensions: actualDimensions };
    embeddingModel = `${DEFAULT_EMBEDDING_MODEL}@${MODEL_REVISION}`;
  }
  if (matrix.vectors.length !== index.length * matrix.dimensions || matrix.vectors.some((value) => !Number.isFinite(value))) throw new Error("埋め込み数または値が不正です");
  if (matrix.vectors.length > 10_000_000) throw new Error("埋め込み行列が大きすぎます（最大1,000万要素）");
  for (let row = 0; row < index.length; row += 1) {
    let norm = 0; for (let col = 0; col < matrix.dimensions; col += 1) norm += matrix.vectors[row * matrix.dimensions + col] ** 2;
    if (Math.abs(Math.sqrt(norm) - 1) > 0.02) throw new Error(`埋め込み ${row + 1} 行目はL2正規化されていません`);
  }
  const datasetId = await fingerprint(phrases, index, matrix.vectors, embeddingModel);
  const metadata = { datasetId, embeddingModel, embeddingRevision: "user-defined", dimensions: matrix.dimensions,
    vectorCount: index.length, dtype: "float32-le", normalization: "L2", demo: false };
  const value = { phrases, index, vectors: matrix.vectors, metadata };
  await new Promise((resolve, reject) => {
    const transaction = database.transaction(["customDataset"], "readwrite");
    const store = transaction.objectStore("customDataset");
    store.put({ key: "current", value });
    store.delete("pendingEmbedding");
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
  return value;
}
