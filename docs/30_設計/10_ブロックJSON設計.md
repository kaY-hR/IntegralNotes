# block 記法設計

## 目的

block の user-facing source と app 内部の正規化表現を定義する。

未リリース PoC のため、旧形式との互換は持たない。

## 1. user-facing canonical form

note source 上の block は、`itg-notes` code block の中に YAML 風の簡易記法で保存する。
JSON 互換は持たず、user-facing source は YAML のみを受け付ける。

### Python block

authoring 時は、input にユーザーファイルの workspace path を書ける。

```itg-notes
id: B1
run: scripts/pca.py:main
in:
  samples: /Data/samples.csv
  labels: /Data/labels.csv
params:
  n_components: 2
```

保存または実行前には、ユーザーファイルを指す `in:` は managed data ID に正規化する。

```itg-notes
id: B1
run: scripts/pca.py:main
in:
  samples: FL-7K2M9Q4D
  labels: FL-1A2B3C4D
params:
  n_components: 2
```

出力は block source に保存しない。実行結果と生成物の対応は、note フォルダ内 `runs/{run 連番}/run.json` が持つ。block card は最新 run を参照して出力を表示する。

前段の block が生成した scratch（note フォルダ内の run 出力）を次の block の入力にする場合、`in:` にはその note フォルダ内 path をそのまま書く。scratch は非追跡（ID を持たない）なので path が identity になる。

```itg-notes
id: B2
run: scripts/plot.py:main
in:
  score: runs/0001/score.csv
params: {}
```

### generic plugin block

```itg-notes
id: B3
use: shimadzu-lc/run-sequence
in:
  method: FL-7K2M9Q4D
params:
  methodName: Gradient 01
```

## 2. 各キーの意味

- `id`
  - block ID
  - note-local な短い連番（例: `B1`, `B2`）
  - グローバル ID（旧 `BLK-...`）は廃止。一意性は note 内でのみ検査する
  - 省略時は app が保存時に補完
- `run`
  - Python shorthand
  - `relative/path.py:function`
  - 内部では `plugin = "general-analysis"` に正規化する
- `use`
  - generic plugin shorthand
  - `plugin-id/block-type`
- `in`
  - slot 名 -> managed data ID（ユーザーファイル）または note フォルダ内 scratch path（解析生成物）
  - authoring 時だけユーザーファイルの workspace path も許容し、保存または実行前に managed data ID へ解決する
  - scratch path はそのまま保持する（非追跡なので path が identity）
- `params`
  - decorator `params` schema に沿って正規化された object
  - schema が無い callable では `{}` とし、YAML 側の schema 外 param は保存・フォーム反映・実行前正規化で削除してよい
- `out`
  - 廃止。実行結果の対応は run フォルダの `run.json` が持つ
  - block card は最新 run を参照して出力を表示する

## 3. internal normalized form

app 内部では次の JSON object に正規化する。

```json
{
  "id": "B1",
  "plugin": "general-analysis",
  "block-type": "scripts/pca.py:main",
  "params": {
    "n_components": 2
  },
  "inputs": {
    "samples": "FL-7K2M9Q4D",
    "labels": "FL-1A2B3C4D"
  }
}
```

`out:` に相当する内部表現は持たない。output slot と生成物の対応は run.json 側で管理し、実行前後で block source / normalized form が書き換わることはない。

## 4. 正規化ルール

### `run`

`run: scripts/pca.py:main` は次へ正規化する。

- `plugin = "general-analysis"`
- `block-type = "scripts/pca.py:main"`

### `use`

`use: shimadzu-lc/run-sequence` は次へ正規化する。

- `plugin = "shimadzu-lc"`
- `block-type = "run-sequence"`

### `in`

- managed data ID はそのまま保持する
- ユーザーファイルの workspace path が書かれている場合は、current path index で managed file / dataset ID へ解決する
- 解決できない場合は validation error にする
- `.idts` path は dataset ID へ解決する
- note フォルダ内 scratch path（自ノートの run 出力など）はそのまま保持する。scratch は非追跡なので ID 解決は行わない

## 5. 保存ルール

- note source は「何を実行したか」を残す
- input はユーザーファイルなら managed ID、scratch なら note フォルダ内 path で保存する。path/hash tracking の結果は current path として UI に表示する
- output の保存先や生成物 ID は block source に持たない。実行結果は run フォルダと run.json が持つ
- block は実行済みかどうかにかかわらず再実行できる。再実行のたびに新しい run が積まれるだけで、過去の run や block source、他の note 空間は変化しない
- Undo は縮退する: promote するまで visible 空間には何も生まれないため、生成物を掃除する Undo 機構は不要になる。あるとすれば「run を捨てる（run フォルダを削除・アーカイブする）」程度に留める
- run status と log 要約は hidden metadata ではなく UI state / runtime log で扱う

### 保存時 validation

Markdown note 保存時には、見たまま編集 / text 直接編集のどちらでも note 全文を validate する。

保存 error:

- 同一 note 内で `itg-notes` block の `id` が重複している
- 自ノート以外の note フォルダを `in:` または embed が参照している（閉世界ルール違反）

閉世界ルール違反を検出した場合、app は自ノートフォルダへの copy + path 書き換えを提案する。

`out:` は存在しないため、生成済み output ID の重複検査は行わない。

text 直接編集で block をコピーして使う場合は、コピー側の `id:` を書き換える（または削除して保存時に app へ再採番させる）。

## 5.5. note projection metadata

作業 note や共有先 note への自動反映は block source には保存しない。
その情報は Python callable / plugin 定義の output slot 側 metadata として持つ。

例:

```python
{
    "name": "plot",
    "extension": ".html",
    "datatype": "demo/html-report",
    "auto_insert_to_work_note": True,
    "share_note_with_input": "source",
    "embed_to_shared_note": True,
}
```

app はこの metadata を読み、実行成功後に

- block 直下への `![]()`（note フォルダ内の run 出力 path を指す）
- `share_note_with_input` で解決した共有先 data-note 末尾への provenance link + `![]()`（対象が data-note を持つ場合）

を append-only で反映してよい。

`![]()` へ挿入する target は note フォルダ内の相対 path（例: `runs/0002/plot.html`）とする。scratch は非追跡で ID を持たないため、path をそのまま使う。

## 6. block card 表示

block card では次を表示してよい。

- display name
- `run` または `use`
- input slot、対応する managed ID / current path（ユーザーファイル入力）または note フォルダ内 path（scratch 入力）
- param 要約
- 最新 run の出力・実行状態
- run action（実行前後を問わず表示。再実行可）
- run 履歴（折りたたみ表示）
- run を破棄する action
- 出力を promote する action（`docs/30_設計/91_Storageとnoteフォルダ再設計.md` 参照）

## 7. 非対応

MVP では次を block source に入れない。

- 実行コマンド
- Python の実行パス
- 元ファイルの絶対パス
- 一時ログ
- run ID
- datatype 継承 / 互換 rule の enforcement 情報
- 出力先 path の直接指定（run フォルダが決める）
