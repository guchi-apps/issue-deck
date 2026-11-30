import { NextResponse } from "next/server";

import { requireUserId } from "@/lib/auth-user";
import { db } from "@/lib/db";
import { withGithubApiFeature } from "@/lib/github/api-usage";
import { getInstallationToken } from "@/lib/github/app-auth";
import {
  type CiState,
  DRAFT_PULL_REQUEST_CHECK_STATE,
  fetchLatestDeployWorkflowRun,
  fetchLatestReleaseWorkflowRun,
  fetchOpenPullRequestsForBase,
  fetchRefCheckState,
  type RefCheckState,
} from "@/lib/github/release-api";
import {
  isWaitingUserMerge,
  resolveFailedReleaseWorkflow,
  summarizeReleaseStatus,
  type ReleaseButtonStatus,
  type ReleaseMergeTarget,
  type ReleaseStatusSummaryInput,
} from "@/lib/github/release-button-status";
import { releaseWorkflowExists } from "@/lib/github/release-workflow-cache";
import { isMergeJudgementPending, isReleaseHeadRef } from "@/lib/pull-request-list";
import {
  describeReleaseVerificationBadge,
  releaseVerificationBlock,
  resolvePullRequestReleaseVerification,
  type ReleaseVerificationBadgeInfo,
} from "@/lib/release-candidate-status";
import { loadPublishApprovedPullRequests } from "@/lib/release-publish-approval-run";
import { fetchReleaseChecks, releaseChecksKey } from "@/lib/pull-request-release-checks";
import { isRcReleaseCandidateHeadRef } from "@/lib/release-branch";
import { isReleaseJourneyNeedingUser, resolveReleaseJourney } from "@/lib/release-journey";

export type ReleasePendingMerge = {
  mergeTarget: ReleaseMergeTarget;
  pullRequestNumber: number;
  pullRequestUrl: string;
  pullRequestTitle: string;
  /**
   * マージ対象PRのCI状態。**`failure`でも一覧から外さない。** マージできない状態にあること自体を
   * 画面へ出し、「マージすればよい」と「CIが落ちていて直す必要がある」を区別するため（#1059）。
   */
  ciState: CiState;
  /** 新方式の候補で人に求める操作の文言（#5076。工程の見出し）。旧方式はnull */
  actionLabel: string | null;
};

/**
 * リポジトリ1件ぶんのリリース状況。`status`が`idle`のリポジトリは返さない
 * （画面側は「返ってきたもの＝動きがあるもの」として扱う）。
 */
export type RepositoryReleaseStatus = {
  repoFullName: string;
  status: ReleaseButtonStatus;
  /** `error`のとき、どちらの実行が失敗しているか */
  failedWorkflow: "deploy" | "release" | null;
  /** 人が動く番か（#5423。ブランチ画面ヘッダーの「手が要るもの」と同じ基準） */
  needsUser: boolean;
  /** 人のマージ操作を待っているPR。待っていなければnull */
  pendingMerge: ReleasePendingMerge | null;
  /** リリース候補の統合検証・全体レビューの進行・問題（#4390）。あれば`pendingMerge`はnull。無ければ省く */
  verification?: ReleaseVerificationBadgeInfo;
};

export function GET() {
  // 元は「mainマージ待ち」だけを返していたが、#1117でリリース状況のサマリを返すようになった。
  // 消費するリクエスト数の桁は変わっていないため、過去の集計と分断しないようキーは据え置く。
  return withGithubApiFeature("release_pending_merges", handleGET);
}

async function handleGET() {
  const userId = await requireUserId();
  if (!userId) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  // 母集団は「ブランチ」画面（`/api/branch-flow`）と揃え、リリースworkflowを持つかどうかは
  // 後段の`releaseWorkflowExists`だけで決める（#1727）。
  // 元は`hasClaudeWorkflow: true`で先に絞っていたが、これは`claude-issue-dispatch.yml`の有無で
  // 「リリースworkflow導入済み」を代用していたもので、#1538が「ブランチ」画面のボタンについて
  // 既に取り除いた代用と同じものだった。無人実行（計画〜実装）を入れずにリリースフローだけを
  // 載せたリポジトリ（`subpc`・`vps`）では、ボタンは出るのに通知ベルとスマホのバッジにだけ
  // 出てこない、という食い違いになる。
  const repositories = await db.repository.findMany({
    where: {
      archived: false,
      installation: { userInstallations: { some: { userId } } },
    },
    orderBy: { fullName: "asc" },
    include: { installation: true },
  });

  if (repositories.length === 0) {
    return NextResponse.json({ releaseStatuses: [] });
  }

  // 同一installationのリポジトリ間でトークン取得を使い回し、無駄なAPI呼び出しを避ける。
  const tokenPromises = new Map<number, Promise<string>>();
  function tokenFor(installationId: number): Promise<string> {
    let token = tokenPromises.get(installationId);
    if (!token) {
      token = getInstallationToken(installationId);
      tokenPromises.set(installationId, token);
    }
    return token;
  }

  // 状況を取れなかったリポジトリ（#5774。画面が「動きなし」と読まないよう返す）
  const failedRepositories: string[] = [];
  const results = await Promise.all(
    repositories.map(async (repository): Promise<RepositoryReleaseStatus | null> => {
      try {
        const token = await tokenFor(repository.installation.installationId);
        const available = await releaseWorkflowExists(repository.ownerLogin, repository.name, token);
        if (!available) return null;

        const [developBasePullRequests, mainBasePullRequests, workflowRun, deployWorkflowRun] =
          await Promise.all([
            fetchOpenPullRequestsForBase(repository.ownerLogin, repository.name, "develop", token),
            fetchOpenPullRequestsForBase(repository.ownerLogin, repository.name, "main", token),
            // 実行中・失敗の検出にはPRだけでは足りないため、リリースworkflowと本番デプロイの
            // 最新runも取る（#1117）。リリースworkflowを持たないリポジトリはこの行まで来ない。
            fetchLatestReleaseWorkflowRun(repository.ownerLogin, repository.name, token),
            fetchLatestDeployWorkflowRun(repository.ownerLogin, repository.name, token),
          ]);

        // mainへのマージ待ち（develop→mainのPRがオープン中）を最優先で検出する。
        // headは`release-main/vX.Y.Z`（#2117）。参照タグが古いリポジトリではまだ`develop`。
        const releasePr = mainBasePullRequests.find((pr) => isReleaseHeadRef(pr.head.ref)) ?? null;
        const bumpPr =
          developBasePullRequests.find((pr) => pr.head.ref.startsWith("release/v")) ?? null;

        // CI状態は「今マージ待ちにあたるPR」の分だけ取る（1リポジトリにつき最大1回）。
        //
        // 見るのはリリースPRのheadブランチ（`release-main/vX.Y.Z`。#2117以前は`develop`）の
        // チェック。**GitHubがPRのChecksとして数えるものだけ**で、`issues`や
        // `workflow_dispatch`で起動した無人実行のワークフローは入らない（#1578。
        // `lib/github/check-rollup.ts`）。ワークフロー名でCIを特定する方式はファイル名が
        // リポジトリごとに違う（asset-managerはtest.yml）ため採らず、集約値をそのまま使う。
        // 画面側の表記を「CI失敗」ではなく「チェック失敗」にしているのはこのため。
        //
        // **CI状態と一緒に自動マージ可否の判定の進み具合も取る**（#2326）。同じ
        // `statusCheckRollup`から取り出せるためGitHub APIの消費は増えず、Claudeのレビューが
        // 走っている最中に「mainへマージ待ち」と促してしまうのを止められる。
        //
        // **draftのPRはチェックを読まない**（#4916。`DRAFT_PULL_REQUEST_CHECK_STATE`）。ブランチ画面の
        // PR一覧と同じ扱いにし、正式バンプ前の候補で通知だけが「チェック失敗」になるのを防ぐ。
        const releaseCheck: RefCheckState | null = releasePr
          ? releasePr.draft
            ? DRAFT_PULL_REQUEST_CHECK_STATE
            : await fetchRefCheckState(
              repository.ownerLogin,
              repository.name,
              releasePr.head.ref,
              token,
            )
          : null;
        const bumpCheck: RefCheckState | null =
          !releasePr && bumpPr
            ? bumpPr.draft
              ? DRAFT_PULL_REQUEST_CHECK_STATE
              : await fetchRefCheckState(
                repository.ownerLogin,
                repository.name,
                bumpPr.head.ref,
                token,
              )
            : null;
        const releaseCiState = releaseCheck?.ciState ?? null;
        const bumpCiState = bumpCheck?.ciState ?? null;
        const releaseJudgementPending = isMergeJudgementPending(releaseCheck?.mergeJudgement);
        // 統合検証・全体レビューの状態（#4390）。ブランチ画面と同じ`fetchReleaseChecks`をDBから引く
        // （GitHub APIは増えない）。読めなければ「取得不能」になり、マージ待ちとは数えない
        const releaseChecks = releasePr
          ? ((
              await fetchReleaseChecks([
                {
                  repositoryFullName: repository.fullName,
                  number: releasePr.number,
                  baseRef: releasePr.base?.ref ?? "main",
                  headRef: releasePr.head.ref,
                  baseSha: releasePr.base?.sha ?? null,
                  headSha: releasePr.head.sha,
                },
              ])
            ).get(releaseChecksKey(repository.fullName, releasePr.number)) ?? null)
          : null;
        const releaseVerification = releasePr
          ? resolvePullRequestReleaseVerification({
              // `fetchOpenPullRequestsForBase(..., "main")`で引いたPRなのでbaseはmain
              baseRef: releasePr.base?.ref ?? "main",
              headRef: releasePr.head.ref,
              releaseChecks,
            })
          : null;
        // 新方式の候補は、ブランチ画面・PR一覧と同じ工程（#5076）で人の番かを決める。公開承認待ち・失効・
        // 自動公開の停止は数え、承認後の自動公開は数えない。文言も「mainへマージ待ち」でなく工程の見出しを使う
        const journey =
          releasePr && isRcReleaseCandidateHeadRef(releasePr.head.ref) && releaseCheck
            ? resolveReleaseJourney({
                bumpPullRequest: null,
                candidatePullRequest: {
                  state: "open",
                  merged: false,
                  draft: releasePr.draft === true,
                  baseRef: releasePr.base?.ref ?? "main",
                  headRef: releasePr.head.ref,
                  ciState: releaseCheck.ciState,
                  ciChecks: [],
                  mergeJudgement: releaseCheck.mergeJudgement,
                  releaseChecks,
                  iosPrecheck: null,
                },
                mergeTarget: null,
                deploy: null,
              })
            : null;
        // 公開承認済みなら、マージ待ちとして数えない（#5064）
        const publishApproved = releasePr
          ? (await loadPublishApprovedPullRequests(repository.fullName, [
              { number: releasePr.number, baseSha: releasePr.base?.sha ?? null, headSha: releasePr.head.sha },
            ])).has(releasePr.number)
          : false;
        const bumpJudgementPending = isMergeJudgementPending(bumpCheck?.mergeJudgement);

        // `release_pending`（developだけbump済みでdevelop→mainのPRが未作成）は判定しない。
        // 判定には`package.json`の版数取得が1リポジトリあたり2回増えるのに対し、その状態は
        // ほぼ常にリリースworkflowのrunが実行中か失敗として現れるため（#1117）。
        const summaryInput: ReleaseStatusSummaryInput = {
          workflowRun,
          deployWorkflowRun,
          // develop→mainのPRを優先する上記の方針に合わせ、そちらがオープン中の間は
          // バンプPRを見ない（`/api/repositories/release`の`phase`とは優先順位が逆になる）。
          bumpPullRequest:
            !releasePr && bumpPr
              ? { ciState: bumpCiState, mergeJudgementPending: bumpJudgementPending }
              : null,
          releasePullRequest: releasePr
            ? {
                ciState: releaseCiState,
                mergeJudgementPending: releaseJudgementPending,
                verification: releaseVerification ? releaseVerificationBlock(releaseVerification) : null,
                publishApproved,
                ...(journey ? { journeyNeedsUser: isReleaseJourneyNeedingUser(journey) } : {}),
              }
            : null,
          releasePending: false,
        };
        const status = summarizeReleaseStatus(summaryInput);
        if (status === "idle") return null;

        // CI実行中と自動マージ可否の判定中はまだマージできないため、マージ待ちとして
        // 数えない（#1433・#2326）。**基準は`isWaitingUserMerge`の1か所**で、
        // `summarizeReleaseStatus`のaction_required判定と同じものを通す（#2376で書き写しをやめた）。
        const releaseWaiting = isWaitingUserMerge(summaryInput.releasePullRequest);
        const bumpWaiting = isWaitingUserMerge(summaryInput.bumpPullRequest);

        let pendingMerge: ReleasePendingMerge | null = null;
        if (releasePr && releaseCiState !== null && releaseWaiting) {
          pendingMerge = {
            mergeTarget: "main",
            pullRequestNumber: releasePr.number,
            pullRequestUrl: releasePr.html_url,
            pullRequestTitle: releasePr.title,
            ciState: releaseCiState,
            actionLabel: journey?.headline?.label ?? null,
          };
        } else if (bumpPr && bumpCiState !== null && bumpWaiting) {
          // developへのマージ待ち（バンプPRがCI通過後も残っている＝auto-merge滞留）を検出する。
          pendingMerge = {
            mergeTarget: "develop",
            pullRequestNumber: bumpPr.number,
            pullRequestUrl: bumpPr.html_url,
            pullRequestTitle: bumpPr.title,
            ciState: bumpCiState,
            actionLabel: null,
          };
        }

        const failedWorkflow = resolveFailedReleaseWorkflow(summaryInput);
        // ブランチ画面ヘッダーの「手が要るもの」と同じ基準（#5423）。新方式の候補は工程の担当で決め
        // （検証の判断待ちは`pendingMerge`がnullでも数える）、旧方式はマージ待ちで数える。
        // デプロイ失敗は人が見る番として数える
        const needsUser = (journey ? isReleaseJourneyNeedingUser(journey) : pendingMerge !== null) || failedWorkflow === "deploy";

        return {
          repoFullName: repository.fullName,
          status,
          failedWorkflow,
          needsUser,
          pendingMerge,
          verification:
            (releaseVerification && describeReleaseVerificationBadge(releaseVerification)) ?? undefined,
        };
      } catch (error) {
        // 1リポジトリの取得失敗で他リポジトリの表示まで巻き込まないよう、ログのみ残してスキップする。
        console.error(
          `[GET /api/repositories/release-pending-merges] ${repository.fullName}:`,
          error,
        );
        failedRepositories.push(repository.fullName);
        return null;
      }
    }),
  );

  return NextResponse.json({
    releaseStatuses: results.filter((result): result is RepositoryReleaseStatus => result !== null),
    failedRepositories,
  });
}
