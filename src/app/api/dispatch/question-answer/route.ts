import { NextResponse, type NextRequest } from "next/server";

import { getCurrentUser } from "@/lib/auth-user";
import { notifyCodexSessionDecision } from "@/lib/dispatch/codex-decision-notify";
import { resolveInstallationToken } from "@/lib/dispatch/installation-token";
import {
  decideSessionQuestionRequest,
  findSessionQuestionRequestQuestions,
} from "@/lib/dispatch/question-requests";
import { resolveSessionPlanCheckUser } from "@/lib/dispatch/session-plan";
import {
  buildSessionQuestionAnswerCommentBody,
  buildSessionQuestionAnswers,
  describeSessionQuestionDecisionRejection,
  parseSessionQuestionDecision,
  type SessionQuestion,
  type SessionQuestionDecision,
} from "@/lib/dispatch/session-question-request";
import { createComment } from "@/lib/github/issues-api";
import { posterMarker } from "@/lib/github/project-status-dispatch";
import { db } from "@/lib/db";
import { MANUAL_STEP_LABEL } from "@/lib/github/approval-labels";
import { parseRepositoryFullName } from "@/lib/local-session";
import { canAccessQuestionRequest } from "@/lib/dispatch/repository-access";
import { previewModeGuard } from "@/lib/preview-mode";

/**
 * Claude Codeからの質問に、画面から答える入口（#2189）。
 *
 * **押すのは人。** ここは押された内容を`SessionQuestionRequest`へ書くだけで、端末へキーを送る
 * 経路（`send-keys`）は一切持たない。受け取るのは質問を送ったフックで、
 * `GET /api/dispatch/sessions/question/decision`を引いて回答を`updatedInput.answers`として
 * Claude Codeへ返す。
 *
 * **選んだラベルはDBの質問と突き合わせる**（`buildSessionQuestionAnswers`）。回答はそのまま
 * ツールの入力になり、質問に無い値を載せるとClaude Code側のスキーマ検証で回答ごと弾かれる。
 *
 * 認証はSupabaseのログインセッション（`/api/dispatch/plan-decision`と同じ）。サブPC側が叩く
 * `sessions/`配下だけが共有シークレット認証で、経路ごとに認証の境界を分けている。
 */
export async function POST(request: NextRequest) {
  const guarded = previewModeGuard();
  if (guarded) return guarded;

  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const payload = await request.json().catch(() => null);
  const id = typeof payload?.id === "string" ? payload.id : null;
  const decision = parseSessionQuestionDecision(payload?.decision);
  if (!id || !decision) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }

  // **操作対象のリポジトリへ連携している利用者だけ**（#6019）。引けなければ存在を伝えず404
  if (!(await canAccessQuestionRequest(user.id, id))) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  // **質問はDBから引き直す。** 画面が送ってきた質問文を信じると、選択肢に無い文字列を
  // そのままClaude Codeのツール入力へ載せられてしまう
  const questions = decision === "answer" ? await findSessionQuestionRequestQuestions(id) : null;
  if (decision === "answer" && !questions) {
    return NextResponse.json(
      {
        error: "not_found",
        message: describeSessionQuestionDecisionRejection("not_found"),
      },
      { status: 409 },
    );
  }

  const answers = questions ? buildSessionQuestionAnswers(questions, payload?.answers) : null;
  if (decision === "answer" && !answers) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }

  const result = await decideSessionQuestionRequest({
    id,
    decision,
    answers,
    decidedByUserId: user.id,
  });
  if (!result.ok) {
    return NextResponse.json(
      {
        error: result.rejection,
        message: describeSessionQuestionDecisionRejection(result.rejection),
      },
      { status: 409 },
    );
  }

  // **押したことをIssueへ残す**（誰がいつ何を選んだのかが残らないと、仕様が決まった経緯を
  // 追えない）。**失敗しても成功として返す**——回答はもうDBに入っていてセッションへ届くので、
  // ここで失敗を返すと「効かなかった」と誤解して押し直すことになる
  //
  // **手作業Issue（`71.manual-step`）には残さない**（#2771）。手作業セッションは手順を1つ実行する
  // たびに「次へ進みますか」と聞くため、手順の数だけコメントが増える。代行実行が「手順ごとに
  // Issueへコメントはしない」（#1828）としているのと揃える。回答自体はDBに残り、セッションへ届く
  const isManualStep = await isManualStepIssueInCache(
    result.request.repositoryFullName,
    result.request.issueNumber,
  );
  if (!isManualStep) {
    await recordAnswerComment({
      repositoryFullName: result.request.repositoryFullName,
      issueNumber: result.request.issueNumber,
      decision,
      questions: questions ?? result.request.questions,
      answers,
      login: user.githubLogin,
    });
  }

  // **答えた時点で確認待ちを解く**（#2341。計画への返事と同じ理由・同じ作法）。画面から
  // 答えた回は選択フォームが出ないため、フックの「答えた合図」（`PostToolUse`）が飛ばず、
  // `00.check-user`が`Stop`まで残ることがある。**`defer`では外さない**（人はまだ答えていない）。
  if (decision !== "defer") {
    await resolveSessionPlanCheckUser({
      repositoryFullName: result.request.repositoryFullName,
      issueNumber: result.request.issueNumber,
    });
  }

  // **Codexのセッションには、ここから継続指示を積む**（#3218）。`submit-question.sh`の完了を
  // 待たずにターンを終えているため、回答を取りに来る当事者がいない。回答そのものは上で
  // Issueコメントへ残しているので、流すのは「それを読め」という固定の1行だけ
  // （`src/lib/dispatch/codex-decision-notify.ts`）。**失敗しても成功として返す**
  //
  // **手作業Issueでは送らない。** あちらは回答をIssueへ残さないので、読みに行かせる先が無い
  if (decision !== "defer" && !isManualStep) {
    await notifyCodexSessionDecision({
      repositoryFullName: result.request.repositoryFullName,
      issueNumber: result.request.issueNumber,
      kind: "question-answered",
      requestedByUserId: user.id,
    });
  }

  return NextResponse.json({ request: result.request });
}

/**
 * DBのIssueキャッシュのラベルで、手作業Issueかどうかを見る。**読めなければ「手作業ではない」へ倒す**
 * （コメントを残す側。残さないことより、残るべき回答が残らないことの方が困る）。
 */
async function isManualStepIssueInCache(
  repositoryFullName: string,
  issueNumber: number,
): Promise<boolean> {
  try {
    const repository = await db.repository.findFirst({
      where: { fullName: repositoryFullName },
      select: { id: true },
    });
    if (!repository) return false;
    const issue = await db.issue.findFirst({
      where: { repositoryId: repository.id, number: issueNumber },
      select: { labels: { select: { name: true } } },
    });
    return issue ? issue.labels.some((label) => label.name === MANUAL_STEP_LABEL) : false;
  } catch {
    return false;
  }
}

async function recordAnswerComment(params: {
  repositoryFullName: string;
  issueNumber: number;
  decision: SessionQuestionDecision;
  questions: readonly SessionQuestion[];
  answers: Record<string, string> | null;
  login: string;
}): Promise<void> {
  const parsed = parseRepositoryFullName(params.repositoryFullName);
  if (!parsed) return;

  try {
    const token = await resolveInstallationToken(params.repositoryFullName);
    if (!token) return;
    await createComment(parsed.owner, parsed.repo, params.issueNumber, token, {
      body: buildSessionQuestionAnswerCommentBody({
        decision: params.decision,
        questions: params.questions,
        answers: params.answers,
        posterMarker: posterMarker(params.login),
      }),
    });
  } catch (error) {
    console.error(
      `[dispatch] 質問への回答をIssueへ残せませんでした（${params.repositoryFullName}#${params.issueNumber}）`,
      error,
    );
  }
}
