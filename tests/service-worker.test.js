import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const SOURCE = await readFile(new URL("../service-worker.js", import.meta.url), "utf8");
const SCOPE = "https://example.test/app/";
const HTML_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Content-Security-Policy": "default-src 'self'",
};

// CacheStorage preserves redirect metadata, including when a response is cloned.
function followedRedirect(response) {
  Object.defineProperty(response, "redirected", { value: true });
  response.clone = function () {
    return followedRedirect(Response.prototype.clone.call(this));
  };
  return response;
}

function workerFixture({ failedPath, redirectedShell = false } = {}) {
  const listeners = new Map();
  const buckets = new Map();
  let offline = false;
  const networkUrls = [];
  const messages = [];
  let claimed = false;
  const urlOf = (value) => new URL(value.url ?? value, SCOPE).href;
  const fetcher = async (request) => {
    const url = urlOf(request);
    networkUrls.push(url);
    if (offline) throw new Error("offline");
    if (failedPath && url === urlOf(failedPath)) return new Response(null, { status: 404 });
    if (url === SCOPE || url.endsWith("/index.html")) {
      const response = new Response("fixture", { statusText: "OK", headers: HTML_HEADERS });
      // Model Cloudflare Pages following the redirect from index.html to ./.
      return redirectedShell || url.endsWith("/index.html") ? followedRedirect(response) : response;
    }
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
            bucket.set(urlOf(request), response.clone());
          }
        },
        async put(request, response) { bucket.set(urlOf(request), response.clone()); },
        async match(request) { return bucket.get(urlOf(request))?.clone(); },
      };
    },
  };
  const self = {
    registration: { scope: SCOPE },
    location: { origin: new URL(SCOPE).origin },
    clients: {
      async matchAll() { return [{ postMessage(message) { messages.push(message); } }]; },
      async claim() { claimed = true; },
    },
    addEventListener(type, listener) { listeners.set(type, listener); },
  };
  vm.runInNewContext(SOURCE, { self, caches, fetch: fetcher, URL, Request, Response });

  async function dispatch(type, fields = {}) {
    const pending = [];
    listeners.get(type)({ ...fields, waitUntil(promise) { pending.push(promise); } });
    await Promise.all(pending);
  }

  async function offlineReady() {
    let result;
    await dispatch("message", {
      data: { type: "CHECK_OFFLINE_CACHE" },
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

  return { buckets, messages, networkUrls, dispatch, offlineReady, request,
    goOffline() { offline = true; }, claimed() { return claimed; } };
}

test("全資産を取得したときのみオフライン準備済みと報告する", async () => {
  const worker = workerFixture();
  await worker.dispatch("install");
  assert.equal(await worker.offlineReady(), true);
  const bucket = [...worker.buckets.values()][0];
  assert.ok(bucket.has(SCOPE));
  assert.ok(![...bucket.keys()].some((url) => url.endsWith("/index.html") || url.includes("/public/data/")));
  bucket.delete(new URL("./src/app.js", SCOPE).href);
  assert.equal(await worker.offlineReady(), false);
});

test("アプリ資産の取得に失敗すると通知し、部分キャッシュを消す", async () => {
  const worker = workerFixture({ failedPath: "./src/app.js" });
  await assert.rejects(worker.dispatch("install"), /fetch failed/);
  assert.equal(worker.buckets.size, 0);
  assert.equal(worker.messages[0]?.type, "OFFLINE_CACHE_FAILED");
  assert.equal(await worker.offlineReady(), false);
});

test("未登録URLとクエリ付きURLを実行時キャッシュに追加しない", async () => {
  const worker = workerFixture();
  await worker.dispatch("install");
  const bucket = [...worker.buckets.values()][0];
  const originalSize = bucket.size;
  await worker.request("./unexpected.json");
  await worker.request("./src/app.js?variant=1");
  await worker.request("./public/data/embeddings.bin");
  assert.equal(bucket.size, originalSize);
  bucket.delete(new URL("./src/app.js", SCOPE).href);
  assert.equal(await worker.offlineReady(), false);
  await worker.request("./src/app.js");
  assert.equal(await worker.offlineReady(), false);
});

test("起動用HTMLは正規URLから取得し、オフラインでも繰り返し再起動できる", async () => {
  const worker = workerFixture();
  await worker.dispatch("install");
  await worker.dispatch("activate");
  assert.equal(worker.claimed(), true);
  assert.ok(!worker.networkUrls.includes(new URL("./index.html", SCOPE).href));
  const before = worker.networkUrls.length;
  const first = await worker.request("./", "navigate");
  assert.equal(first.redirected, false);
  assert.equal(await first.text(), "fixture");
  worker.goOffline();
  for (const path of ["./", "./index.html", "./?reopen=1", "./"]) {
    const response = await worker.request(path, "navigate");
    assert.equal(response.redirected, false);
    assert.equal(await response.text(), "fixture");
  }
  assert.equal(worker.networkUrls.length, before);
});

test("キャッシュHTMLにリダイレクト履歴があっても本文とヘッダーを維持して再起動できる", async () => {
  const worker = workerFixture({ redirectedShell: true });
  await worker.dispatch("install");
  assert.equal([...worker.buckets.values()][0].get(SCOPE).redirected, true);
  worker.goOffline();
  for (let i = 0; i < 2; i += 1) {
    const response = await worker.request("./", "navigate");
    assert.equal(response.redirected, false);
    assert.equal(response.status, 200);
    assert.equal(response.statusText, "OK");
    for (const [name, value] of Object.entries(HTML_HEADERS)) assert.equal(response.headers.get(name), value);
    assert.equal(await response.text(), "fixture");
  }
});

test("キャッシュがなくネットワーク取得がリダイレクトしても起動HTMLを返せる", async () => {
  const worker = workerFixture();
  const response = await worker.request("./index.html", "navigate");
  assert.equal(response.redirected, false);
  assert.equal(response.headers.get("Content-Type"), HTML_HEADERS["Content-Type"]);
  assert.equal(await response.text(), "fixture");
});

test("キャッシュがなくオフラインの場合はエラー応答を返す", async () => {
  const worker = workerFixture();
  worker.goOffline();
  const response = await worker.request("./", "navigate");
  assert.equal(response.type, "error");
});

test("更新時は旧アプリキャッシュを削除し、モデル用キャッシュを保持する", async () => {
  const worker = workerFixture();
  worker.buckets.set("haiku-leaner-shell-v4", new Map());
  worker.buckets.set("transformers-cache", new Map());
  await worker.dispatch("install");
  await worker.dispatch("activate");
  assert.equal(worker.buckets.has("haiku-leaner-shell-v4"), false);
  assert.equal(worker.buckets.has("transformers-cache"), true);
  assert.equal(await worker.offlineReady(), true);
});
