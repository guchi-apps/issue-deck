# GitHub Actionsからの呼び出しの認証（#6622）

共有ワークフローからissue-deckへの呼び出しは、実行ごとの短期の値（GitHubのOIDCトークン）で
認証する。移行中は固定の値（`PROGRESS_REPORT_SECRET`）も受け付ける。

## 受け口の判定

正は`src/lib/actions-auth.ts`（認可）と`src/lib/actions-oidc.ts`（検証）。短期の値は次を
すべて満たすときだけ通る。

- GitHubの公開鍵で署名を検証でき、発行元・宛先（`issue-deck`）・期限が正しい
- 呼び出し元の持ち主が`guchi-apps`
- 実行しているワークフロー（`job_workflow_ref`）が、issue-deckの共有ワークフローで、
  **その操作を許したファイル**。配布先は配ったタグ（か`main`）を指すものだけ
- 扱う対象のリポジトリが、実行元のリポジトリと同じ

認証できないトークンは401、許していない呼び出しは403。固定の値は従来どおり通し、
`[actions-auth] 固定の値での呼び出し: <操作> <リポジトリ>`をログへ残す。

**共有ワークフローから新しい口を呼ぶときは、`ACTIONS_OPERATIONS`へ足す。**
足し忘れると短期の値は403になる（事前確認は通るため、固定の値へは戻らない）。

## ワークフロー側

各共有ワークフローの`env:`にある`ISSUE_DECK_AUTH_SH`を、呼び出すステップの先頭で
`eval`する。短期の値を取り、`GET /api/actions-auth`が200を返したときだけ
`PROGRESS_REPORT_SECRET`の中身を差し替える。取れない・受け付けられないときは固定の値のまま
なので、本番公開の前やタグ配布の前でも止まらない。本文は全ワークフローで同じにする
（`scripts/actions-auth-shell.test.mjs`がずれを落とす）。使用量の報告は
`.github/scripts/summarize-claude-usage.sh`が同じことをする。

## callerの権限

短期の値の発行には`id-token: write`が要る。`reusable-issue-labels.yml`と
`reusable-sync-secrets.yml`はこれを要求するため、**callerが付与していないと起動に失敗する**。
タグの配布（`.github/scripts/propagate-workflow-tag.sh`）が、タグの更新と同じコミットで足す。
タグを手で上げる場合は、権限もあわせて足す。

## 固定の値の配布を止める順序

1. この版を本番公開する
2. 新しいタグを配る
3. 全配布先の実行に`固定の値を使います`の通知が無く、サーバーのログにActions由来の
   固定の値の呼び出しが無いことを確かめる
4. ワークフローの`secrets.PROGRESS_REPORT_SECRET`の受け渡しと、organization secretの配布を外す

ホスト上のスクリプトは固定の値を使い続けるため、サーバー側の`PROGRESS_REPORT_SECRET`は残す。

## issue-deck自身のrefは絞らない

issue-deck自身から呼ぶ場合は、`job_workflow_ref`のrefを制限しない（PR #6634のレビュー指摘を受けて決めた）。

- 固定の値`PROGRESS_REPORT_SECRET`はorganizationのsecretで、environmentによる保護が無い。このリポジトリでブランチのワークフローを書き換えられる人は固定の値を読めるため、短期の値を通しても権限は増えない
- `main`・`develop`・配布タグに限ると、issue-deck自身のPR実行が403になり、進捗報告などが失敗する
- **固定の値の配布を外す（またはブランチから読めなくする）ときは、この前提が崩れるので同時に絞る**

