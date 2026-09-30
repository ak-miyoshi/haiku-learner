"""Regression checks for static haiku dataset validation."""

from __future__ import annotations

import json
import hashlib
import tempfile
import unittest
from pathlib import Path

from scripts.build_dataset import (
    MODEL_ID,
    MODEL_REVISION,
    REQUIRED_MODEL_FILES,
    compute_dataset_id,
    validate_model_snapshot,
    verify_output,
)
from scripts.validate_phrases import validate


class PhraseValidationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.phrases = [
            {"id": "upper_001", "position": "upper", "text": "架空季語A", "reading": "あいうえお",
             "mora": 5, "kigo": [{"term": "架空季語", "season": "春"}], "tags": []},
            {"id": "upper_002", "position": "upper", "text": "架空季語B", "reading": "かきくけこ",
             "mora": 5, "kigo": [{"term": "架空季語", "season": "春"}], "tags": []},
        ]

    def test_rejects_multiline_phrase_and_noninteger_mora(self) -> None:
        self.phrases[0]["text"] = "架空\n季語A"
        self.phrases[0]["mora"] = 5.0
        errors = validate(self.phrases)
        self.assertTrue(any("制御文字" in error for error in errors))
        self.assertTrue(any("mora" in error for error in errors))

    def test_rejects_conflicting_season_for_same_kigo(self) -> None:
        self.phrases[1]["kigo"][0]["season"] = "冬"
        errors = validate(self.phrases)
        self.assertTrue(any("登録間で一致しません" in error for error in errors))


class DatasetVerificationTests(unittest.TestCase):
    def test_model_snapshot_rejects_pickle_checkpoint(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            snapshot = Path(temp) / MODEL_REVISION
            snapshot.mkdir()
            for name in REQUIRED_MODEL_FILES:
                (snapshot / name).touch()
            validate_model_snapshot(snapshot)
            (snapshot / "pytorch_model.bin").touch()
            with self.assertRaisesRegex(ValueError, "pickle形式"):
                validate_model_snapshot(snapshot)

    def test_dataset_id_changes_when_embedding_changes(self) -> None:
        original = compute_dataset_id("phrases", "index", "embedding-a")
        changed_vectors = compute_dataset_id("phrases", "index", "embedding-b")
        changed_row_order = compute_dataset_id("phrases", "another-index", "embedding-a")
        self.assertNotEqual(original, changed_vectors)
        self.assertNotEqual(original, changed_row_order)

    def test_rejects_falsified_model_revision(self) -> None:
        phrases_bytes = b"[]"
        index: list[dict] = []
        index_bytes = json.dumps(index).encode("utf-8")
        embedding_bytes = b""
        digest = lambda data: hashlib.sha256(data).hexdigest()
        phrases_hash = digest(phrases_bytes)
        index_hash = digest(index_bytes)
        embedding_hash = digest(embedding_bytes)
        metadata = {
            "datasetId": compute_dataset_id(phrases_hash, index_hash, embedding_hash),
            "phrasesFile": "phrases.json", "phrasesSha256": phrases_hash,
            "indexFile": "haiku-index.json", "indexSha256": index_hash,
            "embeddingFile": "embeddings.bin", "embeddingSha256": embedding_hash,
            "embeddingModel": MODEL_ID, "embeddingRevision": "wrong-revision",
        }
        with tempfile.TemporaryDirectory() as temp:
            output = Path(temp)
            (output / "haiku-index.json").write_bytes(index_bytes)
            (output / "embeddings.bin").write_bytes(embedding_bytes)
            (output / "dataset-metadata.json").write_text(json.dumps(metadata), encoding="utf-8")
            with self.assertRaisesRegex(RuntimeError, "embeddingRevision"):
                verify_output(index, phrases_bytes, output)


if __name__ == "__main__":
    unittest.main()
