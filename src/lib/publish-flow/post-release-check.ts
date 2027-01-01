/**
 * 公開後の確認チェックリスト（#6815）の純関数。
 *
 * - 全体レビューの未確認範囲は、自由文を正規表現で割らず、構造化された`review.checks`
 *   （`id`・`status`・`evidence`）から項目化する。
 * - 自動確認エージェントの結果も、根拠が無い`passed`は`unconfirmed`へ倒す。
 * - `originPublicationId`の連鎖で引き継いだ項目をリリース単位に束ねる。
 */
import { createHash } from "node:crypto";

import { RELEASE_REVIEW_CHECK_ITEMS } from "@/lib/release-review-checklist";

export type CheckItemSource = "review_unverified" | "post_release_check";
export type CheckItemStatus = "pending" | "passed" | "issue_created";
export type CheckItemCheckedBy = "manual" | "auto";

export type PostReleaseCheckDraft = {
  itemKey: string;
  source: CheckItemSource;
  candidateKey: string | null;
  title: string;
  detail: string;
};

export type PostReleaseCheckReportItem = {
  itemKey: string;
  status: "passed" | "failed" | "unconfirmed";
  evidence: string;
};

export type PostReleaseCheckItemView = {
  id: string;
  publicationId: string;
  itemKey: string;
  source: CheckItemSource;
  title: string;
  detail: string;
  status: CheckItemStatus;
  checkedBy: CheckItemCheckedBy | null;
  evidence: string | null;
  autoCheckNote: string | null;
  autoCheckedAt: string | null;
  resolvedAt: string | null;
  linkedIssueNumber: number | null;
  linkedIssueUrl: string | null;
};

export type PostReleaseChecklistSummary = {
  /** 完了した公開（`done`）のID。引き継ぎ元の項目もこの公開に集約する */
  publicationId: string;
  repositoryFullName: string;
  sequence: number;
  branch: string;
  version: string | null;
  pullRequestNumber: number | null;
  finishedAt: string | null;
  /** 残っている未確認項目数 */
  pendingCount: number;
  autoPassedCount: number;
  manualPassedCount: number;
  issueCreatedCount: number;
  totalCount: number;
  items: PostReleaseCheckItemView[];
};

const TITLE_MAX = 250;
const DETAIL_MAX = 4000;
const EVIDENCE_MAX = 2000;

/** 確認項目のIDから日本語の見出しを引く */
function reviewCheckLabel(id: string): string {
  const found = RELEASE_REVIEW_CHECK_ITEMS.find((item) => item.id === id);
  return found ? found.label : id;
}

function cleanText(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed.slice(0, max);
}

/** 候補（`baseSha:headSha`）を正規化する */
export function buildCandidateKey(baseSha: string | null | undefined, headSha: string | null | undefined): string | null {
  if (!baseSha && !headSha) return null;
  return `${baseSha ?? ""}:${headSha ?? ""}`.slice(0, 81);
}

/** 明示された確認項目（`kind === "check"`）の安定キー */
export function postReleaseCheckItemKey(title: string, body: string): string {
  const hash = createHash("sha256").update(`${title}\n${body}`).digest("hex").slice(0, 16);
  return `note:${hash}`;
}

/**
 * 全体レビューの`findings`（JSON）から、未確認（`status === "unconfirmed"`）の項目を
 * 構造化して取り出す。構造化`review.checks`が無い古い結果のときだけ、質問文の詳細を
 * 1件の未確認項目として記録する（自由文の分割推定は行わない）。
 */
export function buildReviewUnverifiedItems(input: {
  findings: unknown;
  fallbackDetail: string;
  candidateKey: string | null;
}): PostReleaseCheckDraft[] {
  const raw = (input.findings ?? null) as {
    review?: { checks?: unknown };
  } | null;
  const checks = Array.isArray(raw?.review?.checks) ? raw!.review!.checks : null;
  if (checks !== null) {
    const items: PostReleaseCheckDraft[] = [];
    const seen = new Set<string>();
    for (const entry of checks) {
      if (typeof entry !== "object" || entry === null) continue;
      const rec = entry as { id?: unknown; status?: unknown; evidence?: unknown };
      if (rec.status !== "unconfirmed") continue;
      const id = cleanText(rec.id, 48);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const evidence = cleanText(rec.evidence, DETAIL_MAX) ?? "全体レビューで公開前に確認できませんでした。";
      items.push({
        itemKey: `review:${id}`,
        source: "review_unverified",
        candidateKey: input.candidateKey,
        title: reviewCheckLabel(id).slice(0, TITLE_MAX),
        detail: evidence,
      });
    }
    if (items.length > 0) return items;
  }

  const detail = cleanText(input.fallbackDetail, DETAIL_MAX) ?? "全体レビューで公開前に確認できなかった範囲があります。";
  const hash = createHash("sha256").update(`${input.candidateKey ?? ""}\n${detail}`).digest("hex").slice(0, 12);
  return [
    {
      itemKey: `review:scope-${hash}`,
      source: "review_unverified",
      candidateKey: input.candidateKey,
      title: "全体レビューの未確認範囲",
      detail,
    },
  ];
}

/**
 * 読み取り専用エージェントが返した`checkResults`を検証する。
 * **根拠の無い`passed`や不正な状態は`unconfirmed`へ倒す**（推測で合格にしない）。
 */
export function normalizePostReleaseCheckResults(
  expectedKeys: readonly string[],
  raw: unknown,
): PostReleaseCheckReportItem[] {
  const reported = new Map<string, { status?: unknown; evidence?: unknown }>();
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (typeof entry !== "object" || entry === null) continue;
      const rec = entry as { itemKey?: unknown; status?: unknown; evidence?: unknown };
      const key = cleanText(rec.itemKey, 64);
      if (key && !reported.has(key)) reported.set(key, rec);
    }
  }
  return expectedKeys.map((itemKey): PostReleaseCheckReportItem => {
    const rec = reported.get(itemKey);
    if (!rec) {
      return {
        itemKey,
        status: "unconfirmed",
        evidence: "自動確認の結果が報告されませんでした。手動で確認してください。",
      };
    }
    const evidence = cleanText(rec.evidence, EVIDENCE_MAX);
    if (rec.status === "passed") {
      if (!evidence) {
        return {
          itemKey,
          status: "unconfirmed",
          evidence: "根拠が無いため自動確認済みにできませんでした。手動で確認してください。",
        };
      }
      return { itemKey, status: "passed", evidence };
    }
    if (rec.status === "failed") {
      return {
        itemKey,
        status: "failed",
        evidence: evidence ?? "自動確認で不具合を検知しました。",
      };
    }
    return {
      itemKey,
      status: "unconfirmed",
      evidence: evidence ?? "読み取り専用の自動確認では判断できませんでした。",
    };
  });
}

/** 項目一覧から件数サマリーを組み立てる */
export function summarizeCheckItems(items: readonly PostReleaseCheckItemView[]) {
  let pendingCount = 0;
  let autoPassedCount = 0;
  let manualPassedCount = 0;
  let issueCreatedCount = 0;
  for (const item of items) {
    if (item.status === "pending") pendingCount += 1;
    else if (item.status === "issue_created") issueCreatedCount += 1;
    else if (item.checkedBy === "auto") autoPassedCount += 1;
    else manualPassedCount += 1;
  }
  return {
    pendingCount,
    autoPassedCount,
    manualPassedCount,
    issueCreatedCount,
    totalCount: items.length,
  };
}

/**
 * 項目から不具合・追加作業のIssueを起案するときの既定タイトル・本文を作る。
 * 対象リリースと確認内容・自動確認の根拠を引き継ぐ。
 */
export function buildCheckItemIssueDraft(input: {
  repositoryFullName: string;
  version: string | null;
  branch: string;
  pullRequestNumber: number | null;
  title: string;
  detail: string;
  autoCheckNote: string | null;
  evidence: string | null;
  userNote?: string | null;
  autoFailed?: boolean;
}): { title: string; body: string } {
  const releaseLabel = input.version ? `v${input.version}` : input.branch;
  const prefix = input.autoFailed ? "公開後の自動確認で不具合" : "公開後の確認で要対応";
  const rawTitle = `${releaseLabel} ${prefix}: ${input.title}`;
  const title = rawTitle.length > TITLE_MAX ? `${rawTitle.slice(0, TITLE_MAX - 1)}…` : rawTitle;

  const lines = [
    `## 対象リリース`,
    "",
    `- リポジトリ: ${input.repositoryFullName}`,
    `- 版 / ブランチ: ${releaseLabel}（${input.branch}）`,
    ...(input.pullRequestNumber !== null ? [`- 公開PR: #${input.pullRequestNumber}`] : []),
    "",
    `## 確認項目`,
    "",
    `### ${input.title}`,
    "",
    input.detail,
  ];
  if (input.evidence) {
    lines.push("", "## 確認結果・根拠", "", input.evidence);
  }
  if (input.autoCheckNote) {
    lines.push("", "## 自動確認の記録", "", input.autoCheckNote);
  }
  if (input.userNote && input.userNote.trim() !== "") {
    lines.push("", "## 補足・観測内容", "", input.userNote.trim());
  }
  lines.push("", `<!-- issue-deck:post-release-check-issue:${releaseLabel} -->`);
  return { title, body: lines.join("\n") };
}

/** 公開（`done`）とその引き継ぎ元（`originPublicationId`）のIDをすべてたどる（純関数） */
export function collectPublicationChainIds(
  startId: string,
  originById: ReadonlyMap<string, string | null>,
): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  let current: string | null = startId;
  while (current && !seen.has(current)) {
    seen.add(current);
    ids.push(current);
    current = originById.get(current) ?? null;
  }
  return ids;
}
