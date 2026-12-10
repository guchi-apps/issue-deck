import { workflowExists } from "@/lib/github/workflow-exists-cache";
import { SECRETS_SYNC_WORKFLOW_FILE } from "@/lib/secrets-sync";

/** 配布PRがマージされたら早めに一覧へ出すため、無い側は短く持つ（自動修復のcallerと同じ） */
const MISSING_TTL_MS = 60_000;

type Candidate = {
  ownerLogin: string;
  name: string;
  fullName: string;
  installation: { installationId: number };
};

/**
 * `sync-secrets.yml`を持つリポジトリだけを残す（#6159）。
 *
 * 同期の起動先はこのファイルなので、有無そのもので判定する。廃止した旧Issue callerの有無
 * （`Repository.hasClaudeWorkflow`）で代用すると、旧callerを消したリポジトリが一覧から消える。
 *
 * **確認できなかったリポジトリは残す。** 一時的な障害や資格情報の無い開発環境で一覧が空になるより、
 * 押した時点の「見つかりませんでした」で分かる方がよい。
 */
export async function filterSecretsSyncRepositories<T extends Candidate>(
  repositories: T[],
): Promise<T[]> {
  let getInstallationToken: (installationId: number) => Promise<string>;
  try {
    // `app-auth`は読み込み時点でGitHub Appの秘密鍵を要求するため、静的にimportしない
    ({ getInstallationToken } = await import("@/lib/github/app-auth"));
  } catch (error) {
    console.warn("[secrets-sync] GitHubの認証を読み込めないため、一覧を絞らずに返します:", error);
    return repositories;
  }

  const tokens = new Map<number, Promise<string>>();
  const tokenFor = (installationId: number) => {
    const token = tokens.get(installationId) ?? getInstallationToken(installationId);
    tokens.set(installationId, token);
    return token;
  };

  const included = await Promise.all(
    repositories.map(async (repository) => {
      try {
        return await workflowExists(
          repository.ownerLogin,
          repository.name,
          SECRETS_SYNC_WORKFLOW_FILE,
          await tokenFor(repository.installation.installationId),
          { missingTtlMs: MISSING_TTL_MS },
        );
      } catch (error) {
        console.warn(
          `[secrets-sync] ${repository.fullName} の ${SECRETS_SYNC_WORKFLOW_FILE} の有無を確認できませんでした:`,
          error,
        );
        return true;
      }
    }),
  );
  return repositories.filter((_, index) => included[index]);
}
