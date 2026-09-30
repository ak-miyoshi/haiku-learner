"""Check that every offline app-shell asset will be available to the PWA."""

from __future__ import annotations

import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def main() -> int:
    service_worker = (ROOT / "service-worker.js").read_text(encoding="utf-8")
    html = (ROOT / "index.html").read_text(encoding="utf-8")
    match = re.search(r"const SHELL_FILES = \[(.*?)\];", service_worker, re.S)
    if not match:
        raise SystemExit("SHELL_FILES を読み取れません")
    shell_files = re.findall(r'"(\./[^\"]+)"', match.group(1))
    missing = [name for name in shell_files if not (ROOT / name.removeprefix("./")).exists()]
    if missing:
        raise SystemExit("オフライン用シェルのファイルがありません: " + ", ".join(missing))

    manifest = json.loads((ROOT / "manifest.webmanifest").read_text(encoding="utf-8"))
    if manifest.get("display") != "standalone" or not manifest.get("scope"):
        raise SystemExit("PWA manifest の display/scope が不正です")
    for icon in manifest.get("icons", []):
        path = ROOT / icon["src"].removeprefix("./")
        if not path.exists():
            raise SystemExit(f"PWAアイコンがありません: {path.relative_to(ROOT)}")
    if not (ROOT / "public/icons/apple-touch-icon.png").exists():
        raise SystemExit("iPadホーム画面用のapple-touch-icon.pngがありません")
    if 'rel="manifest"' not in html or 'type="module" src="./src/app.js"' not in html:
        raise SystemExit("HTMLからmanifestまたはアプリ本体を読み込めません")
    print(f"PWA資産検証成功: シェル {len(shell_files)} ファイル、manifestとアイコンを確認")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
