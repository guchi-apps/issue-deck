# Gemini（Antigravity CLI）で Issue を実装する

「実装を開始」でローカルホストを選び、エージェント「Gemini」を選ぶ（#6768。表示名は#6826で「Gemini」だけにした）。個人向けの Gemini CLI は提供が終わったため、後継の `agy` を使う（[Google の移行案内](https://github.com/google-gemini/gemini-cli/discussions/28017)）。GitHub Actions の無人実行は対象外。

## モデルの指定（#6826）

「実装を開始」と次枠実行の予約で、`おまかせ`・`Gemini Helium`・`Gemini Hydrogen` を選べる。`おまかせ` はIssueの内容から2つのどちらかに決める（#6863）。

- `agy` のモデル ID はエフォートを末尾に含む（`agy models`）。画面からは `-medium` の ID を受け取り、エフォートの指定（`ISSUE_DECK_EFFORT`、#6863）があれば末尾を差し替える
- 経路は `DispatchJob.geminiModel` → poller の `ISSUE_DECK_GEMINI_MODEL` → `agent_cli_build_gemini_args` の `--model`
- 一覧の正は `src/lib/app-settings.ts` の `GEMINI_MODEL_VALUES`。CLI 側で名前が変わったら、`scripts/subpc-dispatch-poller.sh` の許可リストと合わせて直す
- poller が古いホストでは、選んでも CLI の既定モデルで起動する（画面の「更新して再起動」で反映する）

## ホストの準備

ホストごとに一度だけ行う。

1. DB マイグレーションを適用し、サーバー・poller を更新する。未申告のホストには Gemini を配らない。
2. Antigravity CLI を導入し、poller と同じユーザーで `agy login` を済ませる。`agy login --status` と `gh auth status` を確認する。
3. 端末で一度 `agy` を起動し、初回設定（配色・利用規約・操作データの収集の可否）を本人が選ぶ。済んでいないと、起動したセッションはこの画面で止まり「まだ開始していません」になる。

### フォルダの信頼確認（#6876）

`agy` は起動直後に `Do you trust the contents of this project?` を出し、答えるまで指示もフックも動かない。記録は `~/.gemini/antigravity-cli/settings.json` の `trustedWorkspaces` へ worktree のパス単位で残るため、何もしないと Issue ごとに止まる。

- ランチャーは、**人が本体チェックアウトを信頼した記録があるリポジトリに限り**、その worktree を `--settings` の `trustedWorkspaces` で渡す。効くのはそのセッションだけで、利用者の設定ファイルには書かない（1.6.7 で確認。渡すと確認が出ず、渡さないと出る）。
- 記録として読むのは、Claude Code の `~/.claude.json`（`hasTrustDialogAccepted`）と上の `trustedWorkspaces`。読めない・見つからないときは引き継がず、端末で人が答える（`scripts/lib/claude-trust.sh` の `claude_trust_is_confirmed`）。
- 記録が無いリポジトリでは、本体チェックアウトで `agy` か `claude` を一度起動して答える。

フックの手作業登録は要らない。ランチャーがセッションごとのディレクトリへ `hooks.json` を作り、`--add-dir` で読ませる。利用者の `~/.gemini` は書き換えない。

## 起動方式と権限

`agy --no-server --mode accept-edits --settings <許可・拒否の規則と信頼済みの worktree> --add-dir <フック> --prompt-interactive <指示>` で起動する。

- 作業ツリー内のファイル編集は自動で通る。
- コマンドは、Claude Code 向けの許可規則（`scripts/lib/agent-allowed-tools.sh`）を変換したものと Gemini 用の追加分だけが確認なしで動く。ほかは端末で確認を求める。この待ちは画面に確認待ちとして出るので、`tmux attach` して端末で答える（下記「端末の許可待ち」）。
- `pkill`・`killall` は拒否する。
- `--dangerously-skip-permissions` は使わない。
- `--mode auto` とサンドボックスは使わない。非特権 user namespace を制限したホスト（Ubuntu 24.04 の既定）では使えず、既定モードに落ちるため。

### Gitの調査と定型操作

`git grep`・`git blame`・`git ls-tree`は直接許可せず、起動指示に示されるissue-deck本体の絶対パスの `scripts/agent-git-read.py` を使う。例えば `agent-git-read.py grep -n <検索語>`、`agent-git-read.py blame <ファイル>`、`agent-git-read.py ls-tree -r --name-only HEAD` とする。許可するオプションはスクリプト内の一覧に限り、それ以外は拒否する。外部プログラムを起動する `git grep -O` や、作業ツリー外のファイルを指定する引数は通さない。必要なオプションが一覧にないときは通常のGitコマンドで確認を受ける。

定型操作として以下を許可する（#6867）。

- **絶対パスの専用スクリプト（`agent_gemini_allowed_tools`）**: `scripts/fetch-issue-images.sh`（画像の取得）・`scripts/lib/issue-artifact.sh`（見た目案の登録）・`scripts/agent-file-type.py`（ファイル種別の確認）。作業ツリー側の相対パスは許可しない。
- **`file` は直接許可しない**: `-C`（ファイル書き込み）・`-m`（任意マジックファイル）・`-f`（ファイルリスト読み込み）・`-S`（サンドボックス無効化）や作業ツリー外の秘密ファイル指定を通してしまうため、`agent-file-type.py` でオプション（`-b`・`-i`・`--mime`・`--mime-type`・`--mime-encoding`・`--extension`・`-k`・`-N` 等）と対象パス（作業ツリー内と取得済み画像ディレクトリのみ。シンボリックリンク解決後に判定）を制限する。
- **検証・型生成コマンド（`agent_allowed_tools`）**: `npx prisma generate`・`pnpm exec vitest`・`pnpm exec tsc`・`pnpm exec eslint`・`pnpm exec prisma generate`（`prisma db`・`prisma migrate` は含めない）。
- **起動指示への使い方記載**: 画像取得・見た目案登録・ファイル種別確認・秘密値の登録依頼／生成・質問JSONの最小形式は `agent_cli_gemini_supplement` に記載し、作業フォルダ外のスクリプト本体を読みに行かなくて済むようにする。

直近のGemini会話記録で確認待ちとして残った遠隔接続を伴う調査は、接続先や対象を制限できないため追加しない。汎用のファイル読み取りコマンドや、作業フォルダ外の全ファイル常時許可も追加しない。許可は新たに起動するセッションに適用され、利用者の設定ファイルは変更しない。

### 実測した挙動（`agy` 1.6.7）

- 規則の照合は先頭のトークン列の一致。`regex:` を付けても完全一致にはできない。末尾に引数を足されると困る push・`11.local` の解除・担当ブランチへの `origin/develop` 取り込みは、直接許可せず `scripts/agent-own-branch.sh` を通す（`merge-develop` は競合時に自動で中止して元の状態へ戻す。#6893）。
- `;`・`$(…)`・リダイレクトを含むコマンドは、先頭が許可済みでも確認になる。
- `--no-server` を付けないと、フックへ起動元の環境変数が届く保証がない（付けた状態で届くことを確認した）。
- 非対話実行（`-p`）は、許可の無いコマンドが1つあるとそこで打ち切られるので使わない。
- `hooks.json` で `hooks` に包むのは `PreToolUse`・`PostToolUse` だけ。`SessionStart`・`PreInvocation`・`Stop` は `{"type": "command", "command": …}` を直接並べる。形が違うとファイル全体が拒否され（ログに `Failed to parse hooks file`）、フックが1つも動かない（#6832）。
- 読み込みと発火は、`--add-dir` で読ませた状態の `agy -p` を `--log-file` 付きで実行し、ログの `loaded 1 named hooks` で確かめられる。

## 使用量の記録（#6918）

pollerが`scripts/lib/gemini-session-usage.sh`で会話記録を集計し、Claude・Codexと同じ`POST /api/dispatch/session-usage`（`agent: "gemini"`）へ送る。非公開仕様なので、`agy`の更新で読めなくなったら記録が出なくなる。

- 記録は`~/.gemini/antigravity-cli/brain/<会話ID>/.system_generated/logs/transcript_full.jsonl`。応答ごとに`model`（末尾がエフォート）・`input_tokens`・`cache_read_tokens`・`output_tokens`・`response_id`がある
- **`input_tokens`はキャッシュ読み出しを含まない**（Codexと違い差し引かない）
- **ファイル名は全会話で同じ**なので、`sessionId`は会話ID（ディレクトリ名）を使う
- 作業場所は`conversation_summaries.db`の`workspace_uris`（`.agy-hooks`の行は除く）
- 単価はこのスクリプトと`src/lib/ai-model-pricing.ts`の2か所。キャッシュ書き込みの量は記録に無く、書き込みの割増は数えない
- 30日ぶんの埋め戻しの印（`gemini-session-usage-backfill.stamp`）はClaude・Codexと別で、本番が受け付ける（`stored`あり・`skipped`が0）まで置かない

## 画面との連携

- 起動とプロセス終了は、既存のランチャーと tmux 監視で報告する。
- Gemini で実装した develop 向け PR のレビューと指摘の修正は、GitHub Actions の Claude が担当する。main へ直接マージする PR のレビューは、ホストで実行する Claude の PR レビューが担当する。
- Gemini のセッションが動いている間は、レビュー指摘を画面から送れない（端末で伝えるか、終了後に依頼する）。
- フックの `SessionStart`・`PreInvocation` で作業中、`Stop`（裏の処理も終わったとき）で入力待ちを報告する。子エージェントの通知は除く。
- 計画と質問は `submit-plan.sh`・`submit-question.sh` で出し、画面から答えられる。
- 新規実行の一括停止・許可に対応する。
- AI使用量画面の「Gemini プラン枠」に5時間枠・週間枠の使用率を表示する（#6874）。poller が `SESSION_USAGE_INTERVAL_MINUTES` 間隔で `agy usage --json` の `Gemini Models` グループを抽出し（`scripts/lib/gemini-usage.sh`）、`POST /api/dispatch/gemini-usage` 経由で `GeminiUsageSnapshot` に保存する。

## 端末の許可待ち（#6872）

`agy` のフックには許可待ちを知らせるイベントが無い。そこでランチャーが `--log-file` を渡し、`scripts/antigravity-hook.py --watch-log` がそのログを追って `session-notify.sh` へ渡す。画面の確認待ち・`00.check-user`・Push通知は Claude Code の承認プロンプトと同じ経路に乗る。

1.6.7 で実測したログとフックの動きは次のとおり。

| 操作 | ログの行 | フック | 画面 |
|---|---|---|---|
| 確認が出る | `Surfacing tool confirmation: "Bash" at step N` | `PreToolUse` まで | 確認待ち |
| 承認 | `Responding to tool confirmation: … stepIdx=N, approved=true` | `PostToolUse` 以降が続く | 作業中 |
| 「No, cancel」 | 同上の `approved=false` | `Stop` は飛ばない | 入力待ち |
| Esc | `Interrupt cleared pending tool confirmation` | `Stop` は飛ばない | 入力待ち |

ログの書式は公開仕様ではない。`agy` を更新して確認待ちが出なくなったら、`--log-file` を付けて再現し、この3つの行が変わっていないかを確かめる。

## できないこと

- 会話の再開（起こし直すと新しい会話になる）
- 画面からの追加指示、別のAIへの引き継ぎ
- 中断・停滞の自動再開、転記の表示
- 端末の権限確認への、画面からの承認
- 計画レビュー・PRレビュー・公開前点検の実行
- 手作業セッション
- 設定の既定エージェント、親Issueの実行計画での選択

## 通し確認

検証用の Issue を起動し、作業中の表示、計画の提示と承認、テスト、develop 向けの PR、CLI 終了後の表示の順で確かめる。

### 対話モードの実測（#6817）

関連する手作業確認は #6803（本 PR では #6803 を完了扱いにしない）。コミット時点までにエージェント側から実測できた内容は以下のとおり。

- **動作した工程**
  - 起動と指示読込（tmux セッション起動、`CLAUDE.md`・指示ファイルの読み込み）
  - 調査（`read_file`、`git`・`gh` の単発実行）
  - アーティファクト登録（`scripts/lib/issue-artifact.sh` による URL 発行。当時は `scripts/lib/agent-allowed-tools.sh` の `agent_gemini_allowed_tools` に未登録だったが、#6867 で絶対パス登録済み）
  - 計画の提出・修正依頼の受信・再提出・画面からの承認（`scripts/submit-plan.sh`。待機完了の通知受信を含む）
  - コメント投稿（リダイレクトを避けるためファイルへ書いて `gh issue comment <番号> --body-file <path>` で実行）
  - テスト実行（`pnpm test scripts/agent-cli.test.mjs scripts/antigravity-hook.test.mjs scripts/session-notify-turn-end.test.mjs`: `eslint` 0 errors / `tsc --noEmit` 0 errors / `vitest` 3 files 45 tests passed）
- **稼働中に観測した事象**
  - 処理が進んでいる状態で「Claude Codeの起動確認で止まっている可能性があります（`SessionStart` フック未着）」の警告コメントと `00.check-user`・`01.check-blocked` が投稿された（原因は `hooks.json` の形の誤り。#6832 で修正）。
- **未確認・後から記録する工程**
  - 画面での作業中表示・入力待ち表示・CLI 終了後の表示、および端末の確認待ちが出たコマンドの有無（エージェント側からは観測できないため #6803 で利用者が確認する）。
  - push・develop 向け PR 作成・`11.local` 解除の結果（コミットより後の工程のため、#6817 の Issue コメントへ記録する）。

非対話での事前実測は、フックの受信と権限規則まで。

[フック仕様](https://antigravity.google/docs/hooks/?tab=cli)・[権限設定](https://antigravity.google/docs/permissions/)
