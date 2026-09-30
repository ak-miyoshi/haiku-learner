import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { IDBFactory } from "fake-indexeddb";

class FakeElement {
  constructor(dataset = {}) {
    this.dataset = dataset;
    this.textContent = "";
    this.disabled = false;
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
];

function makeScreen() {
  const elements = new Map(SELECTORS.map((selector) => [selector, new FakeElement()]));
  const cards = [new FakeElement({ choice: "A" }), new FakeElement({ choice: "B" })];
  const lines = [new FakeElement({ poem: "A" }), new FakeElement({ poem: "B" })];
  const appended = [];
  globalThis.document = {
    body: { append(element) { appended.push(element); } },
    querySelector(selector) { return elements.get(selector); },
    querySelectorAll(selector) { return selector === ".poem-card" ? cards : lines; },
    createElement() { return new FakeElement(); },
  };
  return { elements, cards, appended };
}

async function waitFor(predicate) {
  const deadline = Date.now() + 10_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("アプリの起動を待ちきれませんでした");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("二回続けて選択でき、句データ欠落時も保存状況を開ける", { timeout: 15_000 }, async () => {
  const realFetch = globalThis.fetch;
  const { elements, cards } = makeScreen();
  Object.defineProperty(globalThis, "navigator", { value: {}, configurable: true });
  globalThis.indexedDB = new IDBFactory();
  globalThis.fetch = async (url) => {
    try {
      return new Response(await readFile(url));
    } catch {
      return new Response(null, { status: 404 });
    }
  };
  await import(`../src/app.js?test=${Date.now()}`);
  await waitFor(() => elements.get("#comparison-count").textContent === "0 回選びました");
  assert.equal(cards[0].disabled, false);

  await cards[0].click();
  assert.equal(elements.get("#comparison-count").textContent, "1 回選びました");
  assert.equal(cards[1].disabled, false);
  await cards[1].click();
  assert.equal(elements.get("#comparison-count").textContent, "2 回選びました");
  assert.equal(cards[0].disabled, false);

  const recovery = makeScreen();
  globalThis.fetch = async (url) => url.pathname.endsWith("dataset-metadata.json")
    ? new Response(null, { status: 404 }) : new Response(await readFile(url));
  await import(`../src/app.js?test=recovery-${Date.now()}`);
  await waitFor(() => recovery.elements.get("#comparison-count").textContent === "起動できません");
  await recovery.elements.get("#settings-open").click();
  assert.equal(recovery.elements.get("#settings-dialog").open, true);
  assert.equal(recovery.elements.get("#admin-count").textContent, "2");
  assert.equal(recovery.elements.get("#admin-dataset").textContent, "読み込めません");
  const originalSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (callback, delay) => {
    const timer = originalSetTimeout(callback, delay);
    timer.unref?.();
    return timer;
  };
  try {
    await recovery.elements.get("#export-backup").click();
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }
  assert.equal(recovery.appended.length, 1);
  const exported = await (await realFetch(recovery.appended[0].href)).json();
  assert.equal(exported.preferences.length, 2);
  assert.equal(exported.datasetId.length, 64);
  URL.revokeObjectURL(recovery.appended[0].href);
});
