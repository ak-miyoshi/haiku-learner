import test from "node:test";
import assert from "node:assert/strict";
import {
  chooseTwo,
  preferredProbability,
  score,
  sigmoid,
  updateWeights,
  zeroWeights,
} from "../src/preference-model.js";
import { createPair } from "../src/generator.js";

test("初期重みでは全句のスコアが同じで、比較確率は0.5", () => {
  const weights = zeroWeights(2);
  const a = new Float32Array([1, 0]);
  const b = new Float32Array([0, 1]);
  assert.equal(score(a, weights), 0);
  assert.equal(preferredProbability(a, b, weights), 0.5);
  assert.equal(preferredProbability(b, a, weights), 0.5);
});

test("好まれた句との差分方向へ重みを更新する", () => {
  const before = zeroWeights(2);
  const after = updateWeights(before, new Float32Array([1, 0]), new Float32Array([0, 1]), 0.1, 0.001);
  assert.ok(after[0] > 0);
  assert.ok(after[1] < 0);
  assert.ok(preferredProbability(new Float32Array([1, 0]), new Float32Array([0, 1]), after) > 0.5);
  const reverse = updateWeights(before, new Float32Array([0, 1]), new Float32Array([1, 0]), 0.1, 0.001);
  assert.ok(reverse[1] > 0);
  assert.ok(reverse[0] < 0);
});

test("大きな値でもsigmoidと重みが有限", () => {
  assert.equal(sigmoid(1000), 1);
  assert.equal(sigmoid(-1000), 0);
  const updated = updateWeights(new Float32Array([50]), new Float32Array([1]), new Float32Array([-1]), 0.1, 0.001);
  assert.ok(Number.isFinite(updated[0]));
});

test("softmax選択は嗜好を反映し、二つの句を重複選択しない", () => {
  const candidates = [
    { id: "a", vector: new Float32Array([1, 0]) },
    { id: "b", vector: new Float32Array([0, 1]) },
    { id: "c", vector: new Float32Array([-1, 0]) },
  ];
  const selected = chooseTwo(candidates, new Float32Array([5, 0]), {
    epsilon: 0,
    temperature: 0.1,
    random: () => 0,
  });
  assert.equal(selected[0].id, "a");
  assert.notEqual(selected[0].id, selected[1].id);
});

test("極小の温度でも有限な確率で上位句を選ぶ", () => {
  const candidates = [
    { id: "a", vector: new Float32Array([1]) },
    { id: "b", vector: new Float32Array([0.5]) },
    { id: "c", vector: new Float32Array([-1]) },
  ];
  const pair = chooseTwo(candidates, new Float32Array([1]), {
    epsilon: 0,
    temperature: Number.MIN_VALUE,
    random: () => 0,
  });
  assert.deepEqual(pair.map((item) => item.id), ["a", "b"]);
});

test("最初の比較は一様抽出し、直近の句を避ける", () => {
  const index = Array.from({ length: 8 }, (_, row) => ({
    id: `haiku-${row}`,
    lines: ["架空の季語A", "句片B", "句片C"],
    kigo: [{ term: "架空の季語A", season: "春" }],
    embeddingIndex: row,
  }));
  const vectors = new Float32Array(8 * 2);
  for (let row = 0; row < 8; row += 1) vectors[row * 2] = 1;
  const model = { weights: new Float32Array(2), updateNumber: 0 };
  let seed = 123;
  const random = () => {
    seed = (seed * 48271) % 2147483647;
    return seed / 2147483647;
  };
  const pair = createPair(index, vectors, model, ["haiku-0", "haiku-1"], { candidateCount: 5, comparisonCount: 0 }, random);
  assert.equal(pair.length, 2);
  assert.notEqual(pair[0].id, pair[1].id);
  assert.ok(pair.every((haiku) => !["haiku-0", "haiku-1"].includes(haiku.id)));
});

test("新しい句が二つ残るなら候補数未満でも再提示しない", () => {
  const index = Array.from({ length: 5 }, (_, embeddingIndex) => ({
    id: `haiku-${embeddingIndex}`,
    embeddingIndex,
  }));
  const vectors = new Float32Array([1, 0, 0, 1, 1, 0, 0, 1, 1, 0]);
  const model = { weights: new Float32Array(2), updateNumber: 0 };
  const pair = createPair(index, vectors, model, ["haiku-0", "haiku-1", "haiku-2"], { candidateCount: 5 }, () => 0);
  assert.deepEqual(new Set(pair.map((item) => item.id)), new Set(["haiku-3", "haiku-4"]));
});
