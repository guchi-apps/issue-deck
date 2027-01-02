import { NextResponse, type NextRequest } from "next/server";

import {
  isDeepSeekLocalModel,
  launchModelColumns,
  parseCodexLocalModel,
  type LaunchClaudeModel,
  type GeminiModel,
  parseLaunchEffort,
} from "@/lib/app-settings";
import { areAllRepositoriesPublic } from "@/lib/claude/deepseek";
import { requireUserId } from "@/lib/auth-user";
import { parseModelPickRecord } from "@/lib/claude/model-pick-record";
import { db } from "@/lib/db";
import { modelPickRecordColumns } from "@/lib/dispatch/jobs";
import {
  DEFAULT_DISPATCH_AGENT,
  parseDispatchAgent,
  parseDispatchHostName,
  parseDispatchHostRepositories,
  resolveDispatchAgentRejection,
  type DispatchHostView,
} from "@/lib/dispatch/dispatch-job";
import { LOCAL_LABEL_NAME } from "@/lib/github/project-status-dispatch";
import { resolveNightlyRunLabelRejection, type ScheduledRunKind } from "@/lib/nightly-run";
import { nightlyRunIssueKey } from "@/lib/nightly-run-db";
import { listNightlyRunState } from "@/lib/nightly-run-state";
import { readClaudeWindowSnapshot } from "@/lib/next-window-run-db";
import { previewModeGuard } from "@/lib/preview-mode";

/**
 * 予約実行（次枠実行 #2995）の予定と結果。
 *
 * - `GET`: 「予約実行」画面に出す状態（設定・窓・予定・直近1回の結果）
 * - `POST`: Issueを「次の5時間枠」に積む。**いまは起動しない。** 起動先のホストは積む時点で
 *   決め、窓が開いたらそのホストのclaimで`enqueueDispatchJob`へ変換する
 *   （`next-window-run-launch.ts`）
 *
 * 積めない組み合わせはここで弾いて理由を返す（`POST /api/dispatch`と同じ考え方）。
 * オプションのラベル（`21.plan-required`等）は**呼び出し側（ダイアログ）が積む前に付ける**
 * （「実装を開始」と同じ順）。ここでは付いている実ラベルを見て、人が居ないと進まないもの
 * （`25.artifact-required`）が付いていれば積ませない（G1の指摘1）。
 * すでに`11.local`が付いているIssue（別セッションで着手済み）も同様に断る（#3366）。断らずに
 * 積むと、直後の巡回で`cancelManuallyStartedScheduledRuns`が「積んだ後に手動着手された」と
 * 誤認して黙って`CANCELED`にしてしまう。
 *
 * かつては「今夜の夜間実行」（`kind: "nightly"`）も同じ口で受けていたが、#3019で削除した。
 * `NightlyRunEntry.kind`のenumに`NIGHTLY`は残っているが（既存行の後方互換）、この口からは
 * 二度と作らせない。
 */
export async function GET() {
  const userId = await requireUserId();
  if (!userId) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const state = await listNightlyRunState();
  return NextResponse.json(state, { headers: { "Cache-Control": "no-store" } });
}

/** `kind`はリクエストのボディでは`next-window`だけを受ける。それ以外（未指定・`nightly`）は拒否する */
function parseScheduledRunKind(value: unknown): ScheduledRunKind | null {
  if (value === "next-window") return "NEXT_WINDOW";
  return null;
}

function parseIssueTarget(
  repository: unknown,
  issue: unknown,
): { repositoryFullName: string; issueNumber: number } | null {
  if (typeof repository !== "string" || !/^[^/\s]+\/[^/\s]+$/.test(repository)) return null;
  if (typeof issue !== "number" || !Number.isInteger(issue) || issue <= 0) return null;
  return { repositoryFullName: repository, issueNumber: issue };
}

export async function POST(request: NextRequest) {
  const guarded = previewModeGuard();
  if (guarded) return guarded;

  const userId = await requireUserId();
  if (!userId) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const payload = await request.json().catch(() => null);
  const target = parseIssueTarget(payload?.repository, payload?.issue);
  const hostName = parseDispatchHostName(payload?.host);
  const kind = parseScheduledRunKind(payload?.kind);
  if (!target || !hostName || !kind) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }
  // `agent`・`model`は`POST /api/dispatch`と同じく、未知の値は黙って既定へ落とさず400で断る
  const agent =
    payload?.agent === undefined ? DEFAULT_DISPATCH_AGENT : parseDispatchAgent(payload.agent);
  if (!agent) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }
  // `model`の語は`agent`で決まる（`POST /api/dispatch`と同じ。#3192）
  let claudeModel: LaunchClaudeModel | null = null;
  let codexModel: ReturnType<typeof parseCodexLocalModel> = null;
  let geminiModel: GeminiModel | null = null;
  if (payload?.model !== undefined) {
    // DeepSeekも選べる（#6289）。公開リポジトリかどうかは下で確かめ、起動時にも確かめ直す
    const columns = launchModelColumns(agent, payload.model);
    if (!columns) {
      return NextResponse.json({ error: "invalid_request" }, { status: 400 });
    }
    ({ claudeModel, codexModel, geminiModel } = columns);
  }
  if (isDeepSeekLocalModel(claudeModel) && !(await areAllRepositoriesPublic([target.repositoryFullName]))) {
    return NextResponse.json(
      { error: "deepseek_private_repository", message: "DeepSeekは公開リポジトリでだけ使えます" },
      { status: 400 },
    );
  }
  const effort = payload?.effort == null ? null : parseLaunchEffort(payload.effort);
  if (payload?.effort != null && !effort) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }
  // 「おまかせ」の判定の記録（#4853。`POST /api/dispatch`と同じ扱い）。起動時にジョブへ写す
  const modelPick =
    claudeModel || codexModel ? parseModelPickRecord(payload?.modelPick, agent) : null;
  const optionLabels = Array.isArray(payload?.optionLabels)
    ? payload.optionLabels.filter((item: unknown): item is string => typeof item === "string")
    : [];

  // 起動先は**登録されているホストで、そのリポジトリを実行できる**こと。いまオンラインかどうかは
  // 見ない（積むのは日中、起動は夜なので、いま応答していなくても積めてよい）
  const host = await db.dispatchHost.findUnique({ where: { name: hostName } });
  if (!host) {
    return NextResponse.json(
      { error: "host_unknown", message: `${hostName}は起動先として登録されていません` },
      { status: 409 },
    );
  }
  if (!parseDispatchHostRepositories(host.repositories).includes(target.repositoryFullName)) {
    return NextResponse.json(
      {
        error: "repository_not_runnable",
        message: `${hostName}では${target.repositoryFullName}を実行できません（cloneされていません）`,
      },
      { status: 409 },
    );
  }
  const agentRejection = resolveDispatchAgentRejection(
    { name: host.name, geminiCapable: host.geminiCapable, codexCapable: host.codexCapable } as DispatchHostView,
    agent,
  );
  if (agentRejection) {
    return NextResponse.json({ error: "agent_not_capable", message: agentRejection }, { status: 409 });
  }

  // 付いている実ラベルで判定する（同期済みのIssueから引く。無ければラベル不明として通す）
  const issue = await db.issue.findFirst({
    where: { number: target.issueNumber, repository: { fullName: target.repositoryFullName } },
    select: { labels: { select: { name: true } } },
  });
  const labels = issue?.labels ?? [];
  // すでに着手済み（`11.local`）のIssueは積ませない（#3366）。ここで断らないと201で受け付けた
  // 直後の巡回で`cancelManuallyStartedScheduledRuns`が「手動で実装開始されたため取り消した」と
  // 誤判定する——`11.local`は積む前から付いていたかもしれず、あの判定はそれを区別できない
  if (labels.some((label) => label.name === LOCAL_LABEL_NAME)) {
    return NextResponse.json(
      { error: "already_started", message: `着手済みです（${LOCAL_LABEL_NAME}）` },
      { status: 409 },
    );
  }
  const labelRejection = resolveNightlyRunLabelRejection(labels, kind);
  if (labelRejection) {
    return NextResponse.json({ error: "label_blocked", message: labelRejection }, { status: 409 });
  }

  // 次枠実行では**積んだ時点の枠のリセット時刻**を控える。この時刻を過ぎるまで起動しないのが
  // 「次の」枠の実体（`next-window-run.ts`）。取れなければnullのまま積み、枠の状態だけで判定する
  const reservedResetsAt =
    kind === "NEXT_WINDOW" ? ((await readClaudeWindowSnapshot())?.resetsAt ?? null) : null;

  try {
    const entry = await db.nightlyRunEntry.create({
      data: {
        repositoryFullName: target.repositoryFullName,
        issueNumber: target.issueNumber,
        targetHost: hostName,
        agent,
        claudeModel,
        codexModel,
        geminiModel,
        effort,
        ...modelPickRecordColumns(modelPick),
        optionLabels,
        kind,
        reservedResetsAt: reservedResetsAt === null ? null : new Date(reservedResetsAt),
        activeKey: nightlyRunIssueKey(target.repositoryFullName, target.issueNumber),
        requestedByUserId: userId,
      },
    });
    return NextResponse.json({ entry: { id: entry.id } }, { status: 201 });
  } catch {
    // `activeKey`は種類をまたいで一意。片方に積んであるIssueをもう片方へは積めない
    return NextResponse.json(
      { error: "already_queued", message: "このIssueはすでに予約実行に積んであります" },
      { status: 409 },
    );
  }
}
