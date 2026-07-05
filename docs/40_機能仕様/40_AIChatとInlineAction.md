# AI Chat と Inline Action

> **注記 (2026-07-05)**: scratch/promote 再設計（`docs/30_設計/91_Storageとnoteフォルダ再設計.md`）により本文書の前提は変更予定。本文は再設計実装前の記述である。

## 実装確認

- `src/shared/aiChat.ts`
- `src/main/aiChatService.ts`
- `src/main/aiAgentService.ts`
- `src/main/aiHostCommandService.ts`
- `src/main/workspaceVisualRenderService.ts`
- `src/renderer/AIChatPanel.tsx`
- `src/renderer/AIChatSettingsDialog.tsx`
- `src/renderer/MilkdownEditor.tsx`
- `src/renderer/AiMarkdown.tsx`

## Runtime selection

AI Chat は model ID と credential に応じて runtime を選ぶ。

優先順位:

1. `anthropic/*` + `ANTHROPIC_API_KEY`: direct Anthropic
2. `openai/*` + `OPENAI_API_KEY`: direct OpenAI
3. AI Gateway credential がある場合: AI Gateway
4. `claude-agent/*`: Claude Agent SDK runtime
5. `codex/*`: Codex SDK runtime
6. credential が無い場合: stub

credential 読み取り元:

- `process.env`
- workspace `.env.local`
- workspace `.env`
- 保存済み AI Gateway API key

保存対象は AI Gateway API key と shell executable path である。

`claude-agent/*` と `codex/*` は provider API key を IntegralNotes から渡さず、SDK / CLI 側の local auth を使う。
Codex SDK は `sandboxMode = "read-only"`、`approvalPolicy = "never"`、`networkAccessEnabled = false` で起動し、real workspace の読み書きや host command は IntegralNotes tools 経由に限定する。

## Model catalog

model catalog は live fetch と fallback catalog を持つ。

- direct provider key がある場合は provider の model list を取得する
- AI Gateway の model list を取得する
- 失敗時は fallback catalog を使う
- UI には provider label と catalog source を表示する

## AI transcript

AI Chat history は `userData/ai-chat-history.json` に session として保存する。

message role:

- `user`
- `assistant`
- `tool`

tool trace は assistant diagnostics と、tool role message の両方で確認できる。

assistant diagnostics:

- `modelId`
- `finishReason`
- `stepCount`
- `toolTrace`

AI Markdown renderer は paragraph、list、code、table、inline emphasis/link/code などを軽量描画する。

## Streaming robustness

AI Chat の streaming event は main process から renderer へ送る前に `webContents.isDestroyed()` / `webContents.isCrashed()` を確認する。
送信不能な renderer になった stream では、以降の renderer 向け送信を止める。

Live tool trace 表示は最新 30 件に制限する。
assistant message の diagnostics には実行後の tool trace を残す。


## Workspace tools

AI runtime の typed workspace tools は主に次を持つ。

- `resolveManagedDataByPath`
- `resolveManagedDataById`
- `readWorkspaceImage`
- `renderWorkspaceDocument`
- `writeWorkspaceFile`
- `appendIntegralBlockToNote`
- `runAnalysisBlock`
- `runShellCommand`

`bash-tool` の `writeFile` は preview / overlay 用であり、real workspace save は `writeWorkspaceFile` を使う。

## Managed data resolve tools

`resolveManagedDataById` は `FL-...` / `DTS-...` の managed data ID 用である。
visible folder name や file path を渡さない。

`resolveManagedDataByPath` は visible workspace path 用である。
生成 dataset report の場合、役に立つ path は次のような形になる。

- `<dataset-folder>/<dataset-folder>.idts`
- `<dataset-folder>/00_report.html`

外部 SDK runtime では、ID/path の誤用を tool description と `agentFeedback` で補正する。

## Visual tools

`readWorkspaceImage`:

- real workspace の画像 path を読む
- model へは長辺 512px 程度、120KB 目安の JPEG thumbnail として返す
- `crop` は source image pixel で指定する

`renderWorkspaceDocument`:

- Markdown / HTML / text を hidden BrowserWindow で描画する
- workspace relative `src` / `href` を file URL へ rewrite する
- model へ screenshot thumbnail を返す
- `renderReadiness` に readyState、font、Plotly、svg/canvas/img 実寸などの確認結果を含める
- `crop` は rendered screenshot pixel で指定する

## Host command tool

`runShellCommand` は real host PowerShell を実行する tool である。

input:

- `command`
- `purpose`
- `workingDirectory` optional。workspace root からの relative path のみ
- `timeoutSeconds` optional。default 60、max 300

仕様:

- 実行前に user approval dialog を必ず出す
- user は command を編集できる
- user は reject reason を返せる
- stdout / stderr は実行中 dialog へ stream 表示する
- cancel / timeout では process 停止を試みる
- 実行後は成功 / 失敗 / timeout / cancel に関係なく workspace sync を走らせる
- PowerShell は `-NoProfile -NonInteractive` で起動する
- shell executable path は設定可能。未設定時は `pwsh` を優先し、見つからなければ Windows PowerShell

## Inline Action

Inline Action は `.inline-action/*.md` で定義する。

主な導線:

- `@@`: action picker
- `@@name`: named action direct trigger
- `??`: `@@auto-continue` alias
- `>>`: `@@make-python-block` alias

代表 action:

- `auto-continue`: promptless continuation
- `request`: prompt 必須の Markdown 挿入
- `make-python-block`: Python block 作成
- `amend-python-block`: 既存 Python block 修正
- `ask`: 回答のみ

Inline Action の commit は原則 `insertMarkdownAtCursor` に統一する。
Python block 作成では `createPythonBlockDraft` で draft を作り、最終的に Markdown として挿入する。
旧 inline Python popup 経路では `insertPythonBlock` terminal tool も残る。

## Commit validation

AI commit は保存前に Markdown validator を通す。

対象:

- `insertMarkdownAtCursor`
- `.md` に対する `writeWorkspaceFile`
- renderer 側の最終 editor transaction 後 Markdown

validation error の場合:

- note / file へ反映しない
- tool result として AI に error を返す
- AI は修正して同じ commit tool を再実行する
- validation error が未解消のまま終了した場合、通常完了扱いにしない

`insertMarkdownAtCursor` は ProseMirror plain text ではなく、Markdown source 上の置換 range と現在の note Markdown から candidate Markdown を作る。

## Python block generation guard

AI が新規または変更版 Python block script を作る場合、visible workspace path に保存する。
推奨は `scripts/ai_blocks/`。

禁止 path:

- `.packages`
- `.integral-sdk`
- `.store`
- `.inline-action`
- `.codex`
- `.claude`

package 由来 script を変更したい場合は、`.packages` を直接編集せず、visible path に copy / adapt して新しい block を挿入する。

## External SDK runtime feedback

Claude Agent SDK / Codex SDK など外部 SDK runtime では、tool call loop を JSON response で模倣する。

現行の補正仕様:

- `skill` tool input が `skill` / `name` / `id` でも `skillName` へ正規化する
- tool result に `agentFeedback` を追加し、修正可能な error では retry を促す
- `resolveManagedDataById` not found では ID と visible path の違いを説明する
- path not found / `ENOENT` では list/search/resolve で current path を取り直すよう促す
- Markdown/YAML validation error では同じ persistence tool の再試行を促す
- `runAnalysisBlock` error では error/log details を読んで block 調整または新規 block 作成へ進ませる

## External SDK prompt budget

外部 SDK runtime には prompt size 上限があるため、現行実装は prompt budget を持つ。

- prompt 全体 budget: `EXTERNAL_SDK_PROMPT_CHAR_BUDGET`
- transcript は最新側を優先し、古い message は omitted notice にまとめる
- tool result の巨大な `content` / `data` / `base64Data` / `stdout` / `stderr` は placeholder 化する
- まだ大きい場合は `inputSummary` / `outputSummary` / `agentFeedback` 中心の compact form に落とす
- tool spec description / schema も外部 SDK 向けに compact する
