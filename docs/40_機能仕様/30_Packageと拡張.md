# Package と拡張

## 実装確認

- `src/shared/packages.ts`
- `src/shared/plugins.ts`
- `src/shared/extensions.ts`
- `src/main/packageService.ts`
- `src/main/pluginRegistry.ts`
- `src/main/extensionManagementService.ts`
- `src/main/integralWorkspaceService.ts`
- `src/renderer/ExtensionsManagerView.tsx`
- `src/renderer/MilkdownEditor.tsx`

## Global extension root

IntegralNotes 管理の user-wide 拡張資産は `%LocalAppData%/IntegralNotes` 配下に置く。

```text
%LocalAppData%/IntegralNotes/
  global/
    skills/
    scripts/
  runtime-plugins/
  packages/
```

Electron `userData` は app settings、AI Chat settings/history、logs、workspace state など app 状態に使い、package / global script / global skill の root には使わない。

## Package manifest

Package は `integral-package.json` を持つ。

必須 field:

- `apiVersion: "1"`
- `id`
- `displayName`
- `version`
- `exports`

`exports`:

- `pythonBlocks`: `scripts/foo.py:function` 形式だけを受け付ける
- `runtimePlugins`: package relative path
- `skills`: package relative path

package ID と export path は安全な relative path として validation する。

## Package import

package Python block を使う場合、workspace `.packages/{packageId}` へ import する。

copy 対象:

- `integral-package.json`
- `scripts/`
- `shared/`

copy しないもの:

- `runtime-plugins/`
- `skills/`

`.packages/{packageId}/integral-package.json` が workspace import 済みの印である。

既存 import がある場合は自動上書きしない。
UI または AI tool 経由で再 import が必要な場合、確認後に上書きする。

## Package Python block alias

canonical block は次である。

```yaml
run: .packages/gradient-opt-pack/scripts/start_optimization.py:main
```

ただし実装は次のような alias を canonical definition へ解決する。

- `gradient-opt-pack/scripts/start_optimization.py:main`
- `gradient-opt-pack/start_optimization.py:main`
- `gradient-opt-pack/start_optimization:main`
- `scripts/start_optimization.py:main`
- `start_optimization.py:main`
- `start_optimization:main`

この救済は package ID と exported Python block catalog が一致する場合だけ行う。

## Global script stock

Global script stock は `%LocalAppData%/IntegralNotes/global/scripts` 配下の `.py` である。

仕様:

- `@integral_block` callable を scan して block picker 候補に出す
- target workspace path は `scripts/{relativePath}`
- 未 import の stock 候補を選ぶと workspace `scripts/` 配下へ copy する
- copy 後は workspace `.py` が source of truth になる
- standalone script に永続的な import 元 link は持たない

## Runtime plugin

standalone runtime plugin:

- `%LocalAppData%/IntegralNotes/runtime-plugins/{pluginId}`
- standalone plugin uninstall の対象

package 由来 runtime plugin:

- `%LocalAppData%/IntegralNotes/packages/{packageId}/...`
- package manifest の `exports.runtimePlugins` に載った root だけを読む
- uninstall は package 単位。standalone plugin uninstall では拒否する

## Extensions tab

Extensions は Activity Bar から main workspace tab として開く。

表示対象:

- workspace skill
- workspace script
- global skill
- global script
- standalone runtime plugin
- package

Package child component は package 行の child として read-only 表示する。
package child ごとの import / delete は行わず、package 行で import / reimport / remove import / uninstall を扱う。

## 操作

- Install Package: folder / zip から global package stock へ install
- Import Package: global stock から workspace `.packages/{packageId}` へ copy
- Reimport Package: workspace import を global stock で上書き
- Remove Import: workspace `.packages/{packageId}` を削除
- Uninstall Package: global package stock を削除
- Import Script: global script stock を workspace `scripts/` へ copy
- Stock on Global: workspace script / skill を global stock へ copy
- Delete: standalone workspace/global skill/script を削除

破壊的操作や上書きは確認を出す。

## Skills

AI runtime が読む skill root:

1. workspace `.codex/skills`
2. workspace `Notes/.codex/skills`
3. `%LocalAppData%/IntegralNotes/global/skills`
4. package `exports.skills`

Codex 本体の global skill `%UserProfile%/.codex/skills` は IntegralNotes AI runtime へ渡さない。
