/**
 * 新方式の公開の本番復旧（#5715）のうち、GitHubを読む部分。判定は`recovery-decide.ts`。
 */
import { sanitizeDeployLog, tailDeployLog } from "@/lib/claude/deploy-failure-analysis";
import { fetchWorkflowJobLogs, fetchWorkflowRunJobs } from "@/lib/github/actions-api";
import { compareBranches } from "@/lib/github/branches-api";
import { fetchFileTextAtRef, fetchTagRefs } from "@/lib/github/release-api";
import { parsePublishVersionSettings, PUBLISH_VERSION_WORKFLOW } from "@/lib/publish-flow/branch";
import { decideRollback, isRollbackCapableWorkflow, type RollbackPlan } from "@/lib/publish-flow/recovery-decide";
import { readVersionFromText } from "@/lib/release-version-files";
import { classifyProductionTarget } from "@/lib/release-production-verification";

type Context = { owner: string; repo: string; token: string };

/** 修正セッションへ渡すログの長さ（修正の指示に入れるので短めに取る） */
const LOG_EXCERPT_MAX_LENGTH = 3000;

/** 失敗したジョブの名前と、先頭の失敗ジョブのログ末尾（秘密値になりうる文字列は伏せる）。読めなければ空 */
export async function loadDeployFailure(
  ctx: Context,
  runId: number,
): Promise<{ failedJobs: string[]; logExcerpt: string | null }> {
  try {
    const jobs = await fetchWorkflowRunJobs(ctx.owner, ctx.repo, runId, ctx.token);
    const failed = jobs.filter((job) => job.conclusion === "failure" && typeof job.id === "number");
    const raw = failed[0] ? await fetchWorkflowJobLogs(ctx.owner, ctx.repo, failed[0].id as number, ctx.token) : null;
    return {
      failedJobs: failed.map((job) => job.name ?? "不明"),
      logExcerpt: raw === null ? null : tailDeployLog(sanitizeDeployLog(raw), LOG_EXCERPT_MAX_LENGTH),
    };
  } catch (error) {
    console.error("[publish-flow] 失敗したデプロイのログを読めませんでした", runId, error);
    return { failedJobs: [], logExcerpt: null };
  }
}

/**
 * 前の版へ戻せるかを調べる。前の版は、マージ前のmain（`baseSha`）の版。戻す先は`v<版>`のタグで、
 * そこから今回のマージまでにマイグレーションが入っていないことを確かめる
 */
export async function planRollback(ctx: Context, input: { baseSha: string | null; mergeSha: string }): Promise<RollbackPlan> {
  const deployText = await fetchFileTextAtRef(ctx.owner, ctx.repo, ".github/workflows/deploy.yml", input.mergeSha, ctx.token);
  if (deployText === null) {
    return decideRollback({ capable: false, noDeployWorkflow: true, previousVersion: null, previousTagExists: false, changedFiles: null });
  }
  const capable = isRollbackCapableWorkflow(deployText);
  const versionChecked = classifyProductionTarget({ deployWorkflowText: deployText, releaseArtifactsWorkflowText: null }) === "deploy_version_check";
  if (!capable || !versionChecked || !input.baseSha) {
    return decideRollback({ capable, versionChecked, previousVersion: null, previousTagExists: false, changedFiles: null });
  }
  // 版ファイルの場所は版上げcallerに従う（#5919）
  const { versionFile, versionQuery } = parsePublishVersionSettings(
    await fetchFileTextAtRef(ctx.owner, ctx.repo, `.github/workflows/${PUBLISH_VERSION_WORKFLOW}`, "develop", ctx.token),
  );
  const previousVersion = readVersionFromText(
    await fetchFileTextAtRef(ctx.owner, ctx.repo, versionFile, input.baseSha, ctx.token),
    versionQuery,
  );
  const tag = previousVersion ? `v${previousVersion}` : null;
  const previousTagExists = tag
    ? (await fetchTagRefs(ctx.owner, ctx.repo, ctx.token, tag)).some((t) => t.ref === `refs/tags/${tag}`)
    : false;
  const diff = tag && previousTagExists ? await compareBranches(ctx.owner, ctx.repo, tag, input.mergeSha, ctx.token) : null;
  return decideRollback({
    capable,
    versionChecked,
    previousVersion,
    previousTagExists,
    changedFiles: diff?.files ? diff.files.map((f) => f.filename) : null,
  });
}
