# 移行作業の進捗

最終更新: 2026-10-04。実機の確認をしていない項目は未確認とする。

## 4段階の状況

| 段階 | 状況 | 残る確認 |
| --- | --- | --- |
| 1. 既存データ削除と公開物からの遮断 | `public/data/*` と `docs/phrase-sources.md` をGitignoreに追加し、既存ファイルを削除。ビルド対象から個人データを除外し、SWはアプリ資産だけをprecache。`dist/`に句データがないことを確認 | GitHubへ追加するファイルを確認する |
| 2. 初回・追加入力とIndexedDB保存 | 位置・本文・季語数のCSV入力と7行の初期サンプル、ID自動付与、組み合わせ生成、端末保存を実装。既存ID・季語詳細と句ベクトルを引き継ぎ、比較履歴はDataset ID別に保持 | iPadでCSV入力操作、サンプルの保存、容量を確認 |
| 3. 埋め込みファイルと端末推論 | CSV/NPY検証、Ruri v3のTransformers.js/WebAssembly推論、固定revision、進捗・20句ごとの再開記録を実装。`.pt`は非対応 | ネットワーク取得が必要な初回の実推論、Safari/WebKit性能、モデルcache再利用は未確認 |
| 4. バックアップ・公開・文書 | JSONバックアップに句データ・埋め込みを同梱する実装、データ指紋検査、仕様/README更新。公開ビルドと`dist/`のデータ無混入を確認 | 往復復元、PWAオフライン動作は実機未確認 |

## データ保管

以前の `public/data/phrases.json`、`haiku-index.json`、`embeddings.bin`、`dataset-metadata.json` と `docs/phrase-sources.md` はローカルから削除した。これらのパスは、将来作る個人データの誤コミットを防ぐため `.gitignore` 対象のままにする。

利用開始用に指定された7行のサンプルは、公開アプリの入力欄に含める。それ以外の利用者データは公開物に含めない。

## 推論の識別と転送量

Transformers.js 3.7.2をCDNから読み込み、`sirasagi62/ruri-v3-30m-ONNX` のrevision `cdf9391f1ff2198daa8f63f7ccf97d7b3e7415a0` を指定する。元の参照先 `onnx-community/ruri-v3-30m-ONNX` には `tokenizer.json` がなく、初回推論で取得エラーになったため、トークナイザーと量子化ONNX重みの両方がある配布先へ変更した。ONNX量子化重みは約37 MB。トークナイザー等のモデル資産と実行ライブラリは別途転送される。モデル・ライブラリ取得にネット接続が必要だが、入力句はモデル推論のため外部へ送信しない。モデルrevisionは固定し、incremental embeddingで他revisionのベクトルを混ぜない。

## 実施状況

- 変更は未コミット。既存の未コミットファイルはそのまま維持。
- ユーザーが承認ダイアログ中断したパッケージ取得は実施していない。Transformers.jsは実行時CDN importにしたため、配布物へのライブラリ同梱はなし。
- 2026-10-01のデータ削除後、`npm run build`、`npm run check:pwa`、データ処理と公開ビルドの限定テストは成功。ブラウザーでの動作確認は別途必要。
- iPad第9世代での速度、PWA初回モデル取得、モデルキャッシュによるオフライン再開、CSV/NPY選択、バックアップ復元、VoiceOverを未確認。
- 初回推論時にはjsDelivrとHugging Faceへの接続が必要。iPadからのモデル取得と推論完了は未確認。
- 2026-10-03、修正先の固定revisionで `tokenizer.json` と `model_quantized.onnx` がHTTP 200を返すことを確認。iPadでの推論完了は未確認。
- 2026-10-03、利用者からiPadで句の選択ができたとの報告あり。その後の再起動で `Response served by service worker has redirections` が発生。Service Workerの起動用キャッシュを `index.html` から正規URLの `./` に統一し、リダイレクト済み応答を本文・ヘッダーを保って再構成する修正を実施。
- 再起動修正のService Worker・公開ビルドテスト9件が成功。リダイレクト履歴付きキャッシュ、キャッシュがない場合のネットワーク取得、繰り返しのオフライン起動、旧キャッシュ削除を確認。iPad実機での修正版の再起動は未確認。
- 再起動修正後の `npm run build` と `npm run check:pwa` が成功。`npm test` は32件中20件成功、今回未変更のアプリ・データ読込・保存関連で既存の12件が失敗しており、全体テストの成功は未達。
- 2026-10-04、フレーズ登録をCSV3列に変更し、指定7行を初期入力値に追加。IDは自動付与し、既存フレーズのID・季語詳細・指紋を保持する。旧JSON入力・バックアップにも対応。
- CSV解析、初期サンプルの6候補、保存・再読込、バックアップ検証、生成途中の再開、既存ベクトル再利用を自動テストで確認。登録・読み込み画面の古いテストを現行IndexedDB仕様へ更新。`npm test` は70件中64件成功し、変更前から失敗していた未変更のDB関連6件が残る。`npm run build` と `npm run check:pwa` は成功。iPad実機でのCSV操作と初回モデル推論は未確認。
