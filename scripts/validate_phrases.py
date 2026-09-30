"""Validate the fixed haiku phrases before building a dataset."""

from __future__ import annotations

import json
import re
import sys
from collections import Counter
from pathlib import Path


DEFAULT_FILE = Path(__file__).resolve().parents[1] / "public" / "data" / "phrases.json"
POSITIONS = {"upper": 5, "middle": 7, "lower": 5}
SEASONS = {"春", "夏", "秋", "冬"}
SMALL_KANA = set("ぁぃぅぇぉゃゅょゎ")
READING_RE = re.compile(r"[ぁ-ゖー]+\Z")
ID_RE = re.compile(r"(upper|middle|lower)_[0-9]{3}\Z")


def count_mora(reading: str) -> int:
    """Count morae in a checked hiragana reading, including っ, ん, and ー."""
    if not READING_RE.fullmatch(reading):
        raise ValueError(f"読みがひらがなではありません: {reading!r}")
    if reading[0] in SMALL_KANA or reading[0] == "ー":
        raise ValueError(f"読みの先頭に小書きかな・長音符があります: {reading!r}")
    return sum(char not in SMALL_KANA for char in reading)


def validate(phrases: object) -> list[str]:
    errors: list[str] = []
    if not isinstance(phrases, list):
        return ["ルートはフレーズの配列にしてください"]

    ids: set[str] = set()
    texts: set[str] = set()
    term_seasons: dict[str, str] = {}
    counts: Counter[str] = Counter()
    for number, phrase in enumerate(phrases, start=1):
        label = f"項目 {number}"
        if not isinstance(phrase, dict):
            errors.append(f"{label}: オブジェクトではありません")
            continue

        phrase_id = phrase.get("id")
        if not isinstance(phrase_id, str) or not ID_RE.fullmatch(phrase_id):
            errors.append(f"{label}: id の形式が不正です: {phrase_id!r}")
        elif phrase_id in ids:
            errors.append(f"{label}: id が重複しています: {phrase_id}")
        else:
            ids.add(phrase_id)
            label = phrase_id

        position = phrase.get("position")
        if not isinstance(position, str) or position not in POSITIONS:
            errors.append(f"{label}: position が不正です: {position!r}")
        else:
            counts[position] += 1
            if isinstance(phrase_id, str) and not phrase_id.startswith(position + "_"):
                errors.append(f"{label}: id と position が一致しません")

        text = phrase.get("text")
        if not isinstance(text, str) or not text.strip():
            errors.append(f"{label}: text が空です")
        elif text != text.strip() or any(ord(char) < 32 or ord(char) == 127 for char in text):
            errors.append(f"{label}: text に前後の空白または制御文字が含まれています")
        elif text in texts:
            errors.append(f"{label}: 同じ表記のフレーズが重複しています: {text}")
        else:
            texts.add(text)

        reading = phrase.get("reading")
        if not isinstance(reading, str):
            errors.append(f"{label}: reading が文字列ではありません")
        else:
            try:
                actual = count_mora(reading)
                mora = phrase.get("mora")
                if type(mora) is not int or mora != actual:
                    errors.append(
                        f"{label}: mora={mora!r}、読みから数えると {actual} 音の整数"
                    )
                if position in POSITIONS and actual != POSITIONS[position]:
                    errors.append(
                        f"{label}: {position} は {POSITIONS[position]} 音ですが {actual} 音です"
                    )
            except ValueError as error:
                errors.append(f"{label}: {error}")

        kigo = phrase.get("kigo")
        if not isinstance(kigo, list):
            errors.append(f"{label}: kigo は配列にしてください")
        else:
            for item in kigo:
                if not isinstance(item, dict):
                    errors.append(f"{label}: 季語の項目がオブジェクトではありません")
                    continue
                term = item.get("term")
                season = item.get("season")
                if not isinstance(term, str) or not term:
                    errors.append(f"{label}: 季語の term が空です")
                elif term != term.strip() or any(ord(char) < 32 or ord(char) == 127 for char in term):
                    errors.append(f"{label}: 季語の term に前後の空白または制御文字が含まれています")
                elif isinstance(text, str) and term not in text:
                    errors.append(f"{label}: 季語 {term!r} が text に含まれていません")
                if not isinstance(season, str) or season not in SEASONS:
                    errors.append(f"{label}: 季語 {term!r} の季節が不正です: {season!r}")
                elif isinstance(term, str) and term:
                    previous = term_seasons.setdefault(term, season)
                    if previous != season:
                        errors.append(f"{label}: 季語 {term!r} の季節が登録間で一致しません")

        tags = phrase.get("tags")
        if not isinstance(tags, list) or any(not isinstance(tag, str) or not tag for tag in tags):
            errors.append(f"{label}: tags は空でない文字列の配列にしてください")

    for position in POSITIONS:
        if not 20 <= counts[position] <= 30:
            errors.append(f"{position}: {counts[position]} 件です（20〜30件が必要）")
    return errors


def main() -> int:
    path = Path(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT_FILE
    try:
        phrases = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        print(f"読み込み失敗: {error}", file=sys.stderr)
        return 1
    errors = validate(phrases)
    for error in errors:
        print(error, file=sys.stderr)
    if errors:
        return 1
    counts = Counter(phrase["position"] for phrase in phrases)
    print(
        f"検証成功: 上五 {counts['upper']} 件、"
        f"中七 {counts['middle']} 件、下五 {counts['lower']} 件"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
