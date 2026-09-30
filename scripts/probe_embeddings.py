"""Embed three haiku locally as a small environment check.

Usage: python scripts/probe_embeddings.py /path/to/downloaded/model
"""

from __future__ import annotations

import argparse
import itertools
import json
import math
import time
from pathlib import Path

import torch
import torch.nn.functional as F
from transformers import AutoModel, AutoTokenizer
from build_dataset import validate_model_snapshot


PHRASES_FILE = Path(__file__).resolve().parents[1] / "public/data/phrases.json"


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("model", type=Path, help="Downloaded Hugging Face model directory")
    args = parser.parse_args()
    validate_model_snapshot(args.model)

    if not PHRASES_FILE.is_file():
        parser.error("ローカルの public/data/phrases.json を用意してください")
    phrases = json.loads(PHRASES_FILE.read_text(encoding="utf-8"))
    groups = {
        position: [phrase for phrase in phrases if phrase["position"] == position]
        for position in ("upper", "middle", "lower")
    }
    eligible = (
        group for group in itertools.product(groups["upper"], groups["middle"], groups["lower"])
        if sum(len(phrase["kigo"]) for phrase in group) == 1
    )
    samples = list(itertools.islice(eligible, 3))
    if len(samples) != 3:
        parser.error("季語がちょうど1つの句を3句以上用意してください")
    sample_ids = [tuple(phrase["id"] for phrase in group) for group in samples]
    haiku = ["\n".join(phrase["text"] for phrase in group) for group in samples]

    torch.set_num_threads(2)
    start = time.perf_counter()
    tokenizer = AutoTokenizer.from_pretrained(
        args.model, local_files_only=True, trust_remote_code=False
    )
    model = AutoModel.from_pretrained(
        args.model,
        local_files_only=True,
        trust_remote_code=False,
        use_safetensors=True,
        attn_implementation="eager",
    ).eval()
    load_seconds = time.perf_counter() - start

    start = time.perf_counter()
    tokens = tokenizer(haiku, padding=True, truncation=True, return_tensors="pt")
    with torch.inference_mode():
        states = model(**tokens).last_hidden_state
        mask = tokens["attention_mask"].unsqueeze(-1)
        pooled = (states * mask).sum(dim=1) / mask.sum(dim=1)
        vectors = F.normalize(pooled, p=2, dim=1).to(torch.float32)
    encode_seconds = time.perf_counter() - start

    if vectors.shape[0] != len(haiku) or not torch.isfinite(vectors).all():
        raise RuntimeError("埋め込みの個数または値が不正です")
    norms = torch.linalg.vector_norm(vectors, dim=1).tolist()
    if any(not math.isclose(norm, 1.0, rel_tol=1e-5) for norm in norms):
        raise RuntimeError(f"L2正規化に失敗しました: {norms}")

    result = {
        "model": str(args.model),
        "dimension": int(vectors.shape[1]),
        "input_format": "上五\n中七\n下五",
        "load_seconds": round(load_seconds, 3),
        "encode_seconds_for_three": round(encode_seconds, 3),
        "norms": [round(norm, 6) for norm in norms],
        "samples": [
            {"ids": ids, "text": text}
            for ids, text in zip(sample_ids, haiku, strict=True)
        ],
        "cosine_similarity": {
            f"{i}-{j}": round(float(torch.dot(vectors[i], vectors[j])), 6)
            for i, j in itertools.combinations(range(len(haiku)), 2)
        },
    }
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
