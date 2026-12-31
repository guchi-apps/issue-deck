import { db } from "@/lib/db";
import { GITHUB_API, githubFetch } from "@/lib/github/request";
import { fetchLocalStartScriptSupported } from "@/lib/github/local-session-support";
import { fetchClaudeWorkflowExists } from "@/lib/github/workflow-support";
import { recordRepositoryRename } from "@/lib/repository-alias";
import type { Repository } from "@prisma/client";

export type GithubRepositoryResponse = {
  id: number;
  name: string;
  full_name: string;
  private: boolean;
  html_url: string;
  archived: boolean;
  default_branch: string;
  owner: { login: string };
};

/** GitHub Appのインストールに紐づくリポジトリ一覧を全ページ取得する */
export async function fetchInstallationRepositories(
  installationToken: string,
): Promise<GithubRepositoryResponse[]> {
  const repositories: GithubRepositoryResponse[] = [];
  let page = 1;

  while (true) {
    const res = await githubFetch(
      `${GITHUB_API}/installation/repositories?per_page=100&page=${page}`,
      installationToken,
    );
    if (!res.ok) {
      throw new Error(`Failed to fetch installation repositories: ${res.status}`);
    }
    const data: { repositories: GithubRepositoryResponse[] } = await res.json();
    repositories.push(...data.repositories);

    if (data.repositories.length < 100) break;
    page += 1;
  }

  return repositories;
}

/**
 * GitHub上の最新のリポジトリ一覧を取得し、DBへ反映する（claude-issue-dispatch.ymlの
 * 存在チェックも行う。#720）。インストールの選択から外れたリポジトリはDBから削除する。
 */
export async function syncInstallationRepositories(
  installation: { id: string },
  installationToken: string,
  options: {
    /** 先に取得した一覧（再同期の進捗が全件数を確定するため。#6680） */
    repositories?: GithubRepositoryResponse[];
    onRepositorySynced?: (fullName: string) => void;
  } = {},
): Promise<Repository[]> {
  const repositories =
    options.repositories ?? (await fetchInstallationRepositories(installationToken));

  // 改名の検知（#3613）。upsertが`name`を上書きする前のDBの名前を控えておく。
  const previousNames = new Map(
    (
      await db.repository.findMany({
        where: { githubRepositoryId: { in: repositories.map((repo) => repo.id) } },
        select: { githubRepositoryId: true, name: true },
      })
    ).map((row) => [row.githubRepositoryId, row.name]),
  );

  const savedRepositories = await Promise.all(
    repositories.map(async (repo) => {
      const hasClaudeWorkflow = await fetchClaudeWorkflowExists(
        repo.owner.login,
        repo.name,
        installationToken,
      ).catch(() => false);

      // ローカル起動プロトコルへの適合（#1073）。Actions側の対応（hasClaudeWorkflow）とは
      // 別の軸なので、それぞれ問い合わせる。失敗時は未対応扱いにして同期自体は止めない。
      const hasLocalStartScript = await fetchLocalStartScriptSupported(
        repo.owner.login,
        repo.name,
        installationToken,
      ).catch(() => false);

      const previousName = previousNames.get(repo.id);
      if (previousName !== undefined && previousName !== repo.name) {
        await recordRepositoryRename({
          githubRepositoryId: repo.id,
          oldName: previousName,
          newName: repo.name,
        });
      }

      const saved = await db.repository.upsert({
        where: { githubRepositoryId: repo.id },
        create: {
          githubRepositoryId: repo.id,
          installationId: installation.id,
          ownerLogin: repo.owner.login,
          name: repo.name,
          fullName: repo.full_name,
          private: repo.private,
          htmlUrl: repo.html_url,
          archived: repo.archived,
          defaultBranch: repo.default_branch,
          hasClaudeWorkflow,
          hasLocalStartScript,
          lastSyncedAt: new Date(),
        },
        update: {
          ownerLogin: repo.owner.login,
          name: repo.name,
          fullName: repo.full_name,
          private: repo.private,
          htmlUrl: repo.html_url,
          archived: repo.archived,
          defaultBranch: repo.default_branch,
          hasClaudeWorkflow,
          hasLocalStartScript,
          lastSyncedAt: new Date(),
        },
      });
      options.onRepositorySynced?.(repo.full_name);
      return saved;
    }),
  );

  await db.repository.deleteMany({
    where: {
      installationId: installation.id,
      githubRepositoryId: { notIn: repositories.map((repo) => repo.id) },
    },
  });

  return savedRepositories;
}
