import type { ManualStepCommandTarget } from "@/lib/manual-step-approval";

/**
 * 手作業セッションのコマンド承認（#6678）のうち、**画面とサーバーで共通の型・値の検証**。
 * DBに触る部分は`command-approvals.ts`（質問の`session-question-request.ts`と同じ分け方）。
 */

export type CommandApprovalStatus = "WAITING" | "APPROVED" | "REJECTED" | "EXPIRED";

export type CommandApprovalView = {
  id: string;
  repositoryFullName: string;
  issueNumber: number;
  hostName: string | null;
  toolName: string;
  command: string;
  description: string | null;
  cwd: string | null;
  target: ManualStepCommandTarget;
  impact: string[];
  status: CommandApprovalStatus;
  expiresAt: string;
  createdAt: string;
  /** 同じIssueで直前に許可した操作（#6716）。続けて出た依頼を見分けるために出す */
  previous: PreviousCommandApproval | null;
  /** これから行う操作の一覧（#6760）。1件ずつの承認では空 */
  planItems: CommandPlanItemView[];
};

export type CommandPlanItemView = {
  id: string;
  title: string;
  condition: string | null;
  undo: string | null;
  command: string;
  target: ManualStepCommandTarget;
  impact: string[];
  maxUses: number;
  uses: number;
  lastUsedAt: string | null;
};

/** 承認済みで、まだ効いている操作の一覧（#6760） */
export type ActiveCommandPlanView = {
  id: string;
  repositoryFullName: string;
  issueNumber: number;
  /** これを過ぎると、残りの操作も1件ずつ聞く */
  validUntil: string;
  items: CommandPlanItemView[];
};

export type PreviousCommandApproval = {
  toolName: string;
  command: string;
  decidedAt: string;
  /** セッションが許可を受け取った（＝実行へ進んだ）。成否までは分からない */
  delivered: boolean;
};

export type CommandApprovalDecision = "approve" | "reject";

export function parseCommandApprovalDecision(value: unknown): CommandApprovalDecision | null {
  return value === "approve" || value === "reject" ? value : null;
}

export type CommandApprovalRejection = "not_found" | "already_decided" | "expired" | "no_items";

export function describeCommandApprovalRejection(rejection: CommandApprovalRejection): string {
  switch (rejection) {
    case "not_found":
      return "この承認の依頼は見つかりませんでした。画面を更新してください。";
    case "no_items":
      return "承認する操作が選ばれていません。画面を更新して選び直してください。";
    case "already_decided":
      return "この依頼にはもう答えが出ています。";
    case "expired":
      return "待ち時間を過ぎたため、このコマンドは実行されません。必要ならセッションへもう一度指示してください。";
  }
}

/** フックが答えを待つ時間の上限・既定（12時間。質問の待ち時間と同じ） */
export const COMMAND_APPROVAL_WAIT_SECONDS = 12 * 60 * 60;

/**
 * フックが取りに来なくなってから、待ちを畳むまでの時間。セッションが終わった依頼を
 * 押せるまま残さないため。IssueDeckの再起動・一時的な切断では畳まない長さにする。
 */
export const COMMAND_APPROVAL_LOST_MS = 10 * 60 * 1000;

const TARGET_LABEL: Record<ManualStepCommandTarget, string> = {
  local: "ローカル",
  vps: "SSHの接続先（VPSなど）",
  external: "外部のサービス",
};

export function commandApprovalTargetLabel(target: ManualStepCommandTarget): string {
  return TARGET_LABEL[target];
}

/**
 * 見えない文字・表示の向きを変える文字を、読める形に置き換える。**見えている内容と実行される
 * 内容を一致させるため**（全文を見て許可する前提が崩れる）。
 */
export function revealHiddenCharacters(command: string): string {
  return command.replace(
    /[\u0000-\u0008\u000b-\u001f\u007f-\u00a0\u00ad\u061c\u115f\u1160\u17b4\u17b5\u180e\u2000-\u200f\u2028-\u202f\u205f-\u206f\u3000\u3164\ufe00-\ufe0f\ufeff\uffa0]/g,
    (char) => `⟦U+${char.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}⟧`,
  );
}

export function findCommandApprovalsForIssue<T extends { repositoryFullName: string; issueNumber: number }>(
  approvals: readonly T[],
  repositoryFullName: string,
  issueNumber: number,
): T[] {
  return approvals.filter(
    (approval) =>
      approval.repositoryFullName === repositoryFullName && approval.issueNumber === issueNumber,
  );
}
