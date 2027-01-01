/** 自動修正ジョブ（`RELEASE_FIX`・#5714）の終了報告の読み取り。依存を持たない純関数だけを置く */
import type { AgentQuestion } from "@/lib/publish-flow/fix-decide";
import type { PostReleaseCheckReportItem } from "@/lib/publish-flow/post-release-check";

export type ReportedTask = {
  title: string;
  body: string;
  /** 既にある手作業Issueで足りるときの番号（#6205）。起票済みの一覧に載っている番号だけを使う */
  issue?: number;
  /** 明示された種別（#6815）。`"check"`のときだけIssue起案せずチェックリストへ記録する */
  kind?: "work" | "check";
};

export type ReleaseFixReport = {
  outcome: "pushed" | "asked" | "manual" | "no_change" | "failed" | "verified";
  /** 公開前に人にしかできない作業 */
  manualSteps: ReportedTask[];
  /** 公開後に対応すること（公開は止めない） */
  postRelease: ReportedTask[];
  /** 公開後の読み取り専用チェック結果（`verify_post_release`・#6815） */
  checkResults?: PostReleaseCheckReportItem[];
  resultSha: string | null;
  summary: string | null;
  costUsd: number | null;
  question: AgentQuestion | null;
};

const text = (value: unknown, max: number): string | null =>
  typeof value === "string" && value.trim() !== "" ? value.trim().slice(0, max) : null;

function parseQuestion(value: unknown): AgentQuestion | null {
  const raw = value as { question?: unknown; reason?: unknown; options?: unknown; recommended?: unknown } | null | undefined;
  const question = text(raw?.question, 2000);
  if (!question || !Array.isArray(raw?.options)) return null;
  const options = raw.options.flatMap((o: { label?: unknown; description?: unknown }) => {
    const label = text(o?.label, 100);
    return label ? [{ label, description: text(o?.description, 500) }] : [];
  });
  if (options.length === 0) return null;
  const recommended = typeof raw.recommended === "number" && Number.isInteger(raw.recommended) ? raw.recommended : null;
  return { question, reason: text(raw.reason, 1000), options, recommended };
}

function parseTasks(value: unknown): ReportedTask[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 5).flatMap((item: { title?: unknown; body?: unknown; issue?: unknown; kind?: unknown }) => {
    const title = text(item?.title, 150);
    const issue = typeof item?.issue === "number" && Number.isInteger(item.issue) && item.issue > 0 ? item.issue : null;
    // 既存のIssueを指すときは、本文が無くてもよい
    const body = text(item?.body, 8000) ?? (issue ? "" : null);
    if (!title || body === null) return [];
    const kind = item?.kind === "check" ? "check" : item?.kind === "work" ? "work" : undefined;
    return [{ title, body, ...(issue ? { issue } : {}), ...(kind ? { kind } : {}) }];
  });
}

function parseCheckResults(value: unknown): PostReleaseCheckReportItem[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.flatMap((item: { itemKey?: unknown; status?: unknown; evidence?: unknown }) => {
    const itemKey = text(item?.itemKey, 64);
    const status =
      item?.status === "passed" || item?.status === "failed" || item?.status === "unconfirmed"
        ? item.status
        : null;
    if (!itemKey || !status) return [];
    return [{ itemKey, status, evidence: text(item?.evidence, 2000) ?? "" }];
  });
}

/** ランナーの報告を、形を確かめて読む。**push済みと言えるのはSHAがある報告だけ** */
export function parseReleaseFixReport(status: "succeeded" | "failed" | "skipped", body: unknown): ReleaseFixReport {
  const raw = (body ?? {}) as {
    outcome?: unknown;
    resultSha?: unknown;
    summary?: unknown;
    costUsd?: unknown;
    question?: unknown;
    manualSteps?: unknown;
    postRelease?: unknown;
    checkResults?: unknown;
  };
  const manualSteps = parseTasks(raw.manualSteps);
  const resultSha = typeof raw.resultSha === "string" && /^[0-9a-f]{40}$/.test(raw.resultSha) ? raw.resultSha : null;
  const costUsd = typeof raw.costUsd === "number" && raw.costUsd >= 0 && Number.isFinite(raw.costUsd) ? raw.costUsd : null;
  const question = parseQuestion(raw.question);
  const checkResults = parseCheckResults(raw.checkResults);
  const base = {
    resultSha,
    summary: text(raw.summary, 4000),
    costUsd,
    question,
    manualSteps,
    postRelease: parseTasks(raw.postRelease),
    ...(checkResults !== undefined ? { checkResults } : {}),
  };
  if (status !== "succeeded") return { ...base, outcome: "failed" };
  if (raw.outcome === "verified" && checkResults !== undefined) return { ...base, outcome: "verified" };
  if (raw.outcome === "asked" && question) return { ...base, outcome: "asked" };
  if (raw.outcome === "manual" && manualSteps.length > 0) return { ...base, outcome: "manual" };
  if (raw.outcome === "pushed" && resultSha) return { ...base, outcome: "pushed" };
  if (raw.outcome === "no_change") return { ...base, outcome: "no_change" };
  return { ...base, outcome: "failed" };
}
