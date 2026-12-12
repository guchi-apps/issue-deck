# IssueDeck Chat（撤去済み）

**いつ読むか**: `src/lib/chat/`・`CHAT_TURN`が何なのか、チャットやSlack起案を戻したい・消し切りたいとき。

## 撤去したもの

| もの | 撤去 |
| --- | --- |
| アプリ内のチャット画面と`/api/chat`（#3975） | #4743（[リモートセッション](remote-session.md)に置き換え） |
| Slackの`#アプリissue起案`からの起案（#4454・#4527。`src/lib/slack/`・`src/app/api/slack/`） | #6224 |
| 意図解釈・調査・確認カード（`src/lib/chat/`の大半、調査用のMCPブリッジ`scripts/lib/chat-tool-bridge.mjs`と`/api/dispatch/chat-turn/tool`） | #6224 |
| 親子Issueの共通起案（#4537。`src/lib/epic-draft/`） | #6224 |
| DBのテーブル（`ChatConversation`・`ChatMessage`・`ChatRun`・`SlackIntakeRequest`・`SlackProcessedEvent`） | #6231（マイグレーション`20261212210000_drop_chat_and_slack_intake`。中の記録も消えた） |

**理由**: チャット画面の廃止後、これらを使う入口はSlack起案だけになっていた。そのSlack起案は使われなくなり、
起票経路へ公開情報の点検を足す作業（#6214）で作り込むより廃止する判断になった。残しても
使われないコードの保守と、外から叩ける受け口（`/api/slack/*`）が増えるだけになる。

同じ機能を戻すときは、上の撤去PRより前の履歴から設計文書（`docs/slack-intake.md`・`docs/epic-draft.md`・
このファイル）とコードを参照する。親子Issueと実行計画の登録そのもの（[execution-plan.md](execution-plan.md)・
[parent-run.md](parent-run.md)）は残っている。

## 残したもの

- **`CHAT_TURN`ジョブの受け渡し**（`src/lib/chat/codex-turn-common.ts`・`codex-turn-report.ts`・
  `/api/dispatch/chat-turn`・`scripts/run-chat-codex.sh`）。アプリ内AIをCodex CLIで動かす経路
  （[app-ai-codex.md](app-ai-codex.md)。#5067）が同じジョブを使っているため。名前の`chat`は名残で、
  改名はホスト側のpollerと揃える必要があるのでしていない
- **AI使用量の機能キー`chat_investigation`**。過去の利用実績を表示するため

`ChatRun`はアプリ内AIの`AppAiCodexRun`とは別のテーブルで、削除しても`CHAT_TURN`の受け渡しには影響しない。
