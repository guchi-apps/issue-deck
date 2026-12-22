import { NextResponse, type NextRequest } from "next/server";

import {
  normalizeCodexPairingExpiry,
  parseCodexPairingCode,
} from "@/lib/dispatch/codex-pairing";
import { isAgentResumeBody } from "@/lib/dispatch/agent-resume";
import { isReviewFixSessionBody } from "@/lib/dispatch/review-fix-session";
import { authorizeDispatch } from "@/lib/dispatch/dispatch-auth";
import { parseDispatchHostName, parseDispatchReportStatus } from "@/lib/dispatch/dispatch-job";
import { reportDispatchJob } from "@/lib/dispatch/jobs";
import { parsePrReviewVerdict } from "@/lib/dispatch/pr-review";
import { applyReleaseReviewReport } from "@/lib/dispatch/release-review-jobs";
import { retryReleaseVerifyJob, saveReleaseVerifyReport, type ReleaseVerifyRetry } from "@/lib/dispatch/release-verify-jobs";
import { applyRemoteSessionJobReport } from "@/lib/dispatch/remote-session";
import { parseRemoteControlUrl } from "@/lib/dispatch/session-state";
import { reevaluateReleaseReviewSafely } from "@/lib/dispatch/release-review-reevaluate";
import { startDeferredReleaseReviewSafely } from "@/lib/dispatch/release-review-start";
import { resumePrReviewMerge } from "@/lib/dispatch/pr-review-jobs";
import { parseSecretInputFailure } from "@/lib/dispatch/secret-input";
import { settleSecretNotify, settleSecretProvision } from "@/lib/dispatch/secret-input-run";
import { resolveFixedInstructionCheckUser } from "@/lib/dispatch/session-escalation";
import { prefetchReleaseReviewRecommendations } from "@/lib/release-review-recommendation-prefetch";
import { MANUAL_STEP_OUTPUT_MAX_LENGTH } from "@/lib/manual-step-command";
import { advanceManualStepRun } from "@/lib/manual-step-run";
import {
  advanceManualStepVerificationCheck,
  recordManualStepVerificationPass,
} from "@/lib/manual-step-verification-patrol";
import { advanceActivePublications } from "@/lib/publish-flow/advance";
import { applyReleaseFixReport, finishReleaseFixReportDelivery, type SavedReleaseFixReport } from "@/lib/publish-flow/fix";

/** メッセージは画面にそのまま出る。長文が流れ込まないよう頭で切る */
const MAX_MESSAGE_LENGTH = 2000;

/**
 * pollerからのジョブ状態の報告（#1179）。`running` / `succeeded` / `failed` / `skipped` の4つ。
 *
 * `skipped`は「起動する必要が無かった」（#1229）。既にそのIssueのtmuxセッションが動いていた
 * ためpollerが起動を見送った場合で、**失敗ではない**。古いpollerは送ってこないため、
 * 受け口だけが先に新しくなっても従来どおり動く。
 *
 * **`succeeded`は「tmuxセッションが立ち上がった」まで**を意味し、実装の完了ではない。
 * 実装の進捗は`POST /api/progress`（Project Status）が唯一の正として持つ
 * （docs/progress-status-architecture.md）。ここで実装完了まで追うと情報が二重になる。
 *
 * `timeout`・`canceled`はissue-deck側だけが付ける状態なので、ここでは受け付けない。
 */
export async function POST(request: NextRequest) {
  const auth = authorizeDispatch(request.headers.get("authorization"));
  if (auth === "not_configured") {
    return NextResponse.json({ error: "not_configured" }, { status: 503 });
  }
  if (auth === "unauthorized") {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const payload = await request.json().catch(() => null);
  const jobId = typeof payload?.jobId === "string" && payload.jobId !== "" ? payload.jobId : null;
  const hostName = parseDispatchHostName(payload?.host);
  const status = parseDispatchReportStatus(payload?.status);
  if (!jobId || !hostName || !status) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }

  const message =
    typeof payload?.message === "string" ? payload.message.slice(0, MAX_MESSAGE_LENGTH) : null;
  const tmuxSessionName =
    typeof payload?.tmuxSessionName === "string" && payload.tmuxSessionName !== ""
      ? payload.tmuxSessionName.slice(0, 191)
      : null;

  // 手作業の代行実行（#1828）の結果。**出力は末尾を残して切る**（エラーは最後に出るため）。
  // ここに来た出力はDBに残り、ログイン必須の画面にだけ出る（GitHubにも通知にも出さない）
  const exitCode =
    typeof payload?.exitCode === "number" && Number.isInteger(payload.exitCode)
      ? payload.exitCode
      : null;
  const output =
    typeof payload?.output === "string" && payload.output !== ""
      ? payload.output.slice(-MANUAL_STEP_OUTPUT_MAX_LENGTH)
      : null;

  // Codexのペアリングコード（#2524）。**形（`XXXX-XXXX`）と期限の範囲をここで通す。**
  // Codexの出力をそのまま保存すると、CLIの版が変わって別のものが返ったときに、それが何であれ
  // 画面へ出る。**期限が読めない巡は10分後を当てる**（`normalizeCodexPairingExpiry`）——
  // 期限の分からないコードを残すと、消す条件（`expireStaleDispatchJobs`）から外れる。
  // **`null`が返るのは届いた期限が過去だったときだけ**で、そのときはコードごと捨てる
  const codexPairingCode = parseCodexPairingCode(payload?.pairingCode);
  const codexPairingExpiresAt = codexPairingCode
    ? normalizeCodexPairingExpiry(payload?.pairingExpiresAt)
    : null;

  // 自動修正（#5714）の結果は、ジョブを終了扱いにする前に保存する。保存できなければ500を返し、
  // ランナーの再送でやり直す。自動修正以外のジョブ・期限切れで終わったジョブでは何もしない（#5753）
  let savedReleaseFix: SavedReleaseFixReport | null = null;
  if (status !== "running") {
    try {
      savedReleaseFix = await applyReleaseFixReport(jobId, hostName, status, message, payload?.releaseFix);
    } catch (error) {
      console.error(`[POST /api/dispatch/report] 自動修正の結果を記録できませんでした ${jobId}:`, error);
      return NextResponse.json({ error: "release_fix_not_saved" }, { status: 500 });
    }
  }

  // リリースの統合検証（#4237）の結果も、ジョブを終了扱いにする前に保存する（#5778）。終了後に保存すると、
  // 失敗しても成功の応答が返り、ランナーが再送できない
  let releaseVerifyRetry: ReleaseVerifyRetry | null = null;
  if (status !== "running") {
    try {
      releaseVerifyRetry = await saveReleaseVerifyReport(jobId, hostName, status, message, payload?.releaseVerification);
    } catch (error) {
      console.error(`[POST /api/dispatch/report] 統合検証の結果を記録できませんでした ${jobId}:`, error);
      return NextResponse.json({ error: "release_verify_not_saved" }, { status: 500 });
    }
  }

  const result = await reportDispatchJob({
    jobId,
    hostName,
    status,
    message,
    tmuxSessionName,
    exitCode,
    output,
    codexPairingCode: codexPairingExpiresAt ? codexPairingCode : null,
    codexPairingExpiresAt,
    reviewVerdict: parsePrReviewVerdict(payload?.reviewVerdict),
    // コードレビューのランナー（#4116）が実行上限で打ち切ったとき。真偽値だけを通す
    timedOut: payload?.timedOut === true,
    // リリース検証の工程（#4277）。形と種別はreportDispatchJobが通す
    progress: payload?.progress,
  });

  // 保存した自動修正の結果を、ジョブの終了と揃える。保存の直後にジョブが期限切れになっていれば保存を戻す（#5753）
  if (savedReleaseFix) {
    try {
      await finishReleaseFixReportDelivery(savedReleaseFix, result.ok);
    } catch (error) {
      console.error(`[POST /api/dispatch/report] 自動修正の結果をジョブの終了と揃えられませんでした ${jobId}:`, error);
    }
  }

  // 実行先の問題の失敗は、元のジョブが`activeKey`を手放したここで積み直す（#5784）。後続の全体レビューの
  // 開始判定より前に置き、積み直したジョブを見て待たせ続ける
  if (releaseVerifyRetry) {
    try {
      await retryReleaseVerifyJob(releaseVerifyRetry, result.ok);
    } catch (error) {
      console.error(`[POST /api/dispatch/report] 統合検証のやり直しを反映できませんでした ${jobId}:`, error);
    }
  }

  if (!result.ok) {
    // `already_finished`（タイムアウト済みのジョブへ遅れて報告が届いた）はpoller側の異常では
    // ないため、200で「反映しなかった」とだけ伝える。/api/progressと同じ扱い方
    if (result.reason === "already_finished") {
      return NextResponse.json(
        { ok: true, applied: false, reason: result.reason },
        { headers: { "Cache-Control": "no-store" } },
      );
    }
    const status = result.reason === "not_found" ? 404 : 403;
    return NextResponse.json({ error: result.reason }, { status });
  }

  if (result.job.kind === "REVIEW_FIX" && status !== "running" && status !== "succeeded") {
    const { notifyReviewFixFailure } = await import("@/lib/dispatch/review-fix-notify");
    await notifyReviewFixFailure(result.job.repositoryFullName, result.job.issueNumber, message ?? "DeskMiniのレビュー修正が停止しました。");
  }

  // PRレビューが確定したら、そのPRの最終マージ判定（`auto-merge`ジョブ）をイベント駆動で
  // 再開する（#3990）。Actionsのrunがまだ走っている間は再開できないので、失敗は握り潰して
  // 巡回（`POST /api/dispatch/pr-review/resume-sweep`）に任せる。報告そのものは受け付ける
  if (result.job.kind === "PR_REVIEW" && status !== "running") {
    try {
      await resumePrReviewMerge(result.job.id);
    } catch (error) {
      console.error(`[POST /api/dispatch/report] 最終マージ判定を再開できませんでした ${jobId}:`, error);
    }
  }

  // リモートセッション（#4743）の起動・終了の結果を`RemoteSession`へ写す。URLはbest-effortで、
  // 取れなかった巡はホスト申告（`remoteSessions`）が後から拾う
  if (result.job.kind === "REMOTE_SESSION" || result.job.kind === "REMOTE_SESSION_KILL") {
    try {
      await applyRemoteSessionJobReport({
        job: result.job,
        status,
        message,
        remoteControlUrl: parseRemoteControlUrl(payload?.remoteControlUrl),
      });
    } catch (error) {
      console.error(`[POST /api/dispatch/report] リモートセッションの状態を記録できませんでした ${jobId}:`, error);
    }
  }

  // 統合検証の結果は上で保存済み。ここではそれを受けて次の工程を進める
  if (result.job.kind === "RELEASE_VERIFY" && status !== "running") {
    if (result.job.prNumber != null && result.job.baseSha && result.job.headSha) {
      const target = {
        repoFullName: result.job.repositoryFullName,
        prNumber: result.job.prNumber,
        baseSha: result.job.baseSha,
        headSha: result.job.headSha,
      };
      // 統合検証の完了まで待たせていた全体レビューを、このジョブのホストを優先して開始する（#4763）
      await startDeferredReleaseReviewSafely(target, "verify-report");
      // 統合検証・全体レビューのどちらが先に終わっても、証跡待ちの項目を自動で再評価する（#4664）。
      // 判定は記録とジョブから取り直すので、重複報告・同時完了でも1回しか積まない。上で開始したレビューは実行中なので積まない
      await reevaluateReleaseReviewSafely(target, "verify-report");
    }
  }

  // リリース全体のAIレビュー（#4238）の結果を、ジョブの対象（PR・base・head）の記録へ反映する
  if (result.job.kind === "RELEASE_REVIEW" && status !== "running") {
    try {
      const recorded = await applyReleaseReviewReport(result.job, status, message, payload?.releaseReview);
      // 画面を開く前にAIの推奨を作っておく（#5357）。生成は長いので報告の応答は待たせない（失敗は関数内で記録する）
      if (recorded && status === "succeeded" && result.job.prNumber != null && result.job.baseSha && result.job.headSha) {
        void prefetchReleaseReviewRecommendations(result.job.repositoryFullName, result.job.prNumber, {
          baseSha: result.job.baseSha,
          headSha: result.job.headSha,
        });
      }
    } catch (error) {
      console.error(`[POST /api/dispatch/report] 全体レビューの結果を記録できませんでした ${jobId}:`, error);
    }
    if (result.job.prNumber != null && result.job.baseSha && result.job.headSha) {
      await reevaluateReleaseReviewSafely(
        {
          repoFullName: result.job.repositoryFullName,
          prNumber: result.job.prNumber,
          baseSha: result.job.baseSha,
          headSha: result.job.headSha,
        },
        "review-report",
      );
    }
  }

  // 新方式の公開の自動修正（#5714）は、保存した結果の後処理と次の手へ進める
  if (result.job.kind === "RELEASE_FIX" && status !== "running") {
    void advanceActivePublications(result.job.repositoryFullName);
  }

  // 新方式の公開フロー（#5713）は、点検結果が届いた時点で次の手へ進める。応答は待たせない
  if ((result.job.kind === "RELEASE_VERIFY" || result.job.kind === "RELEASE_REVIEW") && status !== "running") {
    void advanceActivePublications(result.job.repositoryFullName);
  }

  // 自動実行（#1882）を1歩進める。**成功なら次の1件を積み、失敗ならそこで止まる。**
  // 画面が開いているかどうかに関係なく進むのはここで、ブラウザを閉じても実行が続く理由。
  // 手順ごとに「承認して実行」を押す使い方（#1828）では、進める実行そのものが無いので何もしない
  if (result.job.kind === "MANUAL_STEP" && status !== "running") {
    try {
      await advanceManualStepRun({
        repositoryFullName: result.job.repositoryFullName,
        issueNumber: result.job.issueNumber,
      });
      // 完了確認の定期巡回（#2008）も同じ報告で1歩進める。**人が始めた自動実行と巡回は
      // 同時には走らない**（巡回は自動実行が動いているIssueを選ばない）ので、どちらか一方だけが
      // 動く。片方ずつ呼び分ける条件をここに書くと、判定が2か所に増える
      await advanceManualStepVerificationCheck({
        repositoryFullName: result.job.repositoryFullName,
        issueNumber: result.job.issueNumber,
      });
      // 人が流した確認コマンドの結果も残す（#2256）。**巡回の外で全部通ったときに、
      // 画面へ何も残らないのを塞ぐ**——実行の口ごとに書き分けず、報告が届くこの1か所で数え直す
      // （手順ごとに承認して流す使い方でも、自動実行でも、通る経路はここに集まる）
      await recordManualStepVerificationPass({
        repositoryFullName: result.job.repositoryFullName,
        issueNumber: result.job.issueNumber,
      });
    } catch (error) {
      // **報告そのものは受け付ける。** 次を積めなくても、届いた結果を捨てる方が損が大きい
      // （画面から続きを流し直せる）
      console.error(`[POST /api/dispatch/report] 自動実行を進められませんでした ${jobId}:`, error);
    }
  }

  // 秘密値の登録（#6452）と、その後にセッションへ送った1行の結果を依頼へ写す。
  // 書けなくても報告は受け付ける（`sweepSecretInputs`が後からジョブの状態を見て拾う）
  if (status !== "running") {
    try {
      if (result.job.kind === "SECRET_PROVISION") {
        await settleSecretProvision({
          jobId: result.job.id,
          succeeded: status === "succeeded",
          failure: parseSecretInputFailure(payload?.secretFailure),
        });
      } else if (result.job.kind === "INSTRUCTION") {
        await settleSecretNotify({
          jobId: result.job.id,
          status: status === "succeeded" ? "SUCCEEDED" : status === "skipped" ? "SKIPPED" : "FAILED",
          message,
        });
      }
    } catch (error) {
      console.error(`[POST /api/dispatch/report] 秘密値の入力の結果を記録できませんでした ${jobId}:`, error);
    }
  }

  // 固定文面の追加指示が**実際に届いた**ら、`00.check-user`を理由ラベルごと外す（#2886・#2919）。
  // 対象は`recovery`を立てて積まれた2つの経路——停滞からの復旧（引き上げで付いた札）と、
  // PRのレビュー指摘の修正依頼をIssueのセッションへ知らせるもの（#5493。マージ待ちで付いた札）。
  // **積んだ時点では外さない**——送出は非同期で、承認プロンプトの表示中・
  // 作業中・入力欄に打ちかけがある場合はpollerが見送るため、押した時点で外すと「何も届いて
  // いないのに札だけ消える」。押したこと自体は「人が続け方を決めた」合図だが、**その指示が
  // セッションへ入ったことまで確かめてから**印を片付ける。
  // **一括停止からの再開（#3045）は外さない。** 押した人が決めたのは「止めたセッションを動かす」
  // ことで、そのIssueに付いていた札（計画の承認待ちなど）を解く判断ではない。
  if (
    result.job.kind === "INSTRUCTION" &&
    result.job.recovery &&
    status === "succeeded" &&
    !isAgentResumeBody(result.job.instruction ?? "")
  ) {
    // **失敗しても報告そのものは受け付ける**（自動実行を進める処理と同じ扱い）。
    // `resolveFixedInstructionCheckUser`は内部で握り潰して真偽値を返す
    // **レビュー指摘の修正依頼（#5493）だけは`01.check-merge`まで外す。** 押したことが
    // 「マージせずに直させる」と決めた合図で、マージ待ちの札が残ると押した人自身が片付けられない。
    // 停滞からの復旧（#2886）は広げない——同じIssueのマージ待ちの札を落とすと、人がマージの合図を失う
    await resolveFixedInstructionCheckUser({
      repositoryFullName: result.job.repositoryFullName,
      issueNumber: result.job.issueNumber,
      allowMergeReason: isReviewFixSessionBody(result.job.instruction ?? ""),
    });
  }

  return NextResponse.json(
    { ok: true, applied: true, job: result.job },
    { headers: { "Cache-Control": "no-store" } },
  );
}
