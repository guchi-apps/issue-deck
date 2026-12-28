# 全体レビュー結果の外部エージェント向けAPI／MCP

**いつ読むか**: 外部のエージェント（Claude Codeなど）から、過去のリリース候補の全体レビュー・統合検証の記録を取得するとき。#4588。

担当の取得・修正・テスト・独立レビューを報告する更新系のツール7つは、リリース候補と修正系列の廃止（#6536）で削除した。残る2つは旧テーブルと一緒に後で削除する。

## 全体像

- REST（`/api/review-agent/tools[/<name>]`）とMCP（`/api/mcp/review-agent`）は、**同じツール定義（`src/lib/review-agent/service.ts`の`callReviewAgentTool`）だけ**を呼ぶ。認可・状態遷移・応答が食い違わない
- 読むのは既存の台帳（`ReleaseVerification`・`ReleaseCandidate`/`Revision`/`Finalization`・`ReleaseFixSeries`など）。何も書かない
- ブラウザのログインは使わない。実行ホスト用の共有シークレット（`PROGRESS_REPORT_SECRET`など）も外へ配らない。**専用トークン**（`ida_…`）で認証する
- 任意SQL・テーブルCRUD・DB資格情報は公開しない。ツールは下表の2つだけ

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

## ツール

| ツール | 範囲 | 内容 |
| --- | --- | --- |
| `list_release_candidates` | read | 候補一覧（新しい順）。`limit`・`cursor`（前の`page.nextCursor`）でページング |
| `get_release_candidate` | read | 候補1件のrevision履歴・現行の全体レビュー（指摘全文・重要度・根拠・推奨対応・確認項目・未確認範囲）・統合検証・検証履歴・継承の根拠・関連修正Issue/PR・担当/停止理由/次の操作 |

### 取得の読み方

- 現行の結果と旧SHAの結果を区別する。履歴の各行の`relation`は`current`（現行revisionの対象）／`stale_sha`（旧SHA。現在の合否に使わない）／`inherited`（公開準備でバンプ前の合格を引き継いだ派生記録。`inheritedFromHeadSha`が元で、`message`に理由。根拠は`inheritance`）
- 現行revisionが適用済みでない候補は`verification: null`と`verificationNotice`を返す（履歴のみ）
- **黙って省略しない**: 指摘・提案は`findingsOffset`/`findingsLimit`でページングし、`total`・`truncated`・`nextOffset`を返す。revision・履歴・修正系列にも件数と`truncated`がある。修正系列の内部確認の詳細は新しい10件だけで、他は`internalIncluded: false`で示す
- 指摘IDは#4559の安定ID（`R-xxxxxx`）。修正Issue側の指摘は内部確認のキー（`F-001`。`status: accepted`は利用者が直さずに受け入れた指摘で、このAPIからは付けられない。#5863）
- **取得はGitHubを呼ばず、何も書かない**（監査にも記録しない）。権限の拒否は`ReviewAgentAuditLog`へ記録する

## 接続（Claude Code）

```bash
claude mcp add --transport http issue-deck-review https://<issue-deckのホスト>/api/mcp/review-agent \
  --header "Authorization: Bearer ida_…"
```

- Streamable HTTPのうちPOSTだけに対応（`GET`は405。SSEなし）。`initialize`・`tools/list`・`tools/call`・`ping`を実装する。依存パッケージは追加していない
- トークンが無効なときはJSON-RPCではなくHTTP 401＋`WWW-Authenticate: Bearer`を返す
- REST: `GET /api/review-agent/tools`で一覧、`POST /api/review-agent/tools/<name>`にJSONの引数を渡す（読み取りのツールも同じ形。副作用なし）

## 既存のAIDE MCPとの関係（調査結果）

AIDEのMCPは別リポジトリ側の公開基盤で、issue-deckの個別API（画像アップロード・開発状況サマリ）を専用の共有鍵で呼ぶ。今回のツールをAIDE経由で出すには、AIDE側にツールの追加と専用トークンの保管が要る。**issue-deck内蔵のMCPを主経路にし、AIDEへの統合は別リポジトリの作業として追跡する**（#4588から起票）。
