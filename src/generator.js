import { DEFAULT_MODEL_SETTINGS, chooseTwo } from "./preference-model.js";

function sampleIndices(rows, count, excludedIds, random) {
  const total = rows.length;
  const chosen = new Set();
  let attempts = 0;
  const limit = Math.max(count * 12, 200);
  while (chosen.size < count && attempts < limit) {
    const position = Math.min(Math.floor(random() * total), total - 1);
    attempts += 1;
    if (!excludedIds.has(rows[position].id)) chosen.add(position);
  }
  if (chosen.size < count) {
    for (let position = 0; position < total && chosen.size < count; position += 1) {
      if (!excludedIds.has(rows[position].id)) chosen.add(position);
    }
  }
  return [...chosen];
}

export function createPair(index, vectors, model, recentIds = [], settings = {}, random = Math.random) {
  if (!Array.isArray(index) || index.length < 2) throw new RangeError("the dataset must contain at least two haiku");
  const candidateCount = settings.candidateCount ?? DEFAULT_MODEL_SETTINGS.candidateCount;
  const recentLimit = settings.recentLimit ?? 60;
  const recentSet = new Set(recentIds.slice(-recentLimit));
  const count = Math.min(Math.max(2, candidateCount), index.length);
  let sample = sampleIndices(index, count, recentSet, random);
  // Keep the repeat filter when at least two fresh haiku remain, even if fewer
  // than the target candidate count are available.
  if (sample.length < 2) sample = sampleIndices(index, count, new Set(), random);
  const candidates = sample.map((position) => ({
    ...index[position],
    vector: vectors.subarray(index[position].embeddingIndex * model.weights.length, (index[position].embeddingIndex + 1) * model.weights.length),
  }));
  const comparisonCount = settings.comparisonCount ?? model.updateNumber;
  const uniform = comparisonCount < (settings.initialRandomComparisons ?? DEFAULT_MODEL_SETTINGS.initialRandomComparisons);
  let [first, second] = chooseTwo(candidates, model.weights, {
    epsilon: settings.epsilon ?? DEFAULT_MODEL_SETTINGS.epsilon,
    temperature: settings.temperature ?? DEFAULT_MODEL_SETTINGS.temperature,
    uniform,
    random,
  });
  if (random() < 0.5) [first, second] = [second, first];
  return [first, second];
}
