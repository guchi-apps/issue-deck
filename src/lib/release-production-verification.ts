import { hasVersionCheck } from "@/lib/deploy-version-check";

/**
 * 本番で何が稼働しているかを、deploy.ymlがどこまで確かめるか。
 *
 * - `deploy_version_check`: deploy.ymlが稼働SHAを照合している。deployジョブの成功がそのまま証拠
 * - `deploy_without_version_check`: deploy.ymlは稼働SHAを照合しない（HTTP応答のみ）
 * - `source_publish_only`: deploy.ymlを持たず、ソースをReleaseで配る
 */
export type ProductionTargetKind = "deploy_version_check" | "deploy_without_version_check" | "source_publish_only" | "unknown";

/** 種類の判定。deploy.ymlの有無と中身、ソース配布のworkflowの有無だけを見る（対象コミット時点のファイル） */
export function classifyProductionTarget(input: { deployWorkflowText: string | null; releaseArtifactsWorkflowText: string | null }): ProductionTargetKind {
  const deploy = input.deployWorkflowText;
  if (deploy !== null) {
    return hasVersionCheck(deploy) ? "deploy_version_check" : "deploy_without_version_check";
  }
  return input.releaseArtifactsWorkflowText !== null ? "source_publish_only" : "unknown";
}
