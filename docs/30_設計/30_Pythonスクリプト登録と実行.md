# Python callable discovery と実行

## 前提

- plugin ID は `general-analysis`
- block-type は `relative/path.py:function` を基本とする
- decorator `params` schema は Python literal の JSON Schema subset
- 実行時の `params` は decorator schema に沿って正規化した note source の object
- `inputs` は internal normalized form では `Record<string, managedDataId | scratchPath | null>`（ユーザーファイルは managed data ID、scratch は note フォルダ内 path）
- output の実際の出力先は block source には持たない。実行のたびに採番される run フォルダ配下の path として決まる（詳細は `docs/30_設計/91_Storageとnoteフォルダ再設計.md` 参照）

## 1. discovery

app は workspace 内の `.py` を走査し、decorator 付き関数を block 候補として収集する。

global / package 由来 script は直接実行しない。`%LocalAppData%/IntegralNotes/global/scripts` や `%LocalAppData%/IntegralNotes/packages/*/scripts` は stock / template として扱い、実行時 source of truth は workspace 内の `.py` とする。

package 由来 Python block は、package manifest の `exports.pythonBlocks` に載った callable だけを `>` popup の候補に出す。選択時に package stock から workspace `.packages/{packageId}/` へ `integral-package.json` と `scripts/` subtree を copy し、note には `.packages/{packageId}/scripts/foo.py:function` を挿入する。

### decorator 例

```python
from integral import integral_block

@integral_block(
    display_name="PCA",
    description="数値テーブルに対して主成分分析を行う",
    inputs=[
        {"name": "samples", "extensions": [".csv"], "datatype": "demo/table-csv"},
        {"name": "labels", "extensions": [".csv"], "datatype": "demo/table-csv"},
    ],
    outputs=[
        {"name": "score", "extension": ".csv", "datatype": "demo/pca-score-table"},
        {
            "name": "report",
            "extension": ".html",
            "datatype": "demo/pca-report-html",
            "auto_insert_to_work_note": True,
            "share_note_with_input": "samples",
            "embed_to_shared_note": True,
        },
    ],
    params={
        "type": "object",
        "properties": {
            "n_components": {
                "type": "integer",
                "title": "主成分数",
                "default": 2,
                "minimum": 1,
            },
        },
    },
)
def main(inputs, outputs, params):
    ...
```

### app が読むもの

- `display_name`
- `description`
- `inputs`
- `outputs`
- slot ごとの `extension(s)` / `datatype`
- output slot ごとの `auto_insert_to_work_note` / `share_note_with_input` / `embed_to_shared_note`
- `params` schema

### params schema

- root は `{"type": "object", "properties": {...}}`
- property type は `string / number / integer / boolean`
- property metadata は `title / description / default / enum / minimum / maximum`
- `required` は MVP では扱わない
- schema が無い callable では有効な param は空とする
- legacy `params=[{"name": ...}]` は使わない

### 現行 scan 条件

現行実装では regex ベースで次の形を検出する。

```python
@integral_block(...)
def main(...):
    ...
```

つまり MVP では:

- decorator 名は `integral_block`
- `@integral_block(...)` の直後に `def ...(` が続く

という構文を前提にする。

## 2. `>` popup

候補一覧では次を表示する。

- 主表示: `display_name`
- 補助表示: `relative/path.py:function`

例:

- `PCA`
- `scripts/pca.py:main`

## 3. block 生成

app は callable 定義から次の block source を作る。

```itg-notes
id: B1
run: scripts/pca.py:main
in:
  samples: null
  labels: null
params: {}
```

package 由来 callable の場合:

```itg-notes
id: B1
run: .packages/image-analysis-pack/scripts/segment_cells.py:main
in:
  image: null
params: {}
```

slot が `.idts` を要求する場合、authoring 時の `in:` には `.idts` manifest path を入れてよい。保存または実行前に、ユーザーファイルを指す `in:` は managed data ID へ正規化する。

1 つの論理 input slot に複数 file / directory を渡したい場合は、params に path list を持たせるのではなく `.idts` dataset input として設計する。script は `extensions=[".idts"]` を宣言し、SDK helper で member files または readable directory を得る。

## 4. input 割当

各 input slot には次を指定できる。

- slot 制約に合う file path 1 つ
- managed file ID 1 つ
- `.idts` slot の場合は既存 dataset ID 1 つ
- `.idts` slot の場合は複数 managed file から新しい dataset を作る
- 同一 note 内の他 block が生成した scratch（note フォルダ内の run 出力）の path 1 つ

`.idts` dataset を新しく作る場合:

1. ユーザーが dataset 名を決める
2. app が選択した managed file から新しい dataset を作る
3. dataset は visible `.idts` として保存される
4. app は dataset に紐づく data-note を system-managed に作る
5. block source の `in:` にはその dataset ID を書く

## 5. output 宣言

- output slot 名は decorator から決まる
- output の保存先 path は block source に持たない。実行のたびに新しい run 連番を採番し、`runs/{seq}/` 配下へ output を書き出す
- block card 上では Inputs / Outputs を section 分離して表示する
- `.idts` 相当（複数 file をまとめた bundle）の output も、実行時点では run フォルダ内の単なる folder として書き出すだけでよい。`.idts` manifest の生成は promote 時に行う
- 実行成功後は、output slot ごとの生成物の対応を run.json に記録する。block source は書き換えない
- block は実行済みかどうかにかかわらず再実行できる。再実行のたびに新しい run が積まれるだけで、過去の run や block source は変化しない
- Undo は縮退する: promote するまで visible 空間には何も生まれないため、生成物を掃除する Undo 機構は不要になる。あるとすれば「run を捨てる（run フォルダを削除・アーカイブする）」程度に留める
- output slot は追加で次を持てる
  - `auto_insert_to_work_note`
  - `share_note_with_input`
  - `embed_to_shared_note`

### 5.1 note projection

- `auto_insert_to_work_note = True` を持つ output は、block 実行成功後に block 直下へ note フォルダ内 path への `![]()` を追記してよい（「note フォルダへの出力 + embed」として実現する）
- `share_note_with_input = "source"` を持つ output は、`source` input が data-note を持つ場合、その data-note を共有先とする
- `embed_to_shared_note = True` を持つ output は、共有先 data-note 末尾へ provenance link と `![]()` を追記してよい
- note への自動反映は append-only とし、古い embed の整理は app ではなくユーザー操作に委ねる
- 実行ログの embed も同様に note フォルダ内 path への参照として反映する

## 6. 実行準備

app は実行前に次を行う。

1. ユーザーファイルを指す input の managed ID を検証する。authoring path が残っている場合は managed data ID へ正規化する
2. scratch（note フォルダ内 path）を指す input はそのまま path として扱う
3. input が `.idts` dataset ID なら runtime 用 directory path に resolve する
4. 新しい run 連番を採番し、`runs/{seq}/` を作る
5. 実行スクリプト（と依存 `.py`）を run フォルダへスナップショットする
6. output slot ごとの出力先 path を run フォルダ配下に確定し、Python に渡す
7. `analysis-args.json` を書く（配置は実装時に確定する）

## 7. analysis-args.json

最小例:

```json
{
  "inputs": {
    "samples": "C:\\Workspace\\.storage\\notes\\{noteId}\\runs\\0001\\score.csv",
    "bundle": "C:\\Workspace\\Data\\bundle.idts"
  },
  "outputs": {
    "score": "C:\\Workspace\\.storage\\notes\\{noteId}\\runs\\0002\\score.csv",
    "reportBundle": "C:\\Workspace\\.storage\\notes\\{noteId}\\runs\\0002\\report"
  },
  "params": {
    "n_components": 2
  }
}
```

### ルール

- 値は絶対パスまたは `null`
- ユーザーファイルの input は current path をそのまま使う
- scratch の input は note フォルダ内 path をそのまま使う
- `.idts` input は `.idts` manifest file path を渡す。Python script は SDK helper で member files や readable directory を得る
- output は run フォルダ配下の path を渡す（bundle 相当は folder path）
- `params` は decorator schema に沿って正規化した note source の object を渡す
- decorator schema に無い param、未対応型 param、schema 外 key は実行 payload から削除する

## 8. 実行

実行方法:

1. workspace root を current working directory にする
2. callable を `relative/path.py:function` から解決する
3. runner が `analysis-args.json` を読む
4. runner が target callable を `inputs`, `outputs`, `params` 引数で呼び出す

### 成功判定

- exit code 0: 成功
- それ以外: 失敗

### 補足

- run フォルダの output は immutable として扱う。中身が空でも成功なら空の結果として確定する
- stdout / stderr は run フォルダ内に残してよい（配置は実装時に確定する）
- 実行失敗時の error text は block UI 上で選択・コピー可能な `<pre><code>` 相当として表示する
- 実行失敗時は対象 `itg-notes` block 直下へ `integral-error` fenced code block として error text を反映してよい。失敗 run も run フォルダに残す（監査・デバッグ用）
- 実行成功後、app は output slot ごとの生成物の対応を run.json に記録する
- promote 時、app は provenance 用に生成元 note path・block ID（note-local）・run 連番・日時を data-note へ記録する（deep link の具体形式は実装時に確定する）
- 再実行は自由に行える。新しい run が積まれるだけで、過去の run や block source は変化しない

## 9. decorator の import 契約

user script は次の import を前提にしてよい。

```python
from integral import integral_block
```

定義場所:

- `.integral-sdk/python/integral/__init__.py`

app は必要に応じてこの package を workspace の `.integral-sdk/python/integral/` へ同期し、runner は `.integral-sdk/python/` を `sys.path` へ追加して import を成立させる。

開発時:

- workspace の `.integral-sdk/python/`
- app は必要に応じて `cwd/.vscode/settings.json` に `python.analysis.extraPaths = ["./.integral-sdk/python"]` を補助設定してよい

packaged app:

- `process.resourcesPath/workspace-template/.integral-sdk/python/integral` を template source として保持し、workspace の `.integral-sdk/python/integral/` へ同期する

external/global script と skill の扱いは `docs/30_設計/32_GlobalPwd解析スクリプトとSkill.md` と `docs/30_設計/55_Package管理.md` を参照。
Electron から Python を呼ぶ仕組みの詳細は `docs/30_設計/35_ElectronからPythonを呼ぶ仕組み.md` を参照。

## 10. source of truth

- source of truth は workspace 上の `.py` file である
- package 由来 script は `.packages/{packageId}/scripts/` へ copy した workspace file を source of truth とする
- rename / move の追従が必要なら、後から workspace path tracking を足す
- user callable は `scripts/` など通常の workspace file として置き、`from integral import ...` は runner が hidden SDK import root を追加して解決する
