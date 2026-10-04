import { loadDataset } from "./assets.js";
import {
  commitAnswer,
  countPreferences,
  exportStoredState,
  importState,
  loadState,
  openDatabase,
  saveInitialState,
  savePendingPair,
  recordBackupDate,
  validateBackup,
} from "./db.js";
import { createPair } from "./generator.js";
import { score } from "./preference-model.js";
import { prepareUserDataset, validatePortableDataset } from "./user-dataset.js";
import { formatPhraseCsv, parsePhraseInput } from "./phrase-input.js";

const elements = {
  choiceArea: document.querySelector("#choice-area"),
  cards: [...document.querySelectorAll(".poem-card")],
  lines: Object.fromEntries([...document.querySelectorAll("[data-poem]")].map((item) => [item.dataset.poem, item])),
  counter: document.querySelector("#comparison-count"),
  message: document.querySelector("#message"),
  skip: document.querySelector("#skip-choice"),
  rest: document.querySelector("#rest-button"),
  restDialog: document.querySelector("#rest-dialog"),
  settings: document.querySelector("#settings-dialog"),
  settingsOpen: document.querySelector("#settings-open"),
  datasetSetupOpen: document.querySelector("#dataset-setup-open"),
  datasetSetup: document.querySelector("#dataset-setup"),
  phraseCsv: document.querySelector("#phrase-csv"),
  embeddingFile: document.querySelector("#embedding-file"),
  datasetSave: document.querySelector("#dataset-save"),
  datasetProgress: document.querySelector("#dataset-progress"),
  admin: {
    count: document.querySelector("#admin-count"),
    dataset: document.querySelector("#admin-dataset"),
    embedding: document.querySelector("#admin-embedding"),
    saved: document.querySelector("#admin-saved"),
    backup: document.querySelector("#admin-backup"),
    offline: document.querySelector("#admin-offline"),
    message: document.querySelector("#admin-message"),
    export: document.querySelector("#export-backup"),
    importButton: document.querySelector("#import-backup-button"),
    import: document.querySelector("#import-backup"),
  },
};

const state = { database: null, dataset: null, model: null, settings: null, preferences: [], session: null, currentPair: null, busy: false,
  phraseDraftPhrases: [], phraseDraftRestored: false, phraseDraftEdited: false };
const MAX_BACKUP_BYTES = 250 * 1024 * 1024;

function showError(error) {
  elements.message.textContent = error instanceof Error ? error.message : "処理に失敗しました。もう一度お試しください。";
  elements.message.classList.add("error-message");
}

function hydratePair(savedPair) {
  const byId = new Map(state.dataset.index.map((haiku) => [haiku.id, haiku]));
  return savedPair.map((saved) => {
    const row = byId.get(saved.id);
    if (!row) throw new Error("保存された句が現在のデータセットにありません。バックアップを確認してください。");
    const start = row.embeddingIndex * state.dataset.metadata.dimensions;
    const vector = state.dataset.vectors.subarray(start, start + state.dataset.metadata.dimensions);
    return { ...row, vector, score: saved.score };
  });
}

function persistablePair(pair) {
  return pair.map(({ id, score: savedScore }) => ({ id, score: savedScore }));
}

async function preparePair() {
  let pair;
  if (state.session.pendingPair) {
    pair = hydratePair(state.session.pendingPair);
  } else {
    pair = createPair(state.dataset.index, state.dataset.vectors, state.model, state.session.recentIds, {
      ...state.settings,
      comparisonCount: state.preferences.length,
    });
    pair = pair.map((haiku) => ({ ...haiku, score: score(haiku.vector, state.model.weights) }));
    const session = { ...state.session, pendingPair: persistablePair(pair) };
    const saved = await savePendingPair(state.database, session, state.model.updateNumber);
    state.session = saved.session;
    if (saved.reused) applyLoadedState(await loadState(state.database, state.dataset.metadata));
    if (!state.session.pendingPair) throw new Error("表示中の句が他の画面で変更されました。再読み込みしてください。");
    pair = hydratePair(state.session.pendingPair);
  }
  state.currentPair = pair;
  renderPair(pair);
}

function renderPair(pair) {
  for (let position = 0; position < 2; position += 1) {
    const choice = position === 0 ? "A" : "B";
    const lines = elements.lines[choice];
    lines.replaceChildren(...pair[position].lines.map((text) => {
      const line = document.createElement("span");
      line.textContent = text;
      return line;
    }));
    elements.cards[position].setAttribute("aria-label", `${choice}の句。${pair[position].lines.join("。")}。`);
    elements.cards[position].disabled = false;
  }
  elements.choiceArea.setAttribute("aria-busy", "false");
  elements.skip.disabled = false;
  elements.counter.textContent = `${state.preferences.length} 回選びました`;
  elements.message.textContent = state.dataset.metadata.demo ? "試用データで動作中です" : "";
  elements.message.classList.remove("error-message");
}

function setBusy(busy) {
  state.busy = busy;
  elements.choiceArea.setAttribute("aria-busy", String(busy));
  elements.cards.forEach((card) => { card.disabled = busy; });
  elements.skip.disabled = busy;
}

async function answer(choice) {
  if (state.busy || !state.currentPair) return;
  setBusy(true);
  elements.message.textContent = "保存しています";
  try {
    const result = await commitAnswer(state.database, state, state.currentPair, choice, state.dataset.metadata);
    state.model = result.model;
    state.session = result.session;
    state.preferences.push(result.record);
    state.currentPair = null;
    await preparePair();
    setBusy(false);
  } catch (error) {
    showError(error);
    if (state.currentPair) setBusy(false);
    else {
      elements.counter.textContent = "保存しました。次の句を準備できません";
      elements.cards.forEach((card) => { card.disabled = true; });
      elements.skip.disabled = true;
    }
  }
}

function readableDate(value) {
  if (!value) return "まだ保存されていません";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "日時不明" : date.toLocaleString("ja-JP");
}

function offlineCacheReady() {
  const controller = navigator.serviceWorker?.controller;
  if (!controller) return Promise.resolve(false);
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const timeout = setTimeout(() => {
      channel.port1.close();
      resolve(false);
    }, 3000);
    channel.port1.onmessage = (event) => {
      clearTimeout(timeout);
      channel.port1.close();
      resolve(event.data?.type === "OFFLINE_CACHE_STATUS" && event.data.ready === true);
    };
    try {
      const { datasetId, phrasesSha256, indexSha256, embeddingSha256 } = state.dataset.metadata;
      controller.postMessage({
        type: "CHECK_OFFLINE_CACHE",
        expected: { datasetId, phrasesSha256, indexSha256, embeddingSha256 },
      }, [channel.port2]);
    } catch {
      clearTimeout(timeout);
      channel.port1.close();
      resolve(false);
    }
  });
}

async function refreshAdmin() {
  elements.admin.count.textContent = String(await countPreferences(state.database, state.dataset?.metadata.datasetId));
  elements.admin.dataset.textContent = state.dataset?.metadata.datasetId ?? "読み込めません";
  elements.admin.embedding.textContent = state.dataset
    ? `${state.dataset.metadata.embeddingModel} (${state.dataset.metadata.dimensions}次元)` : "読み込めません";
  elements.admin.saved.textContent = state.session ? readableDate(state.session.lastSavedAt) : "確認できません";
  elements.admin.backup.textContent = state.settings ? readableDate(state.settings.lastBackupAt) : "確認できません";
  elements.admin.importButton.disabled = false;
  elements.admin.offline.textContent = "確認中";
  const ready = state.dataset ? await offlineCacheReady() : false;
  elements.admin.offline.textContent = ready ? "アプリを保存済み。句データは端末内" : "準備未完了。オンラインで再読み込みしてください";
}

function downloadBackup(backup) {
  const blob = new Blob([JSON.stringify(backup)], { type: "application/json;charset=utf-8" });
  if (blob.size > MAX_BACKUP_BYTES) throw new Error("バックアップが上限250 MiBを超えています。埋め込みCSV/NPYで復元してください。");
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `haiku-backup-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

async function importBackup(file) {
  if (!file) return;
  if (file.size > MAX_BACKUP_BYTES) throw new Error("バックアップファイルが大きすぎます（上限250 MiB）");
  const backup = JSON.parse(await file.text());
  if (!backup.dataset) throw new Error("句データを含まない旧形式バックアップです。先に同じ句データを登録してください。");
  backup.dataset = await validatePortableDataset(backup.dataset);
  validateBackup(backup, backup.dataset.metadata, backup.dataset.index);
  const count = Array.isArray(backup.preferences) ? backup.preferences.length : 0;
  const created = backup.createdAt ? new Date(backup.createdAt).toLocaleString("ja-JP") : "日時不明";
  if (!window.confirm(`${count}件の比較履歴（作成: ${created}）を読み込みます。現在の端末データを置き換えますか？`)) return;
  await importState(state.database, backup, backup.dataset.metadata, backup.dataset.index);
  window.location.reload();
}

function applyLoadedState(loaded) {
  state.model = loaded.model;
  state.settings = loaded.settings;
  state.preferences = loaded.preferences;
  state.session = loaded.session;
}

async function restorePhraseDraft() {
  if (state.phraseDraftRestored || !state.database) return;
  state.phraseDraftRestored = true;
  const pending = await new Promise((resolve, reject) => {
    const request = state.database.transaction(["customDataset"], "readonly").objectStore("customDataset").get("pendingEmbedding");
    request.onsuccess = () => resolve(request.result?.value ?? null);
    request.onerror = () => reject(request.error);
  }).catch(() => null);
  const phrases = pending?.phrases ?? state.dataset?.phrases;
  if (phrases) {
    state.phraseDraftPhrases = phrases;
    // Older JSON drafts can contain multiline text; keep them editable as JSON.
    if (!state.phraseDraftEdited) elements.phraseCsv.value = phrases.some((phrase) => /[\r\n]/.test(phrase.text))
      ? JSON.stringify(phrases, null, 2) : formatPhraseCsv(phrases);
  }
}

async function start() {
  try {
    state.database = await openDatabase();
    state.dataset = await loadDataset(state.database);
    const loaded = await loadState(state.database, state.dataset.metadata);
    applyLoadedState(loaded);
    if (!loaded.modelWasStored) {
      try {
        state.session = await saveInitialState(state.database, state.model, state.settings, state.session);
      } catch (error) {
        const existing = await loadState(state.database, state.dataset.metadata);
        if (!existing.modelWasStored) throw error;
        applyLoadedState(existing);
      }
    }
    await preparePair();
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.addEventListener("message", (event) => {
        if (event.data?.type === "OFFLINE_CACHE_FAILED") {
          const message = "オフライン用データを保存できませんでした。端末の空き容量を確認して再読み込みしてください。";
          elements.admin.offline.textContent = "準備に失敗しました";
          elements.admin.message.textContent = message;
          elements.message.textContent = message;
        }
      });
      navigator.serviceWorker.register(new URL("../service-worker.js", import.meta.url)).catch(() => {
        elements.message.textContent = "オフライン用データの準備に失敗しました。配信設定を確認してください。";
        elements.admin.offline.textContent = "準備に失敗しました";
      });
      navigator.serviceWorker.addEventListener("controllerchange", () => {
        if (elements.settings.open) refreshAdmin().catch(() => {});
      });
    }
  } catch (error) {
    elements.choiceArea.setAttribute("aria-busy", "false");
    if (state.database && /句データがありません/.test(error.message)) {
      elements.counter.textContent = "フレーズを登録して始めましょう";
      elements.message.textContent = "";
      elements.message.classList.remove("error-message");
      await restorePhraseDraft();
      elements.datasetSetup.showModal();
      elements.datasetProgress.textContent = state.phraseDraftPhrases.length
        ? "前回の入力を復元しました。「保存 / 埋め込み生成」で再開できます。"
        : "サンプルのまま試す場合は「保存 / 埋め込み生成」を押してください。";
    } else {
      elements.counter.textContent = "起動できません";
      showError(error);
    }
  }
}

elements.cards.forEach((card) => card.addEventListener("click", () => answer(card.dataset.choice)));
elements.phraseCsv.addEventListener("input", () => { state.phraseDraftEdited = true; });
elements.datasetSetupOpen.addEventListener("click", async () => {
  await restorePhraseDraft();
  elements.datasetSetup.showModal();
});
elements.datasetSave.addEventListener("click", async () => {
  if (!state.database) return;
  elements.datasetSave.disabled = true;
  try {
    const phrases = parsePhraseInput(elements.phraseCsv.value, state.phraseDraftPhrases);
    const embeddingFile = elements.embeddingFile.files?.[0] ?? null;
    if (state.dataset && !window.confirm("入力したフレーズで現在のデータを置き換えます。過去の比較履歴は端末に残り、新しいデータでは学習を最初から始めます。続けますか？")) return;
    await prepareUserDataset({ database: state.database, phrases, embeddingFile, onProgress: (progress) => {
      if (progress.phase === "model") elements.datasetProgress.textContent = `モデルを準備中: ${progress.status ?? "読み込み"}`;
      else if (progress.total) elements.datasetProgress.textContent = `埋め込みを作成中 ${progress.completed}/${progress.total}`;
    } });
    elements.datasetProgress.textContent = "保存しました。画面を更新します。";
    window.location.reload();
  } catch (error) {
    elements.datasetProgress.textContent = error.message;
  } finally {
    elements.datasetSave.disabled = false;
  }
});
elements.skip.addEventListener("click", () => answer("skip"));
elements.rest.addEventListener("click", () => elements.restDialog.showModal());
elements.settingsOpen.addEventListener("click", async () => {
  if (!state.database) return;
  try {
    await refreshAdmin();
    elements.admin.message.textContent = "";
    elements.settings.showModal();
  } catch (error) {
    elements.admin.message.textContent = error.message;
    elements.settings.showModal();
  }
});
elements.admin.export.addEventListener("click", async () => {
  try {
    const backup = await exportStoredState(state.database);
    backup.settings.lastBackupAt = backup.createdAt;
    downloadBackup(backup);
    state.settings = await recordBackupDate(state.database, backup.settings);
    elements.admin.backup.textContent = readableDate(state.settings.lastBackupAt);
    elements.admin.message.textContent = "バックアップのダウンロードを開始しました。保存先を確認してください。";
  } catch (error) {
    elements.admin.message.textContent = error.message;
  }
});
elements.admin.importButton.addEventListener("click", () => elements.admin.import.click());
elements.admin.import.addEventListener("change", async (event) => {
  try {
    await importBackup(event.target.files?.[0]);
  } catch (error) {
    elements.admin.message.textContent = error.message;
  } finally {
    event.target.value = "";
  }
});

start();
