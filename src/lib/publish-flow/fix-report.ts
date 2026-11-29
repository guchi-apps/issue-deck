/** 自動修正ジョブ（`RELEASE_FIX`・#5714）の終了報告の読み取り。依存を持たない純関数だけを置く */
import type { AgentQuestion } from "@/lib/publish-flow/fix-decide";

export type ReleaseFixReport = {
  outcome: "pushed" | "asked" | "no_change" | "failed";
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

/** ランナーの報告を、形を確かめて読む。**push済みと言えるのはSHAがある報告だけ** */
export function parseReleaseFixReport(status: "succeeded" | "failed" | "skipped", body: unknown): ReleaseFixReport {
  const raw = (body ?? {}) as { outcome?: unknown; resultSha?: unknown; summary?: unknown; costUsd?: unknown; question?: unknown };
  const resultSha = typeof raw.resultSha === "string" && /^[0-9a-f]{40}$/.test(raw.resultSha) ? raw.resultSha : null;
  const costUsd = typeof raw.costUsd === "number" && raw.costUsd >= 0 && Number.isFinite(raw.costUsd) ? raw.costUsd : null;
  const question = parseQuestion(raw.question);
  const base = { resultSha, summary: text(raw.summary, 4000), costUsd, question };
  if (status !== "succeeded") return { ...base, outcome: "failed" };
  if (raw.outcome === "asked" && question) return { ...base, outcome: "asked" };
  if (raw.outcome === "pushed" && resultSha) return { ...base, outcome: "pushed" };
  if (raw.outcome === "no_change") return { ...base, outcome: "no_change" };
  return { ...base, outcome: "failed" };
}
