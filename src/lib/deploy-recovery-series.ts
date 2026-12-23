/**
 * 本番デプロイ失敗からの復旧系列（#3998）の状態と、1巡ぶんの状態遷移。
 *
 * **判断と外部操作を分ける。** ここはIOを持たない純関数だけを置き、GitHub・DB・dispatchへの操作は
 * `deploy-recovery-series-run.ts`が持つ。巡回が何度来ても・再起動を挟んでも、同じ観測から同じ判断が
 * 出るようにするため。
 *
 * develop向けの修正PRがマージされた時点で`awaiting_release`（本番反映待ち。人の対応が要る終端）へ進む。
 * mainへ出したマージSHAが分かると（`beginDeployRecoveryRelease`）`releasing`→`verifying`と進み、
 * **対象版の稼働を確かめたときだけ**`recovered`（復旧済み）になる（#4007。`decideDeployRecoveryRelease`）。
 * PRのマージ・別SHAのdeploy成功・旧版のHTTP 200では復旧済みにしない。
 */

import {
  allowsMainMerge,
  DEPLOY_RECOVERY_SCOPE_DEVELOP,
  recoveryMergeStopMessage,
  type RecoveryMergeStopReason,
} from "@/lib/deploy-recovery-main-merge";

/** 系列全体で使える修復回数（内側のPR修復も含む）。 */
export const DEPLOY_RECOVERY_MAX_REPAIR_ROUNDS = 3;
/** 開始から期限までの時間。超えたら止める（無制限に走らせない）。 */
export const DEPLOY_RECOVERY_TTL_MS = 24 * 60 * 60 * 1000;
/** 実装を起動してから原因の区分が報告されるまで待つ時間。 */
export const DEPLOY_RECOVERY_CAUSE_TIMEOUT_MS = 90 * 60 * 1000;
/** 起動の準備（修正Issue・dispatch）が途中で止まったとみなす時間。 */
export const DEPLOY_RECOVERY_PREPARING_TIMEOUT_MS = 10 * 60 * 1000;

/** 開始時に許可する範囲の既定。「修正PRをdevelopへ入れるまで」。mainまで許すのは開始者が選んだときだけ（#4006）。 */
export const DEPLOY_RECOVERY_SCOPE = DEPLOY_RECOVERY_SCOPE_DEVELOP;

export const DEPLOY_RECOVERY_STATUSES = [
  "starting",
  "preparing",
  "investigating",
  "fixing",
  "awaiting_checks",
  "awaiting_release",
  "awaiting_main_merge",
  "releasing",
  "verifying",
  "recovered",
  "needs_attention",
  "stopped",
] as const;
export type DeployRecoveryStatus = (typeof DEPLOY_RECOVERY_STATUSES)[number];

/** 本番へ出してから対象版の稼働を確かめるまでの上限。超えたら人へ渡す（無制限に待たない）。 */
export const DEPLOY_RECOVERY_RELEASE_TIMEOUT_MS = 60 * 60 * 1000;
/** 失敗したrunを`deploy-retry`が再実行するのを待つ時間。再実行は1回だけなので、過ぎたら失敗として扱う。 */
export const DEPLOY_RECOVERY_RETRY_WAIT_MS = 15 * 60 * 1000;

/**
 * 終わった（巡回が進めない）状態。`awaiting_release`は開始者がdevelopまでしか許可していない系列が
 * 人へ渡す終端。`releasing`・`verifying`は稼働版の確認まで巡回が進める進行中の状態（#4007・#4451）。
 */
export const DEPLOY_RECOVERY_TERMINAL_STATUSES: readonly DeployRecoveryStatus[] = [
  "awaiting_release",
  "recovered",
  "needs_attention",
  "stopped",
];

export function isDeployRecoveryActive(status: string): boolean {
  return !DEPLOY_RECOVERY_TERMINAL_STATUSES.includes(status as DeployRecoveryStatus);
}

/** 本番反映後のdeploy失敗を同じ系列へ戻せる回数（初回の反映を含めた試行の上限）。 */
export const DEPLOY_RECOVERY_MAX_RELEASE_ATTEMPTS = 3;

/**
 * 原因の区分。`already_fixed`は「developに修正が入っていて、コードを変える必要が無い」で、
 * 報告コメントに修正済みのPR番号（`issue-deck-deploy-recovery-fix-pr`）を添える。
 * このとき新しい修正PRや空PRは作らず、そのPRを使って復旧PRの工程へ進む（#4451）。
 */
export const DEPLOY_RECOVERY_CAUSES = [
  "code",
  "already_fixed",
  /**
   * マイグレーションの失敗（記録が残るP3009・SQLの失敗P3018）を、修正と記録の解消手段
   * （`deploy/pre-migrate.sh`）を同じ修正PRに入れて直す（#5632）。コードの修正と同じ工程を進み、
   * 復旧PRを作る前に解消手段が本番へ出ることを確かめる
   */
  "migration",
  /** マイグレーションが途中まで適用されている恐れがあり、自動では解消しない（#5632） */
  "migration_unsafe",
  "config",
  "database",
  "external",
  "unknown",
] as const;
export type DeployRecoveryCause = (typeof DEPLOY_RECOVERY_CAUSES)[number];

export type DeployRecoveryStopReason =
  | "timed_out"
  | "cause_not_reported"
  | "non_code_cause"
  | "dispatch_failed"
  | "pull_request_closed"
  | "repair_stopped"
  | "deploy_not_started"
  | "deploy_failed"
  | "deploy_cancelled"
  | "version_unverified"
  | "release_timed_out"
  | "max_rounds_reached"
  | "stopped_by_user"
  | "fix_not_merged"
  | "recovery_conflict"
  | "release_stalled"
  | "release_attempts_exhausted"
  | "migration_resolver_missing"
  /** 系列の外（人が出した別PRなど）で本番が復旧し、系列を閉じた（#5633）。`recovered`と一緒に記録する */
  | "recovered_elsewhere"
  | RecoveryMergeStopReason
  | "merge_failed";

/** 実装セッションが原因の区分を報告するコメントのマーカー。修正Issueの本文で書き方を指示する。 */
export const DEPLOY_RECOVERY_CAUSE_MARKER_PREFIX = "issue-deck-deploy-recovery-cause:";

/** 修正済みのPR番号を報告するコメントのマーカー。`already_fixed`と一緒に書く。 */
export const DEPLOY_RECOVERY_FIX_PR_MARKER_PREFIX = "issue-deck-deploy-recovery-fix-pr:";

export function deployRecoverySeriesMarker(seriesId: string): string {
  return `<!-- issue-deck-deploy-recovery-series:${seriesId} -->`;
}

/**
 * コメント本文から原因の区分を読む。**最後に報告されたものを正とする**（調べ直して区分を改めることがあるため）。
 * 区分にない値は`unknown`として扱い、コード修正へは進めない。
 */
export function parseDeployRecoveryCause(bodies: readonly (string | null | undefined)[]): DeployRecoveryCause | null {
  let found: DeployRecoveryCause | null = null;
  const pattern = new RegExp(`<!--\\s*${DEPLOY_RECOVERY_CAUSE_MARKER_PREFIX}([a-z_-]+)\\s*-->`, "g");
  for (const body of bodies) {
    if (!body) continue;
    for (const match of body.matchAll(pattern)) {
      const value = match[1];
      found = (DEPLOY_RECOVERY_CAUSES as readonly string[]).includes(value) ? (value as DeployRecoveryCause) : "unknown";
    }
  }
  return found;
}

/** コメント本文から修正済みPRの番号を読む。最後に報告されたものを正とする。 */
export function parseDeployRecoveryFixPullRequest(bodies: readonly (string | null | undefined)[]): number | null {
  let found: number | null = null;
  const pattern = new RegExp(`<!--\\s*${DEPLOY_RECOVERY_FIX_PR_MARKER_PREFIX}(\\d+)\\s*-->`, "g");
  for (const body of bodies) {
    if (!body) continue;
    for (const match of body.matchAll(pattern)) found = Number(match[1]);
  }
  return found;
}

export type DeployRecoverySeriesState = {
  status: DeployRecoveryStatus;
  scope: string;
  expiresAt: Date;
  dispatchedAt: Date | null;
  cause: DeployRecoveryCause | null;
  pullRequestNumber: number | null;
  repairRoundsBase: number;
};

export type DeployRecoveryObservation = {
  now: Date;
  /** 修正Issueのコメントから読んだ原因の区分。未報告ならnull */
  reportedCause: DeployRecoveryCause | null;
  /** 修正Issueに対応するdevelop向けPR（`issue-<番号>`）。無ければnull */
  pullRequest: { number: number; state: "open" | "closed"; merged: boolean } | null;
  /** そのPRの自動修復系列。まだ渡していなければnull */
  repairLoop: { status: string; round: number; stopReason: string | null } | null;
};

export type DeployRecoveryDecision =
  | { action: "wait" }
  | { action: "transition"; status: DeployRecoveryStatus; cause?: DeployRecoveryCause; pullRequestNumber?: number }
  | { action: "enroll_repair"; pullRequestNumber: number; maxRounds: number }
  | { action: "stop"; reason: DeployRecoveryStopReason; detail?: string };

/** 系列全体で使った修復回数。前のPRまでの分と、いまのPRの修復系列の分を足す。 */
export function deployRecoveryRoundsUsed(
  series: Pick<DeployRecoverySeriesState, "repairRoundsBase">,
  repairLoop: DeployRecoveryObservation["repairLoop"],
): number {
  return series.repairRoundsBase + (repairLoop?.round ?? 0);
}

/**
 * 1巡ぶんの判断。`starting`・`preparing`（修正Issueの作成とdispatch）は外部操作そのものなので
 * 呼び出し側が持ち、ここでは扱わない（`wait`を返す）。
 */
export function decideDeployRecovery(
  series: DeployRecoverySeriesState,
  observation: DeployRecoveryObservation,
): DeployRecoveryDecision {
  if (!isDeployRecoveryActive(series.status)) return { action: "wait" };
  if (observation.now.getTime() >= series.expiresAt.getTime()) return { action: "stop", reason: "timed_out" };
  if (series.status === "starting" || series.status === "preparing") return { action: "wait" };

  if (series.status === "investigating") {
    const cause = observation.reportedCause;
    if (cause === null) {
      const waited = series.dispatchedAt ? observation.now.getTime() - series.dispatchedAt.getTime() : 0;
      return waited >= DEPLOY_RECOVERY_CAUSE_TIMEOUT_MS ? { action: "stop", reason: "cause_not_reported" } : { action: "wait" };
    }
    if (cause === "already_fixed") {
      // 修正はすでにdevelopにある。報告されたPRがマージ済みと確かめられたときだけ、修正の工程を飛ばして
      // 復旧PRの工程へ進む。確かめられない間は待つ（期限は上で見ている）。
      const fixed = observation.pullRequest;
      if (fixed === null) return { action: "wait" };
      if (!fixed.merged) return { action: "stop", reason: "fix_not_merged", detail: `#${fixed.number}` };
      return {
        action: "transition",
        status: allowsMainMerge(series.scope) ? "awaiting_main_merge" : "awaiting_release",
        cause,
        pullRequestNumber: fixed.number,
      };
    }
    // コード以外（設定・Secrets・DB状態・外部障害・不明・部分適用の恐れ）はコード修正では直らない。
    // PRが出ていても先へ進めない。`migration`は修正PRで直す区分なので、コードと同じ工程を進む。
    if (cause !== "code" && cause !== "migration") return { action: "stop", reason: "non_code_cause", detail: cause };
    return { action: "transition", status: "fixing", cause };
  }

  // ここから先はコードの修正として進んでいる系列だけ。
  const pullRequest = observation.pullRequest;
  if (series.status === "fixing") {
    if (pullRequest === null) return { action: "wait" };
    return { action: "transition", status: "awaiting_checks", pullRequestNumber: pullRequest.number };
  }

  if (series.status === "awaiting_checks") {
    if (pullRequest === null) return { action: "wait" };
    // **マージされたら本番反映待ちで止める。** ここを`recovered`へ写すと「PRがマージされただけで
    // 復旧済み」になってしまう。開始者がmainまで許可した系列だけが、復旧PRの工程（#4006）へ進む。
    if (pullRequest.merged) {
      return { action: "transition", status: allowsMainMerge(series.scope) ? "awaiting_main_merge" : "awaiting_release" };
    }
    if (pullRequest.state === "closed") return { action: "stop", reason: "pull_request_closed" };

    const loop = observation.repairLoop;
    const used = deployRecoveryRoundsUsed(series, loop);
    if (loop === null) {
      const remaining = DEPLOY_RECOVERY_MAX_REPAIR_ROUNDS - series.repairRoundsBase;
      if (remaining <= 0) return { action: "stop", reason: "max_rounds_reached" };
      return { action: "enroll_repair", pullRequestNumber: pullRequest.number, maxRounds: remaining };
    }
    if (loop.status === "stopped") {
      if (loop.stopReason === "max_rounds_reached" || used >= DEPLOY_RECOVERY_MAX_REPAIR_ROUNDS) {
        return { action: "stop", reason: "max_rounds_reached" };
      }
      return { action: "stop", reason: "repair_stopped", detail: loop.stopReason ?? undefined };
    }
    // 修復が終わった（CI・レビューが通った）あとは、developへの自動マージを待つだけ。
    return { action: "wait" };
  }

  return { action: "wait" };
}

/**
 * マイグレーションの失敗記録を解消する手段の置き場（#5632）。app-deploy-gate（guchi-apps/vps
 * `scripts/app-deploy-gate.sh`）が、配布物にあれば`prisma migrate deploy`の直前に実行する。
 * gate経由のデプロイではシェルを取れないため、記録の解消はこのファイルを本番へ出すしかない。
 */
export const DEPLOY_RECOVERY_MIGRATION_RESOLVER_PATH = "deploy/pre-migrate.sh";

/**
 * 区分`migration`の系列で、復旧PRを作ってよいか（#5632）。復旧PRはmainを起点に修正PRの差分だけを
 * 取り込むため、**解消手段が修正PRに含まれるか、mainに既にある**ときだけ本番で効く。どちらも無いまま
 * 出すと、修正を出してもP3009で止まり続ける（asset-manager#1632）。
 *
 * 中身が今回の失敗に効くか（決め打ちのマイグレーション名など）はここでは確かめない。区分の報告時に
 * 実装セッションへ書かせる（修正Issueの指示文）。
 */
export function decideMigrationResolver(params: {
  cause: string | null;
  fixPullRequestFiles: readonly string[];
  mainHasResolver: boolean;
}): { ok: true } | { ok: false; reason: "migration_resolver_missing" } {
  if (params.cause !== "migration") return { ok: true };
  if (params.fixPullRequestFiles.includes(DEPLOY_RECOVERY_MIGRATION_RESOLVER_PATH)) return { ok: true };
  if (params.mainHasResolver) return { ok: true };
  return { ok: false, reason: "migration_resolver_missing" };
}

/** 対象SHAに対するdeploy workflowの実行（GitHubから読んだもの）。 */
export type DeployRunObservation = {
  id: number;
  htmlUrl: string;
  createdAt: string;
  headSha: string;
  status: string;
  conclusion: string | null;
  attempt: number;
  /** 実行名（`display_title`）。戻すデプロイの識別に使う */
  title?: string;
};

export type DeployRecoveryReleaseState = {
  releaseSha: string;
  releaseStartedAt: Date;
  /** これまでに同じ系列へ戻した回数 */
  releaseAttempts?: number;
  /** 直近の失敗の署名 */
  lastFailureKey?: string | null;
};

export type DeployRecoveryReleaseObservation = {
  now: Date;
  runs: readonly DeployRunObservation[];
  /**
   * 最新のrunが「稼働SHAの一致まで確かめた」証拠を持つか。deployジョブが成功しており、かつそのrunの
   * `deploy.yml`がSHA照合つきのヘルスチェックを持つ（旧版がHTTP 200を返すだけでは通らない）ときだけtrue。
   */
  versionVerified: boolean;
  /** 最新のrunが失敗したときの署名（失敗したジョブ名）。読めなければnull */
  failureKey?: string | null;
};

export type DeployRecoveryReleaseDecision =
  | { action: "wait" }
  | { action: "track"; status: "releasing" | "verifying"; run: DeployRunObservation }
  | { action: "recovered"; run: DeployRunObservation }
  /** 再実行も失敗した。同じ系列を調査へ戻し、原因を調べ直す（#4451） */
  | { action: "requeue"; run: DeployRunObservation; failureKey: string }
  | { action: "stop"; reason: DeployRecoveryStopReason; detail?: string };

/** 失敗したdeployの署名。同じ署名が続いたら、直し方が効いていないと見て止める。 */
export function deployFailureKey(conclusion: string | null, failedJobNames: readonly string[]): string {
  return `${conclusion ?? "unknown"}:${[...failedJobNames].sort().join(",") || "-"}`;
}

/**
 * 本番へ出したあとの1巡ぶんの判断（#4007）。**起動漏れの回収は`deploy-launch`、失敗の1回再実行は
 * `deploy-retry`が持つ**ので、ここは観測だけで、deployを起動し直さない（二重に実行しない）。
 *
 * - 対象SHAのrunが無い: 待つ（猶予内に`deploy-launch`が起動する）。上限を過ぎたら人へ渡す
 * - 複数ある: 最新の1本だけを見る（古いrunは新しいrunに置き換えられている）
 * - 進行中: `releasing`
 * - 成功: 稼働SHAの一致を確かめた証拠があれば`recovered`。無ければ`verifying`で待ち、上限で人へ渡す。
 *   **確かめられないことを復旧済みと見なさない**
 * - cancel: 再実行を待ち、上限を過ぎたら人へ渡す
 * - 失敗・timeout: 1回目の失敗は`deploy-retry`の再実行を待つ。再実行も失敗した（attempt 2以降）ら、
 *   試行の上限内で、前回と違う失敗なら同じ系列を調査へ戻す（`requeue`）。同じ署名の失敗が続く・
 *   上限に達した・本番反映の上限時間を過ぎたときは人へ渡す
 */
export function decideDeployRecoveryRelease(
  series: DeployRecoveryReleaseState,
  observation: DeployRecoveryReleaseObservation,
): DeployRecoveryReleaseDecision {
  const { now, runs } = observation;
  const timedOut = now.getTime() - series.releaseStartedAt.getTime() >= DEPLOY_RECOVERY_RELEASE_TIMEOUT_MS;
  const matching = runs
    .filter((run) => run.headSha === series.releaseSha)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id - a.id);
  const latest = matching[0];

  if (!latest) {
    return timedOut ? { action: "stop", reason: "deploy_not_started" } : { action: "wait" };
  }
  if (latest.status !== "completed") return { action: "track", status: "releasing", run: latest };

  switch (latest.conclusion) {
    case "success":
      if (observation.versionVerified) return { action: "recovered", run: latest };
      return timedOut
        ? { action: "stop", reason: "version_unverified", detail: latest.htmlUrl }
        : { action: "track", status: "verifying", run: latest };
    case "cancelled":
      return timedOut ? { action: "stop", reason: "deploy_cancelled", detail: latest.htmlUrl } : { action: "wait" };
    default: {
      const finishedWaitingRetry = now.getTime() - new Date(latest.createdAt).getTime() >= DEPLOY_RECOVERY_RETRY_WAIT_MS;
      if (latest.attempt >= 2 || finishedWaitingRetry || timedOut) {
        const failureKey = observation.failureKey ?? deployFailureKey(latest.conclusion, []);
        const attempts = (series.releaseAttempts ?? 0) + 1;
        if (timedOut) return { action: "stop", reason: "deploy_failed", detail: latest.htmlUrl };
        if (series.lastFailureKey && series.lastFailureKey === failureKey) {
          return { action: "stop", reason: "release_stalled", detail: latest.htmlUrl };
        }
        if (attempts >= DEPLOY_RECOVERY_MAX_RELEASE_ATTEMPTS) {
          return { action: "stop", reason: "release_attempts_exhausted", detail: latest.htmlUrl };
        }
        return { action: "requeue", run: latest, failureKey };
      }
      return { action: "wait" };
    }
  }
}

/** 画面に出す6段階（#4451）。`index`は進行の位置（0〜5）で、`done`は完了。 */
export const DEPLOY_RECOVERY_STAGES = [
  "原因を調査中",
  "修正とレビュー中",
  "修正後のチェック中",
  "本番へ反映中",
  "稼働確認中",
  "完了",
] as const;

export function deployRecoveryStage(status: string): { index: number; label: (typeof DEPLOY_RECOVERY_STAGES)[number] } {
  const index = (() => {
    switch (status) {
      case "starting":
      case "preparing":
      case "investigating":
        return 0;
      case "fixing":
        return 1;
      case "awaiting_checks":
      case "awaiting_release":
      case "awaiting_main_merge":
        return 2;
      case "releasing":
        return 3;
      case "verifying":
        return 4;
      case "recovered":
        return 5;
      default:
        return -1;
    }
  })();
  return { index, label: DEPLOY_RECOVERY_STAGES[Math.max(index, 0)] };
}

/** 画面に出す状態名。Issueの「合意したユーザー体験」の7つに寄せる。 */
export function deployRecoveryStatusLabel(status: string): string {
  switch (status) {
    case "starting":
    case "preparing":
    case "investigating":
      return "調査中";
    case "fixing":
      return "修正中";
    case "awaiting_checks":
      return "CI・レビュー待ち";
    case "awaiting_release":
      return "本番反映待ち";
    case "awaiting_main_merge":
      return "本番反映のCI・レビュー待ち";
    case "releasing":
      return "本番反映中";
    case "verifying":
      return "復旧確認中";
    case "recovered":
      return "復旧済み";
    case "stopped":
      return "停止済み";
    default:
      return "要対応";
  }
}

export function deployRecoveryStopReasonLabel(reason: string | null, detail: string | null): string | null {
  switch (reason) {
    case null:
      return null;
    case "timed_out":
      return "期限（24時間）を過ぎたため止めました。";
    case "cause_not_reported":
      return "実装セッションが原因の区分を報告しないまま時間が過ぎました。修正Issueとセッションの様子を確かめてください。";
    case "non_code_cause":
      return `原因はコードの修正では直らない区分（${causeLabel(detail)}）と報告されました。修正Issueのコメントにある次の操作を確かめてください。`;
    case "dispatch_failed":
      return `実装を起動できませんでした${detail ? `（${detail}）` : ""}。`;
    case "pull_request_closed":
      return "修正PRがマージされずに閉じられました。";
    case "repair_stopped":
      return `修正PRの自動修復が止まりました${detail ? `（${detail}）` : ""}。PRを確かめてください。`;
    case "deploy_not_started":
      return "マージしたコミットのデプロイが始まらないまま時間が過ぎました。Actionsを確かめてください。";
    case "deploy_failed":
      return `対象のコミットのデプロイが失敗しました（再実行も失敗）${detail ? `: ${detail}` : ""}。`;
    case "deploy_cancelled":
      return `対象のコミットのデプロイが取り消されたまま、再実行されませんでした${detail ? `: ${detail}` : ""}。`;
    case "version_unverified":
      return `デプロイは成功しましたが、対象版が稼働していることを確かめられませんでした${detail ? `: ${detail}` : ""}。復旧済みとは扱いません。`;
    case "release_timed_out":
      return "本番反映から復旧確認までの上限時間を過ぎました。";
    case "fix_not_merged":
      return `報告された修正済みのPR${detail ? `（${detail}）` : ""}がdevelopへマージされていません。修正済みとは扱いません。PRを確かめてください。`;
    case "recovery_conflict":
      return `復旧PRを作る際に、選んだ修正がmainと競合しました${detail ? `: ${detail}` : ""}。競合を解消するか、履歴だけの差かを確かめてください。`;
    case "release_stalled":
      return `同じ内容のデプロイ失敗が続いたため止めました${detail ? `: ${detail}` : ""}。前回の直し方が効いていません。原因を確かめ直してください。`;
    case "migration_resolver_missing":
      return `マイグレーションの失敗記録を解消する手段（${DEPLOY_RECOVERY_MIGRATION_RESOLVER_PATH}）が、修正PR${detail ? `（${detail}）` : ""}にもmainにもありません。このまま本番へ出してもP3009で止まるため、復旧PRを作りませんでした。解消手段を入れたPRをdevelopへマージし、「既存の修正PRを選んで復旧」で修正PRと一緒に選んでください（手順は docs/deploy-recovery-runbook.md）。`;
    case "recovered_elsewhere":
      return `この自動対応の外で本番が復旧したため閉じました${detail ? `（後続のデプロイ: ${detail}）` : ""}。再デプロイは不要です。`;
    case "release_attempts_exhausted":
      return `本番反映の試行の上限（${DEPLOY_RECOVERY_MAX_RELEASE_ATTEMPTS}回）に達しました${detail ? `: ${detail}` : ""}。`;
    case "max_rounds_reached":
      return `修復の上限（${DEPLOY_RECOVERY_MAX_REPAIR_ROUNDS}回）に達しました。`;
    case "stopped_by_user":
      return "停止しました。新しい修復・マージは始めません（すでに動いている実装セッションは止まりません）。";
    default:
      return recoveryMergeStopMessage(reason, detail);
  }
}

function causeLabel(cause: string | null): string {
  switch (cause) {
    case "config":
      return "設定・Secrets";
    case "database":
      return "DB状態";
    case "migration_unsafe":
      return "マイグレーションの部分適用の恐れ";
    case "external":
      return "外部障害";
    default:
      return "不明";
  }
}
