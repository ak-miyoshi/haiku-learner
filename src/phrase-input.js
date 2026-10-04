const POSITIONS = { 上: "upper", 中: "middle", 下: "lower", upper: "upper", middle: "middle", lower: "lower" };
const POSITION_LABELS = { upper: "上", middle: "中", lower: "下" };

export function getKigoCount(phrase) {
  return phrase.kigoCount === undefined ? phrase.kigo?.length : phrase.kigoCount;
}

function parseCsvLine(line, number) {
  const cells = [];
  let cell = "";
  let quoted = false;
  let closedQuote = false;
  const invalidQuote = () => new Error(`${number}行目: 引用符の使い方を確認してください。本文にカンマや引用符がある場合は、本文をダブルクォートで囲み、引用符を2つ重ねてください。`);
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index];
    if (quoted) {
      if (character !== '"') cell += character;
      else if (line[index + 1] === '"') { cell += '"'; index += 1; }
      else { quoted = false; closedQuote = true; }
    } else if (character === ",") {
      cells.push(cell.trim());
      cell = "";
      closedQuote = false;
    } else if (character === '"') {
      if (cell.trim() || closedQuote) throw invalidQuote();
      cell = "";
      quoted = true;
    } else {
      if (closedQuote && character.trim()) throw invalidQuote();
      cell += character;
    }
  }
  if (quoted) throw invalidQuote();
  cells.push(cell.trim());
  return cells;
}

export function parsePhraseInput(text, previousPhrases = []) {
  const input = text.replace(/^\uFEFF/, "");
  // Keep accepting existing JSON drafts without requiring users to convert them.
  if (input.trimStart().startsWith("[")) {
    try { return JSON.parse(input); }
    catch { throw new Error("フレーズJSONを読み込めません。配列や引用符の書き方を確認してください。"); }
  }
  const previous = new Map();
  const ids = new Set(previousPhrases.map((phrase) => phrase.id));
  const keyFor = (position, value, count) => JSON.stringify([position, value.trim(), count]);
  for (const phrase of previousPhrases) {
    const key = keyFor(phrase.position, phrase.text, getKigoCount(phrase));
    if (!previous.has(key)) previous.set(key, []);
    previous.get(key).push(phrase);
  }
  let nextId = 1;
  const phrases = [];
  for (const [index, line] of input.split(/\r\n|\n|\r/).entries()) {
    if (!line.trim()) continue;
    const number = index + 1;
    const cells = parseCsvLine(line, number);
    if (cells.length !== 3) throw new Error(`${number}行目: 「上・中・下,フレーズ,季語の数」の3列をカンマで区切ってください。`);
    const [label, value, countText] = cells;
    const position = Object.hasOwn(POSITIONS, label) ? POSITIONS[label] : null;
    if (!position) throw new Error(`${number}行目: 位置は「上」「中」「下」のいずれかにしてください。`);
    if (!value) throw new Error(`${number}行目: フレーズを入力してください。`);
    const kigoCount = Number(countText);
    if (!/^\d+$/.test(countText) || !Number.isSafeInteger(kigoCount)) throw new Error(`${number}行目: 季語の数は0以上の整数にしてください（0: なし、1: あり）。`);
    const saved = previous.get(keyFor(position, value, kigoCount))?.shift();
    if (saved) phrases.push(saved);
    else {
      while (ids.has(`phrase_${nextId}`)) nextId += 1;
      const id = `phrase_${nextId++}`;
      ids.add(id);
      phrases.push({ id, position, text: value, kigoCount });
    }
  }
  if (phrases.length < 3 || phrases.length > 500) throw new Error("フレーズは3〜500件入力してください。上・中・下をそれぞれ1件以上含めてください。");
  return phrases;
}

function csvCell(value) {
  return /[,"\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

export function formatPhraseCsv(phrases) {
  return phrases.map((phrase) => [POSITION_LABELS[phrase.position], phrase.text, String(getKigoCount(phrase))].map(csvCell).join(",")).join("\n");
}
