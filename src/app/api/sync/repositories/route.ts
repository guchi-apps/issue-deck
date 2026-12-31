import { NextResponse } from "next/server";

import { requireUserId } from "@/lib/auth-user";
import { db } from "@/lib/db";
import { withGithubApiFeature } from "@/lib/github/api-usage";
import { getInstallationToken } from "@/lib/github/app-auth";
import {
  fetchInstallationRepositories,
  syncInstallationRepositories,
} from "@/lib/github/repository-sync";
import { syncProgressResponse, type SyncProgress, type SyncResult } from "@/lib/sync-progress";

export function POST() {
  return withGithubApiFeature("repo_sync", () => handlePOST());
}

async function handlePOST() {
  const userId = await requireUserId();
  if (!userId) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  // 進捗を1行ずつ返す（#6680）。
  return syncProgressResponse((report) => syncAll(userId, report));
}

async function syncAll(
  userId: string,
  report: (progress: SyncProgress) => void,
): Promise<SyncResult> {
  report({ phase: "listing", done: 0, total: 0 });

  const installations = await db.githubInstallation.findMany({
    where: { userInstallations: { some: { userId } } },
  });

  const errors: SyncResult["errors"] = [];
  const fail = (accountLogin: string, error: unknown) =>
    errors.push({
      label: accountLogin,
      message: error instanceof Error ? error.message : String(error),
    });

  // 割合の分母が途中で増えないよう、保存の前に全インストールの一覧を取得する（#6680）
  const targets = [];
  for (const installation of installations) {
    try {
      const token = await getInstallationToken(installation.installationId);
      const repositories = await fetchInstallationRepositories(token);
      targets.push({ installation, token, repositories });
    } catch (error) {
      fail(installation.accountLogin, error);
    }
  }

  const total = targets.reduce((sum, target) => sum + target.repositories.length, 0);
  let done = 0;
  let synced = 0;
  report({ phase: "syncing", done, total });

  // 複数インストールを並列実行するとMariaDBへの書き込みが競合しデッドロックするため、1件ずつ順番に処理する。
  for (const { installation, token, repositories } of targets) {
    try {
      const saved = await syncInstallationRepositories(installation, token, {
        repositories,
        onRepositorySynced: (current) => {
          done += 1;
          report({ phase: "syncing", done, total, current });
        },
      });
      synced += saved.length;
    } catch (error) {
      fail(installation.accountLogin, error);
    }
  }

  return {
    synced,
    total,
    errors,
    summary:
      errors.length > 0 ? "一部のインストールのリポジトリ再同期に失敗しました。" : undefined,
  };
}
