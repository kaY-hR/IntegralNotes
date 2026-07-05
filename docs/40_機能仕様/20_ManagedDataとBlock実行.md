# Managed Data と Block 実行

> **注記 (2026-07-05)**: scratch/promote 再設計（`docs/30_設計/91_Storageとnoteフォルダ再設計.md`）により本文書の前提は変更予定。本文は再設計実装前の記述である。

## 実装確認

- `src/shared/integral.ts`
- `src/shared/integralBlockMarkdown.ts`
- `src/main/integralWorkspaceService.ts`
- `src/main/workspaceService.ts`
- `src/renderer/IntegralAssetDialogs.tsx`
- `src/renderer/ManagedDataTrackingDialog.tsx`
- `src/renderer/WorkspaceFileViewer.tsx`
- `src/renderer/workspaceEmbedFeature.tsx`

## Managed data catalog

Asset catalog は `IntegralWorkspaceService.listAssetCatalog()` が返す。

含まれるもの:

- `managedFiles`
- `datasets`
- `blockTypes`

catalog refresh は workspace sync、block 実行、package import、AI tool による workspace mutation などの後に行う。

## 自動登録

workspace sync 時に通常 file / directory を managed file として登録できる。

除外される代表 path:

- `.git`
- `.store`
- `.integral-sdk`
- `.inline-action`
- `.packages`
- `.vscode`
- `node_modules`
- `dist`
- `out`
- `coverage`

`.packages` は hidden 表示 ON の file tree では表示され得るが、managed file 自動登録と通常 search からは除外する。

## Dataset 作成

Dataset は `.idts` manifest を持つ managed data である。

作成導線:

- managed file ID 群から作る
- workspace entry 群から作る
- file dialog で外部 file を選んで import し、manifest 保存先を選ぶ

作成時の仕様:

- `datasetId` は `DTS-...`
- manifest は workspace 内 `.idts` として保存する
- `memberIds` に構成 managed file ID を持つ
- `noteTargetId` は既定で dataset ID
- data-note 初期本文は構成 file / folder への Markdown link を持つ

## Output path default

`createDefaultIntegralOutputPathWithRandomSuffix()` が初期 output path を作る。

非 `.idts` output:

- root: `/Data`
- file name: `slotName_ABC.ext`
- suffix は英数字 3 文字

`.idts` output:

- root: app setting の `analysisResultDirectory`
- folder name: `{analysisDisplayName}_{yyyyMMddHHmm}_{ABC}`
- Python へは output folder path を渡す
- 成功後、folder 内に `{folderName}.idts` manifest を作る

## Block execution result

`executeBlock()` の戻り値には次を含む。

- updated block
- status
- startedAt / finishedAt
- summary
- createdDatasets
- executionLogMarkdownTarget
- updatedReferenceFiles
- workNoteMarkdownToAppend

renderer は成功時、updated block source を note に反映し、必要なら work note へ log / output embed を append する。

## Python execution log

Python block 実行では `.store/.integral/runtime/{blockId}/analysis-args.json` を作る。
stdout / stderr は runtime dir に保存し、visible HTML log も作れる。

失敗時:

- stderr / stdout / runner error を優先して summary を作る
- visible log target を返し、note に embed できる
- output が部分生成された場合も metadata refresh を試みる

## Output projection

slot metadata により note へ追記する。

- `autoInsertToWorkNote`: work note へ output embed
- `shareNoteWithInput`: output が input の data-note target を共有
- `embedToSharedNote`: 共有先 data-note へ provenance link と output embed

`updatedReferenceFiles` に入った data-note / note が開かれている場合、renderer は非 dirty tab を再読込する。

## Undo

Undo は実行済み output を整理する。

対象:

- block output と一致し、`createdByBlockId` が対象 block ID の generated managed data
- generated file / dataset folder
- metadata JSON
- data-note
- Markdown link / embed reference

Undo は user-facing workspace file を無差別削除しない。
対象 output path を collapse し、nested path の二重削除を避ける。

## Viewer resolution

workspace file を開く場合:

1. `.idts` は special document として dataset / data-note を解決する
2. 拡張子に一致する plugin viewer があれば plugin viewer
3. built-in HTML / image / text viewer
4. text と読める未登録拡張子は text viewer
5. それ以外は unsupported / external app 導線

embed preview でも同じ考え方を使う。
`.idts` embed の別タブ表示は manifest raw text ではなく data-note tab を開く。

## Tracking issue

managed data tracking issue は次を持つ。

- `missing`
- `relink`

ユーザーは issue に対して remove / relink を選べる。
missing を remove した場合、metadata と data-note を整理する。
relink では selected path が workspace 内かつ representation と合うかを確認する。
