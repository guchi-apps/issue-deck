/**
 * 写し元になる修復callerが1つも無いリポジトリの「初回設定」（#6578）。
 *
 * 画面の配布は、既存callerから参照タグと`with:`を写して雛形を置く。写し元が無いリポジトリでは
 * 値が決められないので配れず、リポジトリごとの判断が要る初回導入だけは、そのリポジトリの
 * Issueにして実装させる。**対象は1回に1リポジトリ**（一括起票は#1722で見送り済み）。
 *
 * 純粋関数だけにする。
 */

/** 導入Issueのタイトル。**二重起票の判定はこのタイトルだけを頼りにする** */
export const INITIAL_SETUP_ISSUE_TITLE = "develop向けPRの自動マージ判定と修復のワークフローを初回導入する";

export type InitialSetupIssue = { number: number; url: string };

/** openなIssueの中から導入Issueを探す */
export function findInitialSetupIssue(
  issues: { number: number; title: string; url: string }[],
): InitialSetupIssue | null {
  const found = issues.find((issue) => issue.title.trim() === INITIAL_SETUP_ISSUE_TITLE);
  return found ? { number: found.number, url: found.url } : null;
}

/** 導入Issueの本文。`repository`は`owner/repo` */
export function buildInitialSetupIssueBody(repository: string): string {
  const name = repository.split("/")[1] ?? repository;
  return `## 目的

このリポジトリには、issue-deckの画面から配布するときの写し元になる修復callerが1つもありません。
そのため画面からは配れず、develop向けPRの自動マージ判定も置かれていなければ働きません。

## やること

- [ ] \`guchi-apps/issue-deck\` の \`.github/templates/callers/\` を元に、\`.github/workflows/\` へ次を置く
      （置換する印は、\`__TAG__\` が既存callerの参照タグ、\`__CI_WORKFLOW__\` がCIの \`name:\`、\`__DEPLOY_WORKFLOW__\` がデプロイの \`name:\`、
      \`__APP_NAME__\` がアプリ名、\`__WITH_INPUTS__\` がこのリポジトリの構成に合わせた \`with:\` の中身（不要なら行ごと消す））
  - \`claude-review-develop.yml\`（無い場合）・\`claude-review-fix.yml\`・\`claude-ci-fix.yml\`・\`claude-conflict-resolve.yml\`
  - \`deploy.yml\` がある場合は \`claude-pr-repair.yml\`・\`deploy-retry.yml\`
- [ ] 自動マージの前提（\`Allow auto-merge\` と \`develop\` の必須ステータスチェック）を確かめる。
      未設定なら issue-deck の \`scripts/setup-develop-auto-merge.sh --apply ${name}\` を実行する
      （org ownerの \`gh\` が要るので、できない場合はこのIssueへ手作業として書く）
- [ ] \`CLAUDE.md\` のワークフロー一覧を実態に合わせる

## 完了条件

- 置いたcallerが \`develop\` にあり、次のdevelop向けPRで自動マージ判定が走る
- issue-deckの設定＞フリート運用で、このリポジトリが「初回設定が必要」に出ない
`;
}
