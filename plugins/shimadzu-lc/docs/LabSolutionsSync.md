# LabSolutions Sync 連携

## 目的

`shimadzu-lc` plugin は、LabSolutions Sync が監視する folder に batch / method / trigger file を配置し、LC 分析結果を IntegralNotes の dataset として保存する。

## 実行経路

1. `Setting.xml` を読み、`instrument-no` に一致する `InputFolder` と `CompletedFolder` を取得する。
   - `sync-setting-xml-path` parameter があればそれを使う。
   - parameter が無ければ `LabSolSyncSettingPath` 環境変数を使う。
   - 環境変数も無ければ `C:\ProgramData\Shimadzu\LabSolutionsSync\Setting\Setting.xml` を使う。
2. Sync input folder の `test.txt` / `method-template.lcm` / `Open.txt` だけを削除する。旧名の `test.lcm` も残存時は削除する。
3. `SyncTemplates/batch-template.txt` から `test.txt` を生成する。
   - renderer の `time-prog` を `LCタイムプログラム` 列に反映する。
   - `wash-time-minutes` が 0 より大きい場合、末尾に洗浄濃度を追加する。
   - `equilibration-time-minutes` が 0 より大きい場合、Vial# `-1` の平衡化行を追加する。
4. method input があればそれを `method-template.lcm` としてコピーする。無ければ `SyncTemplates/method-template.lcm` を使う。
5. `Open.txt` 作成前に、生成した `test.txt` と `method-template.lcm` を output dataset の `input/` に snapshot として保存する。
6. `Open.txt` を作成して Sync に分析開始を通知する。
7. `CompletedFolder` 配下の最新日付 folder から、実行開始後に更新された `ASCIIData*.txt` をポーリングする。
8. `ASCIIData*.txt` の `[LC Chromatogram(...)]` と `[Peak Table(...)]` を抽出する。
9. output dataset folder に次を保存する。
   - `00_report.html`: Plotly chromatogram + peak table
   - `chromatogram.csv`
   - `peaks.csv`
   - `result.json`
   - `input/test.txt`: `Open.txt` 作成前に保存した batch snapshot
   - `input/method-template.lcm`: `Open.txt` 作成前に保存した method snapshot
   - `raw/`: ASCIIData が出た folder の copy

## Block 出力

- output slot は `raw-result`。
- 出力形式は `.idts` dataset。
- datatype は `shimadzu-lc/run-result`。
- 実行成功時、dataset 内の `00_report.html` を作業 note に embed として自動追記する。
- block の output reference は dataset ID のまま保持し、raw ASCII / input snapshot / CSV / JSON も dataset 内に残す。

## パラメータ

renderer が主に使う parameter:

- `time-prog`: `{ time, Conc }[]`
- `analysis-time`: 分析終了時間 min
  - renderer 編集中は `time-prog` との大小関係を自動補正しない。
  - 実行時に `analysis-time` が最終グラジエント時刻より短い場合はエラーにする。
- `initial-conc`, `final-conc`, `initial-hold-time`, `gradient-time`, `final-switch-time`
  - renderer 表示値の保持用。実行時の LC タイムプログラムは `time-prog` から生成する。

手動 YAML 編集で指定できる parameter:

- `instrument-no`: default `1`
- `sync-setting-xml-path`: `Setting.xml` path を明示上書きする場合に指定する。未指定時は `LabSolSyncSettingPath` 環境変数、さらに無ければ `C:\ProgramData\Shimadzu\LabSolutionsSync\Setting\Setting.xml`
- `batch-template-path`: batch template を上書きしたい場合
- `method-template-path`: method input が無い場合の method template を上書きしたい場合
- `wash-concentration`: default `95`
- `wash-time-minutes`: default `0`
- `equilibration-time-minutes`: default `0`
- `timeout-seconds`: default `600`
  - 実際の待機上限は `max(timeout-seconds, analysis-time + wash-time-minutes + equilibration-time-minutes + 10分)`。
  - 長い分析では固定10分で timeout しないよう、LC実行時間に10分のバッファを足す。
- `polling-interval-seconds`: default `5`

## LabSyncDummy 切り替え

`LabSyncDummy` は LabSolutions Sync 互換の folder IO dummy として動く。
`shimadzu-lc` plugin 側では dummy 固有 API を呼ばず、`Setting.xml` の解決先だけを `LabSolSyncSettingPath` 環境変数で切り替える。

- 実機: `C:\ProgramData\Shimadzu\LabSolutionsSync\Setting\Setting.xml`
- dummy: `%LOCALAPPDATA%\LabSyncDummy\profiles\default\Setting.xml`

`C:\Users\shimadzu\Desktop\_Root\30_MD\LabSyncDummy\scripts\switch-to-dummy.bat` または dummy profile 内の `switch-to-dummy.bat` で `LabSolSyncSettingPath` を dummy 側へ切り替えられる。
`setx` で設定した環境変数は実行中プロセスには反映されないため、切り替え後は IntegralNotes を再起動してから測定 block を実行する。

## 安全方針

- `CompletedFolder` は削除しない。
- `InputFolder` でも削除対象は plugin が生成する `test.txt` / `method-template.lcm` / `Open.txt` のみに限定する。旧名 `test.lcm` は互換 cleanup のみで扱う。
- LabSolutions Sync が input file を処理中に移動 / 削除しても結果保存できるよう、dataset の `input/` には `Open.txt` 作成前に実行前 snapshot を保存する。
- 古い `ASCIIData*.txt` は実行開始時刻より前の更新であれば無視する。
