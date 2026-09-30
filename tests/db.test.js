import "fake-indexeddb/auto";
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import {
  commitAnswer,
  countPreferences,
  exportState,
  exportStoredState,
  importState,
  loadState,
  openDatabase,
  saveInitialState,
  savePendingPair,
  validateBackup,
} from "../src/db.js";

const metadata = { datasetId: "fixture-v1", embeddingModel: "test-model", dimensions: 2 };
let database;

before(async () => {
  database = await openDatabase();
});

after(() => {
  database?.close();
  indexedDB.deleteDatabase("haiku-preference-db");
});

test("初期状態、未回答ペア、回答を保存して復元する", async () => {
  const initial = await loadState(database, metadata);
  assert.equal(initial.modelWasStored, false);
  initial.session = await saveInitialState(database, initial.model, initial.settings, initial.session);
  const { session } = await savePendingPair(database, {
    ...initial.session,
    pendingPair: [{ id: "a", score: 0 }, { id: "b", score: 0 }],
  });
  assert.ok(session.lastSavedAt);

  const state = await loadState(database, metadata);
  assert.equal(state.session.pendingPair.length, 2);
  const pair = [
    { id: "a", vector: new Float32Array([1, 0]), score: 0 },
    { id: "b", vector: new Float32Array([0, 1]), score: 0 },
  ];
  const answered = await commitAnswer(database, state, pair, "A", metadata);
  assert.equal(answered.model.updateNumber, 1);
  assert.ok(answered.model.weights[0] > 0);
  assert.equal(answered.session.pendingPair, null);
  assert.equal(await countPreferences(database), 1);

  const restored = await loadState(database, metadata);
  assert.equal(restored.model.updateNumber, 1);
  assert.equal(restored.preferences[0].choice, "A");
  assert.deepEqual(restored.session.recentIds, ["a", "b"]);
});

test("スキップは履歴に残しモデルを更新しない", async () => {
  const state = await loadState(database, metadata);
  state.session = (await savePendingPair(database, { ...state.session, pendingPair: [{ id: "c", score: 0 }, { id: "d", score: 0 }] })).session;
  const pair = [
    { id: "c", vector: new Float32Array([1, 0]), score: 0.2 },
    { id: "d", vector: new Float32Array([0, 1]), score: 0.1 },
  ];
  const skipped = await commitAnswer(database, state, pair, "skip", metadata);
  assert.equal(skipped.model.updateNumber, state.model.updateNumber);
  assert.deepEqual([...skipped.model.weights], [...state.model.weights]);
  assert.equal(await countPreferences(database), 2);
});

test("バックアップを読み戻し、別データセットは拒否する", async () => {
  const backup = await exportState(database, metadata);
  await importState(database, backup, metadata);
  const restored = await exportState(database, metadata);
  assert.equal(restored.preferences.length, backup.preferences.length);
  assert.deepEqual(restored.model.weights, backup.model.weights);
  await assert.rejects(importState(database, backup, { ...metadata, datasetId: "another-version" }), /一致しません/);
  assert.equal(await countPreferences(database), backup.preferences.length);
});

test("現在の句データと版が違っても保存済みの旧版を安全に書き出せる", async () => {
  const newerMetadata = { ...metadata, datasetId: "fixture-v2" };
  await assert.rejects(exportState(database, newerMetadata), /一致しません/);
  const backup = await exportStoredState(database);
  assert.equal(backup.datasetId, metadata.datasetId);
  assert.equal(backup.embeddingModel, metadata.embeddingModel);
  assert.equal(backup.preferences.length, await countPreferences(database));
  assert.doesNotThrow(() => validateBackup(backup, metadata));
});

test("不正なバックアップを拒否し、現在のデータを保持する", async () => {
  const backup = await exportState(database, metadata);
  const index = ["a", "b", "c", "d"].map((id) => ({ id }));
  const invalid = [
    { ...backup, model: { ...backup.model, key: "hidden" } },
    { ...backup, model: { ...backup.model, learningRate: Infinity } },
    { ...backup, settings: { ...backup.settings, temperature: Infinity } },
    { ...backup, preferences: [{ ...backup.preferences[0], datasetId: "other" }, ...backup.preferences.slice(1)] },
    { ...backup, session: { ...backup.session, pendingPair: [{ id: "missing", score: 0 }, { id: "a", score: 0 }] } },
  ];
  for (const item of invalid) {
    await assert.rejects(importState(database, item, metadata, index));
    assert.equal(await countPreferences(database), backup.preferences.length);
    assert.deepEqual((await loadState(database, metadata)).model.weights, new Float32Array(backup.model.weights));
  }
  assert.doesNotThrow(() => validateBackup(backup, metadata, index));
});

test("復元中に保存エラーが起きても元のデータを残す", async () => {
  const backup = await exportState(database, metadata);
  const uncloneable = { ...backup, settings: { ...backup.settings, invalid: () => {} } };
  await assert.rejects(importState(database, uncloneable, metadata));
  const restored = await exportState(database, metadata);
  assert.deepEqual(restored.preferences, backup.preferences);
  assert.deepEqual(restored.model.weights, backup.model.weights);
});

test("別画面からの重複回答と初期化による上書きを防ぐ", async () => {
  const state = await loadState(database, metadata);
  state.session = (await savePendingPair(database, {
    ...state.session,
    pendingPair: [{ id: "a", score: 0 }, { id: "b", score: 0 }],
  })).session;
  const pair = [
    { id: "a", vector: new Float32Array([1, 0]), score: 0 },
    { id: "b", vector: new Float32Array([0, 1]), score: 0 },
  ];
  const first = await commitAnswer(database, state, pair, "A", metadata);
  await assert.rejects(commitAnswer(database, state, pair, "B", metadata), /他の画面で変更/);
  assert.equal(await countPreferences(database), state.preferences.length + 1);
  const current = await loadState(database, metadata);
  assert.equal(current.model.updateNumber, first.model.updateNumber);
  await assert.rejects(saveInitialState(database, state.model, state.settings, state.session));
  assert.equal((await loadState(database, metadata)).model.updateNumber, first.model.updateNumber);
});

test("同時に作った未回答ペアは先に保存された方を共有する", async () => {
  const firstTab = await loadState(database, metadata);
  const secondTab = await loadState(database, metadata);
  const firstSave = await savePendingPair(database, {
    ...firstTab.session,
    pendingPair: [{ id: "a", score: 0 }, { id: "b", score: 0 }],
  }, firstTab.model.updateNumber);
  const secondSave = await savePendingPair(database, {
    ...secondTab.session,
    pendingPair: [{ id: "c", score: 0 }, { id: "d", score: 0 }],
  }, secondTab.model.updateNumber);
  const firstSession = firstSave.session;
  const secondSession = secondSave.session;
  assert.equal(firstSave.reused, false);
  assert.equal(secondSave.reused, true);
  assert.deepEqual(secondSession.pendingPair, firstSession.pendingPair);
  assert.equal(secondSession.revision, firstSession.revision);
  firstTab.session = firstSession;
  const pair = [
    { id: "a", vector: new Float32Array([1, 0]), score: 0 },
    { id: "b", vector: new Float32Array([0, 1]), score: 0 },
  ];
  await commitAnswer(database, firstTab, pair, "A", metadata);
  await assert.rejects(savePendingPair(database, {
    ...secondTab.session,
    pendingPair: [{ id: "c", score: 0 }, { id: "d", score: 0 }],
  }, secondTab.model.updateNumber), /学習状態/);
});

test("同じ学習回数のバックアップ復元後も古い画面から保存させない", async () => {
  const staleTab = await loadState(database, metadata);
  const backup = await exportState(database, metadata);
  await importState(database, backup, metadata);
  await assert.rejects(savePendingPair(database, {
    ...staleTab.session,
    pendingPair: [{ id: "a", score: 0 }, { id: "b", score: 0 }],
  }, staleTab.model.updateNumber), /学習状態/);
});

test("バックアップ復元前の画面からの回答を拒否する", async () => {
  const staleTab = await loadState(database, metadata);
  staleTab.session = (await savePendingPair(database, {
    ...staleTab.session,
    pendingPair: [{ id: "a", score: 0 }, { id: "b", score: 0 }],
  }, staleTab.model.updateNumber)).session;
  const backup = await exportState(database, metadata);
  await importState(database, backup, metadata);
  const pair = [
    { id: "a", vector: new Float32Array([1, 0]), score: 0 },
    { id: "b", vector: new Float32Array([0, 1]), score: 0 },
  ];
  await assert.rejects(commitAnswer(database, staleTab, pair, "A", metadata), /他の画面で変更/);
  assert.equal(await countPreferences(database), backup.preferences.length);
});
