import { DEFAULT_MODEL_SETTINGS, updateWeights, zeroWeights } from "./preference-model.js";

const DB_NAME = "haiku-preference-db";
const DB_VERSION = 2;

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

export function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains("preferences")) database.createObjectStore("preferences", { keyPath: "id" });
      if (!database.objectStoreNames.contains("model")) database.createObjectStore("model", { keyPath: "key" });
      if (!database.objectStoreNames.contains("settings")) database.createObjectStore("settings", { keyPath: "key" });
      if (!database.objectStoreNames.contains("session")) database.createObjectStore("session", { keyPath: "key" });
      if (!database.objectStoreNames.contains("customDataset")) database.createObjectStore("customDataset", { keyPath: "key" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDBを開けません"));
    request.onblocked = () => reject(new Error("別の画面でデータベース更新が進行中です"));
  });
}

export async function loadState(database, metadata) {
  const transaction = database.transaction(["preferences", "model", "settings", "session"], "readonly");
  const preferencesRequest = transaction.objectStore("preferences").getAll();
  const modelRequest = transaction.objectStore("model").get("current");
  const settingsRequest = transaction.objectStore("settings").get("current");
  const sessionRequest = transaction.objectStore("session").get("current");
  const [preferences, storedModel, storedSettings, storedSession] = await Promise.all([
    requestResult(preferencesRequest), requestResult(modelRequest), requestResult(settingsRequest), requestResult(sessionRequest),
  ]);
  const activePreferences = preferences.filter((record) => record.datasetId === metadata.datasetId);
  const matchingModel = storedModel?.datasetId === metadata.datasetId ? storedModel : null;
  const matchingSettings = matchingModel ? storedSettings : null;
  const matchingSession = matchingModel ? storedSession : null;
  const hasAnyState = Boolean(matchingModel || activePreferences.length);
  if (hasAnyState && (!matchingModel || !matchingSettings || !matchingSession)) {
    throw new Error("保存データが一部欠けています。バックアップを読み込んで復旧してください。");
  }
  if (hasAnyState) {
    try {
      validateBackup({
        format: "haiku-preference-backup",
        schemaVersion: 1,
        createdAt: new Date().toISOString(),
        datasetId: storedModel.datasetId,
        embeddingModel: storedModel.embeddingModel,
        model: storedModel,
        settings: storedSettings.value,
        preferences: activePreferences,
        session: matchingSession.value,
      }, metadata);
    } catch (error) {
      throw new Error(`保存済みデータが不正です。バックアップを確認してください。${error.message}`);
    }
  }
  activePreferences.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  const settings = { ...DEFAULT_MODEL_SETTINGS, ...(matchingSettings?.value ?? {}) };
  const model = matchingModel ?? {
    key: "current",
    datasetId: metadata.datasetId,
    embeddingModel: metadata.embeddingModel,
    weights: Array.from(zeroWeights(metadata.dimensions)),
    updateNumber: 0,
    learningRate: settings.learningRate,
    regularization: settings.regularization,
  };
  const session = matchingSession?.value ?? { pendingPair: null, recentIds: [] };
  return {
    preferences: activePreferences,
    modelWasStored: Boolean(matchingModel),
    model: { ...model, weights: new Float32Array(model.weights) },
    settings,
    session,
  };
}

function storeTransaction(database, storeNames, operations) {
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(storeNames, "readwrite");
    try {
      operations(transaction);
    } catch (error) {
      transaction.abort();
      reject(error);
      return;
    }
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error ?? new Error("保存に失敗しました"));
    transaction.onabort = () => reject(transaction.error ?? new Error("保存が取り消されました"));
  });
}

export async function saveInitialState(database, model, settings, session) {
  const initialSession = { ...session, epoch: crypto.randomUUID(), revision: crypto.randomUUID(),
    lastSavedAt: new Date().toISOString() };
  return storeTransaction(database, ["model", "settings", "session"], (transaction) => {
    const modelStore = transaction.objectStore("model");
    const settingsStore = transaction.objectStore("settings");
    const sessionStore = transaction.objectStore("session");
    // Two tabs can start from an empty DB at the same time. Never let the
    // second initializer overwrite a model or answer saved by the first.
    modelStore.put({ ...model, weights: Array.from(model.weights) });
    settingsStore.put({ key: "current", value: settings });
    sessionStore.put({ key: "current", value: initialSession });
  }).then(() => initialSession);
}

export async function savePendingPair(database, session, expectedModelUpdateNumber) {
  if (!Array.isArray(session.pendingPair) || session.pendingPair.length !== 2
      || session.pendingPair.some((item) => !isObject(item) || !isId(item.id) || !Number.isFinite(item.score))
      || session.pendingPair[0].id === session.pendingPair[1].id) {
    throw new Error("保存する句が不正です");
  }
  const nextSession = { ...session, epoch: session.epoch ?? crypto.randomUUID(),
    revision: crypto.randomUUID(), lastSavedAt: new Date().toISOString() };
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(["model", "session"], "readwrite");
    const sessionStore = transaction.objectStore("session");
    const storedSession = sessionStore.get("current");
    const storedModel = transaction.objectStore("model").get("current");
    let pendingReads = 2;
    let result;
    let reused = false;
    let validationError;
    const checkAndWrite = () => {
      pendingReads -= 1;
      if (pendingReads) return;
      const saved = storedSession.result?.value;
      if (!saved || saved.epoch !== session.epoch || (expectedModelUpdateNumber !== undefined
          && storedModel.result?.updateNumber !== expectedModelUpdateNumber)) {
        validationError = new Error("学習状態が他の画面で変更されました。再読み込みしてください。");
        transaction.abort();
      } else if (saved.pendingPair !== null) {
        // Another tab already prepared the next comparison from this model.
        result = saved;
        reused = true;
      } else if (saved.revision !== session.revision) {
        validationError = new Error("表示状態が他の画面で変更されました。再読み込みしてください。");
        transaction.abort();
      } else {
        result = nextSession;
        sessionStore.put({ key: "current", value: nextSession });
      }
    };
    storedSession.onsuccess = checkAndWrite;
    storedModel.onsuccess = checkAndWrite;
    transaction.oncomplete = () => resolve({ session: result, reused });
    transaction.onerror = () => reject(transaction.error ?? new Error("保存に失敗しました"));
    transaction.onabort = () => reject(validationError ?? transaction.error ?? new Error("保存が取り消されました"));
  });
}

export async function commitAnswer(database, state, pair, choice, metadata) {
  if (!["A", "B", "skip"].includes(choice)) throw new Error("選択結果が不正です");
  if (!Array.isArray(pair) || pair.length !== 2 || pair[0]?.id === pair[1]?.id
      || pair.some((haiku) => typeof haiku?.id !== "string" || !haiku.id)) {
    throw new Error("比較する句が不正です");
  }
  const selected = choice === "A" ? pair[0] : choice === "B" ? pair[1] : null;
  const rejected = selected === pair[0] ? pair[1] : pair[0];
  const nextModel = selected
    ? {
        ...state.model,
        weights: updateWeights(
          state.model.weights,
          selected.vector,
          rejected.vector,
          state.model.learningRate,
          state.model.regularization,
        ),
        updateNumber: state.model.updateNumber + 1,
      }
    : state.model;
  const timestamp = new Date().toISOString();
  const record = {
    id: crypto.randomUUID(),
    timestamp,
    pairId: pair.map((haiku) => haiku.id),
    choice,
    scores: pair.map((haiku) => haiku.score ?? 0),
    datasetId: metadata.datasetId,
    embeddingModel: metadata.embeddingModel,
  };
  const recentIds = [...state.session.recentIds, ...pair.map((haiku) => haiku.id)].slice(-120);
  const nextSession = { ...state.session, pendingPair: null, recentIds,
    revision: crypto.randomUUID(), lastSavedAt: timestamp };
  await new Promise((resolve, reject) => {
    const transaction = database.transaction(["preferences", "model", "session"], "readwrite");
    const modelStore = transaction.objectStore("model");
    const sessionStore = transaction.objectStore("session");
    const storedModel = modelStore.get("current");
    const storedSession = sessionStore.get("current");
    let pendingReads = 2;
    let validationError;
    const checkAndWrite = () => {
      pendingReads -= 1;
      if (pendingReads) return;
      const savedPair = storedSession.result?.value?.pendingPair;
      if (storedModel.result?.updateNumber !== state.model.updateNumber
          || storedSession.result?.value?.revision !== state.session.revision
          || !Array.isArray(savedPair) || savedPair.length !== 2
          || savedPair.some((item, position) => item?.id !== pair[position].id)) {
        validationError = new Error("表示中の句が他の画面で変更されました。再読み込みしてください。");
        transaction.abort();
        return;
      }
      try {
        transaction.objectStore("preferences").add(record);
        if (selected) modelStore.put({ ...nextModel, weights: Array.from(nextModel.weights) });
        sessionStore.put({ key: "current", value: nextSession });
      } catch (error) {
        validationError = error;
        transaction.abort();
      }
    };
    storedModel.onsuccess = checkAndWrite;
    storedSession.onsuccess = checkAndWrite;
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error ?? new Error("保存に失敗しました"));
    transaction.onabort = () => reject(validationError ?? transaction.error ?? new Error("保存が取り消されました"));
  });
  return { record, model: nextModel, session: nextSession };
}

export async function countPreferences(database, datasetId) {
  if (!datasetId) return requestResult(database.transaction("preferences", "readonly").objectStore("preferences").count());
  const records = await requestResult(database.transaction("preferences", "readonly").objectStore("preferences").getAll());
  return records.filter((record) => record.datasetId === datasetId).length;
}

export async function recordBackupDate(database, settings) {
  const nextSettings = { ...settings, lastBackupAt: new Date().toISOString() };
  await storeTransaction(database, ["settings"], (transaction) => {
    transaction.objectStore("settings").put({ key: "current", value: nextSettings });
  });
  return nextSettings;
}

export async function exportState(database, metadata) {
  const state = await loadState(database, metadata);
  return {
    format: "haiku-preference-backup",
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    datasetId: metadata.datasetId,
    embeddingModel: metadata.embeddingModel,
    model: { ...state.model, weights: Array.from(state.model.weights) },
    settings: state.settings,
    preferences: state.preferences,
    session: state.session,
  };
}

export async function exportStoredState(database) {
  const transaction = database.transaction(["model", "customDataset", "preferences"], "readonly");
  const storedModel = await requestResult(transaction.objectStore("model").get("current"));
  const storedDataset = await requestResult(transaction.objectStore("customDataset").get("current"));
  const allPreferences = await requestResult(transaction.objectStore("preferences").getAll());
  if (!storedModel || !Array.isArray(storedModel.weights) || storedModel.weights.length < 1
      || !isId(storedModel.datasetId) || !isId(storedModel.embeddingModel)) {
    throw new Error("保存済みデータをバックアップできません。学習モデルを確認してください。");
  }
  if (!storedDataset?.value || storedDataset.value.metadata.datasetId !== storedModel.datasetId) throw new Error("句データをバックアップできません");
  const backup = await exportState(database, {
    datasetId: storedModel.datasetId,
    embeddingModel: storedModel.embeddingModel,
    dimensions: storedModel.weights.length,
  });
  backup.dataset = { ...storedDataset.value, vectors: Array.from(storedDataset.value.vectors) };
  backup.archivePreferences = allPreferences.filter((record) => record.datasetId !== storedModel.datasetId);
  return backup;
}

export async function importState(database, backup, metadata, index) {
  validateBackup(backup, metadata, index);
  if (!backup.dataset) throw new Error("句データを含まない旧形式のバックアップです。先に同じデータセットを登録してください。");
  await storeTransaction(database, ["preferences", "model", "settings", "session", "customDataset"], (transaction) => {
    for (const name of ["preferences", "model", "settings", "session"]) transaction.objectStore(name).clear();
    transaction.objectStore("customDataset").clear();
    transaction.objectStore("model").put(backup.model);
    transaction.objectStore("settings").put({ key: "current", value: backup.settings });
    transaction.objectStore("session").put({ key: "current", value: { ...backup.session,
      epoch: crypto.randomUUID(), revision: crypto.randomUUID() } });
    transaction.objectStore("customDataset").put({ key: "current", value: backup.dataset });
    for (const record of backup.preferences) transaction.objectStore("preferences").put(record);
    for (const record of backup.archivePreferences ?? []) transaction.objectStore("preferences").put(record);
  });
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isId(value) {
  return typeof value === "string" && value.length > 0;
}

function isDate(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

export function validateBackup(backup, metadata, index) {
  if (!isObject(backup) || backup.format !== "haiku-preference-backup" || backup.schemaVersion !== 1) {
    throw new Error("未対応のバックアップ形式です");
  }
  if (!isDate(backup.createdAt)) throw new Error("バックアップの作成日時が不正です");
  if (!isId(backup.datasetId) || !isId(backup.embeddingModel)
      || backup.datasetId !== metadata.datasetId || backup.embeddingModel !== metadata.embeddingModel) {
    throw new Error("バックアップの句データまたは埋め込みモデルが現在の版と一致しません");
  }
  if (!Array.isArray(backup.preferences) || !isObject(backup.model) || !Array.isArray(backup.model.weights)
      || !isObject(backup.settings) || !isObject(backup.session)) {
    throw new Error("バックアップの構造が不正です");
  }
  if (backup.archivePreferences !== undefined && (!Array.isArray(backup.archivePreferences) || backup.archivePreferences.length > 100_000
      || backup.archivePreferences.some((record) => !isObject(record) || !isId(record.id) || !isDate(record.timestamp)
        || !isId(record.datasetId) || !isId(record.embeddingModel) || !["A", "B", "skip"].includes(record.choice)
        || record.datasetId === metadata.datasetId
        || !Array.isArray(record.pairId) || record.pairId.length !== 2 || record.pairId[0] === record.pairId[1]
        || record.pairId.some((id) => !isId(id)) || !Array.isArray(record.scores) || record.scores.length !== 2
        || record.scores.some((value) => !Number.isFinite(value))))) throw new Error("過去の比較履歴が不正です");
  if (index !== undefined && !Array.isArray(index)) throw new Error("句索引が不正です");
  if (index !== undefined && backup.preferences.length > 100_000) {
    throw new Error("バックアップの比較履歴が多すぎます（最大100,000件）");
  }
  if (backup.model.key !== "current" || backup.model.weights.length !== metadata.dimensions
      || backup.model.weights.some((value) => !Number.isFinite(value) || Math.abs(value) > 1e6)) {
    throw new Error("バックアップの重みが不正です");
  }
  if (backup.model.datasetId !== metadata.datasetId || backup.model.embeddingModel !== metadata.embeddingModel) {
    throw new Error("バックアップの学習モデルが現在のデータセットと一致しません");
  }
  if (!Number.isFinite(backup.model.learningRate) || backup.model.learningRate <= 0
      || !Number.isFinite(backup.model.regularization) || backup.model.regularization < 0) {
    throw new Error("バックアップの学習設定が不正です");
  }
  if (!Number.isFinite(backup.settings.learningRate) || backup.settings.learningRate <= 0
      || !Number.isFinite(backup.settings.regularization) || backup.settings.regularization < 0
      || !Number.isFinite(backup.settings.epsilon) || backup.settings.epsilon < 0 || backup.settings.epsilon > 1
      || !Number.isFinite(backup.settings.temperature) || backup.settings.temperature <= 0
      || !(Number.isInteger(backup.settings.candidateCount) && backup.settings.candidateCount >= 2)) {
    throw new Error("バックアップの設定値が不正です");
  }
  if (backup.settings.initialRandomComparisons !== undefined
      && (!Number.isSafeInteger(backup.settings.initialRandomComparisons) || backup.settings.initialRandomComparisons < 0)) {
    throw new Error("バックアップの初期比較回数が不正です");
  }
  if (backup.settings.recentLimit !== undefined
      && (!Number.isSafeInteger(backup.settings.recentLimit) || backup.settings.recentLimit < 0)) {
    throw new Error("バックアップの表示履歴設定が不正です");
  }
  if (backup.settings.lastBackupAt != null && !isDate(backup.settings.lastBackupAt)) {
    throw new Error("バックアップの最終書き出し日時が不正です");
  }
  if (backup.session.lastSavedAt != null && !isDate(backup.session.lastSavedAt)) {
    throw new Error("バックアップの最終保存日時が不正です");
  }
  if (backup.session.revision !== undefined && !isId(backup.session.revision)) {
    throw new Error("バックアップのセッション識別子が不正です");
  }
  if (backup.session.epoch !== undefined && !isId(backup.session.epoch)) {
    throw new Error("バックアップのセッション識別子が不正です");
  }
  const validIds = index === undefined ? null : new Set(index.map((row) => row.id));
  const ids = new Set();
  for (const record of backup.preferences) {
    if (!isObject(record) || !isId(record.id) || ids.has(record.id) || !["A", "B", "skip"].includes(record.choice)
        || !isDate(record.timestamp) || record.datasetId !== metadata.datasetId
        || record.embeddingModel !== metadata.embeddingModel
        || !Array.isArray(record.pairId) || record.pairId.length !== 2 || record.pairId[0] === record.pairId[1]
        || record.pairId.some((id) => !isId(id) || (validIds && !validIds.has(id)))
        || !Array.isArray(record.scores) || record.scores.length !== 2 || record.scores.some((value) => !Number.isFinite(value))) {
      throw new Error("バックアップの比較履歴が不正です");
    }
    ids.add(record.id);
  }
  for (const record of backup.archivePreferences ?? []) {
    if (ids.has(record.id)) throw new Error("比較履歴IDが重複しています");
    ids.add(record.id);
  }
  if (!Array.isArray(backup.session.recentIds) || backup.session.recentIds.length > 120) {
    throw new Error("バックアップの設定またはセッションが不正です");
  }
  if (!Number.isSafeInteger(backup.model.updateNumber) || backup.model.updateNumber < 0
      || backup.model.updateNumber !== backup.preferences.filter((record) => record.choice === "A" || record.choice === "B").length) {
    throw new Error("バックアップの比較回数と学習回数が一致しません");
  }
  if (backup.session.pendingPair !== null) {
    const pendingPair = backup.session.pendingPair;
    if (!Array.isArray(pendingPair) || pendingPair.length !== 2
        || pendingPair.some((item) => !isObject(item) || !isId(item.id) || !Number.isFinite(item.score)
          || (validIds && !validIds.has(item.id)))
        || pendingPair[0]?.id === pendingPair[1]?.id) {
      throw new Error("バックアップの未回答ペアが不正です");
    }
  }
  if (backup.session.recentIds.some((id) => !isId(id) || (validIds && !validIds.has(id)))) {
    throw new Error("バックアップの表示履歴が不正です");
  }
}
