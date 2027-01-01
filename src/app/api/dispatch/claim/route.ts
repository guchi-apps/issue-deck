import { after, NextResponse, type NextRequest } from "next/server";

import { keepClaudeWindowOpen } from "@/lib/claude-window-keepalive-run";
import { authorizeDispatch, rejectForeignDispatchHost } from "@/lib/dispatch/dispatch-auth";
import { parseDispatchHostName } from "@/lib/dispatch/dispatch-job";
import { sweepCommandApprovals } from "@/lib/dispatch/command-approvals";
import { sweepSecretInputs } from "@/lib/dispatch/secret-input-run";
import { sweepRepairHandoffs } from "@/lib/dispatch/repair-handoff-run";
import { sweepUnattendedTurnEnds } from "@/lib/dispatch/turn-end";
import { claimDispatchJobs, reportDispatchJob, sweepAgentUsageLimitPause } from "@/lib/dispatch/jobs";
import { sweepMainPrReviews } from "@/lib/dispatch/main-pr-review";
import { isDeepSeekLocalModel } from "@/lib/app-settings";
import { areAllRepositoriesPublic } from "@/lib/claude/deepseek";
import { sweepReleaseReviewReevaluation } from "@/lib/dispatch/release-review-reevaluate";
import { sweepDeferredReleaseReviews } from "@/lib/dispatch/release-review-start";
import { withGithubApiFeature } from "@/lib/github/api-usage";
import { sweepManualStepAutoStart } from "@/lib/manual-step-auto-start-run";
import { launchNextWindowRunEntries } from "@/lib/next-window-run-launch";
import {
  cancelManuallyStartedScheduledRuns,
  pruneOldScheduledRunEntries,
} from "@/lib/nightly-run-launch";
import { pruneOldSharedTokenUsages } from "@/lib/shared-token-usage-prune";
import { sweepCheckUserPushNotifications } from "@/lib/notifications/check-user-push";
import { runPrivacyCommitWatch } from "@/lib/privacy/commit-watch";
import {
  CLAUDE_LOCAL_MODEL_DEFAULT,
  CODEX_MODEL_DEFAULT,
  parseCodexLocalModel,
  toPreGpt61CodexModel,
} from "@/lib/app-settings";
import { db } from "@/lib/db";

/**
 * サブPCのpollerがジョブを取りに来る口（#1179）。
 *
 * **払い出す本数は同時実行数の上限に従う**（`AppSetting.dispatchConcurrency`。定数では
 * 埋め込まない。#1176）。ホスト側が`maxConcurrency`を申告していればその小さい方を採る。
 *
 * 認証は共有シークレット`DISPATCH_SECRET`。未設定は503で、値の不一致（401）と区別する
 * （poller側が「設定漏れ」と「値が違う」を切り分けられるようにするため）。
 *
 * **`fast: true`は「重い巡回の合間に枠外ジョブだけ取りに来た」の合図**（#2413）。払い出しは
 * 変わらず、ここに相乗りしている定期処理だけを省く。
 */
export async function POST(request: NextRequest) {
  const auth = await authorizeDispatch(request.headers.get("authorization"));
  if (auth === "not_configured") {
    return NextResponse.json({ error: "not_configured" }, { status: 503 });
  }
  if (auth === "unauthorized") {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const payload = await request.json().catch(() => null);
  const hostName = parseDispatchHostName(payload?.host);
  if (!hostName) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }
  const foreign = await rejectForeignDispatchHost(request.headers.get("authorization"), hostName);
  if (foreign) return foreign;

  // pollerが一度に処理できる本数。指定が無ければ1本ずつ取る（上限側は同時実行数が守る）。
  //
  // **`0`は「起動ジョブは要らない」**（#1332 × #1361）。セッションが上限に達したホストは
  // 新しいセッションを立てられないが、**そういうときこそ停止・終了は届かないと困る**ため、
  // 制御ジョブだけを取りに来る。取りに来ないと、届かない操作が5分で失効する
  const requested = payload?.maxJobs;
  const maxJobs =
    typeof requested === "number" && Number.isInteger(requested) && requested >= 0
      ? Math.min(requested, 10)
      : 1;

  // **軽い巡回（#2413）は`fast: true`を名乗る。** pollerは重い巡回の合間に数秒間隔で
  // 枠外のジョブ（手作業の代行実行・停止・追加指示）だけを取りに来る。相乗りしている定期処理を
  // そのまま回すと、30秒に1回の前提で置いたものが10倍走る。**払い出しそのものは同じ**で、
  // 変わるのは相乗りを省くかどうかだけ。古いpollerはこのキーを送らないため、従来どおり回る。
  const fast = payload?.fast === true;

  // 計画レビューの空き本数（#3772）。**送ってきたpollerにだけ、計画レビューを起動枠の外で配る。**
  // 送らない古いpoller（キーが無い・不正な値）は従来どおり起動枠で配る
  const requestedPlanReviews = payload?.planReviewMaxJobs;
  const planReviewMaxJobs =
    typeof requestedPlanReviews === "number" &&
    Number.isInteger(requestedPlanReviews) &&
    requestedPlanReviews >= 0
      ? Math.min(requestedPlanReviews, 10)
      : undefined;

  // 新世代のCodexモデルID（#5668）を受け付けるpollerだけが申告する（#5674）。申告の無いpollerへは
  // 起動・計画レビューのジョブを同格の旧世代IDで払い出す
  const supportsGpt61CodexModels = payload?.gpt61CodexModels === true;

  // 確認待ちのPush通知（#838）を、この取りに来るついでに1歩進める。
  // **常駐プロセスは置かない**（`runManualStepVerificationPatrol`と同じ方針）。ここを選ぶのは
  // pollerが30秒ごとに叩き、**ブラウザを開いていなくても回る**唯一の定期経路だから
  // （画面のポーリングに載せると、アプリを閉じているときのための通知が閉じている間だけ止まる）。
  // **失敗してもジョブの払い出しは続ける。**
  if (!fast) {
    // サブスク枠の使い切り・回復を検知し、エージェント別の一時停止を自動でON/OFFする
    // （#2994）。**次枠実行より先に回す**——ここで立てた一時停止を、直後の次枠実行の
    // 起動判定にも効かせるため。失敗しても払い出しは続ける
    try {
      await sweepAgentUsageLimitPause();
    } catch (error) {
      console.error("[POST /api/dispatch/claim] サブスク枠の一時停止を判定できませんでした:", error);
    }
    // 予約実行の古い結果行（30日超）を消す（#2772）。以前は夜間実行の起動関数がこのついでに
    // 呼んでいたが、#3019で夜間実行を削除したためここで独立して呼ぶ（次枠実行分もここで掃除する）。
    // 失敗しても払い出しは続ける
    try {
      await pruneOldScheduledRunEntries(new Date());
    } catch (error) {
      console.error("[POST /api/dispatch/claim] 予約実行の古い結果行を消せませんでした:", error);
    }
    // 共有トークンの古い利用記録を消す（#4165）。失敗しても払い出しは続ける
    try {
      await pruneOldSharedTokenUsages(new Date());
    } catch (error) {
      console.error("[POST /api/dispatch/claim] 共有トークンの古い利用記録を消せませんでした:", error);
    }
    // 積んだ後に手動で実装開始されたIssueの予定を取り消す（#3274）。**次枠実行より先に回す**
    // ——同じ巡回で起動判定に入る前に外し、手動で着手済みのIssueへ重ねて起動しないため。
    // 次枠実行がOFFでも回す（OFFのあいだも予定は残るので、着手済みのものだけは画面から外す）。
    // 失敗しても払い出しは続ける
    try {
      const canceled = await cancelManuallyStartedScheduledRuns(new Date());
      if (canceled > 0) {
        console.info(`[next-window-run] 手動で実装開始されたため予定を${canceled}件取り消しました`);
      }
    } catch (error) {
      console.error("[POST /api/dispatch/claim] 手動着手された予約実行を取り消せませんでした:", error);
    }
    // 次枠実行（#2995）。Claudeの5時間枠の残りが設定ぶんを切っていれば1件だけ起動する。
    // **次枠実行としては、予定が無いときとOFFのときは枠を取りに行かない**——取得は最小の推論リクエスト1本で、
    // 送信そのものが枠を開始してしまう（`next-window-run-db.ts`。例外は下の「5時間枠を開けておく」）
    try {
      const nextWindow = await launchNextWindowRunEntries({ hostName });
      if (nextWindow.actions.length > 0) {
        console.info(
          `[next-window-run] ${hostName} (${nextWindow.phase}): ${nextWindow.actions
            .map((action) => `${action.repositoryFullName}#${action.issueNumber}=${action.result}`)
            .join(", ")}`,
        );
      }
    } catch (error) {
      console.error("[POST /api/dispatch/claim] 次枠実行の予定を起動できませんでした:", error);
    }
    // 5時間枠を開けておく（#3032）。ONで時間帯の中、かつ枠が止まっているときだけ最小の探りを
    // 1本送る。**次枠実行の後に回す**——次枠実行が同じ巡回で枠を取得していれば、その結果を
    // 見て送らずに済む。失敗しても払い出しは続ける
    try {
      const keepAlive = await keepClaudeWindowOpen();
      if (keepAlive.decision.action === "probe") {
        console.info(
          `[claude-window-keepalive] 5時間枠を開ける探りを送りました（リセット: ${
            keepAlive.resetsAt === null ? "取得できず" : new Date(keepAlive.resetsAt).toISOString()
          }）`,
        );
      }
    } catch (error) {
      console.error("[POST /api/dispatch/claim] 5時間枠を開けておく処理に失敗しました:", error);
    }
    // 前提がそろった手作業Issueのセッションを、1件だけ起動する（#6678）。積んだジョブは、下の
    // `claimDispatchJobs`で同じ回に受け取られうる。失敗しても払い出しは続ける
    try {
      const autoStart = await sweepManualStepAutoStart();
      if (autoStart.started) console.info(`[manual-step-auto-start] ${autoStart.started} を起動しました`);
    } catch (error) {
      console.error("[POST /api/dispatch/claim] 手作業Issueを自動で起動できませんでした:", error);
    }
    // 取りに来なくなったコマンドの承認待ちを畳む（#6678）。画面を開いていなくても残さない
    try {
      await sweepCommandApprovals();
    } catch (error) {
      console.error("[POST /api/dispatch/claim] コマンドの承認待ちの後始末に失敗しました:", error);
    }
    // 秘密値の入力（#6452）の期限切れの値を消し、報告の届かなかった登録を失敗へ進める。
    // 画面を開いていなくても値を残さないため、ここでも回す。失敗しても払い出しは続ける
    try {
      await sweepSecretInputs();
    } catch (error) {
      console.error("[POST /api/dispatch/claim] 秘密値の入力の後始末に失敗しました:", error);
    }
    // 作業中などで見送られた、自動修正の失敗の引き継ぎを送り直す（#6691）
    try {
      await sweepRepairHandoffs();
    } catch (error) {
      console.error("[POST /api/dispatch/claim] 自動修正の引き継ぎの送り直しに失敗しました:", error);
    }
    // 人に頼む手段を使わずに返事が終わったセッションを引き上げる（#6809）
    try {
      await sweepUnattendedTurnEnds();
    } catch (error) {
      console.error("[POST /api/dispatch/claim] 返事が終わったままのセッションの引き上げに失敗しました:", error);
    }
    try {
      await sweepCheckUserPushNotifications();
    } catch (error) {
      console.error("[POST /api/dispatch/claim] 確認待ちのPush通知を送れませんでした:", error);
    }
    // 公開リポジトリの新着コミットの点検（#6219）。間隔（15分）が来たときだけ1台が取る。
    // GitHub APIを何十回も呼びうるので、**払い出しの応答を待たせないよう`after()`で走らせる**
    after(() =>
      withGithubApiFeature("privacy_scan", () => runPrivacyCommitWatch())
        .then((summary) => {
          if (summary && (summary.scannedCommits > 0 || summary.opened > 0)) {
            console.info(
              `[privacy] 新着コミットの点検: ${summary.repositories}リポジトリ・${summary.scannedCommits}コミット・要確認${summary.opened}件`,
            );
          }
        })
        .catch((error) => {
          console.error("[POST /api/dispatch/claim] 新着コミットの点検に失敗しました:", error);
        }),
    );
    // mainへ直接マージするPRの自動レビュー（#6704）。GitHub APIをリポジトリごとに読むので`after()`で走らせる
    after(() =>
      withGithubApiFeature("main_pr_review", () => sweepMainPrReviews())
        .then((requested) => {
          if (requested > 0) console.info(`[main-pr-review] レビューを${requested}件依頼しました`);
        })
        .catch((error) => {
          console.error("[POST /api/dispatch/claim] mainへのPRのレビューを依頼できませんでした:", error);
        }),
    );
    // 統合検証の完了まで待たせた全体レビュー（#4763）の開始の再照合。報告の反映に失敗した・統合検証を積めなかった対象を拾う。
    // 積んだ`RELEASE_REVIEW`は、下の`claimDispatchJobs`で同じ回に受け取られうる
    try {
      await sweepDeferredReleaseReviews();
    } catch (error) {
      console.error("[POST /api/dispatch/claim] 待機中の全体レビューの開始判定に失敗しました:", error);
    }
    // 全体レビューの自動再評価（#4664）の再照合。報告の反映に失敗した・再起動で判定が抜けた対象を拾う。
    // 積んだ`RELEASE_REVIEW`は、下の`claimDispatchJobs`で同じ回に受け取られうる
    try {
      await sweepReleaseReviewReevaluation();
    } catch (error) {
      console.error("[POST /api/dispatch/claim] 全体レビューの自動再評価の再照合に失敗しました:", error);
    }
  }

  const claimedJobs = await claimDispatchJobs({ hostName, maxJobs, planReviewMaxJobs });
  // DeepSeekは公開リポジトリでだけ起動する（#6289。`docs/deepseek.md`）。積んだ後に非公開へ
  // 切り替えた場合に備え、払い出す直前にもGitHubへ確かめ直し、通らなければ失敗にして渡さない。
  // 既定モデル（`claudeLocalModel`）は固定の既定（Sonnet）で、DeepSeekにならず、
  // 載るモデルがDeepSeekになるのはジョブに明示指定があるときだけ。そのためジョブの値で判定すれば足りる
  const jobs = await dropPrivateDeepSeekJobs(claimedJobs, hostName);
  if (jobs.length === 0) {
    return NextResponse.json({ ok: true, jobs }, { headers: { "Cache-Control": "no-store" } });
  }
  // ローカルのモデルは「実装を開始」ダイアログが具体的なモデル名を積む。ここへ届くのは
  // ダイアログを経由しない起動（「ローカルで開始」・PR修正依頼の呼び戻し・一括停止からの再開）だけで、
  // それらは判定せず固定の既定で立てる（設定画面からは選ばせない）
  const claudeLocalModel = CLAUDE_LOCAL_MODEL_DEFAULT;
  const codexModel = CODEX_MODEL_DEFAULT;
  // リモートセッションの最初の指示（#5405）。**画面向けの`DispatchJobView`には載せず、この応答にだけ付ける**
  // （実行キューの表示へ平文の利用者入力を配らないため）。払い出した時点で列を空にするので、以降
  // どの終端状態でも残らない。pollerは受け取った値をメモリで持ち、起こし直しにも使う
  const initialPrompts = await takeRemoteSessionInitialPrompts(jobs);
  return NextResponse.json(
    {
      ok: true,
      // **ジョブに指定があればそれを`claudeLocalModel`として載せる**（#2717）。pollerは
      // 従来どおりこのキーだけを読むので、Issueごとの指定を届けるのに**poller側の変更は要らない**。
      // 指定が無いジョブ（従来の積み方・「設定に従う」）は設定の既定がそのまま載る。
      jobs: jobs.map((job) => {
        // Codexも同じ（#3192）。ジョブに指定があればそれを`codexModel`として載せ直すので、
        // pollerは従来どおりこのキーだけを読む。指定が無いジョブは設定の既定がそのまま載る
        const requestedCodexModel = parseCodexLocalModel(job.codexModel) ?? codexModel;
        // **読み替えるのは旧世代側で新IDを弾く種別だけ**（#5674）。全体レビューなどは旧pollerでも
        // IDをそのまま通すので、記録した担当と実行が食い違わないよう変えない
        const needsPreGpt61 =
          !supportsGpt61CodexModels && (job.kind === "LAUNCH" || job.kind === "PLAN_REVIEW");
        return {
          ...job,
          ...(initialPrompts.has(job.id) ? { initialPrompt: initialPrompts.get(job.id) } : {}),
          claudeLocalModel: job.claudeModel ?? claudeLocalModel,
          // DeepSeekの全体レビューを実行側が戻すときのCodex（#6305）。下の`codexModel`はClaude担当の
          // ジョブにも設定の既定が載るので、戻し先の指定は別の項目で渡す
          ...(job.kind === "RELEASE_REVIEW" && job.agent === "claude" && job.deepSeekModel && job.codexModel
            ? { releaseReviewFallbackCodexModel: parseCodexLocalModel(job.codexModel) }
            : {}),
          codexModel: needsPreGpt61
            ? toPreGpt61CodexModel(requestedCodexModel)
            : requestedCodexModel,
        };
      }),
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}

/**
 * 払い出した`REMOTE_SESSION`ジョブの最初の指示を引き、列を空にして返す（#5405）。
 * 指示が無いジョブは含めない。
 */
async function takeRemoteSessionInitialPrompts(
  jobs: readonly { id: string; kind: string }[],
): Promise<Map<string, string>> {
  const ids = jobs.filter((job) => job.kind === "REMOTE_SESSION").map((job) => job.id);
  const prompts = new Map<string, string>();
  if (ids.length === 0) return prompts;
  const rows = await db.dispatchJob.findMany({
    where: { id: { in: ids }, initialPrompt: { not: null } },
    select: { id: true, initialPrompt: true },
  });
  for (const row of rows) {
    if (row.initialPrompt) prompts.set(row.id, row.initialPrompt);
  }
  if (prompts.size > 0) {
    await db.dispatchJob.updateMany({ where: { id: { in: [...prompts.keys()] } }, data: { initialPrompt: null } });
  }
  return prompts;
}

type ClaimedJob = Awaited<ReturnType<typeof claimDispatchJobs>>[number];

async function dropPrivateDeepSeekJobs(jobs: ClaimedJob[], hostName: string): Promise<ClaimedJob[]> {
  const kept: ClaimedJob[] = [];
  for (const job of jobs) {
    if (
      isDeepSeekLocalModel(job.claudeModel) &&
      !(await areAllRepositoriesPublic([job.repositoryFullName]))
    ) {
      await reportDispatchJob({
        jobId: job.id,
        hostName,
        status: "failed",
        message: "DeepSeekは公開リポジトリでだけ使えます（非公開か、公開かどうかを確かめられませんでした）",
      });
      continue;
    }
    kept.push(job);
  }
  return kept;
}
