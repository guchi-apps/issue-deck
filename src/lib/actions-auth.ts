import {
  looksLikeJwt,
  verifyActionsOidcToken,
  type ActionsOidcClaims,
} from "@/lib/actions-oidc";
import { authorizeProgressReport } from "@/lib/progress-report-auth";

/**
 * GitHub Actionsから呼ばれる受け口の認証と認可（#6622）。
 *
 * 2つの値を受ける。
 *
 * - **短期の値（OIDCトークン）**: 呼び出せる操作を共有ワークフローごとに限り、対象は
 *   実行元のリポジトリだけにする
 * - **固定の値（`PROGRESS_REPORT_SECRET`）**: ホスト上のスクリプトと、切り替え前の
 *   ワークフローが使う。挙動は従来どおり
 */

const OWNER = "guchi-apps";
const WORKFLOW_REPOSITORY = `${OWNER}/issue-deck`;

const CI_FIX = "reusable-claude-ci-fix.yml";
const CONFLICT = "reusable-claude-conflict-resolve.yml";
const PR_REPAIR = "reusable-claude-pr-repair.yml";
const REVIEW_DEVELOP = "reusable-claude-review-develop.yml";
const REVIEW_FIX = "reusable-claude-review-fix.yml";
const LABELS = "reusable-issue-labels.yml";
const RELEASE_VERSION = "reusable-release-flow-version.yml";
const SYNC_SECRETS = "reusable-sync-secrets.yml";

/** 操作ごとの、短期の値で呼んでよいワークフロー。ここに無い組み合わせは拒否する */
export const ACTIONS_OPERATIONS = {
  "progress.report": [LABELS, CI_FIX, CONFLICT, REVIEW_FIX],
  "progress.read": [LABELS],
  "manual-step.body-check": [LABELS],
  "repair-run.report": [CI_FIX, CONFLICT, PR_REPAIR, REVIEW_FIX],
  "actions-usage.report": [CI_FIX, CONFLICT, PR_REPAIR, REVIEW_DEVELOP, REVIEW_FIX, RELEASE_VERSION],
  "implementation-provider.resolve": [REVIEW_DEVELOP, REVIEW_FIX],
  "pr-review": [REVIEW_DEVELOP],
  "pr-author-trust": [REVIEW_DEVELOP],
  "review-fix": [REVIEW_FIX],
  "repair-handoff": [CI_FIX, REVIEW_FIX],
  "secrets-sync.report": [SYNC_SECRETS],
} as const satisfies Record<string, readonly string[]>;

export type ActionsOperation = keyof typeof ACTIONS_OPERATIONS;

/** 呼び出し元が共有ワークフローなら、そのファイル名。それ以外は`null` */
export function sharedWorkflowName(claims: ActionsOidcClaims): string | null {
  if (claims.repositoryOwner.toLowerCase() !== OWNER) return null;

  const [path, ref] = claims.jobWorkflowRef.split("@");
  const prefix = `${WORKFLOW_REPOSITORY}/.github/workflows/`;
  if (!ref || !path.toLowerCase().startsWith(prefix)) return null;

  // issue-deck自身はローカルパス参照なので、refはそのブランチ・PRになる。配布先は
  // 配ったタグ（か本番と同じmain）だけを通し、開発中のブランチを指す呼び出しは受けない。
  // 自身のrefを絞らないのは意図した判断（docs/actions-auth.md「issue-deck自身のrefは絞らない」）
  const isSelf = claims.repository.toLowerCase() === WORKFLOW_REPOSITORY;
  if (!isSelf && !/^refs\/(tags\/workflows\/v\d+|heads\/main)$/.test(ref)) return null;

  const name = path.slice(prefix.length);
  return Object.values(ACTIONS_OPERATIONS).some((names) => (names as readonly string[]).includes(name))
    ? name
    : null;
}

export type ActionsAuthResult =
  | { status: "unauthorized" | "forbidden" | "not_configured" }
  | {
      status: "ok";
      /** この呼び出し元が、対象リポジトリを扱ってよいか */
      permits: (repositoryFullName: string) => boolean;
      /** 短期の値で認証されたか */
      shortLived: boolean;
    };

export async function authorizeActionsCall(
  authorizationHeader: string | null,
  operation: ActionsOperation,
): Promise<ActionsAuthResult> {
  const token = authorizationHeader?.startsWith("Bearer ") ? authorizationHeader.slice(7) : "";

  if (looksLikeJwt(token)) {
    const claims = await verifyActionsOidcToken(token);
    if (!claims) return { status: "unauthorized" };
    const workflow = sharedWorkflowName(claims);
    if (!workflow || !(ACTIONS_OPERATIONS[operation] as readonly string[]).includes(workflow)) {
      return { status: "forbidden" };
    }
    const caller = claims.repository.toLowerCase();
    return {
      status: "ok",
      shortLived: true,
      permits: (repository) => repository.toLowerCase() === caller,
    };
  }

  const fixed = authorizeProgressReport(authorizationHeader);
  if (fixed !== "ok") return { status: fixed };
  return {
    status: "ok",
    shortLived: false,
    // 固定の値の配布を止める前に、まだ使っている呼び出し元をログで確かめるための記録
    permits: (repository) => {
      console.info(`[actions-auth] 固定の値での呼び出し: ${operation} ${repository}`);
      return true;
    },
  };
}

/** 認証に失敗したときのHTTPステータス */
export function actionsAuthStatusCode(status: "unauthorized" | "forbidden" | "not_configured"): number {
  return status === "not_configured" ? 503 : status === "forbidden" ? 403 : 401;
}
