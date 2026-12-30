import { NextResponse, type NextRequest } from "next/server";

import { recordReviewFixHandoffStarted } from "@/lib/github/pull-request-auto-repair-start";
import {
  isRepairKind,
  isRepairRunStatus,
  recordPullRequestRepairRun,
} from "@/lib/github/pull-request-repair-run";
import { actionsAuthStatusCode, authorizeActionsCall } from "@/lib/actions-auth";

/**
 * PRの自動修復が始まった・終わったことを、修復ワークフローから受け取る（#2072）。
 *
 * 認証はログインセッションではなく共有シークレット（`PROGRESS_REPORT_SECRET`）。呼ぶのは
 * `reusable-claude-ci-fix.yml`・`reusable-claude-conflict-resolve.yml`・
 * `reusable-claude-pr-repair.yml`で、セッションを持たないため（`POST /api/progress`と
 * 同じ理由・同じ値を使う）。
 *
 * **走っている側から報告してもらうのは、GitHub APIから引けないから。** 自動検知で起動した
 * 実行は`workflow_run`イベント発のため、runの`head_branch`・`head_sha`が対象PRではなく
 * デフォルトブランチを指し、runから対象PRへ辿る手段が無い。
 *
 * **呼び出し側はこのAPIの失敗でワークフローを止めない**取り決め（`POST /api/progress`と同じ）。
 * 終了の報告が届かなかった場合は`REPAIR_RUN_STALE_MINUTES`で時間切れとして倒す。
 *
 * リクエスト: `{ "repository": "owner/name", "pullRequest": 123, "kind": "ci",
 * "status": "running", "runUrl": "https://..." }`
 */
export async function POST(request: NextRequest) {
  const auth = await authorizeActionsCall(request.headers.get("authorization"), "repair-run.report");
  if (auth.status !== "ok") {
    return NextResponse.json({ error: auth.status }, { status: actionsAuthStatusCode(auth.status) });
  }

  const payload = await request.json().catch(() => null);

  const repositoryFullName =
    typeof payload?.repository === "string" && payload.repository.includes("/")
      ? payload.repository
      : null;
  const pullRequestNumber =
    Number.isInteger(payload?.pullRequest) && payload.pullRequest > 0
      ? (payload.pullRequest as number)
      : null;

  if (
    repositoryFullName === null ||
    pullRequestNumber === null ||
    !isRepairKind(payload?.kind) ||
    !isRepairRunStatus(payload?.status)
  ) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }

  if (!auth.permits(repositoryFullName)) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }

  await recordPullRequestRepairRun({
    repositoryFullName,
    pullRequestNumber,
    kind: payload.kind,
    status: payload.status,
    runUrl: typeof payload?.runUrl === "string" && payload.runUrl !== "" ? payload.runUrl : null,
  });

  // レビューのhandoffで始まった修正は、自動修復系列へも載せてpush後のCI・再レビューを追わせる（#4318）。
  // 失敗しても修正自体は止めない（画面の表示用の記録は上で済んでいる）。
  if (payload.kind === "review" && payload.status === "running") {
    await recordReviewFixHandoffStarted({ repositoryFullName, pullRequestNumber }).catch((error: unknown) => {
      console.error("[POST /api/pull-requests/repair-runs] 系列への登録に失敗:", error);
    });
  }

  return NextResponse.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
}
