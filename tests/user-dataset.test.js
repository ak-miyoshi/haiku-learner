import "fake-indexeddb/auto";
import test from "node:test";
import assert from "node:assert/strict";
import { File } from "node:buffer";
import { loadDataset } from "../src/assets.js";
import { DEFAULT_EMBEDDING_MODEL, MODEL_REVISION } from "../src/inference.js";
import { formatPhraseCsv, parsePhraseInput } from "../src/phrase-input.js";
import { prepareUserDataset, validatePortableDataset } from "../src/user-dataset.js";

const SAMPLE_CSV = "上,夜の窓,0\n上,風の後,0\n中,名前を忘れ,0\n中,釜揚げうどん,1\n中,時計を見ない,0\n下,春の月,1\n下,水を飲む,0";
const VECTOR_CSV = "1,0\n0,1\n-1,0\n0,-1\n0.6,0.8\n-0.6,0.8";
const EXPECTED_LINES = [
  ["夜の窓", "名前を忘れ", "春の月"],
  ["夜の窓", "釜揚げうどん", "水を飲む"],
  ["夜の窓", "時計を見ない", "春の月"],
  ["風の後", "名前を忘れ", "春の月"],
  ["風の後", "釜揚げうどん", "水を飲む"],
  ["風の後", "時計を見ない", "春の月"],
];

function legacyPhrases() {
  return [
    { id: "upper_1", position: "upper", text: "夜の窓", kigo: [] },
    { id: "upper_2", position: "upper", text: "風の後", kigo: [] },
    { id: "middle_1", position: "middle", text: "名前を忘れ", kigo: [], note: "保存済み情報" },
    { id: "middle_2", position: "middle", text: "釜揚げうどん", kigo: [{ term: "釜揚げうどん", season: "冬" }] },
    { id: "middle_3", position: "middle", text: "時計を見ない", kigo: [] },
    { id: "lower_1", position: "lower", text: "春の月", kigo: [{ term: "春の月", season: "春" }] },
    { id: "lower_2", position: "lower", text: "水を飲む", kigo: [] },
  ];
}

function embeddingFile(csv = VECTOR_CSV) {
  return new File([csv], "embeddings.csv", { type: "text/csv" });
}

async function openTestDatabase(t) {
  const name = `phrase-csv-${t.name}`;
  const request = indexedDB.open(name, 1);
  request.onupgradeneeded = () => request.result.createObjectStore("customDataset", { keyPath: "key" });
  const database = await new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  t.after(async () => {
    database.close();
    await new Promise((resolve, reject) => {
      const deletion = indexedDB.deleteDatabase(name);
      deletion.onsuccess = resolve;
      deletion.onerror = () => reject(deletion.error);
    });
  });
  return database;
}

function portable(dataset) {
  return JSON.parse(JSON.stringify({ ...dataset, vectors: Array.from(dataset.vectors) }));
}

test("初期サンプルの7フレーズから6候補を保存・読込し、JSONバックアップを往復できる", async (t) => {
  const database = await openTestDatabase(t);
  const phrases = parsePhraseInput(SAMPLE_CSV);
  const prepared = await prepareUserDataset({ database, phrases, embeddingFile: embeddingFile() });
  assert.equal(prepared.phrases.length, 7);
  assert.equal(prepared.metadata.dimensions, 2);
  assert.equal(prepared.metadata.vectorCount, 6);
  assert.equal(prepared.metadata.embeddingModel, "user-uploaded");
  assert.deepEqual(prepared.index.map((row) => row.lines), EXPECTED_LINES);
  assert.deepEqual(prepared.index.map((row) => row.embeddingIndex), [0, 1, 2, 3, 4, 5]);
  for (const row of prepared.index) {
    assert.equal(row.kigoCount, 1);
    assert.deepEqual(row.kigo, []);
  }
  const loaded = await loadDataset(database);
  assert.deepEqual(loaded, prepared);
  assert.deepEqual(await validatePortableDataset(portable(loaded)), prepared);
  const reloaded = await prepareUserDataset({ database, phrases: parsePhraseInput(formatPhraseCsv(loaded.phrases), loaded.phrases), embeddingFile: embeddingFile() });
  assert.equal(reloaded.metadata.datasetId, prepared.metadata.datasetId);
});

test("CSVを開き直しても生成済み埋め込みを再開でき、保存後は既存ベクトルを再利用する", async (t) => {
  const database = await openTestDatabase(t);
  const phrases = parsePhraseInput(SAMPLE_CSV);
  const { index } = await prepareUserDataset({ database, phrases, embeddingFile: embeddingFile() });
  const model = `${DEFAULT_EMBEDDING_MODEL}@${MODEL_REVISION}`;
  const sourceBytes = new TextEncoder().encode(JSON.stringify({ phrases, index, model }));
  const sourceHash = await crypto.subtle.digest("SHA-256", sourceBytes);
  const sourceId = Array.from(new Uint8Array(sourceHash), (value) => value.toString(16).padStart(2, "0")).join("");
  const rows = index.map((row) => {
    const vector = Array(256).fill(0);
    vector[row.embeddingIndex + 1] = 1;
    return [row.id, vector];
  });
  await new Promise((resolve, reject) => {
    const transaction = database.transaction(["customDataset"], "readwrite");
    transaction.objectStore("customDataset").put({
      key: "pendingEmbedding", value: { sourceId, model, dimensions: 256, rows, phrases, index },
    });
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
  const reopened = parsePhraseInput(formatPhraseCsv(phrases), phrases);
  assert.equal(JSON.stringify({ phrases: reopened, index, model }), new TextDecoder().decode(sourceBytes));
  const unexpectedInference = () => assert.fail("保存済みベクトルが揃っているため推論は不要です");
  const resumed = await prepareUserDataset({ database, phrases: reopened, onProgress: unexpectedInference });
  assert.equal(resumed.metadata.embeddingModel, model);
  assert.equal(resumed.metadata.dimensions, 256);
  assert.equal(resumed.metadata.vectorCount, 6);
  assert.deepEqual(resumed.index.map((row) => row.lines), EXPECTED_LINES);
  assert.deepEqual(resumed.vectors, new Float32Array(rows.flatMap(([, vector]) => vector)));
  const pending = await new Promise((resolve, reject) => {
    const request = database.transaction(["customDataset"], "readonly").objectStore("customDataset").get("pendingEmbedding");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  assert.equal(pending, undefined);
  assert.deepEqual(await loadDataset(database), resumed);
  const preparedAgain = await prepareUserDataset({
    database, phrases: parsePhraseInput(formatPhraseCsv(resumed.phrases), resumed.phrases), onProgress: unexpectedInference,
  });
  assert.equal(preparedAgain.metadata.datasetId, resumed.metadata.datasetId);
  assert.deepEqual(preparedAgain.vectors, resumed.vectors);
  assert.deepEqual(await loadDataset(database), preparedAgain);
});

test("季語数2以上のフレーズは許容し、季語が合計1の組み合わせだけを採用する", async (t) => {
  const database = await openTestDatabase(t);
  const phrases = parsePhraseInput(`${SAMPLE_CSV}\n上,春夏の空,2`);
  const prepared = await prepareUserDataset({ database, phrases, embeddingFile: embeddingFile() });
  assert.deepEqual(prepared.index.map((row) => row.lines), EXPECTED_LINES);
  assert.equal(prepared.phrases.at(-1).kigoCount, 2);
  assert.ok(prepared.index.every((row) => row.kigoCount === 1));
});

test("旧フレーズをCSVで開き直しても句索引、キー順、既存の指紋を完全に保持する", async (t) => {
  const database = await openTestDatabase(t);
  const original = legacyPhrases();
  const phrases = parsePhraseInput(formatPhraseCsv(original), original);
  assert.equal(JSON.stringify(phrases), JSON.stringify(original));
  const prepared = await prepareUserDataset({ database, phrases, embeddingFile: embeddingFile() });
  const ids = [
    "upper_1|middle_1|lower_1", "upper_1|middle_2|lower_2", "upper_1|middle_3|lower_1",
    "upper_2|middle_1|lower_1", "upper_2|middle_2|lower_2", "upper_2|middle_3|lower_1",
  ];
  const expected = EXPECTED_LINES.map((lines, row) => ({
    id: ids[row], lines,
    kigo: row % 3 === 1 ? [{ term: "釜揚げうどん", season: "冬" }] : [{ term: "春の月", season: "春" }],
    embeddingIndex: row,
  }));
  assert.equal(JSON.stringify(prepared.index), JSON.stringify(expected));
  assert.equal(prepared.metadata.datasetId, "a034c92e6dd8e102d9e7fce1f6920537801d049ee60279ad98149d627dd272a1");
  assert.deepEqual(await loadDataset(database), prepared);
  assert.deepEqual(await validatePortableDataset(portable(prepared)), prepared);
});

test("新旧フレーズが混ざる候補は判明済みの季語詳細だけを保持する", async (t) => {
  const database = await openTestDatabase(t);
  const phrases = legacyPhrases();
  phrases[2] = { id: "new_middle", position: "middle", text: "名前を忘れ", kigoCount: 0 };
  phrases[3] = { id: "new_seasonal", position: "middle", text: "釜揚げうどん", kigoCount: 1 };
  const prepared = await prepareUserDataset({ database, phrases, embeddingFile: embeddingFile() });
  assert.deepEqual(prepared.index[0].kigo, [{ term: "春の月", season: "春" }]);
  assert.equal(prepared.index[0].kigoCount, 1);
  assert.deepEqual(prepared.index[1].kigo, []);
  assert.equal(prepared.index[1].kigoCount, 1);
  assert.equal(Object.hasOwn(prepared.index[2], "kigoCount"), false);
  assert.deepEqual(await loadDataset(database), prepared);
  assert.deepEqual(await validatePortableDataset(portable(prepared)), prepared);
});

test("季語数やJSON構造が不正な登録を拒否し、保存済みデータを保持する", async (t) => {
  const database = await openTestDatabase(t);
  const phrases = parsePhraseInput(SAMPLE_CSV);
  const original = await prepareUserDataset({ database, phrases, embeddingFile: embeddingFile() });
  for (const value of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, "1", null]) {
    const invalid = phrases.map((phrase, index) => index === 0 ? { ...phrase, kigoCount: value } : phrase);
    await assert.rejects(prepareUserDataset({ database, phrases: invalid, embeddingFile: embeddingFile() }));
  }
  await assert.rejects(prepareUserDataset({ database, phrases: parsePhraseInput('[{"id":"未完成"}]'), embeddingFile: embeddingFile() }));
  const duplicateId = phrases.map((phrase, index) => index === 1 ? { ...phrase, id: phrases[0].id } : phrase);
  await assert.rejects(prepareUserDataset({ database, phrases: duplicateId, embeddingFile: embeddingFile() }));
  assert.deepEqual(await loadDataset(database), original);
});

test("新形式のバックアップでも候補の改変と指紋の不一致を検出する", async (t) => {
  const database = await openTestDatabase(t);
  const prepared = await prepareUserDataset({ database, phrases: parsePhraseInput(SAMPLE_CSV), embeddingFile: embeddingFile() });
  const wrongCount = portable(prepared);
  wrongCount.index[0].kigoCount = 2;
  await assert.rejects(validatePortableDataset(wrongCount), /句索引/);
  const inventedKigo = portable(prepared);
  inventedKigo.index[0].kigo = [{ term: "架空の季語", season: "春" }];
  await assert.rejects(validatePortableDataset(inventedKigo), /句索引/);
  const wrongFingerprint = portable(prepared);
  wrongFingerprint.phrases[0].note = "指紋を変える情報";
  await assert.rejects(validatePortableDataset(wrongFingerprint), /指紋/);
});
