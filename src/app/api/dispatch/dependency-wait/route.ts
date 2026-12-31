import { NextResponse, type NextRequest } from "next/server";

import { requireUserId } from "@/lib/auth-user";
import { parseDependencySchedule, parseDependencyWaitInput } from "@/lib/dispatch/dependency-wait";
import {
  cancelDependencyWait,
  findLegacyHoldCandidate,
  recheckDependencyWait,
  registerDateWait,
  registerDependencyWait,
  resolveDateWaitNow,
  reviseClosedWaitToMerged,
  scheduleDependencyWait,
} from "@/lib/dispatch/dependency-wait-run";
import { parseDispatchTarget } from "@/lib/dispatch/dispatch-job";
import { resolveInstallationToken } from "@/lib/dispatch/installation-token";
import { canAccessDependencyWait, canAccessRepository } from "@/lib/dispatch/repository-access";
import { fetchCommentsForIssue } from "@/lib/github/issues-api";
import { parseRepositoryFullName } from "@/lib/local-session";
import { previewModeGuard } from "@/lib/preview-mode";

/**
 * 画面からの依存待ちの操作（#4321）。ログインセッションで認証する。
 *
 * - `recheck`: 依存先の状態を取り直して判断する（条件が成立していれば、そのまま再開まで進む）
 * - `resume`: 「作業を再開」。人の確認が要る条件（実環境の検証など）を人が引き受ける操作で、
 *   **機械で判断できる未成立の条件が残っているときは再開しない**
 * - `cancel`: 待ちを解除する
 * - `schedule`: 日時を決めて待つ（#6730）。`until`と`then`（`resume`/`confirm`/`ready`）
 * - `revise`: クローズだけを待つ既存の待ちを、developマージ待ち（`merged`）へ見直す（#4570）。
 *   変更前後と理由は`conditionHistory`に残る
 * - `register`: 既存の保留（保留コメントと`11.local`だけが残るもの）を、人が依存先と条件を
 *   確定して登録する。自由文の推定だけでは登録しない
 *
 * 送る文面はサーバーが組み立てる固定の1行で、呼び出し側は本文を指定できない。
 */
export async function POST(request: NextRequest) {
  const guard = previewModeGuard();
  if (guard) return guard;
  const userId = await requireUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const payload = await request.json().catch(() => null);
  const action = payload?.action;
  try {
    if (action === "register") {
      const target = parseDispatchTarget(payload?.repository, payload?.issue);
      const input = parseDependencyWaitInput(payload);
      if (!target || !input) return NextResponse.json({ error: "invalid_request" }, { status: 400 });
      // 依存先の状態も読んで画面へ返すので、待つ側と依存先の両方を確かめる
      if (
        !(await canAccessRepository(userId, target.repositoryFullName)) ||
        !(await canAccessRepository(userId, input.dependency.repository))
      ) {
        return NextResponse.json({ error: "not_found" }, { status: 404 });
      }
      const wait = await registerDependencyWait({ ...target, ...input, source: "manual" });
      return NextResponse.json({ wait }, { headers: { "Cache-Control": "no-store" } });
    }
    if (action === "register-date") {
      const target = parseDispatchTarget(payload?.repository, payload?.issue);
      // 「自動で再開」は無い（依存先もセッションも無い日付待ちなので、confirm／readyだけ）
      const schedule = parseDependencySchedule(payload, { now: new Date(), allowResume: false });
      if (!target || !schedule || schedule === "invalid") {
        return NextResponse.json(
          { error: "invalid_request", message: "これから先の日時を指定してください（1年以内）" },
          { status: 400 },
        );
      }
      if (!(await canAccessRepository(userId, target.repositoryFullName))) {
        return NextResponse.json({ error: "not_found" }, { status: 404 });
      }
      const wait = await registerDateWait({
        ...target,
        reason: "指定した日時まで確認待ちを外して待つ",
        schedule,
      });
      return NextResponse.json({ wait }, { headers: { "Cache-Control": "no-store" } });
    }
    const id = typeof payload?.id === "string" ? payload.id : "";
    if (!id || !["recheck", "resume", "cancel", "revise", "schedule", "resolve-date"].includes(action)) {
      return NextResponse.json({ error: "invalid_request" }, { status: 400 });
    }
    if (!(await canAccessDependencyWait(userId, id))) {
      return NextResponse.json({ error: "not_found" }, { status: 404 });
    }
    if (action === "resolve-date") {
      const resolved = await resolveDateWaitNow(id);
      if (resolved === null) return NextResponse.json({ error: "not_found" }, { status: 404 });
      if (resolved === "restore_failed") {
        return NextResponse.json(
          { error: "restore_failed", message: "確認待ちに戻せませんでした。待ちは残っているので、もう一度試してください" },
          { status: 502 },
        );
      }
      if (resolved === "not_date_wait") {
        return NextResponse.json(
          { error: "not_date_wait", message: "この待ちは日付待ちではないため、今すぐ戻せません" },
          { status: 409 },
        );
      }
      return NextResponse.json({ wait: resolved }, { headers: { "Cache-Control": "no-store" } });
    }
    if (action === "revise") {
      const revised = await reviseClosedWaitToMerged(id, userId);
      if (revised === null) return NextResponse.json({ error: "not_found" }, { status: 404 });
      if (revised === "not_candidate") {
        return NextResponse.json(
          { error: "not_candidate", message: "このクローズ待ちは見直しの対象ではありません（クローズだけを待つIssue依存のみ）" },
          { status: 409 },
        );
      }
      return NextResponse.json({ wait: revised }, { headers: { "Cache-Control": "no-store" } });
    }
    if (action === "schedule") {
      const schedule = parseDependencySchedule(payload, { now: new Date(), allowResume: true });
      if (!schedule || schedule === "invalid") {
        return NextResponse.json(
          { error: "invalid_request", message: "これから先の日時を指定してください（1年以内）" },
          { status: 400 },
        );
      }
      const scheduled = await scheduleDependencyWait(id, schedule);
      if (scheduled === null) return NextResponse.json({ error: "not_found" }, { status: 404 });
      if (scheduled === "not_schedulable") {
        return NextResponse.json(
          { error: "not_schedulable", message: "再開の処理中か終了した待ちには日時を指定できません" },
          { status: 409 },
        );
      }
      return NextResponse.json({ wait: scheduled }, { headers: { "Cache-Control": "no-store" } });
    }
    const wait =
      action === "cancel"
        ? await cancelDependencyWait(id)
        : await recheckDependencyWait(id, {
            resume: action === "resume",
            userId,
            // 未送信入力の退避（#4383）は、確認ダイアログを通した再開だけが`true`を送る
            stashInput: action === "resume" && payload?.stashInput === true,
          });
    if (!wait) return NextResponse.json({ error: "not_found" }, { status: 404 });
    return NextResponse.json({ wait }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("[POST /api/dispatch/dependency-wait]", error);
    return NextResponse.json({ error: "failed", message: "依存待ちの操作に失敗しました" }, { status: 500 });
  }
}

/** 既存の保留の依存先候補（`?repository=owner/repo&issue=番号`）。登録・再開はしない */
export async function GET(request: NextRequest) {
  const guard = previewModeGuard();
  if (guard) return guard;
  const userId = await requireUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const repository = request.nextUrl.searchParams.get("repository");
  const issue = Number(request.nextUrl.searchParams.get("issue"));
  const target = parseDispatchTarget(repository, issue);
  const parsed = target ? parseRepositoryFullName(target.repositoryFullName) : null;
  if (!target || !parsed) return NextResponse.json({ error: "invalid_request" }, { status: 400 });

  try {
    if (!(await canAccessRepository(userId, target.repositoryFullName))) {
      return NextResponse.json({ error: "not_found" }, { status: 404 });
    }
    const token = await resolveInstallationToken(target.repositoryFullName);
    if (!token) return NextResponse.json({ candidate: null });
    const comments = await fetchCommentsForIssue(parsed.owner, parsed.repo, target.issueNumber, token);
    const candidate = await findLegacyHoldCandidate({
      ...target,
      commentBodies: comments.map((c) => c.body ?? ""),
    });
    return NextResponse.json({ candidate }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("[GET /api/dispatch/dependency-wait]", error);
    return NextResponse.json({ candidate: null });
  }
}
