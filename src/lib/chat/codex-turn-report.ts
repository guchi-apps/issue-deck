import { Prisma } from "@prisma/client";

import { parseChatTurnErrorKind, recordCodexChatUsage } from "@/lib/chat/codex-turn-common";
import {
  buildAppAiCodexPrompt,
  findAppAiCodexImages,
  parseStoredAppAiRequest,
  type AppAiCodexRequest,
} from "@/lib/claude/app-ai-codex";
import type { ClaudeApiFeature } from "@/lib/claude/api-usage";
import { db } from "@/lib/db";
import { reportDispatchJob } from "@/lib/dispatch/jobs";

/**
 * サブPCのpollerとの受け渡し（`CHAT_TURN`・#4109）。pollerはジョブを取ったら
 * `GET /api/dispatch/chat-turn`でプロンプトを受け取り、`codex exec`の結果を`POST`で返す。
 *
 * **プロンプトはジョブ（`DispatchJob`）ではなく待ち手の行（`AppAiCodexRun.stepRequest`）に置く。**
 * ジョブの行は実行状況の一覧・掃除の対象で、依頼の本文を長く持たせたくないため。受け取りを
 * 許すのは、そのジョブを取ったホストだけ（`claimedByHost`）。
 */

/** 返す最終メッセージの上限。構造化出力の各欄の上限（`parseStep`）の合計より余裕を持たせる */
export const CHAT_TURN_OUTPUT_MAX_LENGTH = 64_000;

type JobCheck =
  | { ok: true; runId: string; feature: ClaudeApiFeature; request: AppAiCodexRequest | null }
  | { ok: false; status: number; error: string };

async function findChatTurn(jobId: string, host: string): Promise<JobCheck> {
  const job = await db.dispatchJob.findUnique({
    where: { id: jobId },
    select: { kind: true, claimedByHost: true, status: true },
  });
  if (!job || job.kind !== "CHAT_TURN") return { ok: false, status: 404, error: "not_found" };
  if (job.claimedByHost !== host) return { ok: false, status: 403, error: "wrong_host" };
  if (job.status !== "CLAIMED" && job.status !== "RUNNING") {
    return { ok: false, status: 409, error: "already_finished" };
  }
  const run = await db.appAiCodexRun.findFirst({
    where: { currentJobId: jobId, status: "running" },
    select: { id: true, feature: true, stepRequest: true },
  });
  if (!run) return { ok: false, status: 409, error: "run_not_waiting" };
  return {
    ok: true,
    runId: run.id,
    feature: run.feature as ClaudeApiFeature,
    request: parseStoredAppAiRequest(run.stepRequest),
  };
}

/**
 * pollerへ渡すプロンプト。受け取った時点でジョブを`RUNNING`にする。
 *
 * 画像付きのアプリ内AI（#5068）は、画像を受け取れるスクリプト（`acceptsImages`＝`images=1`付きの取得）にだけ渡す。
 * 古いスクリプトは画像を読まずに答えてしまうので、その場で失敗を書いてジョブを閉じ、待ち手を即座に止める
 */
export async function fetchChatTurnRequest(params: { jobId: string; host: string; acceptsImages?: boolean }) {
  const found = await findChatTurn(params.jobId, params.host);
  if (!found.ok) return found;
  if (!found.request) return { ok: false as const, status: 409, error: "request_missing" };
  let images: { mediaType: string; data: string }[] = [];
  if (found.request.imageCount) {
    if (!params.acceptsImages) {
      await db.appAiCodexRun.updateMany({
        where: { id: found.runId, currentJobId: params.jobId },
        data: { stepError: "image_host_outdated", status: "failed", stepRequest: Prisma.DbNull },
      });
      await reportDispatchJob({
        jobId: params.jobId,
        hostName: params.host,
        status: "failed",
        message: "DeskMiniのチェックアウトが画像の受け渡しに未対応です（image_host_outdated）",
      });
      return { ok: false as const, status: 409, error: "images_unsupported" };
    }
    // 待ち手のプロセスが持つ画像。再起動などで無ければ、渡す相手（待ち手）もいない
    const pending = findAppAiCodexImages(found.runId);
    if (!pending || pending.length !== found.request.imageCount) {
      return { ok: false as const, status: 409, error: "request_missing" };
    }
    images = pending;
  }
  await reportDispatchJob({
    jobId: params.jobId,
    hostName: params.host,
    status: "running",
    message: `アプリ内AI（${found.feature}）をCodexで実行しています`,
  });
  // 単発実行。MCPブリッジもツールも使わない
  return {
    ok: true as const,
    body: {
      model: found.request.model,
      prompt: buildAppAiCodexPrompt(found.request),
      schema: found.request.schema,
      images,
    },
  };
}

/**
 * `codex exec`の結果を受け取る。**待ち手の行へ先に書き、ジョブを後で閉じる**（待つ側は結果の有無を
 * 先に見るので、ジョブだけが閉じて結果が無い瞬間を「失敗」と読まないようにする）。
 */
export async function reportChatTurnResult(params: {
  jobId: string;
  host: string;
  status: "succeeded" | "failed";
  output: string | null;
  errorKind: unknown;
  usage: unknown;
}) {
  const found = await findChatTurn(params.jobId, params.host);
  if (!found.ok) return found;

  const output = params.output?.trim() ?? "";
  const succeeded = params.status === "succeeded" && output !== "" && output.length <= CHAT_TURN_OUTPUT_MAX_LENGTH;
  const errorKind = succeeded ? null : (parseChatTurnErrorKind(params.errorKind) ?? (params.status === "succeeded" ? "bad_output" : "codex_error"));

  await db.appAiCodexRun.updateMany({
    where: { id: found.runId, currentJobId: params.jobId },
    data: succeeded
      ? { stepResult: output, status: "succeeded", stepRequest: Prisma.DbNull }
      : { stepError: errorKind, status: "failed", stepRequest: Prisma.DbNull },
  });
  if (succeeded && found.request) recordCodexChatUsage(found.request.model, params.usage, found.feature);
  await reportDispatchJob({
    jobId: params.jobId,
    hostName: params.host,
    status: succeeded ? "succeeded" : "failed",
    message: succeeded ? "Codexの回答を受け取りました" : `Codexの実行に失敗しました（${errorKind}）`,
  });
  return { ok: true as const };
}
