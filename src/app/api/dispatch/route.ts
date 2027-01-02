import { NextResponse, type NextRequest } from "next/server";

import {
  agentModelColumns,
  isDeepSeekLocalModel,
  launchModelColumns,
  parseCodexLocalModel,
  type ClaudeLocalModel,
  type LaunchClaudeModel,
  type GeminiModel,
  parseLaunchEffort,
} from "@/lib/app-settings";
import { areAllRepositoriesPublic } from "@/lib/claude/deepseek";
import { parseModelPickRecord } from "@/lib/claude/model-pick-record";
import { requireUserId } from "@/lib/auth-user";
import { listActiveCommandPlans, listWaitingCommandApprovals } from "@/lib/dispatch/command-approvals";
import { canAccessRepository } from "@/lib/dispatch/repository-access";
import { loadDispatchReleaseState } from "@/lib/dispatch/active-releases";
import { listDependencyWaitViews } from "@/lib/dispatch/dependency-wait-run";
import { EMPTY_DISPATCH_RELEASE_STATE } from "@/lib/dispatch/release-activity-rows";
import { listSecretInputViews, sweepSecretInputs } from "@/lib/dispatch/secret-input-run";
import { listParentRunBadges } from "@/lib/parent-run/run";
import { listActiveRemoteSessionViews } from "@/lib/dispatch/remote-session";
import {
  DEFAULT_DISPATCH_AGENT,
  isSessionControlJobKind,
  parseDispatchAgent,
  parseDispatchHostName,
  parseDispatchJobKind,
  parseDispatchTarget,
  parsePreviewAction,
  parseSessionInstruction,
} from "@/lib/dispatch/dispatch-job";
import {
  enqueueCodeReviewJob,
  enqueueCodexPairingJob,
  enqueueDispatchJob,
  enqueueManualStepAbortJob,
  enqueueManualStepJob,
  enqueueManualStepSessionJob,
  enqueuePlanReviewJob,
  enqueuePreviewJob,
  enqueueRebootJob,
  enqueueSessionControlJob,
  enqueueSelfUpdateJob,
  listDispatchState,
} from "@/lib/dispatch/jobs";
import { resolveInstallationToken } from "@/lib/dispatch/installation-token";
import { buildPlanReviewRequestedCommentBody } from "@/lib/dispatch/plan-review-kind";
import { createComment } from "@/lib/github/issues-api";
import { parseRepositoryFullName } from "@/lib/local-session";
import { MANUAL_STEP_COMMAND_MAX_LENGTH } from "@/lib/manual-step-command";
import { listManualStepRunViews } from "@/lib/manual-step-run";
import { runManualStepVerificationPatrol } from "@/lib/manual-step-verification-patrol";
import { previewModeGuard } from "@/lib/preview-mode";

/**
 * サブPCへのディスパッチ（#1179）の、画面側から使う入口。
 *
 * 方式はpull型で、ここはジョブを**置くだけ**。サブPCのpollerが
 * `POST /api/dispatch/claim`で取りに来る（Tailscale SSHにforced commandが無く、push型は
 * 採れない。#1176。VPSはその後tailnetへ参加したが、**逆向き＝サブPCからVPSへ**の
 * 代行実行にだけ使っている。#2901）。
 *
 * 認証はSupabaseのログインセッション。サブPC側の3本（claim・report・hosts）だけが
 * 共有シークレット認証で、そちらとは値も経路も分けている。
 */

/**
 * ディスパッチの状態一式（ホストの申告・未完了ジョブ・直近の終了ジョブ・同時実行数）。
 * #1180の起動先選択と状態表示がこれを読む。
 *
 * ホスト・ジョブ・セッションは**意図して**連携リポジトリで絞らない（#5842。理由は
 * docs/multi-agent/subpc-dispatch.md の同番号の節）。
 */
export async function GET() {
  const userId = await requireUserId();
  if (!userId) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  // 手作業Issueの完了確認の定期巡回（#2008）を、この読み取りのついでに1歩進める。
  // **常駐プロセスは置かない**（`expireStaleDispatchJobs`と同じ方針）。1日1回で足りる
  // 巡回のために、動かす仕組みを別に用意する理由が無い。
  // **失敗しても状態の取得は続ける**——巡回はあれば嬉しい程度のもので、画面を止める理由にしない
  try {
    await runManualStepVerificationPatrol();
  } catch (error) {
    console.error("[GET /api/dispatch] 完了確認の巡回を進められませんでした:", error);
  }

  // 手作業アシスタントの自動実行（#1882）も同じ応答に載せる。**取得口を増やさない**
  // （セッション・#1217と同じ理由で、分けると同じ画面のためにポーリングが2本走る）。
  // **`listDispatchState`の中では呼ばない**——あちらを呼ぶのは自動実行の側（ジョブを積む）で、
  // 逆向きの参照を足すと相互参照になる
  // 実装セッションの依存待ち（#4321）も同じ応答に載せる（取得口を増やさない）。
  // **取得に失敗しても状態の取得は続ける**（表示が欠けるだけで、実行状況の画面は止めない）
  const [state, manualStepRuns, dependencyWaits, parentRuns, remoteSessions] = await Promise.all([
    listDispatchState(),
    listManualStepRunViews(),
    listDependencyWaitViews().catch((error) => {
      console.error("[GET /api/dispatch] 依存待ちを取得できませんでした:", error);
      return [];
    }),
    // 親Issueの自動実行（#4536）の印。取得に失敗しても状態の取得は続ける
    listParentRunBadges().catch((error) => {
      console.error("[GET /api/dispatch] 親の自動実行を取得できませんでした:", error);
      return [];
    }),
    // ホストカードに並べるリモートセッション（#4836）。要求者自身のものだけを返す
    // （Remote Control URLを他の利用者へ見せない。`listRemoteSessions`と同じ線）。
    // 取得に失敗しても状態の取得は続ける
    listActiveRemoteSessionViews(userId).catch((error) => {
      console.error("[GET /api/dispatch] リモートセッションを取得できませんでした:", error);
      return [];
    }),
  ]);
  // 秘密値の入力の依頼（#6452）。要求者が連携しているリポジトリのぶんだけで、値は含まない。
  // 取得に失敗しても状態の取得は続ける
  const secretInputs = await sweepSecretInputs()
    .then(() => listSecretInputViews(userId))
    .catch((error) => {
      console.error("[GET /api/dispatch] 秘密値の入力の依頼を取得できませんでした:", error);
      return [];
    });
  // 手作業セッションのコマンドの承認待ち（#6678）。取得に失敗しても状態の取得は続ける
  const commandApprovals = await listWaitingCommandApprovals(userId).catch((error) => {
    console.error("[GET /api/dispatch] コマンドの承認待ちを取得できませんでした:", error);
    return [];
  });
  // まとめて承認した操作の一覧（#6760）。取得に失敗しても状態の取得は続ける
  const commandPlans = await listActiveCommandPlans(userId).catch((error) => {
    console.error("[GET /api/dispatch] 承認済みの操作の一覧を取得できませんでした:", error);
    return [];
  });
  // 進行中の本番リリース（#5830）。要求者が連携しているリポジトリのぶんだけ返す（#5840）。
  // 取得に失敗しても状態の取得は続ける
  const releases = await loadDispatchReleaseState(
    userId,
    state.jobs.filter((job) => job.kind === "RELEASE_FIX").map((job) => job.id),
  ).catch((error) => {
    console.error("[GET /api/dispatch] 本番リリースの状態を取得できませんでした:", error);
    return EMPTY_DISPATCH_RELEASE_STATE;
  });
  return NextResponse.json(
    { ...state, manualStepRuns, dependencyWaits, parentRuns, remoteSessions, secretInputs, commandApprovals, commandPlans, releases },
    { headers: { "Cache-Control": "no-store" } },
  );
}

/**
 * ジョブを積む。
 *
 * **実行できない組み合わせは積む前に弾き、理由を本文で返す**（「ディスパッチ前に弾く」。
 * #1179のコメント）。無言で失敗すると、無人実行では何も起きないまま終わってしまう。
 *
 * `kind`（#1332）を省略すると従来どおりの起動ジョブ。`interrupt`・`kill`・`instruction`（#1012）は
 * 既に立っているセッションへの操作で、**同じ経路に載せる**（受信経路・認証・状態報告を増やさないため）。
 * `instruction`のときは本文（`instruction`）が要り、`parseSessionInstruction`を通らなければ400。
 * かつての`question`（#1294）・`cross_repo_question`（#1454）は撤去した（#5051）。未知の種別として400を返す。
 * `manual_step`（#1828）も受け付ける。**画面から届いたコマンド文字列は照合にしか使わず**、
 * 実行するのはサーバーが手作業Issueの本文から抽出し直したもの。
 * `plan_review`（#1855）も受け付ける。**こちらの主経路は自動起動**（計画コメントの投稿を契機に
 * `postSessionPlan`が積む）で、ここは自動で走らなかったとき・計画を直してもう一度かけたいときに
 * 人が押す入口。
 */
export async function POST(request: NextRequest) {
  const guarded = previewModeGuard();
  if (guarded) return guarded;

  const userId = await requireUserId();
  if (!userId) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const payload = await request.json().catch(() => null);
  const target = parseDispatchTarget(payload?.repository, payload?.issue);
  const hostName = parseDispatchHostName(payload?.host);
  const kind = parseDispatchJobKind(payload?.kind);
  if (!hostName || !kind) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }

  // チェックアウトの更新（#1875）は**ホストに対する操作でIssueを持たない**。
  // 他の種別より先に返し、`target`の必須チェックから外す。
  if (kind === "SELF_UPDATE") {
    const result = await enqueueSelfUpdateJob({ hostName, requestedByUserId: userId });
    if (!result.ok) {
      return NextResponse.json(
        { error: result.rejection, message: result.message },
        { status: 409 },
      );
    }
    return NextResponse.json({ job: result.job }, { status: 201 });
  }

  // ホストの再起動（#2496）。**Issueもリポジトリも持たない**ので`SELF_UPDATE`の隣に置く。
  // 積めない理由（セッションが走っている・pollerが対応していない）は画面と同じ関数で判定し、
  // 本文で返す（`resolveRebootRejection`）。**押せる前提にはしない**——画面の申告は最大30秒古い
  if (kind === "REBOOT") {
    const rebootResult = await enqueueRebootJob({ hostName, requestedByUserId: userId });
    if (!rebootResult.ok) {
      return NextResponse.json(
        { error: rebootResult.rejection, message: rebootResult.message },
        { status: rebootResult.rejection === "already_queued" ? 409 : 400 },
      );
    }
    return NextResponse.json({ job: rebootResult.job }, { status: 201 });
  }

  // CodexのRemote Control相当（#2524）。**`REBOOT`と同じくIssueもリポジトリも持たない**
  // （`serverName`はホスト名で、Issueごとには分かれない）ので`target`の必須チェックより手前に置く。
  // 発行したコードは報告（`POST /api/dispatch/report`）で戻ってきて、ログイン必須のこの画面に
  // だけ出る
  if (kind === "CODEX_PAIRING") {
    const pairingResult = await enqueueCodexPairingJob({ hostName, requestedByUserId: userId });
    if (!pairingResult.ok) {
      return NextResponse.json(
        { error: pairingResult.rejection, message: pairingResult.message },
        { status: pairingResult.rejection === "already_queued" ? 409 : 400 },
      );
    }
    return NextResponse.json({ job: pairingResult.job }, { status: 201 });
  }

  // 確認環境（#2444）。**リポジトリは要るがIssueは持たない**ため、`target`の必須チェックより
  // 手前に置く（`SELF_UPDATE`と同じ理由）。`repository`だけを読み、`issue`は見ない。
  if (kind === "PREVIEW") {
    const repositoryFullName =
      typeof payload?.repository === "string" ? payload.repository.trim() : "";
    const action = parsePreviewAction(payload?.action);
    if (parseRepositoryFullName(repositoryFullName) === null || !action) {
      return NextResponse.json({ error: "invalid_request" }, { status: 400 });
    }
    if (!(await canAccessRepository(userId, repositoryFullName))) {
      return NextResponse.json({ error: "not_found" }, { status: 404 });
    }
    const previewResult = await enqueuePreviewJob({
      hostName,
      repositoryFullName,
      action,
      requestedByUserId: userId,
    });
    if (!previewResult.ok) {
      return NextResponse.json(
        { error: previewResult.rejection, message: previewResult.message },
        { status: previewResult.rejection === "already_queued" ? 409 : 400 },
      );
    }
    return NextResponse.json({ job: previewResult.job }, { status: 201 });
  }

  if (!target) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }
  // **操作対象のリポジトリへ連携している利用者だけ**（#6019）
  if (!(await canAccessRepository(userId, target.repositoryFullName))) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  // 手作業セッション（#2771）。`enqueueDispatchJob`とは別の判定（対象が手作業Issueで
  // あること・pollerの対応・同じIssueのセッションが動いていないこと）を通す
  if (kind === "MANUAL_STEP_SESSION") {
    // 省略は従来どおりClaude Code。指定されたエージェントに対応しないモデルは、意図しない
    // 組み合わせで起動するよりここで断る（通常の起動ジョブと同じ）。
    const agent =
      payload?.agent === undefined ? DEFAULT_DISPATCH_AGENT : parseDispatchAgent(payload.agent);
    if (!agent) {
      return NextResponse.json({ error: "invalid_request" }, { status: 400 });
    }
    let claudeModel: ClaudeLocalModel | null = null;
    let codexModel: ReturnType<typeof parseCodexLocalModel> = null;
    let geminiModel: GeminiModel | null = null;
    if (payload?.model !== undefined) {
      const columns = agentModelColumns(agent, payload.model);
      if (!columns) {
        return NextResponse.json({ error: "invalid_request" }, { status: 400 });
      }
      ({ claudeModel, codexModel, geminiModel } = columns);
    }
    const sessionResult = await enqueueManualStepSessionJob({
      repositoryFullName: target.repositoryFullName,
      issueNumber: target.issueNumber,
      hostName,
      agent,
      claudeModel,
      codexModel,
      geminiModel,
      requestedByUserId: userId,
    });
    if (!sessionResult.ok) {
      const status = sessionResult.rejection === "already_queued" ? 409 : 400;
      return NextResponse.json(
        { error: sessionResult.rejection, message: sessionResult.message },
        { status, headers: { "Cache-Control": "no-store" } },
      );
    }
    return NextResponse.json(
      { ok: true, job: sessionResult.job },
      { headers: { "Cache-Control": "no-store" } },
    );
  }

  // 手作業の代行実行（#1828）。**受け取るのは「どの手順か」と「人が承認したコマンド」、
  // それに「人が埋めた値」だけ**で、実際に実行するのは`enqueueManualStepJob`がIssue本文から
  // 抽出し直したもの。届いた文字列は「押した人が見ていたのはこれか」の照合にしか使わない。
  // 値（#2403）はコマンドの穴へ引用付きで差し込まれるだけで、構造を変えられない
  if (kind === "MANUAL_STEP") {
    const stepLine = payload?.stepLine;
    const approvedCommand = payload?.command;
    if (
      typeof stepLine !== "number" ||
      !Number.isInteger(stepLine) ||
      stepLine < 1 ||
      typeof approvedCommand !== "string" ||
      approvedCommand === "" ||
      approvedCommand.length > MANUAL_STEP_COMMAND_MAX_LENGTH
    ) {
      return NextResponse.json({ error: "invalid_request" }, { status: 400 });
    }

    const manualStepResult = await enqueueManualStepJob({
      repositoryFullName: target.repositoryFullName,
      issueNumber: target.issueNumber,
      hostName,
      stepLine,
      approvedCommand,
      // **形の検査はここではしない**（#2403）。差し込んでよい形かどうかは
      // `normalizeManualStepPlaceholderValues`が1か所で決める（2か所に条件を置かない）
      placeholderValues: isPlainObject(payload?.placeholderValues)
        ? payload.placeholderValues
        : null,
      requestedByUserId: userId,
    });
    if (!manualStepResult.ok) {
      const status = manualStepResult.rejection === "already_queued" ? 409 : 400;
      return NextResponse.json(
        { error: manualStepResult.rejection, message: manualStepResult.message },
        { status, headers: { "Cache-Control": "no-store" } },
      );
    }
    return NextResponse.json(
      { ok: true, job: manualStepResult.job },
      { headers: { "Cache-Control": "no-store" } },
    );
  }

  // 走っている代行実行の中断（#1882）。**止める対象はジョブのidで指す**（コマンドは渡さない。
  // pollerがユニット名を組み立て直して止めるので、任意の`systemctl stop`を流す口にならない）
  if (kind === "MANUAL_STEP_ABORT") {
    const targetJobId = payload?.targetJobId;
    if (typeof targetJobId !== "string" || targetJobId === "") {
      return NextResponse.json({ error: "invalid_request" }, { status: 400 });
    }
    const abortResult = await enqueueManualStepAbortJob({
      repositoryFullName: target.repositoryFullName,
      issueNumber: target.issueNumber,
      hostName,
      targetJobId,
      requestedByUserId: userId,
    });
    if (!abortResult.ok) {
      const status = abortResult.rejection === "already_queued" ? 409 : 400;
      return NextResponse.json(
        { error: abortResult.rejection, message: abortResult.message },
        { status, headers: { "Cache-Control": "no-store" } },
      );
    }
    return NextResponse.json(
      { ok: true, job: abortResult.job },
      { headers: { "Cache-Control": "no-store" } },
    );
  }

  // リポジトリ全体のコードレビュー（#698）。**計画レビューと同じく`enqueueDispatchJob`とは
  // 別の関数へ振る**（対象リポジトリのcloneは要るが、動いているセッションでは弾かない）。
  // 押すのは人だけで、自動で積む経路は無い
  if (kind === "CODE_REVIEW") {
    const codeReviewResult = await enqueueCodeReviewJob({
      repositoryFullName: target.repositoryFullName,
      issueNumber: target.issueNumber,
      hostName,
      requestedByUserId: userId,
    });
    if (!codeReviewResult.ok) {
      const status = codeReviewResult.rejection === "already_queued" ? 409 : 400;
      return NextResponse.json(
        { error: codeReviewResult.rejection, message: codeReviewResult.message },
        { status, headers: { "Cache-Control": "no-store" } },
      );
    }
    return NextResponse.json(
      { ok: true, job: codeReviewResult.job },
      { headers: { "Cache-Control": "no-store" } },
    );
  }

  // 計画レビュー（G1・#1855）。**動いているセッションでは弾かない**（計画を出したセッションは
  // 承認待ちで生きているのが常態）ので、`enqueueDispatchJob`とは別の関数へ振る。
  // ここは人が押したときの経路で、自動起動（計画コメントの投稿）は`postSessionPlan`が直接積む
  if (kind === "PLAN_REVIEW") {
    const agent =
      payload?.agent === undefined ? DEFAULT_DISPATCH_AGENT : parseDispatchAgent(payload.agent);
    if (!agent) {
      return NextResponse.json({ error: "invalid_request" }, { status: 400 });
    }
    const planReviewResult = await enqueuePlanReviewJob({
      repositoryFullName: target.repositoryFullName,
      issueNumber: target.issueNumber,
      hostName,
      agent,
      requestedByUserId: userId,
    });
    if (!planReviewResult.ok) {
      const status = planReviewResult.rejection === "already_queued" ? 409 : 400;
      return NextResponse.json(
        { error: planReviewResult.rejection, message: planReviewResult.message },
        { status, headers: { "Cache-Control": "no-store" } },
      );
    }
    // 依頼したことをIssueに残す（実装セッションがこの記録を見てレビューを待つ）。
    // 失敗しても依頼自体は成功として返す
    const repoParts = parseRepositoryFullName(target.repositoryFullName);
    if (repoParts) {
      try {
        const token = await resolveInstallationToken(target.repositoryFullName);
        if (token) {
          await createComment(repoParts.owner, repoParts.repo, target.issueNumber, token, {
            body: buildPlanReviewRequestedCommentBody("人の依頼により、全体を確認します。"),
          });
        }
      } catch (error) {
        console.error("[dispatch] 計画レビューの依頼をIssueへ残せませんでした", error);
      }
    }
    return NextResponse.json(
      { ok: true, job: planReviewResult.job },
      { headers: { "Cache-Control": "no-store" } },
    );
  }

  if (isSessionControlJobKind(kind)) {
    // 追加指示（#1012）の本文はここで検証する。**pollerでも同じ検証を重ねる**が、
    // 弾いた理由を人へ返せるのは押した側のこちらだけ（pollerが弾くと、届いてから
    // 最大1分後にジョブの失敗として出る）
    let instruction: string | null = null;
    if (kind === "INSTRUCTION") {
      instruction = parseSessionInstruction(payload?.instruction);
      if (!instruction) {
        return NextResponse.json({ error: "invalid_instruction" }, { status: 400 });
      }
    }

    const controlResult = await enqueueSessionControlJob({
      repositoryFullName: target.repositoryFullName,
      issueNumber: target.issueNumber,
      hostName,
      kind,
      instruction,
      // 未送信入力の退避（#4383）は、確認ダイアログを通った操作だけが`true`を送る
      stashInput: kind === "INSTRUCTION" && payload?.stashInput === true,
      requestedByUserId: userId,
    });
    if (!controlResult.ok) {
      const status = controlResult.rejection === "already_queued" ? 409 : 400;
      return NextResponse.json(
        { error: controlResult.rejection, message: controlResult.message },
        { status, headers: { "Cache-Control": "no-store" } },
      );
    }
    return NextResponse.json(
      { ok: true, job: controlResult.job },
      { headers: { "Cache-Control": "no-store" } },
    );
  }

  // 起こすエージェントCLI（#2505）。**省略は既定（`claude`）＝従来どおり**で、指定した場合だけ
  // 既知の語に絞る。**未知の値は黙って既定へ落とさず400で断る**——Codexを指定したつもりで
  // Claude Codeが立つ方が、その場で断られるより分かりにくい（`agent_cli_resolve_kind`と同じ向き）
  const agent =
    payload?.agent === undefined ? DEFAULT_DISPATCH_AGENT : parseDispatchAgent(payload.agent);
  if (!agent) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }

  // このIssueだけに使うClaudeのモデル（#2717）。**省略は「設定の既定に従う」**で従来どおり。
  // `agent`と同じく**未知の値は黙って既定へ落とさず400で断る**——Fableを指定したつもりで
  // Sonnetが立つ方が、その場で断られるより分かりにくい
  //
  // **`model`の語は`agent`で決まる**（#3192）。Claude Codeなら`fable`・`opus`・`sonnet`、Codexなら
  // `CODEX_LOCAL_MODEL_VALUES`の語で、もう一方の語（Codexへ`opus`を送る等）は選んだつもりのないモデルで立つより
  // その場で断る方がよいので400にする
  let claudeModel: LaunchClaudeModel | null = null;
  let codexModel: ReturnType<typeof parseCodexLocalModel> = null;
  let geminiModel: GeminiModel | null = null;
  if (payload?.model !== undefined) {
    // DeepSeekのモデルを受け付けるのは、この「実装を開始」と予約だけ（#6289）
    const columns = launchModelColumns(agent, payload.model);
    if (!columns) {
      return NextResponse.json({ error: "invalid_request" }, { status: 400 });
    }
    ({ claudeModel, codexModel, geminiModel } = columns);
  }

  // 推論の強さ（#6863）。省略はCLIの既定で、未知の値は黙って落とさず400で断る
  const effort = payload?.effort == null ? null : parseLaunchEffort(payload.effort);
  if (payload?.effort != null && !effort) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }

  // 別のAIへ引き継いで起動する（#3496）。**省略は通常の起動**で、指定した場合だけ既知のエージェントの
  // 語に絞る（未知の値は黙って通常の起動へ落とさず400で断る。`agent`と同じ向き）。
  // 引き継ぎ要約の生成と元セッションの停止はpollerが行うので、ここでは指定を積むだけ
  let handoffFrom: ReturnType<typeof parseDispatchAgent> = null;
  if (payload?.handoffFrom !== undefined) {
    handoffFrom = parseDispatchAgent(payload.handoffFrom);
    if (!handoffFrom) {
      return NextResponse.json({ error: "invalid_request" }, { status: 400 });
    }
  }

  // DeepSeekへ送ってよいのは公開リポジトリの内容だけ（#6289。`docs/deepseek.md`）。画面の
  // `repositoryPrivate`は同期時点の値なので、ここでGitHubにも確かめ直す。別のAIからの引き継ぎは、
  // 元のセッションの会話（非公開の設定・メモリを読んだもの）を渡すことになるので断る
  if (isDeepSeekLocalModel(claudeModel)) {
    if (handoffFrom) {
      return NextResponse.json(
        { error: "deepseek_handoff_unsupported", message: "DeepSeekへの引き継ぎはできません" },
        { status: 400 },
      );
    }
    if (!(await areAllRepositoriesPublic([target.repositoryFullName]))) {
      return NextResponse.json(
        { error: "deepseek_private_repository", message: "DeepSeekは公開リポジトリでだけ使えます" },
        { status: 400 },
      );
    }
  }

  // 「おまかせ」の判定の記録（#4853）。測るための付帯情報なので、形が違っても起動は断らず記録しないだけ。
  // モデルを指定しない起動（設定に従う）は判定とも人の選択とも言えないので記録しない
  const modelPick =
    claudeModel || codexModel ? parseModelPickRecord(payload?.modelPick, agent) : null;

  const result = await enqueueDispatchJob({
    repositoryFullName: target.repositoryFullName,
    issueNumber: target.issueNumber,
    hostName,
    agent,
    claudeModel,
    codexModel,
    geminiModel,
    effort,
    modelPick,
    handoffFrom,
    handoffTranscript: handoffFrom ? payload?.handoffTranscript === true : false,
    requestedByUserId: userId,
  });

  if (!result.ok) {
    // 既にジョブがある場合だけ409。それ以外は「今は投げられない」なので400で理由を返す
    const status = result.rejection === "already_queued" ? 409 : 400;
    return NextResponse.json(
      { error: result.rejection, message: result.message },
      { status, headers: { "Cache-Control": "no-store" } },
    );
  }

  return NextResponse.json(
    { ok: true, job: result.job },
    { headers: { "Cache-Control": "no-store" } },
  );
}

/** 素のオブジェクト（配列・nullではない）か。埋めた値のマップを受け取る前の形の確認だけを行う */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
