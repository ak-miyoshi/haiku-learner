import test from "node:test";
import assert from "node:assert/strict";
import { formatPhraseCsv, getKigoCount, parsePhraseInput } from "../src/phrase-input.js";

test("CSVの日本語・英語の位置を読み込み、IDと季語数を設定する", () => {
  const phrases = parsePhraseInput("上,夜の窓,0\nmiddle,釜揚げうどん,1\n下,水を飲む,0\nupper,風の後,2\n中,名前を忘れ,0\nlower,春の月,1");
  assert.deepEqual(phrases, [
    { id: "phrase_1", position: "upper", text: "夜の窓", kigoCount: 0 },
    { id: "phrase_2", position: "middle", text: "釜揚げうどん", kigoCount: 1 },
    { id: "phrase_3", position: "lower", text: "水を飲む", kigoCount: 0 },
    { id: "phrase_4", position: "upper", text: "風の後", kigoCount: 2 },
    { id: "phrase_5", position: "middle", text: "名前を忘れ", kigoCount: 0 },
    { id: "phrase_6", position: "lower", text: "春の月", kigoCount: 1 },
  ]);
});

test("BOM、CRLF、空行とセルの前後の空白を受け付ける", () => {
  const phrases = parsePhraseInput("\uFEFF\r\n  上 , 夜の窓 , 0 \r\n \r\n 中, 釜揚げうどん, 1\r\n下, 水を飲む, 0\r\n");
  assert.deepEqual(phrases.map(({ position, text, kigoCount }) => ({ position, text, kigoCount })), [
    { position: "upper", text: "夜の窓", kigoCount: 0 },
    { position: "middle", text: "釜揚げうどん", kigoCount: 1 },
    { position: "lower", text: "水を飲む", kigoCount: 0 },
  ]);
});

test("CSVの引用符でカンマと二重引用符を本文に含められる", () => {
  const phrases = parsePhraseInput('上,"夜,窓",0\n中,"名前を""忘れ""",1\n下,水を飲む,0');
  assert.deepEqual(phrases.map((phrase) => phrase.text), ["夜,窓", '名前を"忘れ"', "水を飲む"]);
  assert.equal(formatPhraseCsv(phrases), '上,"夜,窓",0\n中,"名前を""忘れ""",1\n下,水を飲む,0');
  assert.deepEqual(parsePhraseInput(formatPhraseCsv(phrases)), phrases);
});

test("不正なCSVは空行も含めた行番号で説明する", () => {
  const invalidRows = [
    "横,夜の窓,0",
    "上,,0",
    "上,夜の窓",
    "上,夜の窓,0,余分な列",
    "上,夜の窓,-1",
    "上,夜の窓,1.5",
    "上,夜の窓,",
    "上,夜の窓,季語あり",
    "上,夜の窓,9007199254740992",
    '上,"閉じない引用符,0',
    '上,"本文"余分,0',
  ];
  for (const row of invalidRows) {
    assert.throws(() => parsePhraseInput(`上,夜の窓,0\n\n${row}`), /3\s*行目/, row);
  }
  assert.throws(() => parsePhraseInput('上,夜の窓,0\n中,"改行\n本文",1\n下,水を飲む,0'), /2\s*行目/);
});

test("未変更のフレーズはID、季語の詳細、付加情報、キー順を保持する", () => {
  const original = {
    position: "lower", text: " 春の月 ", id: "legacy_lower",
    kigo: [{ term: "春の月", season: "春", source: "手入力" }], note: "元の情報",
  };
  const zero = { id: "legacy_upper", text: "夜の窓", position: "upper", kigo: [], custom: { keep: true } };
  const middle = { id: "legacy_middle", position: "middle", text: "名前を忘れ", kigo: [] };
  const before = JSON.stringify([original, zero, middle]);
  const parsed = parsePhraseInput("下,春の月,1\n上,夜の窓,0\n中,名前を忘れ,0", [original, zero, middle]);
  assert.equal(parsed[0], original);
  assert.equal(parsed[1], zero);
  assert.equal(parsed[2], middle);
  assert.equal(JSON.stringify(parsed), before);
  assert.deepEqual(parsePhraseInput(formatPhraseCsv(parsed), parsed), parsed);
});

test("既存IDは削除したフレーズも予約し、本文や季語数を変えた行は新しいIDになる", () => {
  const previous = [
    { id: "phrase_1", position: "upper", text: "削除する", kigoCount: 0 },
    { id: "phrase_2", position: "middle", text: "名前を忘れ", kigoCount: 0 },
    { id: "phrase_4", position: "lower", text: "春の月", kigoCount: 1 },
  ];
  const parsed = parsePhraseInput("上,新しい窓,0\n中,名前を忘れ,0\n下,春の月,2", previous);
  assert.equal(parsed[1], previous[1]);
  assert.notEqual(parsed[2], previous[2]);
  assert.equal(new Set([...previous.map((phrase) => phrase.id), parsed[0].id, parsed[2].id]).size, 5);
  assert.ok(parsed.filter((phrase) => phrase !== previous[1]).every((phrase) => /^phrase_\d+$/.test(phrase.id)));
});

test("同じ本文の複数のフレーズは個別のIDを保持する", () => {
  const first = { id: "old_a", position: "upper", text: "夜の窓", kigo: [], note: "一つ目" };
  const second = { id: "old_b", position: "upper", text: "夜の窓", kigoCount: 0, note: "二つ目" };
  const parsed = parsePhraseInput("上,夜の窓,0\n上,夜の窓,0\n上,夜の窓,0", [first, second]);
  assert.equal(parsed[0], first);
  assert.equal(parsed[1], second);
  assert.equal(new Set(parsed.map((phrase) => phrase.id)).size, 3);
  assert.notEqual(parsed[2], first);
  assert.notEqual(parsed[2], second);
});

test("旧JSON入力は情報を落とさず読み込み、構造の検証は登録処理に任せる", () => {
  const legacy = [{ id: "legacy", position: "lower", text: "春の月", kigo: [{ term: "春の月", season: "春" }], note: "保持" }];
  assert.deepEqual(parsePhraseInput(` \n${JSON.stringify(legacy)}`), legacy);
  assert.deepEqual(parsePhraseInput('[{"id":"未完成"}]'), [{ id: "未完成" }]);
  assert.throws(() => parsePhraseInput("[不正なJSON]"));
});

test("季語数は新形式の整数または旧形式の季語配列から取得する", () => {
  assert.equal(getKigoCount({ kigoCount: 0 }), 0);
  assert.equal(getKigoCount({ kigoCount: 2 }), 2);
  assert.equal(getKigoCount({ kigoCount: Number.MAX_SAFE_INTEGER }), Number.MAX_SAFE_INTEGER);
  assert.equal(getKigoCount({ kigo: [] }), 0);
  assert.equal(getKigoCount({ kigo: [{ term: "春の月", season: "春" }] }), 1);
});
