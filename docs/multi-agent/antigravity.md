# Gemini（Antigravity CLI）で Issue を実装する

「実装を開始」でローカルホストを選び、Gemini（Antigravity CLI）を選ぶ（#6768）。個人向けの Gemini CLI は提供が終わったため、後継の `agy` を使う（[Google の移行案内](https://github.com/google-gemini/gemini-cli/discussions/28017)）。GitHub Actions の無人実行は対象外。

## ホストの準備

ホストごとに一度だけ行う。

1. DB マイグレーションを適用し、サーバー・poller を更新する。未申告のホストには Gemini を配らない。
2. Antigravity CLI を導入し、poller と同じユーザーで `agy login` を済ませる。`agy login --status` と `gh auth status` を確認する。
3. 端末で一度 `agy` を起動し、初回設定（配色・利用規約・操作データの収集の可否）を本人が選ぶ。済んでいないと、起動したセッションはこの画面で止まり「まだ開始していません」になる。

フックの手作業登録は要らない。ランチャーがセッションごとのディレクトリへ `hooks.json` を作り、`--add-dir` で読ませる。利用者の `~/.gemini` は書き換えない。

## 起動方式と権限

`agy --no-server --mode accept-edits --settings <許可・拒否の規則> --add-dir <フック> --prompt-interactive <指示>` で起動する。

- 作業ツリー内のファイル編集は自動で通る。
- コマンドは、Claude Code 向けの許可規則（`scripts/lib/agent-allowed-tools.sh`）を変換したものと Gemini 用の追加分だけが確認なしで動く。ほかは端末で確認を求める。**この待ちは画面に出ない**ので、動きが止まったら `tmux attach` で確かめる。
- `pkill`・`killall` は拒否する。
- `--dangerously-skip-permissions` は使わない。
- `--mode auto` とサンドボックスは使わない。非特権 user namespace を制限したホスト（Ubuntu 24.04 の既定）では使えず、既定モードに落ちるため。

### 実測した挙動（`agy` 1.6.7）

- 規則の照合は先頭のトークン列の一致。`regex:` を付けても完全一致にはできない。末尾に引数を足されると困る push と `11.local` の解除は、直接許可せず `scripts/agent-own-branch.sh` を通す。
- `;`・`$(…)`・リダイレクトを含むコマンドは、先頭が許可済みでも確認になる。
- `--no-server` を付けないと、フックへ起動元の環境変数が届く保証がない（付けた状態で届くことを確認した）。
- 非対話実行（`-p`）は、許可の無いコマンドが1つあるとそこで打ち切られるので使わない。

## 画面との連携

- 起動とプロセス終了は、既存のランチャーと tmux 監視で報告する。
- Gemini で実装した develop 向け PR のレビューと指摘の修正は、GitHub Actions の Claude が担当する。main へ直接マージする PR のレビューは、ホストで実行する Claude の PR レビューが担当する。
- Gemini のセッションが動いている間は、レビュー指摘を画面から送れない（端末で伝えるか、終了後に依頼する）。
- フックの `SessionStart`・`PreInvocation` で作業中、`Stop`（裏の処理も終わったとき）で入力待ちを報告する。子エージェントの通知は除く。
- 計画と質問は `submit-plan.sh`・`submit-question.sh` で出し、画面から答えられる。
- 新規実行の一括停止・許可に対応する。

## できないこと

- 会話の再開（起こし直すと新しい会話になる）
- 画面からの追加指示、別のAIへの引き継ぎ
- 中断・停滞の自動再開、転記の表示
- 使用量の表示、モデルの指定（CLI の既定モデルで動く）
- 端末の権限確認の検知と、画面からの承認
- 計画レビュー・PRレビュー・公開前点検の実行
- 手作業セッション
- 設定の既定エージェント、親Issueの実行計画での選択

## 通し確認

検証用の Issue を起動し、作業中の表示、計画の提示と承認、テスト、develop 向けの PR、CLI 終了後の表示の順で確かめる。**対話モードでの通し確認は未実施**（初回設定が本人の操作のため）。非対話での実測は、フックの受信と権限規則まで。

[フック仕様](https://antigravity.google/docs/hooks/?tab=cli)・[権限設定](https://antigravity.google/docs/permissions/)
