import { classifyPullRequest } from "@/lib/pull-request-list";
import { DEVELOP_SYNC_BRANCH_PREFIX } from "@/lib/release-develop-sync";

/**
 * 通常PRのheadブランチへ、最新のbase（マージ先）を取り込む操作の判定と文言（#4626）。
 *
 * **サーバーが、操作の直前にGitHubから取り直した現在のPRを渡して判定する。** 画面が持つ
 * `headSha`は古いことがあり、期待したSHAと違うheadへは取り込まない（`expected_head_sha`も
 * GitHubへ渡して二重に守る）。headをbaseへマージする操作ではない。
 */
export type UpdateBranchErrorCode =
  | "not_found"
  | "pull_request_not_open"
  | "head_changed"
  | "release_pull_request"
  | "sync_pull_request"
  | "fork_not_updatable"
  | "conflict"
  | "already_up_to_date"
  | "permission_denied"
  | "github_api_error";

export type UpdateBranchDecision =
  | { action: "update" }
  | {
      action: "reject";
      code: Extract<
        UpdateBranchErrorCode,
        "pull_request_not_open" | "head_changed" | "release_pull_request" | "sync_pull_request" | "fork_not_updatable" | "conflict"
      >;
    };

/**
 * 本番公開後のdevelop同期PRは、HEADがmainの先端のまま自動マージするので取り込みは要らない（#6434）。
 * ブランチ保護が最新化を必須にしている（`behind`）ときだけ取り込む
 */
export function isDevelopSyncUpdateUnneeded(pr: { baseRef: string; headRef: string; mergeableState?: string | null }): boolean {
  return pr.baseRef === "develop" && pr.headRef.startsWith(DEVELOP_SYNC_BRANCH_PREFIX) && pr.mergeableState !== "behind";
}

export function decideUpdateBranch(
  current: {
    state: string;
    merged: boolean;
    baseRef: string;
    headRef: string;
    headSha: string;
    headRepoFullName: string | null;
    baseRepoFullName: string;
    mergeableState: string;
  },
  requestedHeadSha: string,
): UpdateBranchDecision {
  if (current.merged || current.state !== "open") return { action: "reject", code: "pull_request_not_open" };
  if (current.headSha !== requestedHeadSha) return { action: "reject", code: "head_changed" };
  // 凍結したリリース候補へ無関係なdevelop全体を取り込む導線にはしない（候補の作り直しは別機能）
  const kind = classifyPullRequest({ baseRef: current.baseRef, headRef: current.headRef });
  if (kind === "release" || kind === "version-bump") return { action: "reject", code: "release_pull_request" };
  if (current.headRepoFullName !== current.baseRepoFullName) return { action: "reject", code: "fork_not_updatable" };
  if (current.mergeableState === "dirty") return { action: "reject", code: "conflict" };
  if (isDevelopSyncUpdateUnneeded(current)) return { action: "reject", code: "sync_pull_request" };
  return { action: "update" };
}

/** 画面に出す日本語の理由と、次にやること */
export function updateBranchErrorMessage(code: string | undefined, baseRef?: string): string {
  const base = baseRef ?? "マージ先";
  switch (code) {
    case "pull_request_not_open":
      return "このPRはすでにクローズまたはマージされています。「再読み込み」を押して最新の状態を確認してください。";
    case "head_changed":
      return "PRのコミットが更新されています。「再読み込み」を押して最新の状態を確認してから、もう一度押してください。";
    case "release_pull_request":
      return "リリースPR・版番号更新PRには使えません。リリース候補の修正は、リリースの画面から作り直してください。";
    case "sync_pull_request":
      return `このPRは公開した内容を${base}へ戻す同期PRで、${base}を取り込まなくても自動でマージされます。`;
    case "fork_not_updatable":
      return "フォークからのPRのため、IssueDeckからは更新できません。フォーク側でブランチを更新してください。";
    case "conflict":
      return `${base}と競合しているため取り込めません。競合の自動解消（PRを自動修正）を使うか、競合を手で解消してください。`;
    case "already_up_to_date":
      return `すでに最新の${base}を取り込み済みです。CIが止まっている場合は「CIを再実行」を使ってください。`;
    case "permission_denied":
      return "GitHub Appにリポジトリの書き込み権限（Contents）がないか、ブランチ保護で更新できません。権限を確認するか、GitHubで開いて更新してください。";
    case "not_found":
      return "対象のPRが見つかりません。「再読み込み」を押して一覧を取り直してください。";
    default:
      return `最新の${base}の取り込みに失敗しました。少し待ってからもう一度押してください。`;
  }
}

/**
 * update-branchが返す422の理由を、応答メッセージから見分ける。
 * 取り込み済みと分かるものだけ`already_up_to_date`にし、**それ以外の422（ブランチ保護など）は
 * `null`＝分類できない**として返す（呼び出し側が`github_api_error`にする）。
 */
export function classifyUpdateBranch422(message: string): "conflict" | "head_changed" | "already_up_to_date" | null {
  const text = message.toLowerCase();
  if (text.includes("merge conflict")) return "conflict";
  if (text.includes("head branch was modified") || text.includes("expected head")) return "head_changed";
  if (text.includes("no new commits") || text.includes("up to date") || text.includes("up-to-date")) {
    return "already_up_to_date";
  }
  return null;
}
