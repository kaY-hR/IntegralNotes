# Python 汎用解析プラグイン

## Source of truth

- `src/main/integralWorkspaceService.ts`
- `src/main/packageService.ts`
- `src/shared/integral.ts`
- `src/shared/packages.ts`
- `Notes/.integral-sdk/python/integral`

## 位置づけ

`general-analysis` は workspace の Python callable を IntegralNotes block として扱う built-in plugin である。
block schema 自体は特例にせず、`plugin = "general-analysis"` と `block-type = "relative/path.py:function"` を使う。

## Callable source

現行実装が候補に出す Python callable は次の 3 種類である。

1. workspace 内の visible `.py`
2. package `exports.pythonBlocks` に載った callable
3. IntegralNotes global script stock の callable

実行時 source of truth は workspace 内の `.py` である。
package / global script stock は stock / template として扱い、使うときに workspace へ copy する。

## Discovery

discovery は `@integral_block(...)` の直後に `def function_name(` が続く形を scan する。

decorator から読む情報:

- `display_name`
- `description`
- `inputs`
- `outputs`
- `params`

slot は string shorthand と object form を扱う。
`params` は Python literal の JSON Schema subset とし、TypeScript 側では `IntegralParamsSchema` に正規化する。

## Package / Global stock

package 由来 Python block:

- global package stock: `%LocalAppData%/IntegralNotes/packages/{packageId}`
- workspace import: `.packages/{packageId}`
- manifest: `integral-package.json`
- export: `exports.pythonBlocks = ["scripts/foo.py:main"]`

選択または AI tool 経由で必要になった場合、app は package stock から workspace へ次を copy する。

- `integral-package.json`
- `scripts/`
- `shared/`

copy しないもの:

- `runtime-plugins/`
- `skills/`

Global script stock 由来 callable は、target path を `scripts/{relativePath}` として候補化する。
未 import の候補を選択した場合、workspace `scripts/` 配下へ copy してから block を挿入する。

## Block source

canonical source:

```itg-notes
id: B3
run: scripts/pca.py:main
in:
  samples: FL-7K2M9Q4D
params:
  n_components: 2
```

package 由来:

```itg-notes
run: .packages/image-analysis-pack/scripts/detect_cells.py:main
```

## Loose block（骨子）

decorator は「UI 契約」（params フォーム、picker、package export のための再利用道具登録）に降格する。decorator の無い `.py` も loose block として block source から直接実行できる。

```itg-notes
id: B4
run: scripts/quick_plot.py
params:
  bins: 20
```

- 関数指定なし・decorator なしの `run: scripts/foo.py` を許可し、run フォルダを出力先とした capture 実行を行う
- `in:` は decorator なしでも block YAML に書けば analysis-args に渡り、run.json の provenance に記録される。注入方式の詳細は実装時に確定する
- コードの昇格梯子: 使い捨て script（loose）→ decorated callable（params フォーム等を持つ再利用道具）→ package export

## Execution payload

実行時には analysis-args.json を生成し、Python callable / runner へ渡す。生成場所・命名は実装詳細であり実装時に確定するが、契約自体（inputs / outputs / params を絶対 path で渡す）は無変更である。

```json
{
  "inputs": {
    "samples": "C:\\Workspace\\samples.csv"
  },
  "outputs": {
    "report": "C:\\Workspace\\.storage\\notes\\N1\\runs\\0002\\report.html"
  },
  "params": {
    "n_components": 2
  }
}
```

outputs には新しく採番した run フォルダ（`runs/{seq}/`）内の絶対 path を渡す。ランダム suffix 付与や出力先の事前確定は行わない。実行スクリプト自身（と依存 .py）も同じ run フォルダへスナップショットされる。

Python runner は次を引数に受け取る。

- callable script absolute path
- function name
- `analysis-args.json` path
- workspace Python SDK import root

Python process の cwd は workspace root である。

## SDK

workspace には `.integral-sdk/python/integral/` が system-managed path として同期される。
runner は `.integral-sdk/python` を import path に追加する。

`.packages/{packageId}/scripts/*.py` を実行する場合、`.packages/{packageId}/shared` があれば `sys.path` に追加する。
このため package Python block が使う helper は `shared/` または `scripts/` subtree に置く。

## Input / Output

input:

- `in:` は managed data ID（ユーザーファイル）または note フォルダ内 scratch path を持てる
- managed data ID は実行前に絶対 path へ解決する
- file input は current file path
- dataset input は `.idts` manifest path
- source dataset は SDK helper で readable directory へ materialize できる

output:

- output はすべて新しい run フォルダ内の絶対 path として Python に渡す。`.idts` かどうかによる出力先の事前分岐（folder path の確定など）は行わない
- 実行後、run.json が slot → 生成物の対応を記録する。block source に `out:` は書かず、managed data ID への更新も行わない
- `.idts` manifest と dataset metadata の生成は promote 時に行う（scratch の間は生成しない）

## Execution log

stdout / stderr と runner error は run フォルダ内に保存する（正確な配置は実装時に確定）。
現行実装では HTML execution log も生成し、note フォルダ内 path への `![]()` として note へ append できる。

失敗時も可能な範囲で output metadata を refresh し、ユーザーと AI が原因を追えるよう log target を返す。

## Output projection

output slot metadata に応じて実行後に note を更新する。

- `autoInsertToWorkNote`: 出力先の run フォルダ内 path への `![]()` embed を、block を含む note へ append する
- 実行ログ（execution log）も同様に、run フォルダ内 path への embed として note へ append する

embed は note フォルダ内 path を指してよく、promote は不要である。append は原則 append-only で、古い embed の整理はユーザー操作に委ねる。

## 制約

- Python 環境の自動構築はしない
- pip 依存の自動解決はしない
- `required` や複雑な JSON Schema は扱わない
- `.packages` 配下に AI が変更版 script を新規生成する導線は持たない
- package stock が無い場合、workspace import 済み script の実行は成立し得るが、reimport / package skill / runtime plugin は使えない
