# 埋め込み生成の小規模確認

`scripts/probe_embeddings.py` は、開発者がローカルに用意した `public/data/phrases.json` から季語がちょうど1つの句を3句選び、Pythonで埋め込みを生成する確認用スクリプトです。試作フレーズと、それを使って得た測定値はリポジトリから削除しました。

## 必要なもの

- Python 3.11 と `requirements-embeddings.txt` のパッケージ
- [`cl-nagoya/ruri-v3-30m`](https://huggingface.co/cl-nagoya/ruri-v3-30m) の固定リビジョン `24899e5de370b56d179604a007c0d727bf144504` のローカルモデル
- 上五・中七・下五を含むローカルの `public/data/phrases.json`

句全体を改行で連結し、モデルの最終隠れ状態を attention mask に従って平均してから L2 正規化します。スクリプトは次元数、ノルム、処理時間、句同士のコサイン類似度を表示します。

```sh
HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 python scripts/probe_embeddings.py /path/to/ruri-v3-30m
```

モデルの取得時だけネット接続が必要です。推論はローカルで完結します。
