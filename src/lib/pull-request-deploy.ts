import {
  MAIN_BRANCH,
  releaseContentFrozenAt,
  releaseVersionFromTitle,
  resolveDeployState,
} from "@/lib/branch-flow";
import { findCarryingRelease, isHotfixPublishPullRequest, publishReapplyTitle } from "@/lib/publish-flow/branch";
import type { BranchFlowDeployRun } from "@/types/branch-flow";
import type { PullRequestDeployStatus } from "@/types/pull-request";

/**
 * mainへマージ済みのPR1件ぶんの材料（#1814）。
 *
 * 「そのPRを運んだリリース」を決めるのに要るのはこの3つだけ。`GET /repos/.../pulls?base=main`
 * のレスポンスから作る（`src/app/api/pull-requests/deploy-status/route.ts`）。
 */
export type MainMergedPullRequest = {
  number: number;
  title: string;
  /**
   * headブランチ名。`release-main/vX.Y.Z`なら**PRを作った時点で内容が凍結されている**
   * （#2117）ため、運び手を決める基準が作成時刻になる（#2489。`releaseContentFrozenAt`）。
   */
  headRef: string;
  /** PRが作られた時刻（ISO8601） */
  createdAt: string;
  /** mainへマージされた時刻（ISO8601） */
  mergedAt: string;
};

/** 新方式の公開1件ぶんの記録（`Publication`） */
export type ReleasePublication = {
  pullRequestNumber: number;
  version: string | null;
  droppedPullRequests: number[];
};

/** その変更を本番へ運んだリリース。判定に使わないフィールドは持たない */
type ReleaseCarrier = {
  number: number;
  title: string;
  mergedAt: string;
};

/** 判定の対象になるPR。一覧・詳細の`PullRequestSummary`からも、APIのレスポンスからも作れる形にする */
export type DeployTargetPullRequest = {
  number: number;
  title: string;
  baseRef: string;
  merged: boolean;
  /** マージされた時刻（ISO8601）。未マージならnull */
  mergedAt: string | null;
};

/**
 * PR1件が本番（main）へ届いたかを判定する（#1814）。
 *
 * **材料も判定もブランチ画面（#1455・#1579）と同じ**にしている。あちらは「どの版に何が乗ったか」を
 * リポジトリ単位で組み立てるが、PR詳細が要るのは開いている1本ぶんだけなので、同じ計算を
 * PR1件へ適用できる形で切り出した。デプロイの成否は`resolveDeployState`をそのまま通すので、
 * 2つの画面で結論がずれない。
 *
 * 前提は**「作業PRがdevelopへ入った後、最初に内容を凍結したリリースPRがその変更を運んだ」**こと
 * （#2489。`release-main/vX.Y.Z`をheadにするリリースPRは作成時点で内容が止まっており、その後に
 * developへ入った作業は次のリリースへ回る。#2117）。この前提から外れるもの——`releases`の
 * 範囲より古いPR——は「判定できない」として`null`を返す。
 *
 * **判定できないときに「未反映」と言わない。** 間違った状態を出すより何も言わない方がよい、
 * というブランチ画面の方針をそのまま引き継いでいる。
 */
export function resolvePullRequestDeployStatus({
  pullRequest,
  releases,
  deployRun,
  developContentInMain = false,
  repositoryFullName,
  publications = [],
  developPullRequests = [],
  now,
}: {
  pullRequest: DeployTargetPullRequest;
  /** mainへマージ済みのPR。順序は問わない（この関数で古い順に並べ直す） */
  releases: MainMergedPullRequest[];
  /** mainブランチの`deploy.yml`の最新実行。取得できなければnull */
  deployRun: BranchFlowDeployRun | null;
  /**
   * `develop`の中身が`main`に入りきっているか（#2704。`isDevelopContentInMain`）。
   * 分からない場合はfalse（＝従来どおりの判定）。
   */
  developContentInMain?: boolean;
  repositoryFullName: string;
  /** 新方式の公開の記録（#5922）。公開PRのタイトルには版が無く、外した変更もここからしか分からない */
  publications?: readonly ReleasePublication[];
  /** developへマージ済みのPR。公開から外した変更が戻った時点を引くのに使う（外した公開がある場合だけ要る） */
  developPullRequests?: readonly { title: string; mergedAt: string }[];
  now: number;
}): PullRequestDeployStatus | null {
  if (!pullRequest.merged || pullRequest.mergedAt === null) return null;

  const sorted = [...releases].sort(
    (a, b) => new Date(a.mergedAt).getTime() - new Date(b.mergedAt).getTime(),
  );

  // mainをbaseとするPR（リリースPR自身・main直マージ）は、自分のマージがそのままmain到達になる。
  let carrier: ReleaseCarrier | null;
  let dropped = false;
  if (pullRequest.baseRef === MAIN_BRANCH) {
    carrier = { number: pullRequest.number, title: pullRequest.title, mergedAt: pullRequest.mergedAt };
  } else {
    // hotfixの公開はmainの先端から切るのでdevelopの作業を運ばない（#5901）
    const found = findCarryingRelease({
      releases: sorted
        .filter((release) => !isHotfixPublishPullRequest({ ...release, repositoryFullName, baseRef: MAIN_BRANCH }))
        .map((release) => ({
          ...release,
          pullRequestNumber: release.number,
          frozenAt: new Date(releaseContentFrozenAt(release)).getTime(),
        })),
      workNumber: pullRequest.number,
      mergedAt: new Date(pullRequest.mergedAt).getTime(),
      droppedByReleasePr: Object.fromEntries(publications.map((row) => [row.pullRequestNumber, row.droppedPullRequests])),
      reappliedAt: (branch) => {
        const back = developPullRequests.find((item) => item.title === publishReapplyTitle(branch));
        return back ? new Date(back.mergedAt).getTime() : null;
      },
    });
    // 外された後、戻した記録が無いまま次のリリースが出ていれば、どちらとも言わない（#5922）
    if (!found.release && found.dropped && found.laterReleases) return null;
    carrier = found.release;
    dropped = !found.release && found.dropped;
  }

  if (carrier === null) {
    // mainへのマージを1件も取れていない場合は、developで止まっているのか、取得範囲より
    // 古いだけなのかを区別できない。
    if (sorted.length === 0) return null;
    // 運び手が見つからなくても、developの中身がmainに入りきっているなら「本番未反映」ではない
    // （#2704）。back-merge（`main`の内容へ`develop`を揃え直すPR）は、コミットがdevelopに
    // しか無いのに中身はすべてmainにある。**どの版が運んだかは言えない**ので版は出さず、
    // 本番へ届いていることだけを言う（ブランチ画面の`unknown`＝「どの版で本番へ出たか特定
    // できない変更」と同じ扱い）。
    if (developContentInMain && !dropped) {
      return {
        kind: "deployed",
        version: null,
        releasePullRequestNumber: null,
        deployRunUrl: null,
      };
    }
    return {
      kind: "develop-only",
      version: null,
      releasePullRequestNumber: null,
      deployRunUrl: null,
    };
  }

  const version =
    releaseVersionFromTitle(carrier.title) ??
    publications.find((row) => row.pullRequestNumber === carrier.number)?.version ??
    null;
  const latest = sorted[sorted.length - 1];

  // 運び手より後のリリースが既にmainへ入っている場合、この変更はその時点の本番に含まれている。
  // `deploy.yml`の最新実行が言えるのはいちばん新しい版についてだけなので、そこは見ない。
  if (latest !== undefined && new Date(latest.mergedAt).getTime() > new Date(carrier.mergedAt).getTime()) {
    return {
      kind: "deployed",
      version,
      releasePullRequestNumber: carrier.number,
      deployRunUrl: null,
    };
  }

  const state = resolveDeployState({ deployRun, releaseMergedAt: carrier.mergedAt, now });
  if (state === null) return null;

  return {
    kind:
      state.kind === "success"
        ? "deployed"
        : state.kind === "failure"
          ? "failed"
          : state.kind === "running"
            ? "running"
            : "waiting",
    version,
    releasePullRequestNumber: carrier.number,
    deployRunUrl: state.htmlUrl,
  };
}

/**
 * まだ本番へ出ておらず、追いかける意味がある状態か（#1814）。
 * デプロイ状況の取り直し（`hooks/use-pull-request-deploy-status.ts`）を続けるかの判断に使う。
 */
export function isPendingPullRequestDeployStatus(status: PullRequestDeployStatus | null): boolean {
  return status !== null && (status.kind === "waiting" || status.kind === "running");
}
