"""Download the exact embedding model revision used by the dataset builder."""

from __future__ import annotations

import argparse
from pathlib import Path

from huggingface_hub import snapshot_download
from build_dataset import MODEL_ID, MODEL_REVISION, REQUIRED_MODEL_FILES, validate_model_snapshot
def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache-dir", type=Path, help="Directory for downloaded model files")
    args = parser.parse_args()
    path = snapshot_download(
        repo_id=MODEL_ID,
        revision=MODEL_REVISION,
        allow_patterns=REQUIRED_MODEL_FILES,
        cache_dir=str(args.cache_dir) if args.cache_dir else None,
    )
    validate_model_snapshot(Path(path))
    print(path)


if __name__ == "__main__":
    main()
