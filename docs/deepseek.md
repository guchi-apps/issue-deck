# DeepSeekのモデルを使う（#6283）

**いつ読むか**: アプリ内AIでDeepSeekを使う機能を足す・直すとき。DeepSeekへ何を送ってよいかを判断するとき。

## いま使える範囲

設定＞AI・モデルの「アプリ内AI」（通常・推論）で`deepseek-flash`・`deepseek-v4-pro`を選べる。
ローカルの実装セッションとレビューでは、まだ使えない。

## 送ってよいのは公開リポジトリの内容だけ

`src/lib/claude/request.ts`の`callClaudeMessages`は、次を**すべて**満たすときだけDeepSeek APIへ送る。
満たさなければClaude系の既定モデル（通常はHaiku、推論はSonnet）で実行する。

- 機能が`DEEPSEEK_FEATURES`（`src/lib/claude/deepseek.ts`）にある
- 呼び出し元が`repositories`（`owner/repo`）を渡していて、すべて公開リポジトリ。DBの`private`は
  同期時にしか変わらないので、GitHubにも確認する（10分キャッシュ）
- メッセージに画像が無い（添付画像は公開されていない）

`DEEPSEEK_FEATURES`から外しているもの: 利用枠の探り、新規アプリの相談・画像の読み取り（対象
リポジトリが無い）、iOS見本図（構造化出力`output_config.format`にDeepSeekが対応しない）、手作業の
失敗診断（ホストで実行した出力を含む）、全体レビューの判断の推奨。

全体レビューの判断の推奨は、対象リポジトリが公開でも送らない（#6298）。渡す指摘の本文・根拠は、
全体レビューが読んだ連携先の資料（非公開リポジトリを含みうる）を引用することがあり、利用者が過去に
書いた判断理由も含むため。推論の機能はいまどれもDeepSeekへ送らないので、「アプリ内AI（推論）」で
DeepSeekを選んでもClaudeの既定モデルで実行する。

**機能を足すときは、送る内容がすべて公開情報だと言えるかを先に確かめる。** 非公開の設定・メモリ・
共有知識を含むもの（ローカルセッションなど）は、この判定だけでは足りない。

呼び出しに失敗したら（キー未登録を含む）エラーにし、Claudeへは戻さない（Codex経路と同じ扱い）。

## APIキーと料金

- キーは共有トークン画面に`DEEPSEEK_API_KEY`の名前で登録する。再デプロイは要らない
- 単価は`src/lib/ai-model-pricing.ts`。ピーク時間帯は倍額だが、安い側で換算するので表示は概算
- 学習利用・保持期間は、公式の料金・互換APIのページに記載が無い（2026-12時点）

## StatusHub向けのAPI

`GET /api/deepseek/usage?since=<ISO 8601>`（`OPS_API_TOKEN`のBearer）が、残高（DeepSeekの
`/user/balance`）と、`since`以降にissue-deckが記録した呼び出しの概算額を返す。DeepSeekには使用履歴の
APIが無いため、使用額はissue-deckを通った分だけになる。記録は62日残る（他のモデルの行は7日で消える）。
