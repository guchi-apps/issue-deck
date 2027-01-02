import { NextResponse, type NextRequest } from "next/server";

import { requireUserId } from "@/lib/auth-user";
import { db } from "@/lib/db";
import { agentReviewKey, fetchPullRequestAgentReviews } from "@/lib/dispatch/pr-review-agent-summary";
import { withGithubApiFeature } from "@/lib/github/api-usage";
import { getInstallationToken } from "@/lib/github/app-auth";
import type { CheckUserReason } from "@/lib/github/approval-labels";
import { loadReviewQuestions } from "@/lib/github/pull-request-review-questions";
import { fetchPullRequestRollups, MERGE_JUDGEMENT_UNKNOWN, pullRequestRollupKey } from "@/lib/github/check-rollup";
import type { IosPrecheckSummary } from "@/lib/github/ios-precheck";
import { mapComment } from "@/lib/github/issue-mapper";
import { fetchCommentsForIssue, fetchIssueTimeline } from "@/lib/github/issues-api";
import { githubApiErrorMessage } from "@/lib/github/network-error";
import { buildPullRequestEvents } from "@/lib/github/pull-request-events";
import {
  findCurrentFixRequest,
  findInterruptedFixRequest,
  findNoChangeFixReply,
} from "@/lib/github/pull-request-fix-request-service";
import { repairKindsFor } from "@/lib/github/pull-request-repair";
import { currentAcknowledgement } from "@/lib/github/review-acknowledgement";
import {
  fetchActivePullRequestRepairRun,
  visibleRepairRun,
} from "@/lib/github/pull-request-repair-run";
import { needsReviewAttention, parsePullRequestReviewVerdict } from "@/lib/github/pull-request-review-verdict";
import {
  resolveReviewFixSessionRoute,
  reviewFixJobFailureReason,
  REVIEW_FIX_SESSION_INSTRUCTION,
} from "@/lib/dispatch/review-fix-session";
import { findDispatchSessionForIssue } from "@/lib/dispatch/sessions";
import { toPullRequestSummary } from "@/lib/github/pull-request-summary";
import { isPublishPullRequest } from "@/lib/publish-flow/branch";
import { applyPublicationCiDisplay, publicationKey } from "@/lib/pull-request-publication";
import { fetchPullRequestPublications } from "@/lib/pull-request-publication-fetch";
import {
  fetchPullRequest,
  fetchPullRequestReviewComments,
  fetchPullRequestReviews,
  settlePullRequestMergeable,
} from "@/lib/github/pull-requests-api";
import { fetchRefCheckState } from "@/lib/github/release-api";
import { fetchRepairWorkflowAvailability } from "@/lib/github/repair-workflow-cache";
import { fetchUnmetRequiredChecks } from "@/lib/github/required-checks";
import { checkUserIssueKey, fetchCheckUserIssueReasons } from "@/lib/pull-request-check-user";
import { resolveMergeCheckReasons, type MergeCheckReasons } from "@/lib/merge-check-reasons";
import { extractLinkedIssueNumber, requiresUserMerge } from "@/lib/pull-request-list";
import { DEVELOP_SYNC_BRANCH_PREFIX } from "@/lib/release-develop-sync";
import { developSyncAutoMergeOutlook } from "@/lib/release-develop-sync-run";
import {
  resolveStopCause,
  shouldResolveStopCause,
  type PullRequestStopCause,
  type StopCauseTimelineEvent,
} from "@/lib/pull-request-stop-cause";
import type { PullRequestDetail, PullRequestReviewResponseContext } from "@/types/pull-request";

export function GET(request: NextRequest) {
  return withGithubApiFeature("pull_request_detail", () => handleGET(request));
}

/**
 * PR1件のヘッダー情報・本文・コメントを取得する。一覧（`/api/pull-requests`）と同じく
 * キャッシュせず都度GitHub APIから読む。1回で4リクエスト（PR本体・会話コメント・レビュー・
 * レビューコメント）、openなPRではCI状態を足して5リクエストを消費するため、呼ぶのは
 * ユーザーがPRを選んだ・画面内のリンクからPRを開いたときだけ（ポーリングはしない）。
 *
 * 一覧に載っていないPR（マージ済み・クローズ済み）も画面内のリンクから開けるようにしたため
 * （#1260）、ヘッダー表示用の`summary`もあわせて返す。
 */
async function handleGET(request: NextRequest) {
  const userId = await requireUserId();
  if (!userId) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const { searchParams } = new URL(request.url);
  const owner = searchParams.get("owner");
  const repo = searchParams.get("repo");
  const numberParam = searchParams.get("number");

  if (!owner || !repo || !numberParam || Number.isNaN(Number(numberParam))) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }
  const number = Number(numberParam);

  const repository = await db.repository.findFirst({
    where: {
      fullName: `${owner}/${repo}`,
      installation: { userInstallations: { some: { userId } } },
    },
    include: { installation: true },
  });
  if (!repository) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  try {
    const token = await getInstallationToken(repository.installation.installationId);
    const [pullRequest, comments, reviews, reviewComments] = await Promise.all([
      // マージ可否が未判定なら短く取り直す（#5178）。詳細はポーリングしないため、初回のnullを
      // そのまま返すと「競合: 確認中」が再読み込みまで残る
      fetchPullRequest(owner, repo, number, token).then((first) =>
        settlePullRequestMergeable(first, () => fetchPullRequest(owner, repo, number, token)),
      ),
      // PRの会話コメントはissueコメントと同じエンドポイントで取れる（GitHubではPRもissue）。
      fetchCommentsForIssue(owner, repo, number, token),
      fetchPullRequestReviews(owner, repo, number, token),
      fetchPullRequestReviewComments(owner, repo, number, token),
    ]);

    // CI状態はまだマージ・レビューの判断が要るPRでしか意味を持たない。closedなPRや
    // draftでは追加の1リクエストを使わずunknownのままにする（一覧側と同じ方針）。
    // 自動マージ可否の判定の進み具合（#1968）も同じ1回のクエリから取り出す。
    // iOS事前検証（#4882）も同じ条件で並行して引く（Issue詳細の対応PRと同じ。#4140）。
    // 取得に失敗しても詳細全体は落とさず、「記録なし」として出す（成功とは推測しない）。
    const checkable = pullRequest.state === "open" && !pullRequest.draft;
    const [{ ciState, mergeJudgement }, iosPrecheck] = await Promise.all([
      checkable
        ? fetchRefCheckState(owner, repo, pullRequest.head.sha, token)
        : { ciState: "unknown" as const, mergeJudgement: MERGE_JUDGEMENT_UNKNOWN },
      checkable ? fetchIosPrecheck(owner, repo, number, token) : null,
    ]);

    // 対応Issueの`00.check-user`と、その理由（#1490）を合流させる（#1469）。GitHub APIは
    // 消費せず、DBキャッシュを1件引くだけ。番号の推定は一覧と同じ純粋関数を通す。
    const linkedIssueNumber = extractLinkedIssueNumber({
      headRef: pullRequest.head.ref,
      title: pullRequest.title,
      body: pullRequest.body,
    });
    const checkUserReasons = await fetchCheckUserIssueReasons(
      linkedIssueNumber === null
        ? []
        : [{ repositoryId: repository.id, issueNumbers: [linkedIssueNumber] }],
    );
    const checkUserKey =
      linkedIssueNumber === null ? null : checkUserIssueKey(repository.id, linkedIssueNumber);

    // 自動修復ワークフローが配られているかは、修復ボタンを出すPRでだけ確かめる（#1960）。
    // 一覧と同じキャッシュを通るので、一覧から開いた直後は追加のAPI消費が無い。
    const repairWorkflowAvailability = await fetchRepairWorkflowAvailability(
      owner,
      repo,
      { number: pullRequest.number, baseRef: pullRequest.base.ref, headRef: pullRequest.head.ref },
      repairKindsFor(
        {
          state: pullRequest.state === "closed" ? "closed" : "open",
          draft: pullRequest.draft,
          ciState,
          baseRef: pullRequest.base.ref,
          headRef: pullRequest.head.ref,
          headSha: pullRequest.head.sha,
          reviewVerdict: parsePullRequestReviewVerdict(pullRequest.body),
        },
        pullRequest.mergeable,
      ),
      token,
    );

    // いま走っている自動修復（#2072）。GitHub APIは消費せず、DBを1件引くだけ。
    // 症状（コンフリクト・CI失敗）が消えていれば、終了の報告が届いていなくても出さない（#2165）。
    const repairRun = visibleRepairRun(
      await fetchActivePullRequestRepairRun(repository.fullName, number),
      { mergeable: pullRequest.mergeable, ciState },
    );

    // GitHubがマージを止めている（`blocked`）ときだけ、必須チェックの未成功を引く（#4884）。
    // CI状態はios-precheckのような必須のcommit statusを数えないため、緑のまま押すと405になる。
    const unmetRequiredChecks =
      pullRequest.state === "open" && !pullRequest.draft && pullRequest.mergeable_state === "blocked"
        ? await fetchUnmetRequiredChecks(owner, repo, pullRequest.base.ref, pullRequest.head.sha, token)
        : undefined;

    const summary = toPullRequestSummary(
        pullRequest,
        { fullName: repository.fullName, private: repository.private },
        {
          merged: pullRequest.merged,
          ciState,
          mergeJudgement,
          // 詳細は単体取得（`fetchPullRequest`）のレスポンスに`mergeable`を含むため、
          // 一覧のようにGraphQLで取り直す必要はない（#1742）。
          mergeable: pullRequest.mergeable,
          mergeableState: pullRequest.mergeable_state,
          unmetRequiredChecks,
          linkedIssueCheckUser: checkUserKey !== null && checkUserReasons.has(checkUserKey),
          linkedIssueCheckReason:
            checkUserKey === null ? null : (checkUserReasons.get(checkUserKey) ?? null),
          repairWorkflowAvailability,
          repairRun,
        },
      );
    summary.iosPrecheck = iosPrecheck;
    // 現在のHEADに対するエージェント別のAIレビュー。mainへ直接マージするPRの確認ダイアログが読む（#6704）
    summary.agentReviews = checkable
      ? ((
          await fetchPullRequestAgentReviews([
            { repositoryFullName: repository.fullName, pullRequestNumber: number, headSha: pullRequest.head.sha },
          ])
        ).get(agentReviewKey(repository.fullName, number)) ?? [])
      : [];
    // 本番公開後のdevelop同期PRへの巡回の自動マージ判定（#5081）
    if (summary.state === "open" && summary.baseRef === "develop" && summary.headRef.startsWith(DEVELOP_SYNC_BRANCH_PREFIX)) {
      summary.developSyncAutoMerge = developSyncAutoMergeOutlook(repository.fullName, number, summary.headSha);
    }

    // 新方式の公開PRの公開の記録（#5900）。一覧と同じ取得で、詳細の見出しを一覧とそろえる
    if (isPublishPullRequest(summary)) {
      summary.publication =
        (
          await fetchPullRequestPublications([summary], async () => token).catch((error: unknown) => {
            console.error("[GET /api/pull-requests/detail] 公開の記録の取得に失敗しました", error);
            return new Map();
          })
        ).get(publicationKey(repository.fullName, number)) ?? null;
    }

    applyPublicationCiDisplay(summary);

    // ユーザーのマージが必要な理由（#4088）。必要なPRでだけ、対応Issueのコメントを1回読む。
    let userMergeReasons: MergeCheckReasons | null = null;
    if (requiresUserMerge(summary)) {
      userMergeReasons = await resolveUserMergeReasons({
        kind: summary.kind,
        repositoryId: repository.id,
        owner,
        repo,
        linkedIssueNumber,
        token,
      });
    }

    // レビュー指摘への対応パネル（#4482）。要修正・要確認が付いたopenなPRでだけ、
    // 紐づくIssueの「現在のHEADへの修正依頼」と、ローカル対応中（11.local）かを引く。
    let reviewResponse: PullRequestReviewResponseContext | null = null;
    if (
      summary.state === "open" &&
      !summary.merged &&
      linkedIssueNumber !== null &&
      summary.reviewVerdict &&
      needsReviewAttention(summary.reviewVerdict.reviewKind)
    ) {
      reviewResponse = await resolveReviewResponseContext({
        repositoryId: repository.id,
        repositoryFullName: `${owner}/${repo}`,
        owner,
        repo,
        issueNumber: linkedIssueNumber,
        headSha: pullRequest.head.sha,
        token,
      });
    }

    // レビューの確認事項（#6636）。要修正・要確認のopenなPRでだけ読む。読めなければ回答欄を出さない
    const reviewQuestions =
      summary.state === "open" &&
      !summary.merged &&
      linkedIssueNumber !== null &&
      summary.reviewVerdict &&
      needsReviewAttention(summary.reviewVerdict.reviewKind)
        ? await loadReviewQuestions({
            repositoryFullName: `${owner}/${repo}`,
            pullRequestNumber: number,
            issueNumber: linkedIssueNumber,
            headSha: pullRequest.head.sha,
            token,
          }).catch((error: unknown) => {
            console.error(`[GET /api/pull-requests/detail] review-questions ${owner}/${repo}#${number}:`, error);
            return null;
          })
        : null;

    // 現在のレビュー判定への「確認済み・対応済み」の記録（#5159）。PRのコメントから読むので、
    // 紐づくIssueが無いPRでも出せる。信頼するのはApp botの投稿だけ（`currentAcknowledgement`）
    const ackSha = summary.reviewVerdict?.reviewedSha ?? null;
    const reviewAcknowledgement =
      summary.state === "open" && !summary.merged && ackSha && needsReviewAttention(summary.reviewVerdict!.reviewKind)
        ? currentAcknowledgement(
            comments.map((comment) => ({
              body: comment.body,
              author: { login: comment.user?.login ?? "", type: comment.user?.type },
            })),
            ackSha,
            process.env.NEXT_PUBLIC_GITHUB_APP_SLUG,
          )
        : null;

    // 対応Issueの`00.check-user`で止まっているときの直接原因（#5080）。対象のPRでだけtimelineを1回読む
    const stopCause =
      linkedIssueNumber !== null && shouldResolveStopCause(summary)
        ? await resolvePullRequestStopCause({
            owner,
            repo,
            issueNumber: linkedIssueNumber,
            checkReason: summary.linkedIssueCheckReason,
            judgement: summary.mergeJudgement.autoMergeRun ?? null,
            token,
          })
        : null;

    const detail: PullRequestDetail = {
      id: `${repository.fullName}#${number}`,
      summary,
      body: pullRequest.body ?? "",
      additions: pullRequest.additions,
      deletions: pullRequest.deletions,
      changedFiles: pullRequest.changed_files,
      commits: pullRequest.commits,
      events: buildPullRequestEvents({ comments, reviews, reviewComments }),
      fetchedAt: new Date().toISOString(),
      userMergeReasons,
      reviewResponse,
      reviewQuestions,
      reviewAcknowledgement,
      stopCause,
    };
    return NextResponse.json(detail);
  } catch (error) {
    console.error(`[GET /api/pull-requests/detail] ${owner}/${repo}#${number}:`, error);
    return NextResponse.json(
      { error: "github_api_error", message: githubApiErrorMessage(error) },
      { status: 502 },
    );
  }
}

/** PR1件のiOS事前検証の要約。取得できなければnull（記録なしと同じ扱い） */
async function fetchIosPrecheck(
  owner: string,
  repo: string,
  number: number,
  token: string,
): Promise<IosPrecheckSummary | null> {
  try {
    const rollups = await fetchPullRequestRollups([{ owner, repo, number }], token, { includeIosPrecheck: true });
    return rollups.get(pullRequestRollupKey(owner, repo, number))?.iosPrecheck ?? null;
  } catch (error) {
    console.warn(`[GET /api/pull-requests/detail] iOS事前検証を取得できませんでした ${owner}/${repo}#${number}:`, error);
    return null;
  }
}

/**
 * 対応パネルが「依頼済み」「依頼できない」を押す前に出すための材料（#4482）。
 * 11.local・closedはDBのIssueキャッシュから読み（GitHub APIを消費しない）、依頼コメントはIssueの
 * コメントを1回読む。**読めなければ`fetchFailed`にする**——依頼済みを見落として二重に送るより、
 * 「確認できなかった」と出して送信側（同じ依頼は重複として返る）に任せる。
 */
async function resolveReviewResponseContext(params: {
  repositoryId: string;
  repositoryFullName: string;
  owner: string;
  repo: string;
  issueNumber: number;
  headSha: string;
  token: string;
}): Promise<PullRequestReviewResponseContext> {
  const issue = await db.issue
    .findFirst({
      where: { repositoryId: params.repositoryId, number: params.issueNumber },
      select: { state: true, labels: { where: { name: "11.local" }, select: { name: true } } },
    })
    .catch(() => null);
  const local = (issue?.labels.length ?? 0) > 0;
  const closed = issue?.state === "CLOSED";
  // 「Issueのセッションで直す」の送り先（#5493）と、11.localの外し忘れの判定（#5160）は、
  // 同じセッションの記録（最後に報告された1件）から決める。読めなければnull（分からない）にして、
  // 送り先のボタンを出さず、11.localの文言は従来どおり「対応中」に倒す
  const session = await findDispatchSessionForIssue({
    repositoryFullName: params.repositoryFullName,
    issueNumber: params.issueNumber,
  }).then(
    (row) => ({ ok: true as const, row }),
    () => ({ ok: false as const, row: null }),
  );
  const sessionAlive = local && session.ok ? session.row?.state === "ALIVE" : null;
  const reviewFixRoute = session.ok ? resolveReviewFixSessionRoute(session.row) : null;
  try {
    const comments = await fetchCommentsForIssue(params.owner, params.repo, params.issueNumber, params.token);
    let currentFixRequest = findCurrentFixRequest(comments, params.headSha);
    let interruptedFixRequest = findInterruptedFixRequest(comments, params.headSha);
    // 依頼のあとに積んだジョブが届かずに終わったなら、「依頼済み」で待たせず「中断」にする（#5493）
    if (currentFixRequest) {
      const failure = await findReviewFixJobFailure({
        repositoryFullName: params.repositoryFullName,
        issueNumber: params.issueNumber,
        requestedAt: currentFixRequest.createdAt,
      });
      if (failure) {
        interruptedFixRequest = {
          kind: "failed",
          reason: failure,
          requestUrl: currentFixRequest.commentUrl,
          resultUrl: null,
        };
        currentFixRequest = null;
      }
    }
    return {
      issueNumber: params.issueNumber,
      linkedIssueLocal: local,
      linkedIssueSessionAlive: sessionAlive,
      linkedIssueClosed: closed,
      currentFixRequest,
      interruptedFixRequest,
      noChangeFixReply: findNoChangeFixReply(comments, params.headSha),
      fetchFailed: false,
      reviewFixRoute,
    };
  } catch (error) {
    console.error(`[GET /api/pull-requests/detail] fix-request lookup ${params.owner}/${params.repo}#${params.issueNumber}:`, error);
    return {
      issueNumber: params.issueNumber,
      linkedIssueLocal: local,
      linkedIssueSessionAlive: sessionAlive,
      linkedIssueClosed: closed,
      currentFixRequest: null,
      interruptedFixRequest: null,
      fetchFailed: true,
      reviewFixRoute,
    };
  }
}

/** GitHubとDBの時計のずれを見込む幅。依頼コメントの投稿はジョブの投入より先なので、少し前から探す */
const REVIEW_FIX_JOB_LOOKBACK_MS = 60_000;

/**
 * 依頼のあとに積まれた、依頼を渡すジョブ（再開・起動の`LAUNCH`か、固定の1行の`INSTRUCTION`）の
 * 最新1件が届かずに終わっていれば、その理由を返す（#5493）。読めなければnull（依頼済みのまま）。
 */
async function findReviewFixJobFailure(params: {
  repositoryFullName: string;
  issueNumber: number;
  requestedAt: string;
}): Promise<string | null> {
  const requestedAt = Date.parse(params.requestedAt);
  if (Number.isNaN(requestedAt)) return null;
  const job = await db.dispatchJob
    .findFirst({
      where: {
        repositoryFullName: params.repositoryFullName,
        issueNumber: params.issueNumber,
        createdAt: { gte: new Date(requestedAt - REVIEW_FIX_JOB_LOOKBACK_MS) },
        OR: [{ kind: "LAUNCH" }, { kind: "INSTRUCTION", instruction: REVIEW_FIX_SESSION_INSTRUCTION }],
      },
      orderBy: { createdAt: "desc" },
      select: { status: true, message: true },
    })
    .catch(() => null);
  return reviewFixJobFailureReason(job);
}

/**
 * 止まった原因を対応Issueのtimelineから決める（#5080）。**読めなければ`fetch-failed`にする**——
 * 取れなかったことを「原因なし」や推測で埋めない。timelineの最後が`00.check-user`の解除なら、
 * キャッシュより新しい情報としてラベルは外れていると読み、nullを返す（カードを出さない）。
 */
async function resolvePullRequestStopCause(params: {
  owner: string;
  repo: string;
  issueNumber: number;
  checkReason: CheckUserReason | null;
  judgement: PullRequestStopCause["judgement"];
  token: string;
}): Promise<PullRequestStopCause | null> {
  const base = {
    issueNumber: params.issueNumber,
    issueUrl: `https://github.com/${params.owner}/${params.repo}/issues/${params.issueNumber}`,
    judgement: params.judgement,
  };
  try {
    const timeline = await fetchIssueTimeline<StopCauseTimelineEvent>(
      params.owner,
      params.repo,
      params.issueNumber,
      params.token,
    );
    const resolved = resolveStopCause({ timeline, checkReason: params.checkReason });
    return resolved === null ? null : { ...base, ...resolved };
  } catch (error) {
    console.error(`[GET /api/pull-requests/detail] stop-cause lookup ${params.owner}/${params.repo}#${params.issueNumber}:`, error);
    return {
      ...base,
      labeledAt: null,
      cause: { status: "unidentified", why: "fetch-failed", investigate: [] },
    };
  }
}

/** リリースPR（develop→main）はIssueの判定と無関係に、常にユーザーがマージする */
const RELEASE_MERGE_REASON: MergeCheckReasons = {
  // 固定文で出所が無いので、出所の行を出さない
  source: "unknown",
  items: ["develop→mainのリリースPRは、自動マージ不可カテゴリとして常にユーザーがマージします"],
  postedAtLabel: null,
};

async function resolveUserMergeReasons(params: {
  kind: string;
  repositoryId: string;
  owner: string;
  repo: string;
  linkedIssueNumber: number | null;
  token: string;
}): Promise<MergeCheckReasons> {
  if (params.kind === "release") return RELEASE_MERGE_REASON;
  if (params.linkedIssueNumber === null) return resolveMergeCheckReasons([]);
  const rawComments = await fetchCommentsForIssue(params.owner, params.repo, params.linkedIssueNumber, params.token);
  return resolveMergeCheckReasons(rawComments.map(mapComment));
}
