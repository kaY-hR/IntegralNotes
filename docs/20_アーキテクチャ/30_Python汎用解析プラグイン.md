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
id: BLK-1F8E2D0A
run: scripts/pca.py:main
in:
  samples: FL-7K2M9Q4D
params:
  n_components: 2
out:
  report: /analysis-result/report_ABC.html
```

package 由来:

```itg-notes
run: .packages/image-analysis-pack/scripts/detect_cells.py:main
```

## Execution payload

実行時には `.store/.integral/runtime/{blockId}/analysis-args.json` を生成する。

```json
{
  "inputs": {
    "samples": "C:\\Workspace\\Data\\samples.csv"
  },
  "outputs": {
    "report": "C:\\Workspace\\analysis-result\\report_ABC.html"
  },
  "params": {
    "n_components": 2
  }
}
```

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

- `in:` は保存上 managed data ID を正とする
- path が残っている場合は実行前に managed data ID へ解決する
- file input は current file path
- dataset input は `.idts` manifest path
- source dataset は SDK helper で readable directory へ materialize できる

output:

- 非 `.idts` output は planned file path を Python に渡す
- `.idts` output は planned folder path を Python に渡す
- `.idts` output 成功後、app が `{folderName}.idts` manifest と dataset metadata を作る
- 成功後、block `out:` は generated managed data ID へ更新する

## Execution log

stdout / stderr と runner error は `.store/.integral/runtime/{blockId}` に保存する。
現行実装では visible な HTML execution log も生成し、work note へ `![]()` として append できる。

失敗時も可能な範囲で output metadata を refresh し、ユーザーと AI が原因を追えるよう log target を返す。

## Output projection

output slot metadata に応じて実行後に note を更新する。

- `autoInsertToWorkNote`: work note へ output embed を append
- `shareNoteWithInput`: output の note target を input と共有
- `embedToSharedNote`: 共有先 data-note へ provenance link と output embed を append

append は原則 append-only で、古い embed の整理はユーザー操作または Undo に委ねる。

## 制約

- Python 環境の自動構築はしない
- pip 依存の自動解決はしない
- `required` や複雑な JSON Schema は扱わない
- `.packages` 配下に AI が変更版 script を新規生成する導線は持たない
- package stock が無い場合、workspace import 済み script の実行は成立し得るが、reimport / package skill / runtime plugin は使えない
