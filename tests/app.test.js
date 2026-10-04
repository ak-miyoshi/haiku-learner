import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { IDBFactory } from "fake-indexeddb";
import { openDatabase } from "../src/db.js";
import { prepareUserDataset } from "../src/user-dataset.js";
import { formatPhraseCsv, parsePhraseInput } from "../src/phrase-input.js";
import { loadDataset } from "../src/assets.js";

const HTML = await readFile(new URL("../index.html", import.meta.url), "utf8");
const SAMPLE_CSV = HTML.match(/<textarea\b[^>]*id="phrase-csv"[^>]*>([\s\S]*?)<\/textarea>/)?.[1];
const LEGACY_PHRASES = [
  { id: "upper1", position: "upper", text: "夜の窓", kigo: [], tags: ["元の情報"] },
  { id: "upper2", position: "upper", text: "風の後", kigo: [] },
  { id: "middle1", position: "middle", text: "釜揚げうどん", kigo: [{ term: "釜揚げうどん", season: "冬" }] },
  { id: "lower1", position: "lower", text: "水を飲む", kigo: [] },
];
let appImport = 0;

class FakeElement {
  constructor(dataset = {}) {
    this.dataset = dataset;
    this.textContent = "";
    this.disabled = false;
    this.value = "";
    this.files = [];
    this.listeners = new Map();
    this.classList = { add() {}, remove() {} };
  }

  addEventListener(type, listener) { this.listeners.set(type, listener); }
  setAttribute() {}
  replaceChildren(...children) { this.children = children; }
  click() { return this.listeners.get("click")?.(); }
  showModal() { this.open = true; }
  remove() {}
}

const SELECTORS = [
  "#choice-area", "#comparison-count", "#message", "#skip-choice", "#rest-button",
  "#rest-dialog", "#settings-dialog", "#settings-open", "#admin-count",
  "#admin-dataset", "#admin-embedding", "#admin-saved", "#admin-backup",
  "#admin-offline", "#admin-message", "#export-backup", "#import-backup-button",
  "#import-backup",
  "#dataset-setup-open", "#dataset-setup", "#phrase-csv", "#embedding-file",
  "#dataset-save", "#dataset-progress",
];

function makeScreen() {
  const elements = new Map(SELECTORS.map((selector) => [selector, new FakeElement()]));
  const cards = [new FakeElement({ choice: "A" }), new FakeElement({ choice: "B" })];
  const lines = [new FakeElement({ poem: "A" }), new FakeElement({ poem: "B" })];
  const appended = [];
  let reloads = 0;
  elements.get("#phrase-csv").value = SAMPLE_CSV;
  globalThis.document = {
    body: { append(element) { appended.push(element); } },
    querySelector(selector) { return elements.get(selector); },
    querySelectorAll(selector) { return selector === ".poem-card" ? cards : lines; },
    createElement() { return new FakeElement(); },
  };
  globalThis.window = { confirm: () => true, location: { reload() { reloads += 1; } } };
  return { elements, cards, appended, get reloads() { return reloads; } };
}

function embeddingCsv(rows) {
  return { name: "vectors.csv", size: rows * 4, text: async () => Array.from({ length: rows }, (_, index) => index % 2 ? "0,1" : "1,0").join("\n") };
}

async function launch(screen, ready) {
  Object.defineProperty(globalThis, "navigator", { value: {}, configurable: true });
  await import(`../src/app.js?test=${++appImport}`);
  await waitFor(() => ready(screen));
}

async function storeDataset(database, phrases = LEGACY_PHRASES) {
  return prepareUserDataset({ database, phrases, embeddingFile: embeddingCsv(2) });
}

function storePending(database, phrases) {
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(["customDataset"], "readwrite");
    transaction.objectStore("customDataset").put({ key: "pendingEmbedding", value: { phrases } });
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error);
  });
}

async function waitFor(predicate) {
  const deadline = Date.now() + 10_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("アプリの起動を待ちきれませんでした");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("二回続けて選択でき、句データと履歴をバックアップできる", { timeout: 15_000 }, async () => {
  const realFetch = globalThis.fetch;
  const screen = makeScreen();
  const { elements, cards } = screen;
  globalThis.indexedDB = new IDBFactory();
  const database = await openDatabase();
  await storeDataset(database);
  await launch(screen, () => elements.get("#comparison-count").textContent === "0 回選びました");
  assert.equal(cards[0].disabled, false);

  await cards[0].click();
  assert.equal(elements.get("#comparison-count").textContent, "1 回選びました");
  assert.equal(cards[1].disabled, false);
  await cards[1].click();
  assert.equal(elements.get("#comparison-count").textContent, "2 回選びました");
  assert.equal(cards[0].disabled, false);

  await elements.get("#settings-open").click();
  assert.equal(elements.get("#settings-dialog").open, true);
  assert.equal(elements.get("#admin-count").textContent, "2");
  const originalSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (callback, delay) => {
    const timer = originalSetTimeout(callback, delay);
    timer.unref?.();
    return timer;
  };
  try {
    await elements.get("#export-backup").click();
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }
  assert.equal(screen.appended.length, 1);
  const exported = await (await realFetch(screen.appended[0].href)).json();
  assert.equal(exported.preferences.length, 2);
  assert.equal(exported.datasetId.length, 64);
  assert.deepEqual(exported.dataset.phrases, LEGACY_PHRASES);
  URL.revokeObjectURL(screen.appended[0].href);
  database.close();
});

test("初回サンプルを編集せず保存でき、再起動後に比較とCSV再表示ができる", async () => {
  globalThis.indexedDB = new IDBFactory();
  const screen = makeScreen();
  await launch(screen, () => screen.elements.get("#dataset-setup").open);
  assert.equal(SAMPLE_CSV, "上,夜の窓,0\n上,風の後,0\n中,名前を忘れ,0\n中,釜揚げうどん,1\n中,時計を見ない,0\n下,春の月,1\n下,水を飲む,0");
  assert.equal(screen.elements.get("#phrase-csv").value, SAMPLE_CSV);
  assert.equal(screen.elements.get("#message").textContent, "");
  screen.elements.get("#embedding-file").files = [embeddingCsv(6)];
  await screen.elements.get("#dataset-save").click();
  assert.equal(screen.reloads, 1);
  const database = await openDatabase();
  const saved = await loadDataset(database);
  assert.equal(saved.phrases.length, 7);
  assert.equal(saved.index.length, 6);
  const restarted = makeScreen();
  await launch(restarted, () => restarted.elements.get("#comparison-count").textContent === "0 回選びました");
  await restarted.elements.get("#dataset-setup-open").click();
  assert.equal(restarted.elements.get("#phrase-csv").value, SAMPLE_CSV);
  assert.deepEqual(parsePhraseInput(restarted.elements.get("#phrase-csv").value, saved.phrases), saved.phrases);
  database.close();
});

test("既存JSONデータをCSV表示して保存してもID・季語詳細・指紋が変わらない", async () => {
  globalThis.indexedDB = new IDBFactory();
  const database = await openDatabase();
  const previous = await storeDataset(database);
  const screen = makeScreen();
  await launch(screen, () => screen.elements.get("#comparison-count").textContent === "0 回選びました");
  await screen.elements.get("#dataset-setup-open").click();
  assert.equal(screen.elements.get("#phrase-csv").value, formatPhraseCsv(LEGACY_PHRASES));
  screen.elements.get("#embedding-file").files = [embeddingCsv(2)];
  await screen.elements.get("#dataset-save").click();
  assert.equal(screen.reloads, 1);
  const saved = await loadDataset(database);
  assert.deepEqual(saved.phrases, LEGACY_PHRASES);
  assert.equal(saved.metadata.datasetId, previous.metadata.datasetId);
  screen.elements.get("#phrase-csv").value += "\n下,時計を見る,0";
  screen.elements.get("#phrase-csv").listeners.get("input")();
  await screen.elements.get("#dataset-setup-open").click();
  assert.match(screen.elements.get("#phrase-csv").value, /下,時計を見る,0$/);
  screen.elements.get("#embedding-file").files = [embeddingCsv(4)];
  await screen.elements.get("#dataset-save").click();
  const added = await loadDataset(database);
  assert.deepEqual(added.phrases.slice(0, 4), LEGACY_PHRASES);
  assert.equal(added.phrases.length, 5);
  database.close();
});

test("保存途中のフレーズをサンプルや登録済み一覧より優先して復元する", async () => {
  globalThis.indexedDB = new IDBFactory();
  const database = await openDatabase();
  const pending = [...LEGACY_PHRASES, { id: "draft1", position: "lower", text: "時計を見る", kigoCount: 0 }];
  await storePending(database, pending);
  const firstRun = makeScreen();
  await launch(firstRun, () => firstRun.elements.get("#dataset-setup").open);
  assert.equal(firstRun.elements.get("#phrase-csv").value, formatPhraseCsv(pending));
  assert.match(firstRun.elements.get("#dataset-progress").textContent, /再開/);
  await storeDataset(database);
  await storePending(database, pending);
  const returning = makeScreen();
  await launch(returning, () => returning.elements.get("#comparison-count").textContent === "0 回選びました");
  await returning.elements.get("#dataset-setup-open").click();
  assert.equal(returning.elements.get("#phrase-csv").value, formatPhraseCsv(pending));
  database.close();
});

test("入力エラーは行番号を表示し、保存せず再編集できる", async () => {
  globalThis.indexedDB = new IDBFactory();
  const screen = makeScreen();
  await launch(screen, () => screen.elements.get("#dataset-setup").open);
  screen.elements.get("#phrase-csv").value = "上,夜の窓,0\n中,釜揚げうどん,-1\n下,水を飲む,0";
  await screen.elements.get("#dataset-save").click();
  assert.match(screen.elements.get("#dataset-progress").textContent, /2行目.*0以上の整数/);
  assert.equal(screen.elements.get("#dataset-save").disabled, false);
  assert.equal(screen.reloads, 0);
  const database = await openDatabase();
  await assert.rejects(loadDataset(database), /句データがありません/);
  database.close();
});

test("改行を含む旧JSONフレーズも読み込み・バックアップ・再編集できる", async () => {
  globalThis.indexedDB = new IDBFactory();
  const database = await openDatabase();
  const phrases = LEGACY_PHRASES.map((phrase, index) => index === 0 ? { ...phrase, text: "夜の\n窓" } : phrase);
  const saved = await storeDataset(database, phrases);
  const screen = makeScreen();
  await launch(screen, () => screen.elements.get("#comparison-count").textContent === "0 回選びました");
  await screen.elements.get("#dataset-setup-open").click();
  assert.deepEqual(JSON.parse(screen.elements.get("#phrase-csv").value), phrases);
  screen.elements.get("#embedding-file").files = [embeddingCsv(2)];
  await screen.elements.get("#dataset-save").click();
  assert.equal(screen.reloads, 1);
  assert.equal((await loadDataset(database)).metadata.datasetId, saved.metadata.datasetId);
  database.close();
});
