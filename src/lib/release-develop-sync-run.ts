import { db } from "@/lib/db";
import { disablePullRequestAutoMerge, mergePullRequest } from "@/lib/github/actions-api";
import { getInstallationToken } from "@/lib/github/app-auth";
import { compareBranches } from "@/lib/github/branches-api";
import {
  createBranchRef,
  createPullRequest,
  fetchBranchHeadSha,
  fetchCommitProvenance,
  fetchCommitSummary,
  fetchFileTextAtRef,
  fetchMainHeadSha,
  fetchOpenPullRequestsForBase,
  fetchPullRequestCiState,
  fetchRecentClosedPullRequestsForBase,
  fetchReleaseCallerText,
} from "@/lib/github/release-api";
import { REVIEW_WORKFLOW_FILE } from "@/lib/pull-request-review-rerun";
import {
  CI_UNKNOWN_REASON,
  decideDevelopSync,
  developSyncBranchName,
  developSyncMarker,
  developSyncNeedsPublishEvidence,
  DEVELOP_SYNC_BRANCH_PREFIX,
  isDevelopSyncHeadRef,
  parseDevelopSyncMarker,
  type DevelopSyncAutoMergeDecision,
  type DevelopSyncObservation,
  type DevelopSyncPublishEvidence,
  type DevelopSyncPullRequest,
  type DevelopSyncStatus,
} from "@/lib/release-develop-sync";
import { parseFinalizeCallerSupport, readVersionFromText } from "@/lib/release-finalize";
import type { Context } from "@/lib/release-rc-run";

/**
 * 本番公開後のdevelop同期（#4641）の外部操作。判定は`release-develop-sync.ts`の純関数が持つ。
 *
 * - 観測は実際のGit履歴（main・developの先端と3点比較・同期PR）だけで行い、DBの記録には依存しない
 * - 同期PRはmainの先端から切った専用ブランチ（`release-sync/main-<SHA>`）をheadにする。競合したときに
 *   mainへpushせず、通常のdevelop向けPRとして解消・CI・レビュー・マージの保護を通せる
 * - 呼び出し元は公開処理（`advanceProduction`）・巡回・候補作成・画面の操作の4つで、どれも同じ判定を使う。
 *   公開処理の段階（完了・取消）に関係なく、巡回が同期済みを確かめるまで追い続ける
 */

const fullNameOf = (ctx: Context) => `${ctx.owner}/${ctx.repo}`;

/**
 * 今のmainに対して同期PRを作れなかった理由（リポジトリごと）。DBには残さず、同じmainへの再試行が
 * 成功するか、mainが進めば消える。画面と巡回が同じプロセスで読む
 */
const createFailures = new Map<string, { mainSha: string; message: string }>();

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 300);

/**
 * 同期PRに自動レビューのワークフローが掛からないリポジトリか（#6554）。check-runが無いだけでは
 * まだ現れていない場合と区別できないので、ファイルの有無で見る。PRのワークフローはbaseとheadの
 * マージ結果から動くため両方を確かめる。**確かめられなければfalse**（レビューを待つ側へ倒す）
 */
async function lacksReviewWorkflow(ctx: Context, refs: string[]): Promise<boolean> {
  try {
    const texts = await Promise.all(refs.map((ref) => fetchFileTextAtRef(ctx.owner, ctx.repo, `.github/workflows/${REVIEW_WORKFLOW_FILE}`, ref, ctx.token)));
    return texts.every((text) => text === null);
  } catch (error) {
    console.error("[release-develop-sync] レビュー用ワークフローの有無を確認できませんでした", fullNameOf(ctx), error);
    return false;
  }
}

async function findOpenSyncPullRequest(ctx: Context, developSha: string): Promise<DevelopSyncPullRequest | null> {
  const open = await fetchOpenPullRequestsForBase(ctx.owner, ctx.repo, "develop", ctx.token);
  // 専用ブランチの同期PRを優先し、無ければ#4641以前のhead=mainの同期PRを使う
  const pr = open.find((p) => p.head.ref !== "main" && isDevelopSyncHeadRef(p.head.ref)) ?? open.find((p) => p.head.ref === "main") ?? null;
  if (!pr) return null;
  const ci = await fetchPullRequestCiState(ctx.owner, ctx.repo, pr.number, ctx.token).catch(() => null);
  const judgement = ci?.mergeJudgement;
  // 判定が出揃い（settled）、Claudeのレビューが実行済み・または不要（skipped）か、
  // レビュー用ワークフローが無く判定が現れようがない（#6554）ときだけ
  const reviewSettled =
    judgement?.state === "settled"
      ? judgement.aiReview.state === "passed" || judgement.aiReview.state === "skipped"
      : judgement?.state === "unknown" && (await lacksReviewWorkflow(ctx, [developSha, pr.head.sha]));
  return {
    headSha: pr.head.sha,
    body: pr.body ?? null,
    labels: ((pr as { labels?: { name?: string }[] }).labels ?? []).map((l) => l.name ?? ""),
    reviewSettled,
    nodeId: pr.node_id,
    autoMergeEnabled: pr.auto_merge != null,
    autoMergeEnabledByBot: pr.auto_merge?.enabled_by?.type === "Bot",
    number: pr.number,
    url: pr.html_url,
    headRef: pr.head.ref,
    mainSha: parseDevelopSyncMarker(pr.body),
    ciState: ci?.ciState ?? "unknown",
    mergeable: ci?.mergeable ?? null,
  };
}

/** squash・rebaseでマージ済みの同期PRが、今のmainの変更を全て含むか（含むならそのPR番号） */
async function findSquashCoveredSync(ctx: Context, mainSha: string): Promise<number | null> {
  const closed = await fetchRecentClosedPullRequestsForBase(ctx.owner, ctx.repo, "develop", ctx.token);
  const merged = closed
    .filter((p) => p.merged_at !== null && isDevelopSyncHeadRef(p.head.ref) && parseDevelopSyncMarker(p.body) !== null)
    .sort((a, b) => (b.merged_at ?? "").localeCompare(a.merged_at ?? ""));
  for (const pr of merged) {
    const syncedMain = parseDevelopSyncMarker(pr.body)!;
    // 同期した時点のmainから今のmainまでに、変更ファイルが無ければ全て含む
    const since = await compareBranches(ctx.owner, ctx.repo, syncedMain, mainSha, ctx.token);
    if (since === null) throw new Error(`同期PR #${pr.number} 以降のmainの変更を取得できませんでした`);
    if (since.behindBy > 0 && since.aheadBy > 0) continue; // 別系統のmain（書き換え等）。この同期PRでは判定しない
    if (since.aheadBy === 0 || (since.files !== null && since.files.length === 0)) return pr.number;
    return null;
  }
  return null;
}

/**
 * 今のmainがRCの公開経路で本番へ出たことの証跡を集める（#5081）。記録は候補PRを本番mainへマージした
 * `ReleaseProductionCheck.mergeSha`で、IssueDeckの公開（公開承認つきの自動マージか人のマージ）でしか作られない。
 * 直接push・復旧PR・旧方式のリリースでできたmainには記録が無く、証跡なしになる
 */
async function collectPublishEvidence(ctx: Context, mainSha: string): Promise<DevelopSyncPublishEvidence> {
  const check = await db.releaseProductionCheck.findFirst({ where: { repositoryFullName: fullNameOf(ctx), mergeSha: mainSha }, select: { mergeSha: true } });
  if (!check) return { publishedMergeSha: null, mergeChangedFiles: null };
  // そのマージで変わったファイル = マージ前のmain（第1親）から公開のマージまでの差分
  const mergeChangedFiles = await (async () => {
    const parent = (await fetchCommitSummary(ctx.owner, ctx.repo, mainSha, ctx.token)).parents[0];
    if (!parent) return null;
    const diff = await compareBranches(ctx.owner, ctx.repo, parent, mainSha, ctx.token);
    return diff?.files ? diff.files.map((f) => f.filename) : null;
  })().catch(() => null);
  return { publishedMergeSha: check.mergeSha, mergeChangedFiles };
}

/** 取り込みを重ねた場合にさかのぼる上限 */
const MAX_DEVELOP_UPDATES = 5;

/**
 * 同期PRのHEADが、元のmainへdevelopを取り込んだだけのものか（#6434）。先頭の親をmainまでさかのぼり、
 * すべてが次を満たすときだけtrue。確かめられなければnull。
 * - このGitHub AppがAPIで作り、GitHubが署名したマージコミット。APIのマージは競合すると失敗するので、手で中身を書けない
 * - 2番目の親がdevelopの履歴にある
 */
async function isDevelopUpdateOnly(ctx: Context, headSha: string, mainSha: string, developSha: string): Promise<boolean | null> {
  const slug = process.env.NEXT_PUBLIC_GITHUB_APP_SLUG;
  if (!slug) return false;
  try {
    let sha = headSha;
    for (let i = 0; i < MAX_DEVELOP_UPDATES; i += 1) {
      const commit = await fetchCommitProvenance(ctx.owner, ctx.repo, sha, ctx.token);
      const byApp = commit.authorLogin === `${slug}[bot]` && commit.committerLogin === "web-flow" && commit.verified;
      if (!byApp || commit.parents.length !== 2) return false;
      const [previous, merged] = commit.parents;
      const fromDevelop = await compareBranches(ctx.owner, ctx.repo, developSha, merged, ctx.token);
      if (fromDevelop === null) return null;
      if (fromDevelop.aheadBy !== 0) return false;
      if (previous === mainSha) return true;
      sha = previous;
    }
    return false;
  } catch (error) {
    console.error("[release-develop-sync] 同期PRの追加コミットを確認できませんでした", fullNameOf(ctx), headSha, error);
    return null;
  }
}

/** 実際のGit履歴から同期の状況を観測する。**取得できなかったものは同期済みと推定せず`unreadable`にする** */
export async function observeDevelopSync(ctx: Context): Promise<DevelopSyncObservation> {
  let mainSha: string | null;
  let developSha: string | null;
  try {
    [mainSha, developSha] = await Promise.all([
      fetchMainHeadSha(ctx.owner, ctx.repo, ctx.token),
      fetchBranchHeadSha(ctx.owner, ctx.repo, "develop", ctx.token),
    ]);
  } catch (error) {
    return { kind: "unreadable", reason: `mainまたはdevelopの先端を取得できませんでした（${errorMessage(error)}）` };
  }
  if (!mainSha) return { kind: "unreadable", reason: "mainの先端を取得できませんでした" };
  if (!developSha) return { kind: "unreadable", reason: "developの先端を取得できませんでした" };

  const compare = await compareBranches(ctx.owner, ctx.repo, developSha, mainSha, ctx.token).catch(() => null);
  if (compare === null) return { kind: "unreadable", reason: "mainとdevelopの差分を取得できませんでした" };
  const mainInDevelop = compare.aheadBy === 0;
  if (!mainInDevelop && compare.files === null) return { kind: "unreadable", reason: "mainにだけある変更ファイルを取得できませんでした" };
  const mainOnlyFiles = mainInDevelop ? [] : compare.files!.map((f) => f.filename);
  const failure = createFailures.get(fullNameOf(ctx));
  const observed = {
    kind: "observed" as const,
    mainSha,
    developSha,
    mainInDevelop,
    mainOnlyFiles,
    squashCoveredBy: null,
    openPullRequest: null,
    createFailure: failure && failure.mainSha === mainSha ? failure.message : null,
  };
  if (mainInDevelop || mainOnlyFiles.length === 0) return observed;

  try {
    const squashCoveredBy = await findSquashCoveredSync(ctx, mainSha);
    if (squashCoveredBy !== null) return { ...observed, squashCoveredBy };
    const openPullRequest = await findOpenSyncPullRequest(ctx, developSha);
    if (
      openPullRequest?.headSha &&
      openPullRequest.headRef.startsWith(DEVELOP_SYNC_BRANCH_PREFIX) &&
      openPullRequest.mainSha === mainSha &&
      openPullRequest.headSha !== mainSha
    ) {
      openPullRequest.developUpdateOnly = await isDevelopUpdateOnly(ctx, openPullRequest.headSha, mainSha, developSha);
    }
    const publishEvidence =
      openPullRequest !== null && developSyncNeedsPublishEvidence(mainOnlyFiles) ? await collectPublishEvidence(ctx, mainSha) : null;
    return { ...observed, openPullRequest, publishEvidence };
  } catch (error) {
    return { kind: "unreadable", reason: `同期PRの状況を取得できませんでした（${errorMessage(error)}）` };
  }
}

async function readMainVersion(ctx: Context, mainSha: string): Promise<string | null> {
  const caller = parseFinalizeCallerSupport(await fetchReleaseCallerText(ctx.owner, ctx.repo, ctx.token).catch(() => null));
  if (!caller.supported) return null;
  return readVersionFromText(await fetchFileTextAtRef(ctx.owner, ctx.repo, caller.versionFile, mainSha, ctx.token).catch(() => null), caller.versionQuery);
}

async function createSyncPullRequest(ctx: Context, mainSha: string, files: string[]): Promise<void> {
  const branch = developSyncBranchName(mainSha);
  await createBranchRef(ctx.owner, ctx.repo, branch, mainSha, ctx.token);
  const version = await readMainVersion(ctx, mainSha);
  const target = version ? `v${version}（main ${mainSha.slice(0, 7)}）` : `main ${mainSha.slice(0, 7)}`;
  const listed = files.slice(0, 20).map((f) => `  - \`${f}\``);
  await createPullRequest(ctx.owner, ctx.repo, ctx.token, {
    title: `${target}の公開をdevelopへ同期する`,
    base: "develop",
    head: branch,
    body: [
      `mainへ公開した内容のうち、developにまだ入っていない変更をdevelopへ取り込みます（#4641）。`,
      "",
      `- 対象: ${target}。mainにだけある変更は${files.length}ファイルです`,
      ...listed,
      ...(files.length > 20 ? [`  - ほか${files.length - 20}件`] : []),
      "- リリース候補上の修正・競合解消・正式バンプ・更新履歴・iOSの版情報を含みます。通常のマージで取り込むため、developの後続の開発は保持されます",
      "- **マージコミットでマージしてください。** 競合したら、このブランチへdevelopを取り込んで解消します（mainへは直接pushしません）。競合していなければ取り込みは不要です",
      "- このPRがマージされ、mainの公開内容がdevelopへ戻るまで、次のリリース候補は作れません",
      "",
      developSyncMarker(mainSha),
    ].join("\n"),
  });
}

/**
 * 同期PRへの直近の自動マージ判定（#5081）。PR一覧・詳細が「自動マージ待ち」と「人の確認が必要」を分けるのに使う。
 * DBには残さず（`createFailures`と同じ）、再起動後は次の確認まで無い。HEADが変われば使わない
 */
const autoMergeDecisions = new Map<string, { number: number; headSha: string | null; decision: DevelopSyncAutoMergeDecision }>();

function rememberAutoMergeDecision(fullName: string, status: DevelopSyncStatus): void {
  const pr = status.pullRequest;
  if (status.state !== "unsynced" || pr === null || status.autoMerge === null) {
    autoMergeDecisions.delete(fullName);
    return;
  }
  autoMergeDecisions.set(fullName, { number: pr.number, headSha: pr.headSha ?? null, decision: status.autoMerge });
}

/**
 * 一覧・詳細に出す同期PRへの直近の判定。`auto`は巡回が自動でマージする（待機中を含む）、`held`は人の対応が要る。
 * 判定が無い・PR番号かHEADが違うときはnull（一覧は従来の表示にする）
 */
export function developSyncAutoMergeOutlook(
  repositoryFullName: string,
  pullRequestNumber: number,
  headSha: string,
): { status: "auto" | "held"; reason: string } | null {
  const entry = autoMergeDecisions.get(repositoryFullName);
  if (!entry || entry.number !== pullRequestNumber || entry.headSha !== headSha) return null;
  const { decision } = entry;
  if (decision.ok) return { status: "auto", reason: "条件を満たしています。次の巡回でdevelopへ自動でマージします" };
  // チェックがまだ無い・取得に失敗しただけの停止は、表示では待ちにする（#5799。60分の上限は表示側が掛ける）
  if (decision.reason === CI_UNKNOWN_REASON) return { status: "auto", reason: "CIの状態の反映を待っています" };
  return decision.waiting ? { status: "auto", reason: decision.reason } : { status: "held", reason: decision.reason };
}

/**
 * 条件を満たす同期PRをマージコミットでマージする（#4669）。マージしたときだけtrue。**例外を投げない**。
 * 条件の判定は純関数`decideDevelopSyncAutoMerge`（`decideDevelopSync`が`autoMerge`に入れる）。
 * HEADのSHAを渡すので、判定後の追いコミットは巻き込まない
 */
async function autoMergeSyncPullRequest(ctx: Context, pr: DevelopSyncPullRequest, decision: DevelopSyncAutoMergeDecision): Promise<boolean> {
  if (!decision.ok) return false;
  try {
    await mergePullRequest(ctx.owner, ctx.repo, pr.number, ctx.token, decision.headSha);
    console.info("[release-develop-sync] 同期PRを自動マージしました", fullNameOf(ctx), pr.number);
    return true;
  } catch (error) {
    console.error("[release-develop-sync] 同期PRを自動マージできませんでした", fullNameOf(ctx), pr.number, error);
    return false;
  }
}

/**
 * IssueDeck（GitHub App）が有効にしたGitHubのAuto-mergeを解除する（#5151）。**例外を投げない**。
 * #5146ではCIの実行中にAuto-mergeを有効にしていたが、有効化後に付いた確認ラベル（`00.check-user`）をWebhookで受けて即時に解除する経路が無く、次の巡回までにCIが通るとラベルを
 * 無視してマージされるため、今は有効にしない。**既に有効になっているものを巡回が見つけたら、`ok`でない限り解除する**
 * （`ok`のときは巡回が直接マージする）。人が自分で有効にしたものは人の判断として残す
 */
async function syncGithubAutoMerge(ctx: Context, pr: DevelopSyncPullRequest, decision: DevelopSyncAutoMergeDecision): Promise<void> {
  if (decision.ok || !pr.nodeId) return;
  if (!pr.autoMergeEnabled || !pr.autoMergeEnabledByBot) return;
  try {
    await disablePullRequestAutoMerge(pr.nodeId, ctx.token);
    console.info("[release-develop-sync] 同期PRのオートマージを解除しました", fullNameOf(ctx), pr.number, decision.reason);
  } catch (error) {
    console.error("[release-develop-sync] 同期PRのオートマージを解除できませんでした", fullNameOf(ctx), pr.number, error);
  }
}

/** リポジトリごとの実行中の`ensureDevelopSync`。後から来た呼び出しは前の完了を待つ */
const inFlight = new Map<string, Promise<unknown>>();

/**
 * 同期を確かめ、未同期で同期PRが無ければ作る。**例外を投げない**（呼び出し元の公開処理・巡回を止めない）。
 * 巡回と公開処理が同時に呼んでもPRが2本にならないよう、リポジトリごとに直列で実行する（#5799。
 * 同じheadでも1秒差の作成は両方通ることがある。本番は1プロセス）
 */
export function ensureDevelopSync(ctx: Context, options: { autoMerge?: boolean } = {}): Promise<DevelopSyncStatus> {
  const fullName = fullNameOf(ctx);
  const run = (inFlight.get(fullName) ?? Promise.resolve()).then(() => runEnsureDevelopSync(ctx, options));
  inFlight.set(fullName, run);
  return run;
}

async function runEnsureDevelopSync(ctx: Context, options: { autoMerge?: boolean }): Promise<DevelopSyncStatus> {
  const fullName = fullNameOf(ctx);
  try {
    const observation = await observeDevelopSync(ctx);
    const status = decideDevelopSync(observation);
    rememberAutoMergeDecision(fullName, status);
    if (observation.kind !== "observed" || status.state !== "unsynced") return status;
    if (observation.openPullRequest !== null) {
      if (options.autoMerge && status.autoMerge) {
        if (await autoMergeSyncPullRequest(ctx, observation.openPullRequest, status.autoMerge)) {
          const merged = decideDevelopSync(await observeDevelopSync(ctx));
          rememberAutoMergeDecision(fullName, merged);
          return merged;
        }
        await syncGithubAutoMerge(ctx, observation.openPullRequest, status.autoMerge);
      }
      return status;
    }
    try {
      await createSyncPullRequest(ctx, observation.mainSha, observation.mainOnlyFiles);
      createFailures.delete(fullName);
    } catch (error) {
      console.error("[release-develop-sync] 同期PRを作成できませんでした", fullName, error);
      // 同時に別の巡回が作った（同じhead→baseの422）場合は、取り直したときに開いている同期PRとして見つかる
      createFailures.set(fullName, { mainSha: observation.mainSha, message: errorMessage(error) });
    }
    const created = decideDevelopSync(await observeDevelopSync(ctx));
    rememberAutoMergeDecision(fullName, created);
    return created;
  } catch (error) {
    console.error("[release-develop-sync] 同期を確認できませんでした", fullName, error);
    return decideDevelopSync({ kind: "unreadable", reason: `同期を確認できませんでした（${errorMessage(error)}）` });
  }
}

/** 巡回の間隔。pollerは短い間隔で呼ぶため、リポジトリごとにこれより短くは確かめない */
const SWEEP_INTERVAL_MS = 5 * 60_000;
const lastSweptAt = new Map<string, number>();

/**
 * 新方式の候補を使ったことのあるリポジトリで、develop同期を確かめる巡回（#4641）。
 * 候補が完了・取消になった後も、同期済みと確かめられるまで同期PRを用意し直す
 */
export async function runDevelopSyncSweep(now = Date.now()): Promise<{ checked: number; unsynced: string[]; unknown: string[] }> {
  const rows = await db.releaseCandidate.findMany({ distinct: ["repositoryFullName"], select: { repositoryFullName: true } });
  const result = { checked: 0, unsynced: [] as string[], unknown: [] as string[] };
  for (const { repositoryFullName } of rows) {
    if (now - (lastSweptAt.get(repositoryFullName) ?? 0) < SWEEP_INTERVAL_MS) continue;
    lastSweptAt.set(repositoryFullName, now);
    const repository = await db.repository.findFirst({ where: { fullName: repositoryFullName, archived: false }, include: { installation: true } });
    if (!repository) continue;
    try {
      const token = await getInstallationToken(repository.installation.installationId);
      const status = await ensureDevelopSync({ owner: repository.ownerLogin, repo: repository.name, token }, { autoMerge: true });
      result.checked += 1;
      if (status.state === "unsynced") result.unsynced.push(repositoryFullName);
      if (status.state === "unknown") result.unknown.push(repositoryFullName);
    } catch (error) {
      console.error("[release-develop-sync] 巡回に失敗しました", repositoryFullName, error);
      result.unknown.push(repositoryFullName);
    }
  }
  return result;
}

/** テスト用: プロセス内の記録を消す */
export function resetDevelopSyncStateForTest(): void {
  createFailures.clear();
  lastSweptAt.clear();
  autoMergeDecisions.clear();
  inFlight.clear();
}
