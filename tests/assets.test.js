import test from "node:test";
import assert from "node:assert/strict";
import { IDBFactory } from "fake-indexeddb";
import { loadDataset } from "../src/assets.js";

function fixtureDataset({ countOnly = false } = {}) {
  const seasonal = countOnly ? { kigoCount: 1 } : { kigo: [{ term: "春の月", season: "春" }] };
  const nonseasonal = countOnly ? { kigoCount: 0 } : { kigo: [] };
  const phrases = [
    { id: "upper_1", position: "upper", text: "夜の窓", ...nonseasonal },
    { id: "upper_2", position: "upper", text: "風の後", ...nonseasonal },
    { id: "middle_1", position: "middle", text: "名前を忘れ", ...nonseasonal },
    { id: "lower_1", position: "lower", text: "春の月", ...seasonal },
  ];
  const index = phrases.slice(0, 2).map((upper, row) => ({
    id: upper.id + "|middle_1|lower_1",
    lines: [upper.text, "名前を忘れ", "春の月"],
    kigo: countOnly ? [] : [{ term: "春の月", season: "春" }],
    embeddingIndex: row,
    ...(countOnly ? { kigoCount: 1 } : {}),
  }));
  return {
    phrases,
    index,
    vectors: new Float32Array([1, 0, 0, 1]),
    metadata: {
      datasetId: "fixture-dataset",
      embeddingModel: "fixture-model",
      embeddingRevision: "user-defined",
      dimensions: 2,
      vectorCount: 2,
      dtype: "float32-le",
      normalization: "L2",
      demo: false,
    },
  };
}

async function fixtureDatabase(t, dataset) {
  const factory = new IDBFactory();
  const database = await new Promise((resolve, reject) => {
    const request = factory.open("dataset-assets-test", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("customDataset", { keyPath: "key" });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  t.after(() => database.close());
  if (dataset) await new Promise((resolve, reject) => {
    const transaction = database.transaction("customDataset", "readwrite");
    transaction.objectStore("customDataset").put({ key: "current", value: dataset });
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
  return database;
}

test("端末に保存した従来形式の句データを読み込む", async (t) => {
  const saved = fixtureDataset();
  const database = await fixtureDatabase(t, saved);
  const loaded = await loadDataset(database);
  assert.deepEqual(loaded.phrases, saved.phrases);
  assert.deepEqual(loaded.index, saved.index);
  assert.deepEqual(loaded.metadata, saved.metadata);
  assert.ok(loaded.vectors instanceof Float32Array);
  assert.deepEqual([...loaded.vectors], [1, 0, 0, 1]);
});

test("季語数だけを登録したCSV形式の句データを読み込む", async (t) => {
  const saved = fixtureDataset({ countOnly: true });
  const loaded = await loadDataset(await fixtureDatabase(t, saved));
  assert.deepEqual(loaded.phrases, saved.phrases);
  assert.deepEqual(loaded.index, saved.index);
  assert.ok(loaded.index.every((row) => row.kigoCount === 1 && row.kigo.length === 0));
  assert.deepEqual([...loaded.vectors], [1, 0, 0, 1]);
});

test("季語詳細と季語数を含む混在した句データを読み込む", async (t) => {
  const saved = fixtureDataset();
  saved.phrases[0] = { ...saved.phrases[0], kigoCount: 0 };
  saved.index[0].kigoCount = 1;
  const loaded = await loadDataset(await fixtureDatabase(t, saved));
  assert.deepEqual(loaded.index, saved.index);
  assert.deepEqual(loaded.index[0].kigo, [{ term: "春の月", season: "春" }]);
});

test("登録前の空データベースではフレーズ登録を案内する", async (t) => {
  await assert.rejects(loadDataset(await fixtureDatabase(t)), /句データがありません/);
});

test("データベースなしでは読み込みを停止する", async () => {
  await assert.rejects(loadDataset(), /ローカルデータベースを開けません/);
});

test("破損したベクトル、句索引、季語数を拒否する", async (t) => {
  const cases = [
    ["次元数が0", (value) => { value.metadata.dimensions = 0; }, /埋め込み形式または次元数が不正/],
    ["次元数が小数", (value) => { value.metadata.dimensions = 1.5; }, /埋め込み形式または次元数が不正/],
    ["dtypeが異なる", (value) => { value.metadata.dtype = "float64"; }, /埋め込み形式または次元数が不正/],
    ["句数が不一致", (value) => { value.metadata.vectorCount = 3; }, /句索引と埋め込み数が一致しません/],
    ["ベクトル数が不足", (value) => { value.vectors = new Float32Array([1, 0]); }, /句索引と埋め込み数が一致しません/],
    ["ベクトルにNaN", (value) => { value.vectors[0] = NaN; }, /埋め込みに有限でない値/],
    ["ベクトルにInfinity", (value) => { value.vectors[0] = Infinity; }, /埋め込みに有限でない値/],
    ["ベクトルが未正規化", (value) => { value.vectors[0] = 2; }, /埋め込みが正規化されていません/],
    ["句IDが重複", (value) => { value.index[1].id = value.index[0].id; }, /句IDが空または重複/],
    ["ベクトル行の対応が不一致", (value) => { value.index[0].embeddingIndex = 1; }, /句IDと埋め込み行の対応が不正/],
    ["句が2行", (value) => { value.index[0].lines.pop(); }, /句の行または季語数が不正/],
    ["従来形式の季語が0", (value) => { value.index[0].kigo = []; }, /句の行または季語数が不正/],
    ["新形式の季語数が0", (value) => { value.index[0].kigoCount = 0; }, /句の行または季語数が不正/],
    ["新形式の季語数が2", (value) => { value.index[0].kigoCount = 2; }, /句の行または季語数が不正/],
    ["新形式の季語数が文字列", (value) => { value.index[0].kigoCount = "1"; }, /句の行または季語数が不正/],
    ["詳細季語数が総数を超過", (value) => {
      value.index[0].kigoCount = 1;
      value.index[0].kigo.push({ term: "春雨", season: "春" });
    }, /句の行または季語数が不正/],
  ];
  for (const [name, corrupt, expected] of cases) await t.test(name, async (subtest) => {
    const saved = fixtureDataset();
    corrupt(saved);
    const database = await fixtureDatabase(subtest, saved);
    await assert.rejects(loadDataset(database), expected);
  });
});
