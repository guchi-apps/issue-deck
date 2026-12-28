import { db } from "@/lib/db";
import {
  authorizeRepository,
  recordReviewAgentAudit,
  type ReviewAgentPrincipal,
  type ReviewAgentScope,
} from "@/lib/review-agent/auth";
import { listReleaseVerificationDetails } from "@/lib/release-verification";
import { loadReleaseVerificationSummary } from "@/lib/release-verification-load";
import type { ReleaseVerificationSection } from "@/lib/release-verification-summary";

/**
 * 外部エージェント向けの全体レビューの取得（#4588）。REST（`/api/review-agent/tools/*`）とMCP（`/api/mcp/review-agent`）は
 * **この1つのツール定義と`callReviewAgentTool`だけ**を呼ぶので、認可・状態遷移・応答が食い違わない。
 *
 * - 旧方式のリリース候補の台帳（`ReleaseVerification`・`ReleaseCandidate/Revision/Finalization`）を読むだけで、GitHubは呼ばず、書き込まない（監査の記録は拒否だけ）
 * - 修正系列を取得・更新するツールは旧方式と一緒に削除した（#6536）
 * - 任意SQL・テーブルCRUD・DB資格情報は公開しない。返すのは上記の台帳から組み立てた決まった形だけ
 */

export type ToolFailure = {
  ok: false;
  status: number;
  error: string;
  message: string;
  /** 状態を取り直す・検証し直す必要がある（旧SHA・旧担当・競合など） */
  refetchRequired?: boolean;
  details?: Record<string, unknown>;
};
export type ToolSuccess = { ok: true; data: unknown; replayed?: boolean };
export type ToolResult = ToolSuccess | ToolFailure;

type Args = Record<string, unknown>;
type ToolContext = { principal: ReviewAgentPrincipal };
type ToolDefinition = {
  name: string;
  description: string;
  scope: ReviewAgentScope;
  inputSchema: Record<string, unknown>;
  run: (ctx: ToolContext, args: Args) => Promise<ToolResult>;
};

const REPOSITORY_PATTERN = /^[A-Za-z0-9][\w.-]*\/(?!\.{1,2}$)[\w.-]+$/;

const fail = (status: number, error: string, message: string, extra: Partial<ToolFailure> = {}): ToolFailure => ({ ok: false, status, error, message, ...extra });
const ok = (data: unknown): ToolSuccess => ({ ok: true, data });

function int(v: unknown, min: number, max: number): number | null {
  return typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : null;
}

/** 配列を切り出す。**切り捨てたときは件数と次の位置を必ず返し、黙って省略しない** */
export function pageOf<T>(list: readonly T[], offset: number, limit: number) {
  const items = list.slice(offset, offset + limit);
  const next = offset + items.length;
  return { items, total: list.length, offset, limit, nextOffset: next < list.length ? next : null, truncated: next < list.length };
}

async function targetOf(ctx: ToolContext, args: Args): Promise<{ repository: string } | ToolFailure> {
  const repository = typeof args.repository === "string" && REPOSITORY_PATTERN.test(args.repository) ? args.repository : null;
  if (!repository) return fail(400, "invalid_request", "repository を owner/name の形で指定してください");
  const access = await authorizeRepository(ctx.principal, repository);
  if (!access.ok) {
    return access.code === "repository_not_allowed"
      ? fail(403, "repository_not_allowed", "このトークンは、そのrepositoryへのアクセスを許可されていません")
      : fail(404, "repository_not_found", "repositoryが見つかりません（連携が外れている可能性があります）");
  }
  return { repository };
}
const isFailure = (v: unknown): v is ToolFailure => typeof v === "object" && v !== null && "ok" in v && (v as { ok: unknown }).ok === false;

// ------------------------------------------------------------------------------------------------ 取得

type SectionView = ReturnType<typeof viewSection>;
function viewSection(section: ReleaseVerificationSection, unverifiedScope: string | null, offset: number, limit: number) {
  return {
    state: section.state,
    reason: section.reason,
    summary: section.summary,
    evidenceUrl: section.evidenceUrl,
    agent: section.agent,
    updatedAt: section.updatedAt,
    unverifiedScope,
    findings: pageOf(section.findings, offset, limit),
    suggestions: pageOf(section.suggestions, offset, limit),
    review: section.review,
    affectedPullRequests: section.affectedPullRequests,
    affectedFiles: pageOf(section.affectedFiles, 0, 200),
    reviewedFiles: section.reviewedFiles,
    totalFiles: section.totalFiles,
    diagnostic: section.diagnostic,
  };
}

const HISTORY_ROW_LIMIT = 50;
const REVISION_LIMIT = 100;

async function listCandidates(ctx: ToolContext, args: Args): Promise<ToolResult> {
  const target = await targetOf(ctx, args);
  if (isFailure(target)) return target;
  const limit = args.limit === undefined ? 20 : int(args.limit, 1, 50);
  const cursor = args.cursor === undefined ? null : int(args.cursor, 1, 1_000_000_000);
  if (limit === null || (args.cursor !== undefined && cursor === null)) return fail(400, "invalid_request", "limit は1〜50、cursor は候補番号（前の応答のnextCursor）で指定してください");
  const rows = await db.releaseCandidate.findMany({
    where: { repositoryFullName: target.repository, ...(cursor ? { sequence: { lt: cursor } } : {}) },
    orderBy: { sequence: "desc" },
    take: limit + 1,
    include: { revisions: { where: { status: "applied" }, orderBy: { revision: "desc" }, take: 1 } },
  });
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  return ok({
    repository: target.repository,
    candidates: page.map((c) => ({
      sequence: c.sequence,
      phase: c.phase,
      active: c.activeKey !== null,
      currentRevision: c.currentRevision,
      frozenDevelopSha: c.frozenDevelopSha,
      cancelled: c.cancelledAt !== null,
      cancelReason: c.cancelReason,
      createdAt: c.createdAt.toISOString(),
      latestApplied: c.revisions[0] ? { revision: c.revisions[0].revision, prNumber: c.revisions[0].prNumber, baseSha: c.revisions[0].baseSha, headSha: c.revisions[0].headSha } : null,
    })),
    page: { limit, hasMore, nextCursor: hasMore ? page[page.length - 1].sequence : null },
  });
}

async function getCandidate(ctx: ToolContext, args: Args): Promise<ToolResult> {
  const target = await targetOf(ctx, args);
  if (isFailure(target)) return target;
  const sequence = int(args.sequence, 1, 1_000_000_000);
  const offset = args.findingsOffset === undefined ? 0 : int(args.findingsOffset, 0, 1_000_000);
  const limit = args.findingsLimit === undefined ? 20 : int(args.findingsLimit, 1, 50);
  if (sequence === null || offset === null || limit === null) return fail(400, "invalid_request", "sequence（候補番号）と、findingsOffset（0以上）・findingsLimit（1〜50）を確かめてください");
  const candidate = await db.releaseCandidate.findFirst({
    where: { repositoryFullName: target.repository, sequence },
    include: { revisions: { orderBy: { revision: "desc" }, take: REVISION_LIMIT + 1 }, finalizations: { orderBy: { createdAt: "desc" }, take: 20 } },
  });
  if (!candidate) return fail(404, "candidate_not_found", "その候補が見つかりません");

  const revisions = candidate.revisions.slice(0, REVISION_LIMIT);
  const applied = revisions.filter((r) => r.status === "applied" && r.prNumber !== null && r.baseSha && r.headSha);
  const current = applied.find((r) => r.revision === candidate.currentRevision) ?? null;
  const prNumbers = [...new Set(applied.map((r) => r.prNumber as number))];

  // 検証の履歴: 現行の対象・旧SHA・引き継ぎ（根拠つき）を区別して返す
  const history: Array<Record<string, unknown>> = [];
  const currentRows: Awaited<ReturnType<typeof listReleaseVerificationDetails>> = [];
  for (const pr of prNumbers.slice(0, 20)) {
    const rows = await listReleaseVerificationDetails(target.repository, pr);
    for (const row of rows) {
      const isCurrent = current !== null && pr === current.prNumber && row.baseSha === current.baseSha && row.headSha === current.headSha;
      if (isCurrent) currentRows.push(row);
      const inheritedFrom = "inheritedFromHeadSha" in row ? String((row as { inheritedFromHeadSha: unknown }).inheritedFromHeadSha) : null;
      const raw = (typeof row.findings === "object" && row.findings !== null ? row.findings : {}) as { findings?: unknown[] };
      history.push({
        prNumber: pr,
        kind: row.kind,
        state: row.state,
        baseSha: row.baseSha,
        headSha: row.headSha,
        relation: inheritedFrom ? "inherited" : isCurrent ? "current" : "stale_sha",
        inheritedFromHeadSha: inheritedFrom,
        message: row.message,
        findingCount: Array.isArray(raw.findings) ? raw.findings.length : 0,
        summary: row.summary,
        updatedAt: row.updatedAt.toISOString(),
      });
    }
  }
  history.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));

  let verification: { integration: SectionView; aiReview: SectionView; gateStatus: string; blockers: unknown[]; target: { baseSha: string; headSha: string } } | null = null;
  if (current) {
    const target2 = { baseSha: current.baseSha as string, headSha: current.headSha as string };
    const summary = await loadReleaseVerificationSummary(target.repository, current.prNumber as number, target2);
    const scope = (kind: string) => currentRows.find((r) => r.kind === kind)?.unverifiedScope ?? null;
    verification = {
      integration: viewSection(summary.integration, scope("integration"), 0, limit),
      aiReview: viewSection(summary.aiReview, scope("ai_review"), offset, limit),
      gateStatus: summary.gateStatus,
      blockers: summary.blockers,
      target: summary.target,
    };
  }

  return ok({
    repository: target.repository,
    candidate: {
      sequence: candidate.sequence,
      phase: candidate.phase,
      active: candidate.activeKey !== null,
      currentRevision: candidate.currentRevision,
      frozenDevelopSha: candidate.frozenDevelopSha,
      cancelled: candidate.cancelledAt !== null,
      cancelReason: candidate.cancelReason,
      createdAt: candidate.createdAt.toISOString(),
    },
    revisions: {
      total: candidate.revisions.length > REVISION_LIMIT ? `>${REVISION_LIMIT}` : revisions.length,
      truncated: candidate.revisions.length > REVISION_LIMIT,
      items: revisions.map((r) => ({
        revision: r.revision,
        reason: r.reason,
        status: r.status,
        isCurrent: r.revision === candidate.currentRevision,
        prNumber: r.prNumber,
        baseSha: r.baseSha,
        headSha: r.headSha,
        expectedHeadSha: r.expectedHeadSha,
        fixSeriesId: r.fixSeriesId,
        failureReason: r.failureReason,
        appliedAt: r.appliedAt?.toISOString() ?? null,
      })),
    },
    currentTarget: current ? { revision: current.revision, prNumber: current.prNumber, baseSha: current.baseSha, headSha: current.headSha } : null,
    verification,
    verificationNotice: current ? null : "適用済みの現行revisionが無いため、現在有効な検証結果はありません（履歴のみ）",
    verificationHistory: { total: history.length, truncated: history.length > HISTORY_ROW_LIMIT, items: history.slice(0, HISTORY_ROW_LIMIT) },
    inheritance: candidate.finalizations.map((f) => ({
      status: f.status,
      prNumber: f.prNumber,
      preHeadSha: f.preHeadSha,
      finalHeadSha: f.finalHeadSha,
      evidence: f.handoffEvidence,
      appliedAt: f.appliedAt?.toISOString() ?? null,
    })),
    notices: {
      semantics: "relation は current（現行の対象に対する結果）／stale_sha（旧SHAの結果。現在の合否に使わない）／inherited（バンプ前の合格を引き継いだ派生記録。inheritedFromHeadSha が元）",
    },
  });
}

const TOOLS: ToolDefinition[] = [
  {
    name: "list_release_candidates",
    description: "リリース候補の一覧（新しい順）。各候補の現行revisionのPR・base/headを含む。ページングは page.nextCursor を cursor に渡す",
    scope: "read",
    inputSchema: { type: "object", properties: { repository: { type: "string", description: "owner/name" }, limit: { type: "integer", minimum: 1, maximum: 50 }, cursor: { type: "integer", description: "前の応答の page.nextCursor" } }, required: ["repository"] },
    run: listCandidates,
  },
  {
    name: "get_release_candidate",
    description: "リリース候補1件の全体レビュー・統合検証の状態。現行の結果と旧SHA・引き継ぎの結果を区別し、指摘はfindingsOffset/findingsLimitでページングする（truncated・total・nextOffsetで欠落を明示）。読み取りは副作用なし",
    scope: "read",
    inputSchema: { type: "object", properties: { repository: { type: "string" }, sequence: { type: "integer", description: "候補番号" }, findingsOffset: { type: "integer", minimum: 0 }, findingsLimit: { type: "integer", minimum: 1, maximum: 50 } }, required: ["repository", "sequence"] },
    run: getCandidate,
  },
];

export function listReviewAgentTools() {
  return TOOLS.map((t) => ({ name: t.name, description: t.description, scope: t.scope, inputSchema: t.inputSchema }));
}

/** ツール呼び出しの入口（RESTとMCPが共有）。操作範囲を確かめ、更新と拒否を監査へ残す */
export async function callReviewAgentTool(principal: ReviewAgentPrincipal, name: string, rawArgs: unknown): Promise<ToolResult> {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return fail(404, "unknown_tool", `ツール ${name} はありません`);
  const args: Args = typeof rawArgs === "object" && rawArgs !== null && !Array.isArray(rawArgs) ? (rawArgs as Args) : {};
  const repositoryFullName = typeof args.repository === "string" && REPOSITORY_PATTERN.test(args.repository) ? args.repository : null;
  const issueNumber = Number.isInteger(args.issue) ? (args.issue as number) : null;
  const audit = (outcome: "ok" | "rejected" | "denied", errorCode: string | null) => recordReviewAgentAudit({ principal, tool: name, repositoryFullName, issueNumber, outcome, errorCode });

  if (!principal.scopes.includes(tool.scope)) {
    await audit("denied", "scope_not_allowed");
    return fail(403, "scope_not_allowed", `このトークンには ${tool.scope} の操作範囲がありません`);
  }
  const result = await tool.run({ principal }, args);
  if (result.ok) {
    if (tool.scope !== "read") await audit("ok", null);
  } else {
    await audit(result.status === 403 ? "denied" : "rejected", result.error);
  }
  return result;
}
