export const DEFAULT_MODEL_SETTINGS = Object.freeze({
  learningRate: 0.1,
  regularization: 0.001,
  epsilon: 0.2,
  temperature: 0.5,
  initialRandomComparisons: 25,
  candidateCount: 500,
});

export function zeroWeights(dimension) {
  if (!Number.isInteger(dimension) || dimension < 1) throw new RangeError("dimension must be positive");
  return new Float32Array(dimension);
}

export function score(vector, weights) {
  if (vector.length !== weights.length) throw new RangeError("vector dimensions do not match");
  let total = 0;
  for (let i = 0; i < vector.length; i += 1) total += vector[i] * weights[i];
  if (!Number.isFinite(total)) throw new RangeError("score is not finite");
  return total;
}

export function sigmoid(value) {
  if (value >= 0) return 1 / (1 + Math.exp(-value));
  const exponential = Math.exp(value);
  return exponential / (1 + exponential);
}

export function preferredProbability(vectorA, vectorB, weights) {
  return sigmoid(score(vectorA, weights) - score(vectorB, weights));
}

export function updateWeights(weights, chosen, other, learningRate, regularization) {
  if (chosen.length !== weights.length || other.length !== weights.length) {
    throw new RangeError("vector dimensions do not match");
  }
  if (!Number.isFinite(learningRate) || learningRate <= 0
      || !Number.isFinite(regularization) || regularization < 0) {
    throw new RangeError("invalid learning settings");
  }
  const probability = sigmoid(score(chosen, weights) - score(other, weights));
  const next = new Float32Array(weights.length);
  for (let i = 0; i < weights.length; i += 1) {
    next[i] = weights[i] + learningRate * ((1 - probability) * (chosen[i] - other[i]) - regularization * weights[i]);
    if (!Number.isFinite(next[i]) || Math.abs(next[i]) > 1e6) throw new RangeError("model weights are outside the safe range");
  }
  return next;
}

function distribution(candidates, weights, epsilon, temperature) {
  if (!Number.isFinite(temperature) || temperature <= 0
      || !Number.isFinite(epsilon) || epsilon < 0 || epsilon > 1) {
    throw new RangeError("invalid sampling settings");
  }
  if (candidates.length === 0) throw new RangeError("cannot sample from an empty candidate list");
  const scores = candidates.map((candidate) => score(candidate.vector, weights));
  let maximum = -Infinity;
  for (const value of scores) maximum = Math.max(maximum, value);
  // Subtract before dividing: score / temperature can overflow for a tiny temperature.
  const exponentials = scores.map((value) => Math.exp((value - maximum) / temperature));
  const total = exponentials.reduce((sum, value) => sum + value, 0);
  return exponentials.map((value) => (1 - epsilon) * value / total + epsilon / candidates.length);
}

function weightedIndex(probabilities, random) {
  const value = Math.min(Math.max(random(), 0), 1 - Number.EPSILON);
  let cumulative = 0;
  for (let i = 0; i < probabilities.length; i += 1) {
    cumulative += probabilities[i];
    if (value < cumulative) return i;
  }
  return probabilities.length - 1;
}

export function chooseTwo(candidates, weights, options = {}) {
  if (candidates.length < 2) throw new RangeError("at least two candidates are required");
  const {
    epsilon = DEFAULT_MODEL_SETTINGS.epsilon,
    temperature = DEFAULT_MODEL_SETTINGS.temperature,
    uniform = false,
    random = Math.random,
  } = options;
  const remaining = [...candidates];
  const selected = [];
  for (let turn = 0; turn < 2; turn += 1) {
    const probabilities = uniform
      ? remaining.map(() => 1 / remaining.length)
      : distribution(remaining, weights, epsilon, temperature);
    selected.push(remaining.splice(weightedIndex(probabilities, random), 1)[0]);
  }
  return selected;
}
