import type { CheckUserReason } from "@/lib/github/approval-labels";

export type CheckFlowIssueKind =
  | "question"
  | "plan"
  | "command"
  | "secret"
  | "permission"
  | "merge"
  | "answered"
  | "consult"
  | "manual"
  | "manualOther"
  | "leftover"
  | "leftoverWork"
  | "other";

export const CHECK_FLOW_KIND_LABEL: Record<CheckFlowIssueKind, string> = {
  question: "質問への回答",
  plan: "計画の承認",
  command: "実行前の承認",
  secret: "秘密値の依頼",
  permission: "端末の許可待ち",
  merge: "マージ待ち",
  answered: "回答の確認",
  consult: "停止・相談",
  manual: "あなたの作業",
  manualOther: "手作業",
  leftover: "公開後の確認",
  leftoverWork: "公開後の作業",
  other: "確認待ち",
};

/** AIが「押すと」を書いていないときの説明 */
export const CHECK_FLOW_KIND_EFFECT: Record<CheckFlowIssueKind, string> = {
  question: "回答がセッションへ届き、作業を続けます。",
  plan: "承認すると実装へ進みます。指示を書くと、計画の作り直しを依頼します。",
  command: "許可すると、そのコマンドを1回だけ実行します。",
  secret: "設定の入力欄で登録すると、値を預かってセッションへ知らせます。",
  permission: "Claude Codeアプリが開きます。許可はそちらで答えます。",
  merge: "Pull Requestをマージします。",
  answered: "確認すると、このIssueの確認待ちが外れます。",
  consult: "コメントや承認を送ると、確認待ちが解けて作業が続きます。",
  manual: "下の操作で作業を進めると、完了の確認が通った時点でIssueが閉じます。",
  manualOther: "完了の確認が通った時点でIssueが閉じます。",
  leftover: "本番へ公開済みで、動作の確認が残っています。確かめたら完了にします。",
  leftoverWork: "途中のPRが公開済みで、実作業（実装・切り替えなど）が残っています。",
  other: "このIssueの確認待ちを片付けます。",
};

/** いま何を確認してほしいのか。待っているものが具体的な順に決める */
export function resolveCheckFlowIssueKind(input: {
  questionPending: boolean;
  planPending: boolean;
  commandPending: boolean;
  secretPending: boolean;
  permissionPending: boolean;
  mergePending: boolean;
  reason: CheckUserReason | null;
  /** 手作業のIssue */
  manualStep?: boolean;
  /** 手作業で、いまあなたの番（`isUserManualStepTurn`） */
  manualStepTurn?: boolean;
  /** 本番へ公開済みで残作業のあるIssue（互換用） */
  leftover?: boolean;
  /** 「公開済み・残作業」の理由。`verification`だけが「公開後の確認」、`interim`/`reopened`は「公開後の作業」（#6815） */
  leftoverReason?: "interim" | "reopened" | "verification" | null;
}): CheckFlowIssueKind {
  if (input.permissionPending) return "permission";
  if (input.commandPending) return "command";
  if (input.questionPending) return "question";
  if (input.planPending || input.reason === "plan") return "plan";
  if (input.secretPending) return "secret";
  if (input.mergePending) return "merge";
  if (input.reason === "answered") return "answered";
  if (input.reason === "blocked" || input.reason === "input") return "consult";
  if (input.leftoverReason === "verification") return "leftover";
  if (input.leftoverReason === "interim" || input.leftoverReason === "reopened") return "leftoverWork";
  if (input.leftover) return "leftoverWork";
  if (input.manualStepTurn) return "manual";
  if (input.manualStep) return "manualOther";
  return "other";
}
