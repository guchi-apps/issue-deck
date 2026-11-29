import { isPublishBranch } from "@/lib/publish-flow/branch";
import { resolveReviewVerdictFreshness } from "@/lib/github/review-verdict-freshness";
import type { CiState } from "@/lib/github/release-api";

/**
 * PRの詰まりを自動で直す種類（#1293）。
 * `ci`はCIの失敗、`conflict`はbaseブランチとのコンフリクト、`review`は自動レビューが
 * 「要修正」と判定した指摘（#3363）を指す。
 */
export type RepairKind = "ci" | "conflict" | "review";

/** Issue専用ブランチの命名規約（`scripts/start-issue.sh`が作成する`issue-<番号>`） */
const ISSUE_BRANCH_PATTERN = /^issue-(\d+)$/;

/** develop向け`issue-<番号>`PRのCI失敗を直すワークフロー（#807） */
export const CI_FIX_WORKFLOW_FILE = "claude-ci-fix.yml";

/** develop向け`issue-<番号>`PRのコンフリクトを解消するワークフロー（#315） */
export const CONFLICT_RESOLVE_WORKFLOW_FILE = "claude-conflict-resolve.yml";

/**
 * develop向け`issue-<番号>`PRで、自動レビューが「要修正」と判定した指摘を直すワークフロー（#3363）。
 * Issueに紐づかないPR（バンプPR・リリースPR）は自動レビューの対象外のため、受け持たない。
 */
export const REVIEW_FIX_WORKFLOW_FILE = "claude-review-fix.yml";

/** Issueに紐づかないPR（バンプPR・develop→mainのリリースPR等）を直すワークフロー（#1293） */
export const PR_REPAIR_WORKFLOW_FILE = "claude-pr-repair.yml";

/**
 * `workflow_dispatch`のref。ワークフローの実体は常に`develop`の内容で動かす。
 * 対象ブランチのcheckoutはワークフロー側が行うため、ここでheadブランチを指す必要はない。
 */
export const REPAIR_DISPATCH_REF = "develop";

export type RepairDispatch = {
  workflowFile: string;
  ref: string;
  inputs: Record<string, string>;
};

export type RepairTargetPullRequest = {
  number: number;
  baseRef: string;
  headRef: string;
};

/**
 * 対象PRと修復の種類から、起動すべきワークフローと入力を決める。
 *
 * develop向けの`issue-<番号>`PRだけは、リトライ上限・Issueへの報告・実装ワークフローとの
 * concurrency直列化を備えた既存の専用ワークフロー（#807・#315）へ渡す。それ以外
 * （バンプPR・develop→mainのリリースPR・規約外のPR）は対応するIssueが存在しないため、
 * PR自身へ報告する`claude-pr-repair.yml`が受け持つ。
 */
const ISSUE_PR_WORKFLOW_FILE: Record<RepairKind, string> = {
  ci: CI_FIX_WORKFLOW_FILE,
  conflict: CONFLICT_RESOLVE_WORKFLOW_FILE,
  review: REVIEW_FIX_WORKFLOW_FILE,
};

/**
 * その種類の修復を、このPRへ起動できるか。**`review`はdevelop向け`issue-<番号>`PRだけ**
 * （#3363）——`claude-pr-repair.yml`はレビュー指摘の修正を受け持たないため、それ以外のPRへ
 * 起動すると入力の検証で必ず落ちる。`ci`・`conflict`はどのPRでも起動先がある。
 */
export function supportsRepairKind(pullRequest: RepairTargetPullRequest, kind: RepairKind): boolean {
  // 新方式の公開フロー（#5713）のPRへは、版コミット以外を積ませない
  if (isPublishBranch(pullRequest.headRef)) return false;
  if (kind !== "review") return true;
  return ISSUE_BRANCH_PATTERN.test(pullRequest.headRef) && pullRequest.baseRef === "develop";
}

export function resolveRepairDispatch(
  pullRequest: RepairTargetPullRequest,
  kind: RepairKind,
): RepairDispatch {
  const issueMatch = ISSUE_BRANCH_PATTERN.exec(pullRequest.headRef);
  if (issueMatch && pullRequest.baseRef === "develop") {
    return {
      workflowFile: ISSUE_PR_WORKFLOW_FILE[kind],
      ref: REPAIR_DISPATCH_REF,
      inputs: { issue_number: issueMatch[1] },
    };
  }

  return {
    workflowFile: PR_REPAIR_WORKFLOW_FILE,
    ref: REPAIR_DISPATCH_REF,
    inputs: { pr_number: String(pullRequest.number), mode: kind },
  };
}

/**
 * 自動修復のボタンを出してよいPRか。マージできない状態にあること自体は条件にせず
 * （それは`repairKindsFor`が判定する）、そもそも直しても意味が無い状態だけを外す。
 */
export function canRepairFromDeck(pullRequest: {
  state: "open" | "closed";
  draft: boolean;
}): boolean {
  return pullRequest.state === "open" && !pullRequest.draft;
}

/**
 * 今このPRに出してよい修復ボタンの種類。CI状態とコンフリクト有無から決める。
 *
 * `mergeable`はGitHub側が非同期に判定するため、取得できていない（`null`）間は
 * コンフリクトのボタンを出さない。「判定前イコールコンフリクトなし」として扱うのではなく、
 * 判定が出るまで押せる状態にしないという意味（押しても対象PRの状態を再確認する
 * ワークフロー側で弾かれるだけになる）。
 */
export function repairKindsFor(
  pullRequest: {
    state: "open" | "closed";
    draft: boolean;
    ciState: CiState | null;
    /** 渡さない呼び出し元（リリース進捗など）では`review`を出さない */
    baseRef?: string;
    headRef?: string;
    reviewVerdict?: { reviewKind: string; reviewedSha?: string | null } | null;
    /** PRの先頭。判定が古いかどうかの突き合わせに使う（#5210） */
    headSha?: string | null;
  },
  mergeable: boolean | null | undefined,
): RepairKind[] {
  if (!canRepairFromDeck(pullRequest)) return [];
  if (pullRequest.headRef && isPublishBranch(pullRequest.headRef)) return [];

  const kinds: RepairKind[] = [];
  if (mergeable === false) kinds.push("conflict");
  if (pullRequest.ciState === "failure") kinds.push("ci");
  // 自動レビューが「要修正」と判定したPR（#3363）。**判定の後にコミットが積まれていたら出さない**（#5210）——
  // `reusable-claude-review-fix.yml`は先頭コミットの判定コメントしか読まないため、古い指摘の二重修正には
  // ならない代わりに何もせず終わる。押しても何も起きないボタンを、再レビュー待ちの画面に残さない
  if (
    pullRequest.reviewVerdict?.reviewKind === "changes-requested" &&
    resolveReviewVerdictFreshness({
      reviewedSha: pullRequest.reviewVerdict.reviewedSha,
      headSha: pullRequest.headSha,
    }) !== "stale" &&
    pullRequest.baseRef !== undefined &&
    pullRequest.headRef !== undefined &&
    supportsRepairKind({ number: 0, baseRef: pullRequest.baseRef, headRef: pullRequest.headRef }, "review")
  ) {
    kinds.push("review");
  }
  return kinds;
}

/** ボタンの文言。一覧・詳細・リリース進捗のどこでも同じ言い回しにする */
export const REPAIR_KIND_LABEL: Record<RepairKind, string> = {
  ci: "CI失敗を自動修正",
  conflict: "コンフリクトを自動解消",
  review: "PRを自動修正",
};

/** 自動修正の確認画面で、今回直す対象として並べる短い名前 */
export const REPAIR_TARGET_LABEL: Record<RepairKind, string> = {
  ci: "CI失敗",
  conflict: "コンフリクト",
  review: "レビュー指摘",
};

/**
 * 自動修復が走っているあいだの言い回し（#2072）。バッジ・通知ベルで同じ文言にする。
 *
 * ボタンの文言（`REPAIR_KIND_LABEL`）と別に持つのは、「押せる操作」と「いま起きていること」を
 * 同じ言葉で出すと、走っている最中のバッジが押せるボタンに見えるため。
 */
export const REPAIR_KIND_RUNNING_LABEL: Record<RepairKind, string> = {
  ci: "PRを自動修正中",
  conflict: "PRを自動修正中",
  review: "PRを自動修正中",
};

/** 幅の狭い場所（通知ベル・スマホの一覧）で使う短い言い回し（#2072） */
export const REPAIR_KIND_RUNNING_SHORT_LABEL: Record<RepairKind, string> = {
  ci: "自動修正中",
  conflict: "自動解消中",
  review: "自動修正中",
};

/** 未配布を説明するときに使う、修復の種類の呼び方（#1960） */
const REPAIR_KIND_WORKFLOW_LABEL: Record<RepairKind, string> = {
  ci: "CI失敗修正",
  conflict: "コンフリクト解消",
  review: "レビュー指摘修正",
};

/**
 * 修復ワークフローの配布状況（#1960）。
 *
 * - `available` … 置かれている（押せる）
 * - `missing` … 置かれていないが、設定＞フリート運用から配れる
 * - `unsupported` … **配布の一覧にも出てこない。** 自動修復のcallerは「そのリポジトリで意味を
 *   持つか」を前提ワークフローの有無で決めており（`REPAIR_WORKFLOW_SPECS`の`requires`。#1948）、
 *   それを満たさないリポジトリはボタンを押しても起動しないのに配る導線も無い。
 *   `missing`と同じ文言で設定画面へ送ると行き止まりになるため、状態を分ける。
 */
export type RepairWorkflowState = "available" | "missing" | "unsupported";

/**
 * 修復の種類ごとの、起動先ワークフローの配布状況（#1960）。
 *
 * **キーが無い種類は「判定していない」＝押せる扱い**にする。判定するのはボタンを出すPR
 * （`repairKindsFor`が空でない）だけで、判定そのものに失敗した場合も押せるままにするため
 * （無効化の誤爆でユーザーの手を止める方が損失が大きい。押した先の404は
 * `POST /api/pull-requests/repair`が専用文言へ置き換える）。
 */
export type RepairWorkflowAvailability = Partial<Record<RepairKind, RepairWorkflowState>>;

/** その種類の修復ワークフローが起動できないと分かっているか */
export function isRepairWorkflowMissing(
  availability: RepairWorkflowAvailability | undefined,
  kind: RepairKind,
): boolean {
  const state = availability?.[kind];
  return state === "missing" || state === "unsupported";
}

/** 押せなくした理由を説明する文の末尾（状態ごとに次の一手が違う） */
const REPAIR_UNAVAILABLE_SUFFIX: Record<Exclude<RepairWorkflowState, "available">, string> = {
  missing: "が未配布です。設定 › フリート運用 から、このリポジトリへ配布できます。",
  unsupported: "が未配布です。このリポジトリは配布の対象外のため、必要なら手動で追加してください。",
};

/**
 * 未配布のためにボタンを押せなくする理由の文（#1960）。押せる種類しか無ければ空配列。
 *
 * 出している種類が全部同じ理由で押せないなら「自動修復ワークフロー」とまとめ、一部だけなら
 * どちらが無いのかを名指しする。**次に何をすればよいかまで書く**——「押せない」とだけ
 * 言われても、配ればよいのか対象外なのかが画面から分からないため。
 */
export function repairUnavailableNotices(
  kinds: RepairKind[],
  availability: RepairWorkflowAvailability | undefined,
): string[] {
  const notices: string[] = [];
  for (const state of ["missing", "unsupported"] as const) {
    const target = kinds.filter((kind) => availability?.[kind] === state);
    if (target.length === 0) continue;

    const subject =
      target.length === kinds.length
        ? "自動修復ワークフロー"
        : `${target.map((kind) => REPAIR_KIND_WORKFLOW_LABEL[kind]).join("・")}のワークフロー`;
    notices.push(`${subject}${REPAIR_UNAVAILABLE_SUFFIX[state]}`);
  }
  return notices;
}

/** 確認ダイアログで「何が起きるか」を説明する文 */
export const REPAIR_KIND_DESCRIPTION: Record<RepairKind, string> = {
  ci: "失敗したCIのログをClaude Codeが読んで原因を修正し、検証したうえでpushします。",
  conflict:
    "baseブランチの最新をClaude Codeが取り込み、コンフリクトを解消して検証したうえでpushします。",
  review:
    "自動レビューの指摘をClaude Codeが読んで修正し、検証したうえでpushします。判断が要る指摘は直さず、Issueで確認を求めます。",
};
