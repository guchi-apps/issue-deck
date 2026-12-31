/**
 * 公開で起票した作業（公開前の手作業・公開後に対応すること）の、いまの状態（#6100）。
 *
 * 公開後対応のIssueは公開の完了後に無人で起動されるため、質問待ちで止まっても公開画面だけを
 * 見ている人には気付けなかった。状態の判定は新設せず、一覧・詳細と同じ`resolveIssueAttention`へ
 * 材料を写すだけにする（同じIssueが画面ごとに違う状態に見えないように）。
 */
import { checkUserReason, isApprovalPending } from "@/lib/github/approval-labels";
import { resolveIssueAttention, type IssueAttentionKind, type IssueAttentionTone } from "@/lib/issue-attention-state";

export type PublishTaskStateKind = IssueAttentionKind | "check-user" | "done";
export type PublishTaskTone = IssueAttentionTone | "done";

export type PublishTaskState = {
  kind: PublishTaskStateKind;
  label: string;
  tone: PublishTaskTone;
  /** 人の対応を待っているか */
  needsUser: boolean;
};

export type PublishTaskStateInput = {
  issue: { state: "OPEN" | "CLOSED"; projectStatus: string | null; labels: readonly string[] };
  /** 回答待ち（`SessionQuestionRequest`の`WAITING`）があるか */
  questionWaiting: boolean;
  /** コマンドの実行許可を待っている（#6754）。理由ラベルの`input`より先に言う */
  commandWaiting?: boolean;
  /** このIssueの最新のセッション。無ければnull */
  session: { state: string; activity: string | null } | null;
};

const CHECK_USER_STATE: PublishTaskState = { kind: "check-user", label: "確認待ち", tone: "needs-user", needsUser: true };

/** 何も言うことが無い（進行中の通常段階でセッションも無いなど）ときはnull */
export function resolvePublishTaskState({ issue, questionWaiting, commandWaiting = false, session }: PublishTaskStateInput): PublishTaskState | null {
  if (issue.state === "CLOSED") return { kind: "done", label: "完了", tone: "done", needsUser: false };
  const labels = issue.labels.map((name) => ({ name }));
  const reason = checkUserReason(labels);
  const alive = session?.state === "ALIVE";
  const attention = resolveIssueAttention({
    permissionPending: false,
    failed: session?.state === "FAILED",
    // 画面で答えない設定（answerInApp）では待ちの行が作られず、ラベルだけが付く
    commandPending: commandWaiting,
    questionPending: questionWaiting || reason === "input",
    planPending: reason === "plan",
    mergePending: reason === "merge",
    planReviewState: null,
    inputPending: alive && session?.activity === "WAITING_INPUT",
    responded: alive && session?.activity === "RESPONDED",
    reserved: false,
    running: alive,
    notStarted: issue.projectStatus === null || issue.projectStatus === "Ready",
  });
  // 文章で止まった・作業を止めて相談している（`01.check-blocked`など）も、人の番として出す
  if (isApprovalPending(labels) && !attention?.needsUser) return CHECK_USER_STATE;
  if (!attention) return null;
  return { kind: attention.kind, label: attention.label, tone: attention.tone, needsUser: attention.needsUser };
}
