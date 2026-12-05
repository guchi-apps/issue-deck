import { NextResponse } from "next/server";

import { requireUserId } from "@/lib/auth-user";
import { fetchClaudeUsage } from "@/lib/claude/usage";
import { readClaudeUsagePassively, type PassiveClaudeUsage } from "@/lib/claude/usage-passive";
import { hasWorkingClaudeSession } from "@/lib/claude/working-session";
import { previewModeGuard } from "@/lib/preview-mode";

/**
 * ヘッダーの利用枠ゲージ（#5927）が読む値。全画面が定期的に呼ぶため、**5時間枠が動いているか
 * 作業中のClaudeセッションがある間しか取り直さない**（`readClaudeUsagePassively`）。
 */
export async function GET() {
  const token = await authorize();
  if (token instanceof NextResponse) return token;

  const now = Date.now();
  return respond(await readClaudeUsagePassively(token, now, () => hasWorkingClaudeSession(now)));
}

/** 「今の値を取得」。人が押したときだけ呼び、5時間枠が止まっていれば始まる */
export async function POST() {
  const guard = previewModeGuard();
  if (guard) return guard;

  const token = await authorize();
  if (token instanceof NextResponse) return token;

  try {
    return respond(await fetchClaudeUsage(token, { force: true }));
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 502 },
    );
  }
}

async function authorize(): Promise<string | NextResponse> {
  if (!(await requireUserId())) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  return process.env.CLAUDE_CODE_OAUTH_TOKEN || NextResponse.json({ error: "not_configured" }, { status: 501 });
}

function respond(usage: PassiveClaudeUsage | null) {
  return NextResponse.json(
    {
      windows: usage?.windows ?? [],
      fetchedAt: usage?.fetchedAt ?? null,
      stale: usage?.stale ?? false,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
