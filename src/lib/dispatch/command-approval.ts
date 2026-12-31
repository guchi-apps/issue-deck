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

export type CommandApprovalRejection = "not_found" | "already_decided" | "expired";

export function describeCommandApprovalRejection(rejection: CommandApprovalRejection): string {
  switch (rejection) {
    case "not_found":
      return "この承認の依頼は見つかりませんでした。画面を更新してください。";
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

export function findCommandApprovalsForIssue(
  approvals: readonly CommandApprovalView[],
  repositoryFullName: string,
  issueNumber: number,
): CommandApprovalView[] {
  return approvals.filter(
    (approval) =>
      approval.repositoryFullName === repositoryFullName && approval.issueNumber === issueNumber,
  );
}
