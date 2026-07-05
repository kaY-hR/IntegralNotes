# Storage と note フォルダ再設計

## 位置づけ

`90_ManagedFileとSlotIO再設計.md` の後継。ファイル管理・解析出力・promote の新モデルを定義する。
本文書は骨子であり、詳細は実装しながら確定する。経緯は `docs/00_履歴/202607050824_Summary.md` を参照。

未リリースのため旧モデルとの互換は持たない。

## 解こうとしている問題

- 解析生成物が workspace に氾濫し、清書と作業中間物が区別できない
- 出力の命名・配置をユーザーが実行前に決めさせられる（ランダム suffix はその症状）
- 全ファイルを ID/hash 追跡する管理システムが複雑すぎる

## 基本原理

1. **追跡機構の適用範囲 = ユーザーが自由に触れる空間**
   ID/hash/reconcile はユーザーファイル（ノート含む）だけに適用する。解析生成物（scratch）は app しか書かないため path が identity であり、非追跡とする。
2. **清書の単位 = note.md + note フォルダ**
   ノートに embed されたものはノートの一部。embed に promote は不要。
3. **命名・配置の意思決定は promote 時まで遅延する**
   ユーザーが成果物に名前と場所を与えるのは「ノートの外に出す」ときだけ。
4. **promote = copy**
   run フォルダは immutable な記録として残り、promote はそこから visible 空間への copy。identity は promote 時に初めて発行される。

## `.storage` 構成

`.store` は `.storage` に改名する。`.integral` 中間階層は廃止する。

```text
.storage/
  notes/{noteId}/          # note フォルダ（commit 対象）
    <ユーザー自由エリア>    # tray への手動アップロード等
    runs/
      0001/
        run.json           # provenance: blockLocalId, sourceNotePath, slots, 時刻, 実行コード参照
        analysis.py        # 実行時コードスナップショット（依存 .py 含む）
        <outputs...>       # slot 出力・ログ。immutable
  registry/{id}.json       # ユーザーファイルの managed metadata（commit 対象）
  data-notes/{id}.md       # data-note（commit 対象）
  cache/                   # 再構築可能な派生物（gitignore 対象）
```

git 方針は authored / derived で分割する。ignore は `cache/` のみ。

## note フォルダ

- key はノートの managed ID。ノートの rename / move に影響されない
- `runs/{note内連番}/` は write-once。再実行は新しい run を積むだけで、過去 run と user 空間を汚さない
- **閉世界ルール**: note フォルダ内を参照してよいのは所有ノートだけ
  - 他ノートからの参照は保存時 validation で検出し、自ノートフォルダへの copy + path 書き換えを提案する
  - このルールにより、tray 内の rename / delete 時の参照書き換えは所有ノート 1 ファイルのスキャンで済む
- ノートの複製時は note フォルダごと copy し、embed 先を新フォルダへ貼り替える導線を持つ
- ノートの削除時は note フォルダも削除する（他ノート参照は閉世界ルールで存在しない前提）
- scratch はビューア上 read-only とする。編集したければ promote する
- ノート本文へ貼り付けた画像も note フォルダへ保存する（`Data/` 既定は廃止）

## block source の変更

`out:` を廃止する。実行結果と出力の対応は run.json が持ち、block card は最新 run を表示する。

```itg-notes
id: B3
run: scripts/pca.py:main
in:
  samples: FL-7K2M9Q4D
params:
  n_components: 2
```

- `id` は note-local な短い連番（グローバル BLK- は廃止）。note 内一意性のみ保存時に検査する
- `in:` はユーザーファイル = managed ID、scratch = note フォルダ内 path
- out: 重複検査は消滅。代わりに「他ノートフォルダへの embed」を検査する

## 実行フロー（骨子）

1. 新しい run 連番を採番し `runs/{seq}/` を作る
2. 実行スクリプト（と依存 .py）を run フォルダへスナップショットする
3. `analysis-args.json` の outputs には run フォルダ内の絶対 path を渡す（Python / SDK / IPC の契約は無変更）
4. 実行後、run.json に slot → 生成物の対応・ログ・結果を記録する
5. `auto_insert_to_work_note` 出力と実行ログは、note フォルダ内 path への `![]()` として note へ反映する
6. 失敗 run も run フォルダに残る（監査・デバッグ用）

## tray（骨子）

- sidebar view として実装。current note の note フォルダを表示する
- run フォルダは foldable セクション、直下ファイルはフラット表示。最新 run を優先表示し履歴は折りたたむ
- 操作: プレビュー / ノートへ embed / workspace へ promote（D&D・copy）/ 次の解析の input に使う / discard
- 表示ラベルは tray 内相対 path（`runs/0002/plot.png`）。実体 path は補助表示
- `![` / `[` picker は自ノート tray を優先候補にし、選択時のラベルは tray 内相対 path とする

## promote（骨子）

promote は「ノートの外に出す」操作であり、このとき初めて次を行う。

1. visible 空間への copy と命名（ユーザーが名前と場所を決める唯一のタイミング）
2. managed ID の発行・registry 登録
3. data-note の生成。初期本文に生成元（`note.md#B3` / run 連番 / 日時）への provenance link を入れる
4. bundle の場合は `.idts` manifest をこの時点で生成する（manifest は生まれた時から正しい dataPath を持つ）

script の promote: run フォルダ内 .py（依存モジュール込み）を `scripts/` へ copy し、block の `run:` 参照を書き換える導線を持つ。

将来: promote 先に IntegralDB 登録を追加する（IntegralSeries 統一の縫い目）。

## loose block（骨子）

decorator は「UI 契約」（params フォーム・picker・package export）に降格する。

- `run: scripts/foo.py`（関数指定なし・decorator なし）を許可し、run フォルダを出力先として capture 実行する
- `in:` は decorator なしでも block YAML に書けば analysis-args に渡り、provenance に記録される
- コードの昇格梯子: 使い捨て script（loose）→ decorated callable（workspace の道具）→ package export

## data-note

- scratch には作らない（説明はノート本文が担う）
- promote 時に生成する。ユーザー手動 import・dataset 作成時は従来どおり

## relation graph の縮小

- 常駐 index は note↔note リンクのみに縮小する
- block / artifact / dataset-member エッジの全域 index は廃止
- ProcessChainViewer は current note の block YAML + run.json からその場導出する

## GC / アーカイブ（骨子）

- デフォルトは削除でなくアーカイブ
- 世代 GC の不変条件: 所有ノートの markdown から参照されている path は消さない（自ノート 1 ファイルのローカルスキャンで判定）
- plugin が過去 run をレイアウト依存で読む場合がある（gradient-opt 等）ため、自動削除はしない

## 縮小・廃止されるもの

- `visibility` 属性（path 導出の投影であり、非追跡化で不要）
- ランダム suffix 一式（`createDefaultIntegralOutputPathWithRandomSuffix` 等）
- 出力先編集 UI・出力 path validation の大半
- Undo の生成物掃除機構（promote まで visible 空間に何も生まれないため「run を捨てる」に縮退）
- dataset manifest の dataPath 動的書き換え
- data-note の全 managed data への先行生成
- output slot の `share_note_with_input` / `embed_to_shared_note`（実行時に input の data-note へ投影する機構。data-note が promote 時生成になったため成立しない。`autoInsertToWorkNote` は note フォルダ embed として存続）
- `createdByBlockId`（グローバル block ID の廃止に伴い、promote 時に記録する provenance 参照へ置き換え。field 形は実装時に確定）
- scratch を対象とした tracking issue / reconcile

## 未決事項

- run.json スキーマ、run 連番形式
- promote 時に「既存 data-note へ関連付ける」導線（旧 share_note_with_input 相当）を再導入するか
- 清書ノートの `in:` に scratch path が残る場合の「入力ごと promote」導線
- tray の詳細 UI、アーカイブの操作導線
- loose block の in: 注入方式の詳細

## 関連文書

- `docs/00_履歴/202607050824_Summary.md`（決定経緯）
- `docs/00_履歴/202607050824_DocTriage.md`（docs 更新の処遇表）
- `docs/10_要求/00_プロダクト概要.md`
- `docs/20_アーキテクチャ/10_データモデル.md`
- `docs/30_設計/70_ノート画像添付.md`（promote on embed の類型）
