# 装置連携と OptGrad

> **注記 (2026-07-05)**: scratch/promote 再設計（`docs/30_設計/91_Storageとnoteフォルダ再設計.md`）により本文書の前提は変更予定。本文は再設計実装前の記述である。

## 実装確認

- `plugins/shimadzu-lc/integral-plugin.json`
- `plugins/shimadzu-lc/README.md`
- `plugins/shimadzu-lc/docs/LabSolutionsSync.md`
- `src/main/integralWorkspaceService.ts`
- `src/main/shimadzuLcSyncService.ts`
- `plugins/gradient-opt-pack/integral-package.json`
- `plugins/gradient-opt-pack/shared/gradopt_core.py`
- `plugins/gradient-opt-pack/scripts/start_optimization.py`
- `plugins/gradient-opt-pack/scripts/append_lc_result.py`
- `plugins/gradient-opt-pack/scripts/record_selected_gradient.py`
- `plugins/gradient-opt-pack/skills/gradient-optimization/SKILL.md`

## Shimadzu LC plugin

Runtime plugin ID:

- `shimadzu-lc`

Block:

- type: `run-sequence`
- title: `LC Linear Gradient`
- action: `execute`
- action label: `装置操作を実行`

Integral block definition:

- `pluginId = "shimadzu-lc"`
- `blockType = "run-sequence"`
- input slot `method`: `.lcm`
- output slot `raw-result`: `.idts`
- output datatype: `shimadzu-lc/run-result`
- `autoInsertToWorkNote = true`

## Shimadzu LC renderer

Renderer は `renderer/index.html` の iframe で動く。

現行の user-facing 表示:

- `gradient.png` を使った simple gradient editor
- 初期濃度
- グラジエント終濃度
- 初期濃度維持時間
- グラジエント時間
- 最終濃度切替時刻
- 分析終了時刻

入力変更は block params に反映する。

## LabSolutions Sync execution

`shimadzu-lc/run-sequence` は UI と AI の `runAnalysisBlock` から同じ `executeIntegralBlock` pipeline で実行できる。

実行時:

1. LabSolutions Sync setting path を解決する
2. Sync input folder の plugin 生成物を cleanup する
3. batch / method file を生成または配置する
4. `Open.txt` 作成前に batch / method snapshot を output dataset の `input/` に保存する
5. `Open.txt` を作成して Sync に分析開始を通知する
6. 結果 ASCII / raw file を回収する
7. dataset folder に結果 file を保存する

代表 output:

- `00_report.html`: Plotly chromatogram + peak table
- `chromatogram.csv`
- `peaks.csv`
- `result.json`
- `input/test.txt`
- `input/method-template.lcm`
- `raw/`

成功時、work note へ embed する target は dataset manifest ではなく `00_report.html` である。

## Safety

`shimadzu-lc/run-sequence` は LabSolutions Sync 経由で実機 LC を操作し得る。

AI agent は実行可能だが、次の条件を守る。

- ユーザーがその LC trial の実行を明示依頼または明確に承認している場合だけ実行する
- 実行前に trial number、method、gradient、analysis time、output path を確認する
- agent は「実機なので自分では実行できない」とは言わない。実装上は `runAnalysisBlock` で実行可能

## Gradient Optimization Pack

Package:

- id: `gradient-opt-pack`
- version: `0.1.2`
- skill: `gradient-optimization`

Exported Python blocks:

- `.packages/gradient-opt-pack/scripts/start_optimization.py:main`
- `.packages/gradient-opt-pack/scripts/append_lc_result.py:main`
- `.packages/gradient-opt-pack/scripts/record_selected_gradient.py:main`

## OptGrad responsibility split

OptGrad package scripts are execution helpers.

Scripts do:

- trial log を開始 / 更新する
- LC result を正規化する
- objective metrics を計算する
- chromatogram / peak summary を HTML 表示する
- LLM が選定した gradient を state に記録する

Scripts do not:

- 次 gradient を自動決定しない
- package が提案した gradient として扱わない

次 gradient の提案責務は LLM にある。
LLM は観察結果を読み、クロマトグラフィー上の理由を述べて、`record_selected_gradient.py:main` で選定 gradient と rationale を記録する。

## OptGrad workflow

1. `start_optimization.py:main`
   - 初期 gradient を記録する
   - `trials.json` と `next_gradient.json` と summary を出力する
2. pending gradient があれば、Shimadzu LC block に `shimadzu_params_patch` を反映して LC trial を実行する
3. `append_lc_result.py:main`
   - Shimadzu LC `raw-result` dataset を読み、trial result と observation summary を更新する
   - この block は次 gradient を作らない
4. LLM が observation、`trials.json`、summary HTML を読んで次 gradient を決める
5. `record_selected_gradient.py:main`
   - pending trial がなければ新規 pending trial を追加する
   - pending trial があれば更新する
   - `params.rationale` に LLM decision の短い理由を残す

## `next_gradient.json`

`next_gradient.json` は現在の pending trial を表す。

主な field:

- `gradient`: `{time, phi}` points
- `time_prog`: Shimadzu-compatible `{time, Conc}` points
- `analysis_time`
- `shimadzu_params_patch`

`gradient` が空の場合、次 gradient はまだ記録されていない。
その場合は LLM が gradient を選び、Record Selected Gradient block を先に実行する。

## 運用ルール

- completed trial result は保存する。明示的な置換依頼が無い限り新しい output path を使う
- `trials.json` の pending trial と異なる gradient を LC で実行しない
- package block を visible `scripts/ai_blocks/` にコピーして改変しない。package block は `.packages/gradient-opt-pack/scripts/...` として使う
- package script の挙動を変更する必要がある場合は、package source を更新し、package install / reimport の流れで反映する
