import { db } from "@/lib/db";
import { getInstallationToken } from "@/lib/github/app-auth";
import { CHECK_USER_LABEL, isCheckUserReasonLabel } from "@/lib/github/approval-labels";
import { pullRequestRollupKey, type PullRequestRollupTarget } from "@/lib/github/check-rollup";
import {
  conflictCheckUserClearedCommentBody,
  isConflictCheckUserClearCandidate,
  shouldClearConflictCheckUser,
  type ConflictCheckUserTimelineEvent,
} from "@/lib/github/conflict-check-user-clear";
import {
  CONFLICT_SWEEP_RETRY_COOLDOWN_MINUTES,
  conflictSweepIntervalMinutes,
  decideConflictSweep,
  isAutoConflictTarget,
  type ConflictSweepPullRequest,
  type ConflictSweepSkipReason,
} from "@/lib/github/conflict-sweep";
import { GithubApiError } from "@/lib/github/github-api-error";
import { createComment, fetchIssueTimeline, removeIssueLabel } from "@/lib/github/issues-api";
import {
  isRepairWorkflowMissing,
  resolveRepairDispatch,
} from "@/lib/github/pull-request-repair";
import {
  fetchLatestConflictRepairRuns,
  isRepairRunActive,
  recordPullRequestRepairRun,
  repairRunKey,
  settleResolvedConflictRepairRuns,
} from "@/lib/github/pull-request-repair-run";
import { rerunPullRequestAutoMerge } from "@/lib/github/pull-request-auto-merge-rerun";
import { fetchOpenPullRequests } from "@/lib/github/pull-requests-api";
import { fetchPullRequestCiStates, UNKNOWN_PULL_REQUEST_CI_STATE } from "@/lib/github/release-api";
import { fetchRepairWorkflowAvailability } from "@/lib/github/repair-workflow-cache";
import { dispatchWorkflow } from "@/lib/github/workflow-dispatch";
import { notifyInactiveReleaseFixConflict } from "@/lib/release-fix-conflict-run";
import { findReleaseFixIssueKeys, releaseFixIssueKey } from "@/lib/release-fix-lookup";
import { checkUserIssueKey, fetchCheckUserIssueReasons } from "@/lib/pull-request-check-user";

/**
 * コンフリクトしたPRを巡回して見つけ、`claude-conflict-resolve.yml`を起動する（#2116）。
 *
 * 何のために巡回するのか・なぜGitHubのトリガーだけでは足りないのかは
 * [`conflict-sweep.ts`](./conflict-sweep.ts)のヘッダーコメントを参照。ここはそのIO側で、
 * 起動するかどうかの判定そのものは`decideConflictSweep`に閉じている。
 *
 * **連携済みリポジトリ全部を1回の巡回で見る。** 呼ぶのはログインセッションを持たない
 * サブPCのpollerなので、`GET /api/pull-requests`のようなユーザー単位の絞り込み
 * （`HiddenRepository`・`userInstallations`）は行わない。画面に出していないリポジトリでも
 * PRが詰まるのは同じで、詰まりを直すのに「誰が見ているか」は関係しないため。
 */

export type ConflictSweepDispatched = {
  repositoryFullName: string;
  pullRequestNumber: number;
  issueNumber: string | null;
};

export type ConflictSweepResult = {
  /** 実際に巡回したか。間隔に達していない・無効化されている場合は`false` */
  swept: boolean;
  /** `CONFLICT_SWEEP_INTERVAL_MINUTES=0`で止めているか */
  disabled: boolean;
  /** 見たリポジトリ数 */
  repositories: number;
  /** コンフリクトしていた`issue-<番号>`→developのPR数 */
  conflicting: number;
  /** 起動したもの */
  dispatched: ConflictSweepDispatched[];
  /** コンフリクトが消えたため、確認待ちを外した対応Issue（#4924） */
  clearedCheckUser: ConflictSweepDispatched[];
  /** 起動を見送った理由ごとの件数 */
  skipped: Partial<
    Record<
      ConflictSweepSkipReason | "workflow_missing" | "dispatch_failed" | "recent_failure",
      number
    >
  >;
  /** PRを取得できなかったリポジトリ */
  failedRepositories: string[];
};

/**
 * 最後に巡回した時刻（epoch ms）。**プロセス内にしか持たない。**
 *
 * 再起動で忘れるが、そのとき起きるのは「1回余分に巡回する」だけで、巡回自体が冪等
 * （コンフリクトしていないPRには何もしない）なので実害が無い。DBに持つとテーブルが1つ増える。
 */
let lastSweptAt: number | null = null;

/**
 * 起動そのものに失敗したPRと、その時刻（epoch ms）。**DBではなくプロセス内に持つ。**
 *
 * `PullRequestRepairRun`へ書くと画面に「コンフリクトを自動解消中」のバッジが出てしまうが、
 * 実際には起動できていない。かといって何も覚えないと、**毎回同じ理由で失敗する相手へ巡回の
 * たびに投げ続ける**ことになる（`workflow_dispatch`に`issue_number`入力を持たない世代の
 * callerを置いたままのリポジトリが実際にあり、そこへは常に422が返る）。
 * 抑制の期間は起動できた場合（`CONFLICT_SWEEP_RETRY_COOLDOWN_MINUTES`）と揃える。
 */
const dispatchFailedAt = new Map<string, number>();

/** テスト用。プロセスをまたがないので本番では呼ばない */
export function resetConflictSweepIntervalForTest(): void {
  lastSweptAt = null;
  dispatchFailedAt.clear();
  checkUserClearCheckedAt.clear();
}

/**
 * 確認待ちを外すかどうかのためにコメントを取りに行った対応Issueと、その時刻（epoch ms）（#4924）。
 *
 * 外す条件のうち「確認待ちの起点と、その後のコメントがコンフリクト解消のもの」だけはGitHub APIを
 * 引かないと分からない。
 * 外さなかったIssue（人が後からコメントしている等）は次の巡回でも同じ結果になるので、
 * 巡回のたびに全コメントを取り直さないよう、再試行の抑制と同じ間隔だけ見送る。
 */
const checkUserClearCheckedAt = new Map<string, number>();

function emptyResult(overrides: Partial<ConflictSweepResult>): ConflictSweepResult {
  return {
    swept: false,
    disabled: false,
    repositories: 0,
    conflicting: 0,
    dispatched: [],
    clearedCheckUser: [],
    skipped: {},
    failedRepositories: [],
    ...overrides,
  };
}

export async function runConflictSweep(
  options: { force?: boolean; now?: Date } = {},
): Promise<ConflictSweepResult> {
  const now = options.now ?? new Date();
  const intervalMinutes = conflictSweepIntervalMinutes();
  if (intervalMinutes === 0) return emptyResult({ disabled: true });
  // **間隔の判定はサーバー側に置く。** pollerは30秒ごとに呼ぶだけにして、どれくらいの
  // 間隔で見に行くか（＝GitHub APIをどれだけ使うか）はissue-deck側の設定だけで決められる
  // ようにする（呼ぶ側が増えても消費が増えない）。
  if (
    !options.force &&
    lastSweptAt !== null &&
    now.getTime() - lastSweptAt < intervalMinutes * 60_000
  ) {
    return emptyResult({});
  }
  lastSweptAt = now.getTime();

  const repositories = await db.repository.findMany({
    where: { archived: false },
    orderBy: { fullName: "asc" },
    include: { installation: true },
  });
  if (repositories.length === 0) return emptyResult({ swept: true });

  const skipped: ConflictSweepResult["skipped"] = {};
  function countSkip(reason: keyof ConflictSweepResult["skipped"]): void {
    skipped[reason] = (skipped[reason] ?? 0) + 1;
  }

  // 同一installationのリポジトリ間でトークン取得を使い回す（`GET /api/pull-requests`と同じ）。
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

  type Candidate = {
    repositoryId: string;
    ownerLogin: string;
    name: string;
    fullName: string;
    installationId: number;
    number: number;
    baseRef: string;
    headRef: string;
    draft: boolean;
    checkUser: boolean;
    headSha: string;
    issueNumber: string | null;
  };

  // まずPR一覧（REST。ETagの条件付きGETが効くので、変化が無ければレート制限を消費しない）を
  // 取り、**この時点で自動修復対象外のブランチを落とす。** コンフリクト有無のGraphQLは
  // 残ったPRぶんしか投げない。
  const candidates = (
    await Promise.all(
      repositories.map(async (repository): Promise<Candidate[]> => {
        try {
          const token = await tokenFor(repository.installation.installationId);
          const pullRequests = await fetchOpenPullRequests(
            repository.ownerLogin,
            repository.name,
            token,
          );
          return pullRequests.flatMap((pullRequest) => {
            if (pullRequest.draft) return [];
            const { inputs } = resolveRepairDispatch(
              {
                number: pullRequest.number,
                baseRef: pullRequest.base.ref,
                headRef: pullRequest.head.ref,
              },
              "conflict",
            );
            if (!isAutoConflictTarget(pullRequest.base.ref, pullRequest.head.ref)
              || (pullRequest.head.repo?.full_name !== repository.fullName
                && pullRequest.head.ref.startsWith("release/"))) {
              countSkip("no_auto_workflow");
              return [];
            }
            return [
              {
                repositoryId: repository.id,
                ownerLogin: repository.ownerLogin,
                name: repository.name,
                fullName: repository.fullName,
                installationId: repository.installation.installationId,
                number: pullRequest.number,
                baseRef: pullRequest.base.ref,
                headRef: pullRequest.head.ref,
                draft: pullRequest.draft,
                headSha: pullRequest.head.sha,
                issueNumber: inputs.issue_number ?? null,
                checkUser: (pullRequest.labels ?? []).some(label => label.name === "00.check-user"),
              },
            ];
          });
        } catch (error) {
          // 1リポジトリの取得失敗で巡回全体を止めない（`GET /api/pull-requests`と同じ扱い）。
          console.error(`[conflict-sweep] ${repository.fullName} のPR取得:`, error);
          failedRepositories.push(repository.fullName);
          return [];
        }
      }),
    )
  ).flat();

  if (candidates.length === 0) {
    return emptyResult({
      swept: true,
      repositories: repositories.length,
      skipped,
      failedRepositories,
    });
  }

  // コンフリクト有無はinstallationごとにまとめて引く（PR件数ではなくinstallation数に比例。#1962）。
  const mergeables = new Map<string, boolean | null>();
  const targetsByInstallation = new Map<number, PullRequestRollupTarget[]>();
  for (const candidate of candidates) {
    const targets = targetsByInstallation.get(candidate.installationId) ?? [];
    targets.push({ owner: candidate.ownerLogin, repo: candidate.name, number: candidate.number });
    targetsByInstallation.set(candidate.installationId, targets);
  }
  await Promise.all(
    [...targetsByInstallation].map(async ([installationId, targets]) => {
      try {
        const token = await tokenFor(installationId);
        for (const [key, state] of await fetchPullRequestCiStates(targets, token)) {
          mergeables.set(key, state.mergeable);
        }
      } catch (error) {
        // 取れなければ`null`のまま＝コンフリクトしていない扱いになり、次の巡回で拾い直す。
        console.error(`[conflict-sweep] installation ${installationId} のコンフリクト判定:`, error);
      }
    }),
  );

  const conflicting = candidates.filter(
    (candidate) =>
      (mergeables.get(
        pullRequestRollupKey(candidate.ownerLogin, candidate.name, candidate.number),
      ) ?? UNKNOWN_PULL_REQUEST_CI_STATE.mergeable) === false,
  );

  const resolved = candidates.filter(
    (candidate) =>
      mergeables.get(
        pullRequestRollupKey(candidate.ownerLogin, candidate.name, candidate.number),
      ) === true,
  );

  // コンフリクト解消が付けた確認待ちを、コンフリクトが消えたPRについて外す（#4924）。
  // **下の「実行中」の片付けより先に見る**——片付けた後では、解消が走っている最中かどうかが
  // 読めなくなる。1件の失敗で巡回（コンフリクトしたPRへの起動）を止めない。
  const clearedCheckUser = await clearResolvedConflictCheckUsers(resolved, tokenFor, now).catch(
    (error: unknown) => {
      console.error("[conflict-sweep] 確認待ちの解除:", error);
      return [];
    },
  );

  // コンフリクトが消えたPRに「実行中」の行が残っていたら、ここで終わったことにする（#2165）。
  // 終了の報告は届かないことがある（ジョブが始まる前のキャンセル・報告のステップを持たない
  // 世代のワークフロー）ため、**巡回がコンフリクト有無を見たついでに片付ける**。放っておくと、
  // そのPRが再びコンフリクトしても`repair_running`で6時間起動しなくなる。
  await settleResolvedConflictRepairRuns(
    resolved
      .map((candidate) => ({
        repositoryFullName: candidate.fullName,
        pullRequestNumber: candidate.number,
      })),
    now,
  );

  if (conflicting.length === 0) {
    return emptyResult({
      swept: true,
      repositories: repositories.length,
      clearedCheckUser,
      skipped,
      failedRepositories,
    });
  }

  // ここから先はコンフリクトしているPRだけを見る。DBを2回引くが、GitHub APIは消費しない。
  const checkUserReasons = await fetchCheckUserIssueReasons(
    [...new Set(conflicting.map((candidate) => candidate.repositoryId))].map((repositoryId) => ({
      repositoryId,
      issueNumbers: conflicting
        .filter((candidate) => candidate.repositoryId === repositoryId && candidate.issueNumber !== null)
        .map((candidate) => Number(candidate.issueNumber)),
    })),
  );
  const repairRuns = await fetchLatestConflictRepairRuns(
    conflicting.map((candidate) => ({
      repositoryFullName: candidate.fullName,
      pullRequestNumber: candidate.number,
    })),
  );

  const releaseFixKeys = await findReleaseFixIssueKeys(
    conflicting.flatMap((candidate) =>
      candidate.issueNumber === null ? [] : [{ repositoryFullName: candidate.fullName, issueNumber: Number(candidate.issueNumber) }],
    ),
  );

  const dispatched: ConflictSweepDispatched[] = [];
  for (const candidate of conflicting) {
    const pullRequest: ConflictSweepPullRequest = {
      repositoryFullName: candidate.fullName,
      number: candidate.number,
      baseRef: candidate.baseRef,
      headRef: candidate.headRef,
      state: "open",
      draft: candidate.draft,
      mergeable: false,
      releaseFix: candidate.issueNumber !== null && releaseFixKeys.has(releaseFixIssueKey(candidate.fullName, Number(candidate.issueNumber))),
      checkUser: candidate.checkUser || (candidate.issueNumber !== null && checkUserReasons.has(
        checkUserIssueKey(candidate.repositoryId, Number(candidate.issueNumber)),
      )),
    };
    const decision = decideConflictSweep(pullRequest, {
      repairRun: repairRuns.get(repairRunKey(candidate.fullName, candidate.number)) ?? null,
      now,
    });
    if (!decision.dispatch) {
      if (decision.reason === "release_fix" && candidate.issueNumber !== null) {
        try {
          await notifyInactiveReleaseFixConflict({
            owner: candidate.ownerLogin,
            repo: candidate.name,
            token: await tokenFor(candidate.installationId),
            issueNumber: Number(candidate.issueNumber),
            fixPrNumber: candidate.number,
            headSha: candidate.headSha,
          });
        } catch (error) {
          console.error(`[conflict-sweep] ${candidate.fullName}#${candidate.number} の修正PRの知らせ:`, error);
        }
      }
      countSkip(decision.reason);
      continue;
    }

    const failureKey = repairRunKey(candidate.fullName, candidate.number);
    const failedAt = dispatchFailedAt.get(failureKey);
    if (
      failedAt !== undefined &&
      now.getTime() - failedAt < CONFLICT_SWEEP_RETRY_COOLDOWN_MINUTES * 60_000
    ) {
      countSkip("recent_failure");
      continue;
    }

    try {
      const token = await tokenFor(candidate.installationId);

      // **配ってないリポジトリへは投げない。** callerが無ければ404になるだけだが、巡回は
      // 人の操作と違って毎回同じ結果を繰り返すため、判定（プロセス内にキャッシュされる）を
      // 挟んでログとAPI消費が延々と積まれるのを避ける。
      const availability = await fetchRepairWorkflowAvailability(
        candidate.ownerLogin,
        candidate.name,
        { number: candidate.number, baseRef: candidate.baseRef, headRef: candidate.headRef },
        ["conflict"],
        token,
      );
      if (isRepairWorkflowMissing(availability, "conflict")) {
        countSkip("workflow_missing");
        continue;
      }

      const { ref, inputs } = decision.target;
      await dispatchWorkflow(
        candidate.ownerLogin,
        candidate.name,
        decision.target.workflowFile,
        ref,
        inputs,
        token,
      );

      // 画面へ「コンフリクトを自動解消中」を出すため、起動できた時点で記録する
      // （`POST /api/pull-requests/repair`と同じ。実行ログのURLはワークフロー側が上書きする）。
      // **この行は再試行の抑制も兼ねる**ので、失敗しても巡回自体は止めない。
      await recordPullRequestRepairRun({
        repositoryFullName: candidate.fullName,
        pullRequestNumber: candidate.number,
        kind: "conflict",
        status: "running",
        now,
      }).catch((error: unknown) => {
        console.warn(`[conflict-sweep] ${candidate.fullName}#${candidate.number} の記録:`, error);
      });

      dispatchFailedAt.delete(failureKey);
      dispatched.push({
        repositoryFullName: candidate.fullName,
        pullRequestNumber: candidate.number,
        issueNumber: candidate.issueNumber,
      });
    } catch (error) {
      dispatchFailedAt.set(failureKey, now.getTime());
      countSkip("dispatch_failed");
      const detail = error instanceof GithubApiError ? `HTTP ${error.status}` : String(error);
      console.error(
        `[conflict-sweep] ${candidate.fullName}#${candidate.number} の起動に失敗しました: ${detail}`,
      );
    }
  }

  return {
    swept: true,
    disabled: false,
    repositories: repositories.length,
    conflicting: conflicting.length,
    dispatched,
    clearedCheckUser,
    skipped,
    failedRepositories,
  };
}

/** 確認待ちの解除で見る、コンフリクトが消えたPR1件ぶん */
type ResolvedConflictCandidate = {
  repositoryId: string;
  ownerLogin: string;
  name: string;
  fullName: string;
  installationId: number;
  number: number;
  issueNumber: string | null;
};

/**
 * コンフリクトが消えたPRのうち、対応Issueの確認待ちがコンフリクト解消の付けたものなら外す（#4924）。
 * 外してよいかの判定は`conflict-check-user-clear.ts`の純関数に閉じている。
 *
 * GitHub APIを使うのはDBだけで絞り込んだ後（`01.check-blocked`の確認待ちで、解消が走っていない
 * もの）に限る。外す手順は`removeCheckUserWithReason`と同じ（`00.check-user`→残った理由ラベル）
 * だが、あちらの「自分が付けたか」のガード（#1905）はローカルセッション用なので使わない。
 */
async function clearResolvedConflictCheckUsers(
  resolved: readonly ResolvedConflictCandidate[],
  tokenFor: (installationId: number) => Promise<string>,
  now: Date,
): Promise<ConflictSweepDispatched[]> {
  const withIssue = resolved.filter((candidate) => candidate.issueNumber !== null);
  if (withIssue.length === 0) return [];

  const reasons = await fetchCheckUserIssueReasons(
    [...new Set(withIssue.map((candidate) => candidate.repositoryId))].map((repositoryId) => ({
      repositoryId,
      issueNumbers: withIssue
        .filter((candidate) => candidate.repositoryId === repositoryId)
        .map((candidate) => Number(candidate.issueNumber)),
    })),
  );
  const blocked = withIssue.filter(
    (candidate) =>
      reasons.get(checkUserIssueKey(candidate.repositoryId, Number(candidate.issueNumber))) ===
      "blocked",
  );
  if (blocked.length === 0) return [];

  const repairRuns = await fetchLatestConflictRepairRuns(
    blocked.map((candidate) => ({
      repositoryFullName: candidate.fullName,
      pullRequestNumber: candidate.number,
    })),
  );
  const cleared: ConflictSweepDispatched[] = [];
  for (const candidate of blocked) {
    const issueNumber = Number(candidate.issueNumber);
    const repairRun = repairRuns.get(repairRunKey(candidate.fullName, candidate.number));
    const base = {
      checkUserReason: "blocked" as const,
      mergeable: true,
      repairRunning: repairRun !== undefined && isRepairRunActive(repairRun, now),
    };
    if (!isConflictCheckUserClearCandidate(base)) continue;

    const checkKey = `${candidate.fullName}#${issueNumber}`;
    const checkedAt = checkUserClearCheckedAt.get(checkKey);
    if (
      checkedAt !== undefined &&
      now.getTime() - checkedAt < CONFLICT_SWEEP_RETRY_COOLDOWN_MINUTES * 60_000
    ) {
      continue;
    }
    checkUserClearCheckedAt.set(checkKey, now.getTime());

    try {
      const token = await tokenFor(candidate.installationId);
      // 付与の時点はtimelineの`labeled`イベントで見る。DBの`checkUserLabeledAt`は同期した時刻で、
      // 付与から同期までの間に書かれたコメントを起点と取り違える（#4931）
      const timeline = await fetchIssueTimeline<ConflictCheckUserTimelineEvent>(
        candidate.ownerLogin,
        candidate.name,
        issueNumber,
        token,
      );
      if (!shouldClearConflictCheckUser({ ...base, timeline })) continue;

      const remaining = await removeIssueLabel(
        candidate.ownerLogin,
        candidate.name,
        issueNumber,
        token,
        CHECK_USER_LABEL,
      );
      // 404＝既に人が外している。理由ラベルも画面の操作が一緒に落としているので何もしない
      if (remaining === null) continue;
      for (const name of remaining.filter(isCheckUserReasonLabel)) {
        await removeIssueLabel(candidate.ownerLogin, candidate.name, issueNumber, token, name);
      }
      await createComment(candidate.ownerLogin, candidate.name, issueNumber, token, {
        body: conflictCheckUserClearedCommentBody(
          `https://github.com/${candidate.fullName}/pull/${candidate.number}`,
        ),
      }).catch((error: unknown) => {
        console.warn(`[conflict-sweep] ${candidate.fullName}#${issueNumber} への報告:`, error);
      });
      // `auto-merge`は確認待ちを見て見送ったまま終わっているので、判定をやり直す（#6133）
      await rerunPullRequestAutoMerge({
        owner: candidate.ownerLogin,
        repo: candidate.name,
        number: candidate.number,
        token,
      }).catch((error: unknown) => {
        console.warn(`[conflict-sweep] ${candidate.fullName}#${candidate.number} の自動マージ判定のやり直し:`, error);
      });
      checkUserClearCheckedAt.delete(checkKey);
      cleared.push({
        repositoryFullName: candidate.fullName,
        pullRequestNumber: candidate.number,
        issueNumber: candidate.issueNumber,
      });
    } catch (error) {
      console.error(
        `[conflict-sweep] ${candidate.fullName}#${issueNumber} の確認待ちを外せませんでした:`,
        error,
      );
    }
  }
  return cleared;
}
