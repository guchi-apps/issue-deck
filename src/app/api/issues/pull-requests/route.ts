import { NextResponse, type NextRequest } from "next/server";

import { requireUserId } from "@/lib/auth-user";
import { db } from "@/lib/db";
import { withGithubApiFeature } from "@/lib/github/api-usage";
import { getInstallationToken } from "@/lib/github/app-auth";
import { MERGE_JUDGEMENT_UNKNOWN, pullRequestRollupKey } from "@/lib/github/check-rollup";
import { GithubApiError } from "@/lib/github/issues-api";
import { githubApiErrorMessage } from "@/lib/github/network-error";
import { toPullRequestCiStatus } from "@/lib/github/pull-request-ci";
import {
  fetchActivePullRequestRepairRuns,
  repairRunKey,
  visibleRepairRun,
} from "@/lib/github/pull-request-repair-run";
import { fetchPullRequestInProduction } from "@/lib/github/pull-request-in-production";
import { parsePullRequestReviewVerdict } from "@/lib/github/pull-request-review-verdict";
import { parsePullRequestRole } from "@/lib/github/pull-request-role";
import {
  fetchPullRequest,
  type GithubApiPullRequestDetail,
} from "@/lib/github/pull-requests-api";
import {
  fetchPullRequestCiStates,
  UNKNOWN_PULL_REQUEST_CI_STATE,
  type PullRequestCiState,
} from "@/lib/github/release-api";
import { readCachedPullRequests, saveCachedPullRequests } from "@/lib/issue-detail-cache";
import { extractLinkedIssueNumber } from "@/lib/pull-request-list";
import type { IssuePullRequest, IssuePullRequestListResponse } from "@/types/pull-request";

/** 1回のリクエストで取得する対応PRの上限。これを超える数のPRが1つのIssueにぶら下がる運用は想定していない */
const MAX_NUMBERS = 10;

async function findRepository(userId: string, owner: string, repo: string) {
  return db.repository.findFirst({
    where: {
      fullName: `${owner}/${repo}`,
      installation: { userInstallations: { some: { userId } } },
    },
    include: { installation: true },
  });
}

function parseNumbers(raw: string | null): number[] | null {
  if (!raw) return null;
  const numbers = raw
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .map(Number);
  if (numbers.length === 0 || numbers.some((n) => !Number.isInteger(n) || n <= 0)) return null;
  return [...new Set(numbers)].slice(0, MAX_NUMBERS);
}

/** チェックの結果を見に行く対象か。closedやdraftではマージの判断に使わないので取りに行かない */
function needsCheckState(pullRequest: GithubApiPullRequestDetail): boolean {
  return pullRequest.state === "open" && !pullRequest.draft;
}

function toIssuePullRequest(
  pullRequest: GithubApiPullRequestDetail,
  checkState: PullRequestCiState | null,
  repairRun: IssuePullRequest["repairRun"],
  inProduction: boolean | null,
): IssuePullRequest {
  return {
    number: pullRequest.number,
    htmlUrl: pullRequest.html_url,
    title: pullRequest.title,
    state: pullRequest.state === "closed" ? "closed" : "open",
    draft: pullRequest.draft,
    merged: pullRequest.merged,
    baseRef: pullRequest.base.ref,
    inProduction,
    ciStatus: checkState ? toPullRequestCiStatus(checkState.ciState) : null,
    mergeJudgement: checkState?.mergeJudgement ?? MERGE_JUDGEMENT_UNKNOWN,
    mergeable: checkState?.mergeable ?? null,
    // 症状（コンフリクト・CI失敗）が消えたPRでは出さない（#2165）。
    repairRun: visibleRepairRun(repairRun, {
      mergeable: checkState?.mergeable ?? null,
      ciState: checkState?.ciState ?? null,
    }),
    linkedIssueNumber: extractLinkedIssueNumber({
      headRef: pullRequest.head.ref,
      title: pullRequest.title,
      body: pullRequest.body,
    }),
    // 「Issueを閉じるPRか、途中PRか」もPR本文に残っている（#3334）。本文はここまで来ているので、
    // GitHub APIの消費は増えない。
    role: parsePullRequestRole(pullRequest.body),
    // 自動レビューの判定はPR本文に残っている（#2843）。本文はここまで来ているので、
    // Issue画面のマージ確認にも同じ判定を出せる（GitHub APIの消費は増えない）。
    reviewVerdict: parsePullRequestReviewVerdict(pullRequest.body),
    // 判定の鮮度（#3172）の突き合わせ先。PR本体のレスポンスに入っているので消費は増えない
    headSha: pullRequest.head.sha,
    iosPrecheck: checkState?.iosPrecheck ?? null,
  };
}

export function GET(request: NextRequest) {
  return withGithubApiFeature("pull_request_ci", () => handleGET(request));
}

/**
 * Issueの対応PRを番号指定でまとめて取得する（#1339）。
 *
 * 対応PRの番号自体はコメント本文のURL（`lib/github/pull-request-link.ts`）またはTimeline APIの
 * cross-reference（`/api/issues/pull-request-link`）から画面側が持っており、ここはその番号から
 * タイトル・状態・CI状態を引く。PR一覧（`/api/pull-requests`）と同じくキャッシュしない。
 *
 * **返す状態はPR画面（`/api/pull-requests`）と揃える**（#2145）。CI状態だけを返していた頃は、
 * コンフリクトしているPRや自動修復が走っているPRでもIssue画面には「CI通過」しか出ず、
 * 同じPRを見ているのに画面によって言うことが違っていた。コンフリクト有無（`mergeable`）は
 * CI状態と同じ1回のGraphQLに相乗りし、修復状況（`repairRun`）はDBを1回引くだけなので、
 * どちらもGitHub APIの消費を増やさない。
 *
 * 消費するのはPR1件あたり1リクエスト（REST）に、openかつdraftでないPRがあれば
 * **件数によらず1回**のGraphQL（`fetchPullRequestCiStates`）を足したぶん。PR1件ずつ
 * チェックを引いていた頃より減っている。
 *
 * 個別のPRの取得失敗（404など）は結果から落とすだけで全体は失敗させない。対応PRの番号は
 * コメント本文の解析で得た推定であり、無関係なURLが混ざっていても画面が壊れないようにするため。
 */
async function handleGET(request: NextRequest) {
  const userId = await requireUserId();
  if (!userId) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const { searchParams } = new URL(request.url);
  const owner = searchParams.get("owner");
  const repo = searchParams.get("repo");
  const numbers = parseNumbers(searchParams.get("numbers"));
  // 対応PRを持つIssueの番号（#6669）。渡されたときだけ、最後に見た状態を保存・返却する
  const issueNumber = parseNumbers(searchParams.get("issue"))?.[0] ?? null;
  const cachedOnly = searchParams.get("cached") === "1";

  if (!owner || !repo || (cachedOnly ? issueNumber === null : !numbers)) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }

  const repository = await findRepository(userId, owner, repo);
  if (!repository) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  // 保存した状態だけを返す（#6669）。GitHubへは問い合わせない
  if (cachedOnly && issueNumber !== null) {
    const cached = await readCachedPullRequests(repository.id, issueNumber);
    return NextResponse.json({ pullRequests: cached });
  }
  if (!numbers) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }

  try {
    const token = await getInstallationToken(repository.installation.installationId);
    const fetched = await Promise.all(
      numbers.map(async (number) => {
        try {
          return await fetchPullRequest(owner, repo, number, token);
        } catch (error) {
          if (error instanceof GithubApiError && error.status === 404) return null;
          throw error;
        }
      }),
    );
    const pullRequests = fetched.filter((pr): pr is GithubApiPullRequestDetail => pr !== null);
    const targets = pullRequests.filter(needsCheckState);

    // CI状態・コンフリクト有無・判定の進み具合は、対象PRをまとめて1回のGraphQLで引く（#1962と
    // 同じ形）。取得できなかったPRはキーごと落ちるので、未取得（`unknown` / `null`）へ縮退させる。
    const checkStates =
      targets.length === 0
        ? new Map<string, PullRequestCiState>()
        : await fetchPullRequestCiStates(
            targets.map((pullRequest) => ({ owner, repo, number: pullRequest.number })),
            token,
            // iOS事前検証（#4140）は同じ1回のGraphQLへ相乗りさせる。PR一覧では引かない
            { includeIosPrecheck: true },
          );
    // いま走っている自動修復（#2072）はGitHubからは引けない。DBを1回引くだけで足りる。
    const repairRuns = await fetchActivePullRequestRepairRuns(
      targets.map((pullRequest) => ({
        repositoryFullName: repository.fullName,
        pullRequestNumber: pullRequest.number,
      })),
    );

    // 前提条件の判定だけが、developへマージ済みのPRがmainに入ったかも調べる（#6702。1件1リクエスト）
    const withProduction = searchParams.get("production") === "1";
    const inProduction = new Map<number, boolean | null>(
      await Promise.all(
        (withProduction ? pullRequests.filter((pr) => pr.merged && pr.base.ref === "develop") : []).map(
          async (pr) => [pr.number, await fetchPullRequestInProduction({ owner, repo }, pr, token)] as const,
        ),
      ),
    );

    const response: IssuePullRequestListResponse = {
      pullRequests: pullRequests.map((pullRequest) =>
        toIssuePullRequest(
          pullRequest,
          needsCheckState(pullRequest)
            ? (checkStates.get(pullRequestRollupKey(owner, repo, pullRequest.number)) ??
              UNKNOWN_PULL_REQUEST_CI_STATE)
            : null,
          repairRuns.get(repairRunKey(repository.fullName, pullRequest.number)) ?? null,
          inProduction.get(pullRequest.number) ?? null,
        ),
      ),
    };
    if (issueNumber !== null) {
      await saveCachedPullRequests(repository.id, issueNumber, response.pullRequests);
    }
    return NextResponse.json(response);
  } catch (error) {
    console.error(`[GET /api/issues/pull-requests] ${owner}/${repo} ${numbers.join(",")}:`, error);
    return NextResponse.json(
      { error: "github_api_error", message: githubApiErrorMessage(error) },
      { status: 502 },
    );
  }
}
