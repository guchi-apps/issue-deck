/**
 * 過去のリリースPR（→`main`）のheadブランチの判定（#4495）。
 *
 * いまの公開は`release/<番号>`（`publish-flow/branch.ts`）で行い、ここの名前のブランチは新しく作られない（#6550）。
 * 過去の記録（リリース履歴・ブランチ画面・修正Issueの由来）を読み分けるためと、残っているPRをマージさせないために残す。
 * - `release-main/vX.Y.Z`: 正式版を上げてから作っていた方式（#2117）
 * - `release-rc/<候補番号>`: 正式版を上げる前に固定していた方式。ブランチ名に版は入らない
 *
 * 依存の無い小さなモジュールにしてあるのは、画面・巡回・純関数のどこからでも同じ判定を読めるようにするため。
 */

/** 本番復旧PR（`deploy-recovery/*`→`main`）のheadブランチの接頭辞。`deploy-recovery-api.ts`が作る名前と共用する（#4542） */
export const DEPLOY_RECOVERY_BRANCH_PREFIX = "deploy-recovery/";

/** 本番復旧PRのheadか */
export function isDeployRecoveryHeadRef(headRef: string): boolean {
  return headRef.startsWith(DEPLOY_RECOVERY_BRANCH_PREFIX);
}

/** 旧方式（`release-main/vX.Y.Z`）のリリース候補か */
export function isLegacyReleaseCandidateHeadRef(headRef: string): boolean {
  return /^release-main\/v\d/.test(headRef);
}

/** 新方式（`release-rc/<番号>`）のリリース候補か */
export function isRcReleaseCandidateHeadRef(headRef: string): boolean {
  return /^release-rc\/\d+$/.test(headRef);
}

/** 固定したリリース候補のheadか（旧方式・新方式の両方） */
export function isReleaseCandidateHeadRef(headRef: string): boolean {
  return isLegacyReleaseCandidateHeadRef(headRef) || isRcReleaseCandidateHeadRef(headRef);
}

/** 旧方式の候補ブランチから版を読む（`release-main/v8.54.0`→`8.54.0`）。旧方式でなければnull */
export function legacyReleaseVersionOf(headRef: string): string | null {
  return isLegacyReleaseCandidateHeadRef(headRef) ? headRef.slice("release-main/v".length) : null;
}
