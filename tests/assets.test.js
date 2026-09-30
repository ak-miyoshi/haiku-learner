import test from "node:test";
import assert from "node:assert/strict";
import { loadDataset } from "../src/assets.js";

async function hash(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, "0")).join("");
}

function floatBytes(values) {
  const buffer = new ArrayBuffer(values.length * 4);
  const view = new DataView(buffer);
  values.forEach((value, index) => view.setFloat32(index * 4, value, true));
  return buffer;
}

async function fixtureFiles(overrides = {}) {
  const phrasesBytes = new TextEncoder().encode(JSON.stringify([{ id: "fixture" }]));
  const index = [0, 1].map((row) => ({
    id: `upper_${row}|middle_${row}|lower_${row}`,
    lines: ["架空の季語A", "句片B", "句片C"],
    kigo: [{ term: "架空の季語A", season: "春" }],
    embeddingIndex: row,
  }));
  const indexBytes = new TextEncoder().encode(JSON.stringify(index));
  const embeddingBytes = floatBytes([1, 0, 0, 1]);
  const metadata = {
    embeddingModel: "fixture-model",
    embeddingRevision: "fixture-revision",
    phrasesFile: "phrases.json",
    indexFile: "haiku-index.json",
    embeddingFile: "embeddings.bin",
    dimensions: 2,
    vectorCount: 2,
    dtype: "float32-le",
    normalization: "L2",
    inputFormat: "上五\n中七\n下五",
    demo: false,
    phrasesSha256: await hash(phrasesBytes),
    indexSha256: await hash(indexBytes),
    embeddingSha256: await hash(embeddingBytes),
    ...overrides,
  };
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
  metadata.datasetId = overrides.datasetId ?? await hash(new TextEncoder().encode(JSON.stringify(identity)));
  return new Map([
    ["phrases.json", phrasesBytes],
    ["dataset-metadata.json", new TextEncoder().encode(JSON.stringify(metadata))],
    ["haiku-index.json", indexBytes],
    ["embeddings.bin", embeddingBytes],
  ]);
}

function fixtureFetcher(fixtures) {
  return async (url) => {
    const name = url.pathname.split("/").at(-1);
    const body = fixtures.get(name);
    return body ? new Response(body.slice()) : new Response(null, { status: 404 });
  };
}

test("固定データをロードし、ハッシュと埋め込みを検証する", async () => {
  const fixtures = await fixtureFiles();
  const fetcher = fixtureFetcher(fixtures);
  const dataset = await loadDataset(fetcher);
  assert.equal(dataset.index.length, 2);
  assert.deepEqual([...dataset.vectors], [1, 0, 0, 1]);
  assert.equal(dataset.metadata.datasetId, metadataId(fixtures));
});

function metadataId(fixtures) {
  return JSON.parse(new TextDecoder().decode(fixtures.get("dataset-metadata.json"))).datasetId;
}

test("破損したハッシュを拒否する", async () => {
  const fixtures = await fixtureFiles({ phrasesSha256: "0".repeat(64) });
  const fetcher = fixtureFetcher(fixtures);
  await assert.rejects(loadDataset(fetcher), /ハッシュが一致しません/);
});

test("データセット情報が欠けた場合は試用データに切り替えず停止する", async () => {
  const fixtures = await fixtureFiles();
  fixtures.delete("dataset-metadata.json");
  await assert.rejects(loadDataset(fixtureFetcher(fixtures)), /データセット情報を読み込めません/);
});

test("外部URLや欠けたハッシュを含むデータセット情報を拒否する", async () => {
  const external = await fixtureFiles({ indexFile: "https://example.invalid/haiku-index.json" });
  await assert.rejects(loadDataset(fixtureFetcher(external)), /データセット情報が不正です/);
  const withoutHash = await fixtureFiles({ embeddingSha256: undefined });
  await assert.rejects(loadDataset(fixtureFetcher(withoutHash)), /データセット情報が不正です/);
});

test("同じファイルでも不一致のデータセットIDを拒否する", async () => {
  const fixtures = await fixtureFiles({ datasetId: "0".repeat(64) });
  await assert.rejects(loadDataset(fixtureFetcher(fixtures)), /データセットIDが内容と一致しません/);
});
