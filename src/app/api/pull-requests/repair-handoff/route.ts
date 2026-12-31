import { NextResponse, type NextRequest } from "next/server";

import { actionsAuthStatusCode, authorizeActionsCall } from "@/lib/actions-auth";
import {
  buildRepairOutputExcerpt,
  isRepairHandoffSource,
  normalizeRepairStep,
} from "@/lib/dispatch/repair-handoff";
import { handOffRepairFailure } from "@/lib/dispatch/repair-handoff-run";

/**
 * GitHub ActionsのCI修正・レビュー修正が失敗したときに、Issueのセッションへ引き継ぐ（#6691）。
 *
 * 応答の`result`が`handed-off`・`notified`・`not-needed`なら、ワークフローは自分で知らせない。
 * それ以外（接続できない・失敗）のときだけ、ワークフローが従来どおり人へ知らせる。
 */
export async function POST(request: NextRequest) {
  const auth = await authorizeActionsCall(request.headers.get("authorization"), "repair-handoff");
  if (auth.status !== "ok") {
    return NextResponse.json({ error: auth.status }, { status: actionsAuthStatusCode(auth.status) });
  }

  const payload = await request.json().catch(() => null);
  const repositoryFullName: unknown = payload?.repository;
  const pullRequestNumber: unknown = payload?.pullRequest;
  if (
    typeof repositoryFullName !== "string" ||
    !/^[\w.-]+\/[\w.-]+$/.test(repositoryFullName) ||
    !Number.isSafeInteger(pullRequestNumber) ||
    (pullRequestNumber as number) < 1 ||
    typeof payload?.headSha !== "string" ||
    !/^[a-f0-9]{40,64}$/.test(payload.headSha) ||
    !isRepairHandoffSource(payload?.source) ||
    payload.source === "codex-review-fix"
  ) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }
  if (!auth.permits(repositoryFullName)) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }

  const runUrl =
    typeof payload.runUrl === "string" && /^https:\/\/github\.com\/[\w./-]+$/.test(payload.runUrl)
      ? payload.runUrl
      : null;
  try {
    const result = await handOffRepairFailure({
      repositoryFullName,
      pullRequestNumber: pullRequestNumber as number,
      headSha: payload.headSha,
      source: payload.source,
      step: normalizeRepairStep(payload.step),
      output: buildRepairOutputExcerpt(payload.output),
      runUrl,
    });
    return NextResponse.json({ result }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error(`[POST /api/pull-requests/repair-handoff] ${repositoryFullName}#${pullRequestNumber}:`, error);
    return NextResponse.json({ error: "handoff_failed" }, { status: 500 });
  }
}
