/**
 * 新方式の公開フロー（#5713）の名前と対象。画面・サーバーの両方から読むので依存を持たない。
 *
 * リリースブランチは`release/<番号>`。バンプPRの`release/vX.Y.Z`・旧候補の`release-rc/<番号>`・
 * `release-main/v*`とは重ならない（旧方式の判定・巡回に拾わせないため）。
 */

/**
 * 新方式へ切り替えられるリポジトリ。まずissue-deckで通してから1件ずつ広げる（#5712 決定事項4）。
 * 足す前に、版上げcaller（`release-flow-version.yml`）と版上げ後の差分の分類を確かめる（`docs/publish-flow-rollout.md`）
 */
export const PUBLISH_FLOW_REPOSITORIES: readonly string[] = ["guchi-apps/issue-deck", "guchi-apps/morrow"];

export function supportsPublishFlow(repositoryFullName: string): boolean {
  return PUBLISH_FLOW_REPOSITORIES.includes(repositoryFullName);
}

/**
 * 公開画面（#5715。旧「ブランチ」画面）でこのリポジトリを開くURL。PCは`pane`、スマホは`mscreen`で
 * 同じ画面を開き、`repos`でそのリポジトリを開いた状態にする。通知の遷移先にも使う
 */
export function publishScreenHref(repositoryFullName: string): string {
  return `/dashboard?pane=flow&mscreen=flow&repos=${encodeURIComponent(repositoryFullName)}`;
}

export function publishBranchName(sequence: number): string {
  return `release/${sequence}`;
}

export function isPublishBranch(headRef: string): boolean {
  return /^release\/\d+$/.test(headRef);
}

/** 版上げを行うworkflow。run名は対象のブランチと前提のSHAを含み、起動した実行をここから引く */
export const PUBLISH_VERSION_WORKFLOW = "release-flow-version.yml";

export function publishVersionRunTitle(branch: string, sha: string): string {
  return `release-flow-version ${branch} ${sha}`;
}

export const PUBLISH_FLOW_ENABLED_MESSAGE =
  "このリポジトリは新方式の公開フローを使うため、旧方式のリリースは開始できません。公開画面の「公開する」を使うか、旧方式へ戻してから実行してください";

export const PUBLISH_FLOW_RECOVERY_MESSAGE =
  "このリポジトリは新方式の公開フローを使うため、本番デプロイの失敗は公開画面の「自動で直して公開」で直します";
