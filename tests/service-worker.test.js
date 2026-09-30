import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHash, webcrypto } from "node:crypto";
import vm from "node:vm";

const SOURCE = await readFile(new URL("../service-worker.js", import.meta.url), "utf8");
const SCOPE = "https://example.test/app/";
const fixtureHash = createHash("sha256").update("fixture").digest("hex");
const metadata = {
  demo: false,
  datasetId: "d".repeat(64),
  phrasesFile: "phrases.json",
  phrasesSha256: fixtureHash,
  indexSha256: fixtureHash,
  embeddingSha256: fixtureHash,
  indexFile: "haiku-index.json",
  embeddingFile: "embeddings.bin",
};

function workerFixture({ missingMetadata = false, corruptEmbedding = false } = {}) {
  const listeners = new Map();
  const buckets = new Map();
  let offline = false;
  let networkRequests = 0;
  const urlOf = (value) => new URL(value.url ?? value, SCOPE).href;
  const fetcher = async (request) => {
    networkRequests += 1;
    if (offline) throw new Error("offline");
    const url = urlOf(request);
    if (url.endsWith("dataset-metadata.json")) {
      return missingMetadata
        ? new Response(null, { status: 404 })
        : new Response(JSON.stringify(metadata));
    }
    if (corruptEmbedding && url.endsWith("embeddings.bin")) return new Response("tampered");
    return new Response("fixture");
  };
  const caches = {
    async keys() { return [...buckets.keys()]; },
    async delete(name) { return buckets.delete(name); },
    async open(name) {
      if (!buckets.has(name)) buckets.set(name, new Map());
      const bucket = buckets.get(name);
      return {
        async addAll(requests) {
          for (const request of requests) {
            const response = await fetcher(request);
            if (!response.ok) throw new Error("fetch failed");
            bucket.set(urlOf(request), response);
          }
        },
        async put(request, response) { bucket.set(urlOf(request), response); },
        async match(request) { return bucket.get(urlOf(request))?.clone(); },
      };
    },
  };
  const self = {
    registration: { scope: SCOPE },
    location: { origin: new URL(SCOPE).origin },
    clients: { async matchAll() { return []; } },
    addEventListener(type, listener) { listeners.set(type, listener); },
  };
  vm.runInNewContext(SOURCE, { self, caches, fetch: fetcher, URL, Request, Response, crypto: webcrypto });

  async function dispatch(type, fields = {}) {
    const pending = [];
    listeners.get(type)({ ...fields, waitUntil(promise) { pending.push(promise); } });
    await Promise.all(pending);
  }

  async function offlineReady() {
    let result;
    await dispatch("message", {
      data: { type: "CHECK_OFFLINE_CACHE", expected: metadata },
      ports: [{ postMessage(message) { result = message; } }],
    });
    return result?.ready;
  }

  async function request(path, mode) {
    let response;
    listeners.get("fetch")({
      request: mode === "navigate"
        ? { url: new URL(path, SCOPE).href, method: "GET", mode }
        : new Request(new URL(path, SCOPE)),
      respondWith(promise) { response = promise; },
    });
    return response;
  }

  return { buckets, dispatch, offlineReady, request,
    goOffline() { offline = true; }, networkRequests() { return networkRequests; } };
}

test("全資産を取得したときのみオフライン準備済みと報告する", async () => {
  const worker = workerFixture();
  await worker.dispatch("install");
  assert.equal(await worker.offlineReady(), true);
  const bucket = [...worker.buckets.values()][0];
  bucket.delete(new URL("./public/data/embeddings.bin", SCOPE).href);
  assert.equal(await worker.offlineReady(), false);
});

test("データセット情報が欠けるとインストールを失敗させ、部分キャッシュを消す", async () => {
  const worker = workerFixture({ missingMetadata: true });
  await assert.rejects(worker.dispatch("install"), /データセット情報を取得できません/);
  assert.equal(worker.buckets.size, 0);
  assert.equal(await worker.offlineReady(), false);
});

test("句データがメタデータのハッシュと異なる場合は部分キャッシュを消す", async () => {
  const worker = workerFixture({ corruptEmbedding: true });
  await assert.rejects(worker.dispatch("install"), /句データのハッシュが一致しません/);
  assert.equal(worker.buckets.size, 0);
});

test("未登録URLとクエリ付きURLを実行時キャッシュに追加しない", async () => {
  const worker = workerFixture();
  await worker.dispatch("install");
  const bucket = [...worker.buckets.values()][0];
  const originalSize = bucket.size;
  await worker.request("./unexpected.json");
  await worker.request("./public/data/embeddings.bin?variant=1");
  assert.equal(bucket.size, originalSize);
  bucket.delete(new URL("./public/data/embeddings.bin", SCOPE).href);
  assert.equal(await worker.offlineReady(), false);
  await worker.request("./public/data/embeddings.bin");
  assert.equal(await worker.offlineReady(), true);
});

test("起動用HTMLはキャッシュから返し、オフラインでも再起動できる", async () => {
  const worker = workerFixture();
  await worker.dispatch("install");
  const before = worker.networkRequests();
  worker.goOffline();
  const response = await worker.request("./", "navigate");
  assert.equal(await response.text(), "fixture");
  assert.equal(worker.networkRequests(), before);
});
