import type { DependencyWaitView } from "@/lib/dispatch/dependency-wait";
import type { CheckUserReason } from "@/lib/github/approval-labels";
import type { IssueAttention } from "@/lib/issue-attention-state";

/**
 * 確認待ちの一覧のカードに出す「やること」と主ボタンを決める（#6718）。
 *
 * 判定の材料は呼び出し側が解決して渡す。代表状態の優先順は`resolveIssueAttention`が持つので、
 * ここで並べ直すのは「状態名からは次の操作が分からないもの」（依存待ち・確認待ちの理由ラベル）だけ。
 */

/**
 * 主ボタンを押したときに起きること。
 *
 * - `open` … 詳細を開く（承認・回答は詳細で行う）
 * - `remote` … Claude Codeアプリを開く
 * - `resume` … 依存待ちの作業を再開する（詳細の「作業を再開」と同じ）
 * - `stash-resume` … 確認ダイアログを挟んで、下書きを退避して再開する（#4383）
 */
export type CheckUserTodoAction = "open" | "remote" | "resume" | "stash-resume";

export type CheckUserTodo = {
  text: string;
  button: {
    label: string;
    action: CheckUserTodoAction;
    /** 押すと先へ進む操作は目立たせる。見るだけのものは通常の枠線 */
    primary: boolean;
  } | null;
};

export type CheckUserTodoInput = {
  attention: IssueAttention | null;
  reason: CheckUserReason | null;
  dependencyWait: Pick<
    DependencyWaitView,
    "status" | "nextAutoRetryAt" | "dependency"
  > | null;
  /** 下書きを退避して再開できる（未送信入力が理由で見送られ、ホストも対応している） */
  canStashResume: boolean;
  /** Claude Codeアプリで開けるセッションがある */
  hasRemoteControl: boolean;
  /** 自動マージの判定中（押せるものが無い。#6398） */
  mergeChecksRunning: boolean;
  /** エージェントが処理している（件数では「実行中」に数える。#2174） */
  agentRunning: boolean;
  manualStep: boolean;
};

const open = (label: string, primary = true) => ({ label, action: "open" as const, primary });

export function resolveCheckUserTodo(input: CheckUserTodoInput): CheckUserTodo {
  const { attention, reason, dependencyWait } = input;
  const remoteOr = (label: string) =>
    input.hasRemoteControl
      ? { label: "アプリで開く", action: "remote" as const, primary: true }
      : open(label);

  switch (attention?.kind) {
    case "permission":
      return { text: "アクセスの許可を選ぶ", button: remoteOr("詳細を確認") };
    case "command":
      return { text: "コマンドを読んで、許可か却下を返す", button: open("コマンドを確認") };
    case "question":
      return { text: "質問に回答する", button: open("質問に回答") };
    case "plan":
      return { text: "計画を読んで、承認か修正を返す", button: open("計画を確認") };
    case "merge":
      return { text: "自動マージされなかった理由を確かめて、マージする", button: open("PRを確認") };
  }

  if (input.mergeChecksRunning) {
    return { text: "操作は不要です（PRのチェック中です）", button: open("PRを確認", false) };
  }

  if (dependencyWait?.status === "RESUME_FAILED") {
    if (input.canStashResume) {
      return {
        text: "入力欄の下書きを退避して、作業を再開する",
        button: { label: "下書きを退避して再開", action: "stash-resume", primary: true },
      };
    }
    return dependencyWait.nextAutoRetryAt
      ? {
          text: "自動で再試行します。急ぐなら作業を再開する",
          button: { label: "作業を再開", action: "resume", primary: false },
        }
      : {
          text: "再開に失敗した理由を確かめて、作業を再開する",
          button: { label: "作業を再開", action: "resume", primary: true },
        };
  }
  if (dependencyWait?.status === "NEEDS_CONFIRM") {
    return {
      text: dependencyWait.dependency
        ? `#${dependencyWait.dependency.number}の条件を確かめて、作業を再開する`
        : "条件を確かめて、作業を再開する",
      button: { label: "作業を再開", action: "resume", primary: true },
    };
  }

  switch (attention?.kind) {
    case "error":
      return { text: "失敗の原因を確かめる", button: open("詳細を確認") };
    case "stalled":
      return { text: "止まった理由を確かめて、続け方を送る", button: open("続け方を送る") };
    case "plan-review-creating":
    case "plan-review-queued":
      return { text: "操作は不要です（計画レビューを待っています）", button: null };
    case "input":
      return { text: "セッションからの確認に答える", button: remoteOr("詳細を確認") };
  }

  if (input.agentRunning) {
    return { text: "操作は不要です（エージェントが処理しています）", button: null };
  }
  if (input.manualStep) {
    return { text: "手順を確かめて、結果を返す", button: open("手順を確認") };
  }

  switch (reason) {
    case "plan":
      return { text: "計画を読んで、承認か修正を返す", button: open("計画を確認") };
    case "input":
      return { text: "聞かれていることに返事をする", button: open("内容を確認") };
    case "merge":
      return { text: "PRを確かめて、マージする", button: open("PRを確認") };
    case "blocked":
      return { text: "止まった理由を読んで、指示を返す", button: open("コメントを確認") };
    case "answered":
      return { text: "回答を読んで、次を決める", button: open("回答を確認") };
  }

  // 依存先を待っているだけで、確認待ちの理由も無い
  if (dependencyWait) {
    return {
      text: dependencyWait.dependency
        ? `操作は不要です（#${dependencyWait.dependency.number}の完了を待っています）`
        : "操作は不要です（日付まで待っています）",
      button: null,
    };
  }
  return { text: "内容を確かめる", button: open("詳細を開く", false) };
}
