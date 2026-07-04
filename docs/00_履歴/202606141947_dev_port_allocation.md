# 2026-06-14 dev port分散

## ユーザー発言の要旨

- TeamStudio / IntegralNotes / GradOptChart / IntegralLake などのElectron + Viteアプリで、dev portが衝突しないように適当に散らしてほしい。
- repo内をgrepして、portに依存している箇所が残っていないか確認すること。

## 実施内容

- `IntegralNotes/main_ws` の静的dev portを `5243` に整理した。
- `package.json` の旧 `dev:electron` URL、`vite.config.ts` の `server.port`、`src/dev/dev-local-config.cjs` の `DEFAULT_DEV_PORT` を `5243` に更新した。
- README / Playwright MCP設計文書のport reuse説明を、固定 `5173` 前提から local dev config の固定port前提へ更新した。
- 現ローカル `.integralnotes-dev.local.json` も既に `devPort: 5243` であることを確認した。

## 確認

- `rg "5173|5273|5243|5341|5361|5381|VITE_DEV_SERVER_URL|wait-on|strictPort"` で実行経路のport参照を確認した。
- `main_ws` の実行経路は `5243` または local dev runtime 経由になっている。