# 全体レビュー結果の外部エージェント向けAPI／MCP

**いつ読むか**: 外部のエージェント（Claude Codeなど）へissue-deckの記録を公開する入口（専用トークン・REST・MCP）を触るとき。#4588。

**いま公開しているツールは無い。** 修正の担当・報告を扱うツール7つは#6536、候補を読む`list_release_candidates`・
`get_release_candidate`は#6550で、リリース候補の廃止にあわせて削除した。認証とREST・MCPの入口だけが残っている。

## 全体像

- REST（`/api/review-agent/tools[/<name>]`）とMCP（`/api/mcp/review-agent`）は、同じツール定義（`src/lib/review-agent/service.ts`の`callReviewAgentTool`）を呼ぶ
- ブラウザのログインは使わない。実行ホスト用の共有シークレット（`PROGRESS_REPORT_SECRET`など）も外へ配らない。**専用トークン**（`ida_…`）で認証する
- ツールを足すときは`TOOLS`へ定義を加える。任意SQL・テーブルCRUD・DB資格情報は公開しない

## 認証

`Authorization: Bearer ida_…`。トークンは設定＞フリート運用の「外部エージェント用トークン」で発行する（`POST /api/settings/review-agent-tokens`。ログイン済みの利用者本人だけ）。

| 項目 | 内容 |
| --- | --- |
| 値の保存 | SHA-256のハッシュだけ。発行時の1回しか表示しない |
| 利用者 | 発行した利用者に結び付く。**許可するrepositoryは発行者が連携しているものだけ**で、使うたびに連携が残っているかを再確認する（外れていれば`404 repository_not_found`） |
| repository | 許可リスト（1〜50件）。全許可は無い。リスト外は`403 repository_not_allowed`。画面ではissue-deckが管理するrepositoryから選択し、発行後も「許可repositoryを編集」（`PATCH /api/settings/review-agent-tokens`）で値を変えずに追加・削除できる（失効・期限切れは不可。新たに加えるものだけ連携を確認し、残すものは照合しない）。変更は`ReviewAgentAuditLog`へ1repositoryにつき1行（`token_repo_add`／`token_repo_remove`）残る |
| 操作範囲 | `read`（取得）・`write`（担当の取得/解放・一時停止・テストと独立レビューの報告）・`resume`（一時停止の再開）。足りなければ`403 scope_not_allowed` |
| 期限・失効 | 1〜365日。失効・期限切れは`401`（`token_revoked`・`token_expired`）＋`WWW-Authenticate` |
| 期限の予告と更新手順（#5639） | 期限の14日前から、発行した利用者へPush通知（種類「外部エージェント用トークンの期限」。通知設定でOFF可）を1トークンにつき1度送る（`src/lib/review-agent/expiry-notice.ts`。サブPCのpollerが叩く`auto-repair-sweep`が実行する）。**自動更新はしない**。更新は、設定＞フリート運用で同じ名前・操作範囲・repositoryの新トークンを発行し、利用側（AIDEのissue-deck MCP設定）の`ida_…`を差し替え、`list_release_candidates`が返ることを確かめてから古いトークンを失効させる。長さは1〜365日で、通知を前提に既定は長め（90日以上）を勧める |
| 本番マージ・公開 | **どの範囲にも含まない**。この経路の再開・報告で本番マージ・公開の承認を代替しない |

## 接続（Claude Code）

```bash
claude mcp add --transport http issue-deck-review https://<issue-deckのホスト>/api/mcp/review-agent \
  --header "Authorization: Bearer ida_…"
```

- Streamable HTTPのうちPOSTだけに対応（`GET`は405。SSEなし）。`initialize`・`tools/list`・`tools/call`・`ping`を実装する。依存パッケージは追加していない
- トークンが無効なときはJSON-RPCではなくHTTP 401＋`WWW-Authenticate: Bearer`を返す
- REST: `GET /api/review-agent/tools`で一覧、`POST /api/review-agent/tools/<name>`にJSONの引数を渡す（読み取りのツールも同じ形。副作用なし）
