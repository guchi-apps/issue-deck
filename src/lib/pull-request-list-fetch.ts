import {
  agentReviewKey,
  fetchPullRequestAgentReviews,
} from "@/lib/dispatch/pr-review-agent-summary";
import { db } from "@/lib/db";
import { getInstallationToken } from "@/lib/github/app-auth";
import { pullRequestRollupKey, type PullRequestRollupTarget } from "@/lib/github/check-rollup";
import {
  autoRepairLoopKey,
  fetchPullRequestAutoRepairSummaries,
} from "@/lib/github/pull-request-auto-repair-status";
import { repairKindsFor } from "@/lib/github/pull-request-repair";
import {
  fetchActivePullRequestRepairRuns,
  repairRunKey,
  visibleRepairRun,
} from "@/lib/github/pull-request-repair-run";
import { toPullRequestSummary } from "@/lib/github/pull-request-summary";
import {
  fetchClosedPullRequests,
  fetchOpenPullRequests,
  type GithubApiOpenPullRequest,
} from "@/lib/github/pull-requests-api";
import {
  fetchPullRequestCiStates,
  UNKNOWN_PULL_REQUEST_CI_STATE,
  type PullRequestCiState,
} from "@/lib/github/release-api";
import type { IosPrecheckSummary } from "@/lib/github/ios-precheck";
import { isReleasePullRequest } from "@/lib/release-merge-gate";
import { DEVELOP_SYNC_BRANCH_PREFIX } from "@/lib/release-develop-sync";
import { developSyncAutoMergeOutlook } from "@/lib/release-develop-sync-run";
import { fetchReleaseAutoFixIssues, releaseAutoFixKey } from "@/lib/release-auto-fix-pull-requests";
import { fetchRepairWorkflowAvailability } from "@/lib/github/repair-workflow-cache";
import { fetchReleaseChecks, releaseChecksKey } from "@/lib/pull-request-release-checks";
import { checkUserIssueKey, fetchCheckUserIssueReasons } from "@/lib/pull-request-check-user";
import { isPublishPullRequest } from "@/lib/publish-flow/branch";
import { publicationKey } from "@/lib/pull-request-publication";
import { fetchPullRequestPublications } from "@/lib/pull-request-publication-fetch";
import type {
  PullRequestListResponse,
  PullRequestListScope,
  PullRequestPublicationState,
  PullRequestSummary,
} from "@/types/pull-request";

/**
 * ユーザーの連携リポジトリ全体のPull Request一覧を取得する。`GET /api/pull-requests`と、
 * AIDE向けの集計API（#3999）が同じ取得（installation単位のCI一括取得・ETag・部分失敗）を使う。
 * 既定はマージ待ち（open）のみ。`scope: "all"`のときだけクローズ済みも足す（#1312）。
 */
export async function fetchPullRequestListForUser(
  userId: string,
  scope: PullRequestListScope,
): Promise<PullRequestListResponse> {
  // 一覧の母集団はIssue一覧と揃えて「連携済みリポジトリ」全体とし、そこからユーザーが
  // 左メニューで非表示にしたもの（HiddenRepository）とアーカイブ済みを除く。
  // 1リポジトリにつき1回（`scope=all`なら2回）GitHub APIを呼ぶため、母集団の広さがそのまま
  // 取得コストになる（このRESTはETagの条件付きGETが効くので、変化が無ければレート制限を
  // 消費しない）。CI状態のGraphQLはPR件数ではなくinstallationごとの回数で済ませている（#1962）。
  const hiddenRepositoryIds = (
    await db.hiddenRepository.findMany({ where: { userId }, select: { repositoryId: true } })
  ).map((row) => row.repositoryId);

  const repositories = await db.repository.findMany({
    where: {
      archived: false,
      id: { notIn: hiddenRepositoryIds },
      installation: { userInstallations: { some: { userId } } },
    },
    orderBy: { fullName: "asc" },
    include: { installation: true },
  });

  if (repositories.length === 0) {
    const empty: PullRequestListResponse = {
      pullRequests: [],
      fetchedAt: new Date().toISOString(),
      failedRepositories: [],
    };
    return empty;
  }

  // 同一installationのリポジトリ間でトークン取得を使い回す（release-pending-mergesと同じ方針）。
  const tokenPromises = new Map<number, Promise<string>>();
  function tokenFor(installationId: number): Promise<string> {
    let token = tokenPromises.get(installationId);
    if (!token) {
      token = getInstallationToken(installationId);
      tokenPromises.set(installationId, token);
    }
    return token;
  }

  const failedRepositories: string[] = [];

  // まずPR一覧そのもの（REST。ETagの条件付きGETが効く）をリポジトリごとに取る。CI状態は
  // ここでは取りに行かず、全リポジトリぶんのPRが揃ってからまとめて引く（#1962）。
  const fetched = await Promise.all(
    repositories.map(async (repository): Promise<FetchedRepository> => {
      const context: RepositoryContext = {
        ownerLogin: repository.ownerLogin,
        name: repository.name,
        fullName: repository.fullName,
        private: repository.private,
        installationId: repository.installation.installationId,
      };
      try {
        const token = await tokenFor(repository.installation.installationId);

        // クローズ済みはCI状態を取りに行かないぶん、増えるAPI呼び出しはリポジトリあたり1回だけ。
        // openと並行に投げて、`scope=all`のときだけ待ち時間が伸びることのないようにする。
        const [openPullRequests, closedPullRequests] = await Promise.all([
          fetchOpenPullRequests(repository.ownerLogin, repository.name, token),
          scope === "all"
            ? fetchClosedPullRequests(repository.ownerLogin, repository.name, token)
            : Promise.resolve<GithubApiOpenPullRequest[]>([]),
        ]);

        return { repositoryId: repository.id, context, token, openPullRequests, closedPullRequests };
      } catch (error) {
        // 1リポジトリの取得失敗で一覧全体を落とさない。取れなかったことは画面へ返す。
        console.error(`[GET /api/pull-requests] ${repository.fullName}:`, error);
        failedRepositories.push(repository.fullName);
        return {
          repositoryId: repository.id,
          context,
          token: null,
          openPullRequests: [],
          closedPullRequests: [],
        };
      }
    }),
  );

  const ciStates = await fetchCiStates(fetched, tokenFor);

  const results: RepositoryPullRequests[] = fetched.map((repository) => ({
    repositoryId: repository.repositoryId,
    context: repository.context,
    token: repository.token,
    pullRequests: [
      ...repository.openPullRequests.map((pullRequest) =>
        toOpenPullRequest(pullRequest, repository.context, ciStates),
      ),
      ...repository.closedPullRequests.map((pullRequest) =>
        toClosedPullRequest(pullRequest, repository.context),
      ),
    ],
  }));

  // 修復ボタンを出すPRにだけ、起動先ワークフローの配布状況を埋める（#1960）。コンフリクト有無
  // （`mergeable`）が決まってからでないと対象が定まらないため、CI状態のまとめ取りより後に置く。
  await Promise.all(
    results.map((result) =>
      result.token === null
        ? Promise.resolve()
        : attachRepairWorkflowAvailability(result.pullRequests, result.context, result.token),
    ),
  );

  // 対応Issueの`00.check-user`と、その理由（#1490）を合流させる（#1469）。GitHub APIは
  // 消費せず、DBキャッシュを全リポジトリぶんまとめて1クエリ引くだけ。
  const checkUserReasons = await fetchCheckUserIssueReasons(
    results.map((result) => ({
      repositoryId: result.repositoryId,
      issueNumbers: result.pullRequests
        .map((pullRequest) => pullRequest.linkedIssueNumber)
        .filter((number): number is number => number !== null),
    })),
  );
  for (const result of results) {
    for (const pullRequest of result.pullRequests) {
      const key =
        pullRequest.linkedIssueNumber === null
          ? null
          : checkUserIssueKey(result.repositoryId, pullRequest.linkedIssueNumber);
      pullRequest.linkedIssueCheckUser = key !== null && checkUserReasons.has(key);
      pullRequest.linkedIssueCheckReason = key === null ? null : (checkUserReasons.get(key) ?? null);
    }
  }

  // いま走っている自動修復（#2072）を合流させる。GitHub APIは消費せず、全リポジトリぶんを
  // まとめてDBへ1クエリ引くだけ。走っていないPRはキーが無いのでnullのままになる。
  const allPullRequests = results.flatMap((result) => result.pullRequests);
  const repairRuns = await fetchActivePullRequestRepairRuns(
    allPullRequests
      .filter((pullRequest) => pullRequest.state === "open" && !pullRequest.draft)
      .map((pullRequest) => ({
        repositoryFullName: pullRequest.repositoryFullName,
        pullRequestNumber: pullRequest.number,
      })),
  );
  for (const pullRequest of allPullRequests) {
    // 症状（コンフリクト・CI失敗）が消えたPRでは出さない（#2165）。終了の報告が届かなかった
    // 修復がDBに`running`のまま残るため、行の有無だけで出すと解消後もピルが消えない。
    pullRequest.repairRun = visibleRepairRun(
      repairRuns.get(repairRunKey(pullRequest.repositoryFullName, pullRequest.number)) ?? null,
      pullRequest,
    );
  }

  // 自動修復系列の状態（#4015）。`repairRun`と同じく全リポジトリぶんを1クエリで引く
  const autoRepairs = await fetchPullRequestAutoRepairSummaries(
    allPullRequests
      .filter((pullRequest) => pullRequest.state === "open" && !pullRequest.draft)
      .map((pullRequest) => ({
        repositoryFullName: pullRequest.repositoryFullName,
        pullRequestNumber: pullRequest.number,
      })),
  );
  for (const pullRequest of allPullRequests) {
    pullRequest.autoRepair =
      autoRepairs.get(autoRepairLoopKey(pullRequest.repositoryFullName, pullRequest.number)) ?? null;
  }

  // エージェント別のAIレビュー（#4024）。現在のHEADに対する`PR_REVIEW`ジョブを1クエリで引く
  const agentReviews = await fetchPullRequestAgentReviews(
    allPullRequests
      .filter((pullRequest) => pullRequest.state === "open" && !pullRequest.draft)
      .map((pullRequest) => ({
        repositoryFullName: pullRequest.repositoryFullName,
        pullRequestNumber: pullRequest.number,
        headSha: pullRequest.headSha,
      })),
  );
  for (const pullRequest of allPullRequests) {
    pullRequest.agentReviews =
      agentReviews.get(agentReviewKey(pullRequest.repositoryFullName, pullRequest.number)) ?? [];
  }

  // リリースPRの統合検証・全体レビューの状態（#4349）。基準SHAは一覧の応答から引き、
  // DBを1クエリ引くだけでGitHub APIは使わない
  const baseShas = new Map<string, string>();
  for (const repository of fetched) {
    for (const pullRequest of repository.openPullRequests) {
      if (pullRequest.base.sha) {
        baseShas.set(releaseChecksKey(repository.context.fullName, pullRequest.number), pullRequest.base.sha);
      }
    }
  }
  const releaseChecks = await fetchReleaseChecks(
    allPullRequests
      .filter((pullRequest) => pullRequest.state === "open")
      .map((pullRequest) => ({
        repositoryFullName: pullRequest.repositoryFullName,
        number: pullRequest.number,
        baseRef: pullRequest.baseRef,
        headRef: pullRequest.headRef,
        headSha: pullRequest.headSha,
        baseSha: baseShas.get(releaseChecksKey(pullRequest.repositoryFullName, pullRequest.number)) ?? null,
      })),
  );
  for (const pullRequest of allPullRequests) {
    pullRequest.releaseChecks =
      releaseChecks.get(releaseChecksKey(pullRequest.repositoryFullName, pullRequest.number)) ?? null;
  }

  // 本番公開後のdevelop同期PRへの巡回の自動マージ判定（#5081）。プロセス内の記録を読むだけ
  for (const pullRequest of allPullRequests) {
    if (pullRequest.state !== "open" || pullRequest.baseRef !== "develop" || !pullRequest.headRef.startsWith(DEVELOP_SYNC_BRANCH_PREFIX)) continue;
    pullRequest.developSyncAutoMerge = developSyncAutoMergeOutlook(pullRequest.repositoryFullName, pullRequest.number, pullRequest.headSha);
  }

  // 「修正を自動で続ける」が動いている修正Issueの修正PR（#5138）。DBを引くだけ
  const autoFixIssues = await fetchReleaseAutoFixIssues(
    allPullRequests.filter((pullRequest) => pullRequest.state === "open" && pullRequest.linkedIssueNumber !== null).map((pullRequest) => pullRequest.repositoryFullName),
  ).catch((error: unknown) => {
    console.error("[pull-request-list] 修正の自動継続の取得に失敗しました", error);
    return new Map<string, { candidatePrNumber: number }>();
  });
  for (const pullRequest of allPullRequests) {
    if (pullRequest.state !== "open" || pullRequest.linkedIssueNumber === null) continue;
    pullRequest.releaseAutoFix = autoFixIssues.get(releaseAutoFixKey(pullRequest.repositoryFullName, pullRequest.linkedIssueNumber)) ?? null;
  }

  // 新方式の公開PRの、進行中・あなたの番の公開の記録（#5900）。DBを1クエリ引くだけ
  const publications = await fetchPullRequestPublications(allPullRequests).catch((error: unknown) => {
    console.error("[pull-request-list] 公開の記録の取得に失敗しました", error);
    return new Map<string, PullRequestPublicationState>();
  });
  for (const pullRequest of allPullRequests) {
    if (!isPublishPullRequest(pullRequest)) continue;
    pullRequest.publication = publications.get(publicationKey(pullRequest.repositoryFullName, pullRequest.number)) ?? null;
  }

  // リリース候補PRのiOS事前検証（#4602）。通常PRには引かず、候補（リポジトリごとに高々1本）だけ
  const iosPrechecks = await fetchReleaseCandidateIosPrechecks(fetched, tokenFor);
  for (const pullRequest of allPullRequests) {
    const iosPrecheck = iosPrechecks.get(
      pullRequestRollupKey(
        pullRequest.repositoryFullName.split("/")[0],
        pullRequest.repositoryFullName.split("/")[1],
        pullRequest.number,
      ),
    );
    if (iosPrecheck !== undefined) pullRequest.iosPrecheck = iosPrecheck;
  }

  const response: PullRequestListResponse = {
    pullRequests: allPullRequests,
    fetchedAt: new Date().toISOString(),
    failedRepositories: failedRepositories.sort((a, b) => a.localeCompare(b)),
  };
  return response;
}

/**
 * リポジトリ1件ぶんの取得結果。`00.check-user`の合流に`repositoryId`が要るため、
 * summaryの配列だけでなくどのリポジトリのものかも持たせる（#1469）。
 * 修復ワークフローの配布状況（#1960）を後から埋めるのに、リポジトリとトークンも要る。
 */
type RepositoryPullRequests = {
  repositoryId: string;
  context: RepositoryContext;
  /** 取得に失敗したリポジトリではnull（後続の問い合わせもしない） */
  token: string | null;
  pullRequests: PullRequestSummary[];
};

type RepositoryContext = {
  ownerLogin: string;
  name: string;
  fullName: string;
  private: boolean;
  /** CI状態のまとめ取りを同じinstallationのPRごとに束ねるために持つ（#1962） */
  installationId: number;
};

/** CI状態を引く前の、リポジトリ1件ぶんのPR一覧（#1962） */
type FetchedRepository = {
  repositoryId: string;
  context: RepositoryContext;
  /** 取得に失敗したリポジトリではnull */
  token: string | null;
  openPullRequests: GithubApiOpenPullRequest[];
  closedPullRequests: GithubApiOpenPullRequest[];
};

/**
 * draft以外のopen PRのCI状態とコンフリクト有無を、**installationごとにまとめて**取る（#1962）。
 *
 * 以前はPR1件につきGraphQLを1回投げていたため、10秒間隔の自動更新（#1947）と合わせると
 * 消費が「360巡/時 × draft以外のopen PR数」になり、PRが14件前後で上限（5,000ポイント/時）に
 * 触れる形になっていた。共有ワークフローの参照タグを配ると14リポジトリ前後へ一斉にPRが出るので、
 * いちばん見たい場面がいちばん危ないという状態だった。
 *
 * トークンはリポジトリではなくinstallation単位なので、**別リポジトリのPRも同じ1クエリに
 * 混ぜられる**（`fetchPullRequestCiStates`がさらに件数で分割する）。
 *
 * 取得に失敗したPRはMapに現れず、呼び出し側で`unknown` / `null`へ縮退する。CI状態が取れない
 * だけで一覧そのものは返す（1件ずつ引いていたときと同じ扱い）。
 */
async function fetchCiStates(
  repositories: FetchedRepository[],
  tokenFor: (installationId: number) => Promise<string>,
): Promise<Map<string, PullRequestCiState>> {
  const targetsByInstallation = new Map<number, PullRequestRollupTarget[]>();
  for (const repository of repositories) {
    for (const pullRequest of repository.openPullRequests) {
      // draftはまだレビュー・マージの対象ではないため取りに行かない（未取得のまま返す）。
      if (pullRequest.draft) continue;
      const { installationId, ownerLogin, name } = repository.context;
      const targets = targetsByInstallation.get(installationId) ?? [];
      targets.push({ owner: ownerLogin, repo: name, number: pullRequest.number });
      targetsByInstallation.set(installationId, targets);
    }
  }

  const ciStates = new Map<string, PullRequestCiState>();
  await Promise.all(
    [...targetsByInstallation].map(async ([installationId, targets]) => {
      try {
        const token = await tokenFor(installationId);
        for (const [key, ciState] of await fetchPullRequestCiStates(targets, token)) {
          ciStates.set(key, ciState);
        }
      } catch (error) {
        // トークンが取れないなど。CI状態が出ないだけで一覧は返す。
        console.error(`[GET /api/pull-requests] installation ${installationId} のCI状態:`, error);
      }
    }),
  );
  return ciStates;
}

/**
 * 開いているリリース候補PR（base=main・head=`release-main/*`。draftを除く）のiOS事前検証を引く（#4602）。
 * 失敗しても一覧は返す（取れなかった候補はMapに現れず、「iOS検証中」を出さない）。
 */
async function fetchReleaseCandidateIosPrechecks(
  repositories: FetchedRepository[],
  tokenFor: (installationId: number) => Promise<string>,
): Promise<Map<string, IosPrecheckSummary | null>> {
  const targetsByInstallation = new Map<number, PullRequestRollupTarget[]>();
  for (const repository of repositories) {
    for (const pullRequest of repository.openPullRequests) {
      if (pullRequest.draft) continue;
      if (!isReleasePullRequest({ baseRef: pullRequest.base.ref, headRef: pullRequest.head.ref })) continue;
      const { installationId, ownerLogin, name } = repository.context;
      const targets = targetsByInstallation.get(installationId) ?? [];
      targets.push({ owner: ownerLogin, repo: name, number: pullRequest.number });
      targetsByInstallation.set(installationId, targets);
    }
  }

  const result = new Map<string, IosPrecheckSummary | null>();
  await Promise.all(
    [...targetsByInstallation].map(async ([installationId, targets]) => {
      try {
        const token = await tokenFor(installationId);
        for (const [key, state] of await fetchPullRequestCiStates(targets, token, { includeIosPrecheck: true })) {
          result.set(key, state.iosPrecheck ?? null);
        }
      } catch (error) {
        console.error(`[GET /api/pull-requests] installation ${installationId} のiOS事前検証:`, error);
      }
    }),
  );
  return result;
}

function toOpenPullRequest(
  pullRequest: GithubApiOpenPullRequest,
  repository: RepositoryContext,
  ciStates: Map<string, PullRequestCiState>,
): PullRequestSummary {
  // CI状態・コンフリクト有無（#1742）・自動マージ可否の判定の進み具合（#1968）は前段で
  // まとめて取ってある（#1962）。draftと、取得できなかったPRはここに無いため未取得
  // （`unknown` / `null`）のままになる。
  const { ciState, mergeable, mergeJudgement, ciRunId, ciChecks } =
    ciStates.get(pullRequestRollupKey(repository.ownerLogin, repository.name, pullRequest.number)) ??
    UNKNOWN_PULL_REQUEST_CI_STATE;

  // openのPRにマージ済みは存在しない。
  return toPullRequestSummary(pullRequest, repository, {
    merged: false,
    ciState,
    mergeable,
    mergeJudgement,
    ciRunId,
    ciChecks,
  });
}

/**
 * 修復ボタンを出すPRに、起動先ワークフローの配布状況を埋める（#1960）。
 *
 * **PR1件ずつの変換（`toOpenPullRequest`）ではなく、summaryが揃ってから別の一巡で埋める。**
 * CI状態はPRごとではなくまとめて取るようになった（#1962）ため、コンフリクト有無が分かるのは
 * summaryが揃った後になる。対応Issueの`00.check-user`を合流させるのと同じ「揃ってから足す」形。
 *
 * 判定するのはボタンが出るPRだけで、結果はプロセス内にキャッシュされる。CI失敗・コンフリクトの
 * PRが並んでいてもGitHub APIの消費はごく小さい。
 */
async function attachRepairWorkflowAvailability(
  pullRequests: PullRequestSummary[],
  repository: RepositoryContext,
  token: string,
): Promise<void> {
  await Promise.all(
    pullRequests.map(async (pullRequest) => {
      const kinds = repairKindsFor(pullRequest, pullRequest.mergeable);
      if (kinds.length === 0) return;

      pullRequest.repairWorkflowAvailability = await fetchRepairWorkflowAvailability(
        repository.ownerLogin,
        repository.name,
        {
          number: pullRequest.number,
          baseRef: pullRequest.baseRef,
          headRef: pullRequest.headRef,
        },
        kinds,
        token,
      );
    }),
  );
}

/**
 * クローズ済み（マージ済み・却下）のPRを一覧の形へ変換する（#1312）。
 *
 * **CI状態とコンフリクト有無は取得せず`unknown` / `null`のまま返す。** 取得にはPR1件あたり
 * 1回APIを消費するのに対し、既に閉じたPRのCIは「見て何かする」対象ではないため。マージ済みかどうかは
 * 一覧APIが返す`merged_at`から決める（単体取得の`merged`は一覧のレスポンスに含まれない）。
 * ブランチ画面の過去のリリースの追加取得（#4844）も同じ形で返す。
 */
export function toClosedPullRequest(
  pullRequest: GithubApiOpenPullRequest,
  repository: { fullName: string; private: boolean },
): PullRequestSummary {
  return toPullRequestSummary(pullRequest, repository, {
    merged: pullRequest.merged_at !== null,
    ciState: "unknown",
  });
}
