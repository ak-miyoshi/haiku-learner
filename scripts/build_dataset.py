"""Build the static haiku index and normalized embeddings on a development Mac."""

from __future__ import annotations

import argparse
import hashlib
import itertools
import json
import math
import struct
import sys
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PHRASES_PATH = ROOT / "public/data/phrases.json"
OUTPUT_DIR = ROOT / "public/data"
MODEL_ID = "cl-nagoya/ruri-v3-30m"
MODEL_REVISION = "24899e5de370b56d179604a007c0d727bf144504"
REQUIRED_MODEL_FILES = (
    "config.json",
    "model.safetensors",
    "tokenizer.json",
    "tokenizer.model",
    "tokenizer_config.json",
    "special_tokens_map.json",
)
UNSAFE_MODEL_SUFFIXES = {".bin", ".pt", ".pth", ".pkl", ".pickle", ".ckpt"}


def validate_model_snapshot(model_dir: Path) -> None:
    """Require the pinned local safetensors snapshot without pickle checkpoints."""
    if not model_dir.is_dir() or model_dir.resolve().name != MODEL_REVISION:
        raise ValueError(f"固定リビジョン {MODEL_REVISION} のsnapshotディレクトリを指定してください")
    missing = [name for name in REQUIRED_MODEL_FILES if not (model_dir / name).is_file()]
    if missing:
        raise ValueError(f"モデルファイルがありません: {', '.join(missing)}")
    unsafe = [str(path.relative_to(model_dir)) for path in model_dir.rglob("*")
              if path.is_file() and path.suffix.lower() in UNSAFE_MODEL_SUFFIXES]
    if unsafe:
        raise ValueError(f"pickle形式のモデルファイルを含めないでください: {', '.join(unsafe)}")


def compute_dataset_id(phrases_hash: str, index_hash: str, embedding_hash: str) -> str:
    """Tie saved preferences to the exact corpus, row order, and vector values."""
    identity = {
        "schema": "haiku-dataset-v2",
        "phrasesSha256": phrases_hash,
        "indexSha256": index_hash,
        "embeddingSha256": embedding_hash,
        "embeddingModel": MODEL_ID,
        "embeddingRevision": MODEL_REVISION,
        "inputFormat": "上五\n中七\n下五",
        "dtype": "float32-le",
        "normalization": "L2",
    }
    payload = json.dumps(identity, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def make_index(phrases: list[dict]) -> tuple[list[dict], list[str]]:
    by_position = {
        position: [phrase for phrase in phrases if phrase["position"] == position]
        for position in ("upper", "middle", "lower")
    }
    known_terms = {item["term"] for phrase in phrases for item in phrase["kigo"]}
    index: list[dict] = []
    issues: list[str] = []
    seen: set[str] = set()
    for upper, middle, lower in itertools.product(
        by_position["upper"], by_position["middle"], by_position["lower"]
    ):
        selected = (upper, middle, lower)
        kigo = [item for phrase in selected for item in phrase["kigo"]]
        if len(kigo) != 1:
            continue
        lines = [phrase["text"] for phrase in selected]
        text = "\n".join(lines)
        haiku_id = "|".join(phrase["id"] for phrase in selected)
        if haiku_id in seen:
            issues.append(f"句ID重複: {haiku_id}")
            continue
        seen.add(haiku_id)

        declared = Counter(item["term"] for item in kigo)
        detected = Counter(
            term for term in known_terms for _ in range(text.count(term))
        )
        if declared != detected:
            issues.append(f"季語の重複または取りこぼしの可能性: {haiku_id} / 登録={dict(declared)} / 文面={dict(detected)}")
            continue
        index.append({
            "id": haiku_id,
            "lines": lines,
            "kigo": kigo,
            "season": kigo[0]["season"],
            "embeddingIndex": len(index),
        })
    return index, issues


def normalize(vector):
    import torch

    vector = vector.to(torch.float32)
    norm = torch.linalg.vector_norm(vector, dim=1, keepdim=True)
    if not torch.isfinite(vector).all() or not (norm > 0).all():
        raise RuntimeError("埋め込みに不正な値があります")
    return vector / norm


def verify_output(index: list[dict], phrases_bytes: bytes, output_dir: Path) -> None:
    """Check that the published files and all interpretation metadata agree."""
    index_path = output_dir / "haiku-index.json"
    embedding_path = output_dir / "embeddings.bin"
    metadata_path = output_dir / "dataset-metadata.json"
    metadata = json.loads(metadata_path.read_text(encoding="utf-8"))
    output_index_bytes = index_path.read_bytes()
    embedding_bytes = embedding_path.read_bytes()
    output_index = json.loads(output_index_bytes)
    if output_index != index:
        raise RuntimeError("出力された句索引がフレーズから再生成した索引と一致しません")

    phrases_hash = hashlib.sha256(phrases_bytes).hexdigest()
    index_hash = hashlib.sha256(output_index_bytes).hexdigest()
    embedding_hash = hashlib.sha256(embedding_bytes).hexdigest()
    expected_dataset_id = compute_dataset_id(phrases_hash, index_hash, embedding_hash)
    expected_metadata = {
        "datasetId": expected_dataset_id,
        "phrasesFile": "phrases.json",
        "phrasesSha256": phrases_hash,
        "indexFile": index_path.name,
        "indexSha256": index_hash,
        "embeddingFile": embedding_path.name,
        "embeddingSha256": embedding_hash,
        "embeddingModel": MODEL_ID,
        "embeddingRevision": MODEL_REVISION,
        "dimensions": 256,
        "vectorCount": len(index),
        "dtype": "float32-le",
        "normalization": "L2",
        "inputFormat": "上五\n中七\n下五",
        "eligibleHaikuRule": "exactly-one-registered-kigo",
        "demo": False,
    }
    for key, expected in expected_metadata.items():
        if type(metadata.get(key)) is not type(expected) or metadata.get(key) != expected:
            raise RuntimeError(f"メタデータの {key} が生成物と一致しません")
    if len(embedding_bytes) != len(index) * 256 * 4:
        raise RuntimeError("埋め込みファイルのバイト数が不正です")
    floats = struct.iter_unpack("<f", embedding_bytes)
    for row in range(len(index)):
        values = [next(floats)[0] for _ in range(256)]
        if any(not math.isfinite(value) for value in values):
            raise RuntimeError(f"埋め込みにNaN/Infinityがあります: row {row}")
        norm = math.sqrt(sum(value * value for value in values))
        if abs(norm - 1.0) > 0.002:
            raise RuntimeError(f"埋め込みが正規化されていません: row {row} / norm={norm}")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model-dir", type=Path, help="Local snapshot of the pinned Hugging Face model")
    parser.add_argument("--output-dir", type=Path, default=OUTPUT_DIR)
    parser.add_argument("--batch-size", type=int, default=64)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--check-only", action="store_true", help="Validate phrases and enumerate eligible haiku without loading the model")
    mode.add_argument("--verify-output", action="store_true", help="Verify built index, metadata, hashes, and embedding values")
    args = parser.parse_args()

    if args.batch_size < 1:
        parser.error("--batch-size must be positive")
    phrases_bytes = PHRASES_PATH.read_bytes()
    phrases = json.loads(phrases_bytes)
    from validate_phrases import validate

    phrase_errors = validate(phrases)
    if phrase_errors:
        for error in phrase_errors:
            print(error, file=sys.stderr)
        return 1
    index, issues = make_index(phrases)
    if issues:
        print(f"句全体の季語チェックで {len(issues)} 件の要確認が見つかりました:", file=sys.stderr)
        for issue in issues[:50]:
            print(f"- {issue}", file=sys.stderr)
        if len(issues) > 50:
            print(f"- …ほか {len(issues) - 50} 件", file=sys.stderr)
        return 1
    if not index:
        print("有効句がありません。季語をちょうど1つ含む組み合わせが必要です", file=sys.stderr)
        return 1
    counts = Counter(row["season"] for row in index)
    print(f"句単体検証成功: {len(phrases)} フレーズ")
    print(f"有効句: {len(index)} 句（季節別: {dict(counts)}）")
    print("既知の季語語彙との文字列衝突: 0 件")
    if args.check_only:
        return 0
    if args.verify_output:
        verify_output(index, phrases_bytes, args.output_dir)
        print(f"生成データ検証成功: {len(index)} 句 × 256次元、ハッシュ・対応・有限値・L2ノルムを確認")
        return 0
    if args.model_dir is None:
        parser.error("埋め込み生成には --model-dir が必要です")
    try:
        validate_model_snapshot(args.model_dir)
    except ValueError as error:
        parser.error(str(error))

    import torch
    from transformers import AutoModel, AutoTokenizer

    if args.batch_size > 256:
        parser.error("Intel Macでのメモリ節約のため --batch-size は256以下にしてください")
    torch.set_num_threads(min(4, torch.get_num_threads()))
    tokenizer = AutoTokenizer.from_pretrained(
        args.model_dir, local_files_only=True, trust_remote_code=False
    )
    model = AutoModel.from_pretrained(
        args.model_dir,
        local_files_only=True,
        trust_remote_code=False,
        use_safetensors=True,
        attn_implementation="eager",
    ).eval()
    device = torch.device("cpu")
    model.to(device)

    sentences = ["\n".join(row["lines"]) for row in index]
    batches = []
    for start in range(0, len(sentences), args.batch_size):
        batch = tokenizer(
            sentences[start:start + args.batch_size],
            padding=True,
            truncation=True,
            return_tensors="pt",
        )
        with torch.inference_mode():
            hidden = model(**batch).last_hidden_state
            mask = batch["attention_mask"].unsqueeze(-1)
            pooled = (hidden * mask).sum(dim=1) / mask.sum(dim=1)
            batches.append(normalize(pooled).cpu())
        completed = min(start + args.batch_size, len(sentences))
        if completed == len(sentences) or completed % (args.batch_size * 10) == 0:
            print(f"埋め込み生成: {completed}/{len(sentences)}")
    embeddings = torch.cat(batches, dim=0).contiguous()
    if embeddings.shape != (len(index), 256) or not torch.isfinite(embeddings).all():
        raise RuntimeError(f"埋め込みの形または値が不正です: {tuple(embeddings.shape)}")
    norms = torch.linalg.vector_norm(embeddings, dim=1)
    if not torch.allclose(norms, torch.ones_like(norms), atol=1e-5, rtol=1e-5):
        raise RuntimeError("L2正規化後のベクトル長が1ではありません")

    args.output_dir.mkdir(parents=True, exist_ok=True)
    index_path = args.output_dir / "haiku-index.json"
    embedding_path = args.output_dir / "embeddings.bin"
    metadata_path = args.output_dir / "dataset-metadata.json"
    index_path.write_text(json.dumps(index, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")
    embeddings.numpy().astype("<f4", copy=False).tofile(embedding_path)
    phrases_hash = hashlib.sha256(phrases_bytes).hexdigest()
    index_hash = hashlib.sha256(index_path.read_bytes()).hexdigest()
    embedding_hash = hashlib.sha256(embedding_path.read_bytes()).hexdigest()
    dataset_hash = compute_dataset_id(phrases_hash, index_hash, embedding_hash)
    metadata = {
        "datasetId": dataset_hash,
        "createdAt": datetime.now(timezone.utc).isoformat(),
        "phrasesFile": "phrases.json",
        "phrasesSha256": phrases_hash,
        "indexFile": index_path.name,
        "indexSha256": index_hash,
        "embeddingFile": embedding_path.name,
        "embeddingSha256": embedding_hash,
        "embeddingModel": MODEL_ID,
        "embeddingRevision": MODEL_REVISION,
        "dimensions": int(embeddings.shape[1]),
        "vectorCount": int(embeddings.shape[0]),
        "dtype": "float32-le",
        "normalization": "L2",
        "inputFormat": "上五\n中七\n下五",
        "eligibleHaikuRule": "exactly-one-registered-kigo",
        "demo": False,
    }
    metadata_path.write_text(json.dumps(metadata, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"出力: {index_path}")
    print(f"出力: {embedding_path} ({embedding_path.stat().st_size / 1024 / 1024:.1f} MiB)")
    print(f"出力: {metadata_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
