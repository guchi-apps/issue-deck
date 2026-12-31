import { NextResponse } from "next/server";

import { requireUserId } from "@/lib/auth-user";
import { db } from "@/lib/db";
import { withGithubApiFeature } from "@/lib/github/api-usage";
import { closeStrandedProgress, fillMissingProgress } from "@/lib/github/progress-reconcile";
import { syncRepositoryIssues } from "@/lib/github/sync-issues";
import { syncProgressResponse, type SyncProgress, type SyncResult } from "@/lib/sync-progress";

// 再同期の失敗。kindで由来を区別する（#1141）。
// - repository: そのリポジトリのIssue取り込みが失敗した。syncedから差し引く
// - progress: 進捗を整える処理が失敗した。リポジトリ横断のためsyncedには影響しない
type SyncError = {
  kind: "repository" | "progress";
  repo: string;
  message: string;
};

export function POST() {
  return withGithubApiFeature("sync", () => handlePOST());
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

  const repositories = await db.repository.findMany({
    where: { installation: { userInstallations: { some: { userId } } } },
    include: { installation: true },
  });
  const total = repositories.length;
  let issueCount = 0;
  let done = 0;
  report({ phase: "syncing", done, total, issueCount });

  // **リポジトリ単位の失敗と、横断する進捗の失敗を分けて持つ（#1141）。**
  // 混ぜて数えると、進捗の整理が1件落ちただけで同期できたリポジトリ数まで減って見える
  // （リポジトリが1つの環境では 1 - 1 = 0 になり「1つも同期できなかった」と表示される）。
  const repositoryErrors: SyncError[] = [];
  const progressErrors: SyncError[] = [];

  // 全リポジトリを並列実行するとMariaDBへの書き込みが競合しデッドロックするため、1件ずつ順番に処理する。
  for (const repo of repositories) {
    try {
      issueCount += await syncRepositoryIssues(repo);
    } catch (error) {
      repositoryErrors.push({
        kind: "repository",
        repo: repo.fullName,
        message: error instanceof Error ? error.message : String(error),
      });
    }
    done += 1;
    report({ phase: "syncing", done, total, current: repo.fullName, issueCount });
  }

  report({ phase: "linking", done, total, issueCount });

  // Issueを取り込んで開閉の状態が揃ったあとに、進捗を整える（#6670）。DBだけで完結する。
  // **進捗の正はDBなので、ここで進捗を読み直す先は無い。** 報告API（POST /api/progress）が
  // 取りこぼした変化は、画面の進捗セレクトで直すか、該当の遷移をもう一度起こして回収する。
  const repositoryIds = repositories.map((repo) => repo.id);
  try {
    await fillMissingProgress(repositoryIds);
    await closeStrandedProgress(repositoryIds);
  } catch (error) {
    // 失敗してもIssueの再同期自体は成功しているため、全体を失敗にはしない
    progressErrors.push({
      kind: "progress",
      // リポジトリ横断の失敗のため、特定のリポジトリ名は持たない。画面側は kind を見て表示する
      repo: "progress",
      message: error instanceof Error ? error.message : String(error),
    });
  }

  // syncedはリポジトリ単位の失敗だけを差し引く。errorsは画面が両方を表示できるよう連結して返す。
  return {
    synced: total - repositoryErrors.length,
    total,
    issueCount,
    summary: summarize(repositoryErrors.length > 0, progressErrors.length > 0),
    errors: [...repositoryErrors, ...progressErrors].map((error) => ({
      // 進捗の整理の失敗はリポジトリ横断で、リポジトリ名を持たない
      label: error.kind === "progress" ? "進捗の整理" : error.repo,
      message: error.message,
    })),
  };
}

function summarize(hasRepository: boolean, hasProgress: boolean): string | undefined {
  if (hasRepository && hasProgress) {
    return "一部のリポジトリの再同期と、進捗の整理に失敗しました。";
  }
  if (hasProgress) {
    // Issueの取り込み自体は成功しているため、そう分かる文面にする
    return "Issueの再同期は完了しましたが、進捗の整理に失敗しました。";
  }
  return hasRepository ? "一部のリポジトリの再同期に失敗しました。" : undefined;
}
