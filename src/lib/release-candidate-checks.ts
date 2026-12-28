import type { ReleaseVerificationSummary } from "@/lib/release-verification-summary";

/**
 * 6項目のうち、リリース候補の共通結果（全体レビュー・統合検証・iOS検証。#4366）の対象解決と表示内容。
 *
 * **対象は固定リリース候補（base=main・head=`release-main/v*`のopenなPR）。** 通常PRが候補に含まれるかは
 * 候補PRのコミット範囲に載っているPR番号で決め、無関係な最新の候補の結果を転用しない。
 * 含まれる候補が無ければ「リリース未作成」の理由付きで未実施にする。複数あれば選択できるようにする。
 */
export type ReleaseCandidate = {
  number: number;
  title: string;
  headRef: string;
  baseSha: string;
  headSha: string;
  /** 候補のコミット範囲に含まれるPR番号 */
  pullRequestNumbers: number[];
  verification: ReleaseVerificationSummary;
};

export type ReleaseCheckTone = "ok" | "bad" | "warn" | "run" | "muted";

/** 1項目ぶんの共通の表示内容 */
export type ReleaseCheckCell = {
  mark: string;
  state: string;
  tone: ReleaseCheckTone;
  reason: string | null;
};

export type ReleaseCheckCells = {
  all: ReleaseCheckCell;
  integration: ReleaseCheckCell;
  mac: ReleaseCheckCell;
  /** 判定の対象にしている候補。無ければnull（読み込み中・未作成・取得不可） */
  candidate: ReleaseCandidate | null;
  /** 対象にできる候補（2件以上なら選択肢として出す。新しい順） */
  choices: ReleaseCandidate[];
};

/**
 * `prNumber`を含む候補を新しい順に返す。候補PR自身（`prNumber`が候補の番号）も含める。
 * 候補が`prNumber`を含むかは、対象のSHAと同じ取得（コミット範囲）で決める。
 */
export function candidatesForPullRequest(candidates: readonly ReleaseCandidate[], prNumber: number): ReleaseCandidate[] {
  return candidates
    .filter((candidate) => candidate.number === prNumber || candidate.pullRequestNumbers.includes(prNumber))
    .sort((a, b) => b.number - a.number);
}

const shortSha = (sha: string) => sha.slice(0, 7);

/** 対象の候補を、画面に出す1行へ */
export function describeCandidateTarget(candidate: ReleaseCandidate): string {
  return `候補PR #${candidate.number}（${candidate.headRef}、コミット ${shortSha(candidate.headSha)}）`;
}

const LOADING: ReleaseCheckCell = { mark: "◷", state: "取得中", tone: "muted", reason: null };

/**
 * 個別PRでは使わない共通結果の置き場（`buildMergeChecks`の入力を満たすだけで、描画には使わない）。
 * リリース候補（`release-main/*`・`release-rc/*`）の共通結果は旧方式と一緒に無くなった（#6536）
 */
export const NO_RELEASE_CELLS: ReleaseCheckCells = { all: LOADING, integration: LOADING, mac: LOADING, candidate: null, choices: [] };
