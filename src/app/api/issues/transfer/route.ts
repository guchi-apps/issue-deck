import { NextResponse, type NextRequest } from "next/server";

import { getCurrentUser } from "@/lib/auth-user";
import { db } from "@/lib/db";
import { withGithubApiFeature } from "@/lib/github/api-usage";
import { getInstallationToken } from "@/lib/github/app-auth";
import { importIssueByNumber } from "@/lib/github/issue-import";
import { IssueTransferPartialError, transferIssue } from "@/lib/github/issues-api";
import {
  carryProgressToTransferredIssue,
  deleteTransferredSourceIssue,
  syncRepositoryIssues,
  upsertIssueAndGetDisplay,
} from "@/lib/github/sync-issues";
import { previewModeGuard } from "@/lib/preview-mode";

async function findRepository(userId: string, repositoryFullName: string) {
  return db.repository.findFirst({
    where: {
      fullName: repositoryFullName,
      installation: { userInstallations: { some: { userId } } },
    },
    include: { installation: true },
  });
}

export function POST(request: NextRequest) {
  const guard = previewModeGuard();
  if (guard) return guard;
  return withGithubApiFeature("issue_write", () => handlePOST(request));
}

async function handlePOST(request: NextRequest) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const payload = await request.json().catch(() => null);
  const repositoryFullName = payload?.repositoryFullName;
  const number = payload?.number;
  const newRepositoryFullName = payload?.newRepositoryFullName;

  if (
    typeof repositoryFullName !== "string" ||
    !repositoryFullName.includes("/") ||
    typeof number !== "number" ||
    typeof newRepositoryFullName !== "string" ||
    !newRepositoryFullName.includes("/") ||
    newRepositoryFullName === repositoryFullName
  ) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }

  const [owner, repo] = repositoryFullName.split("/");
  const [newOwner, newRepo] = newRepositoryFullName.split("/");

  const [repository, destinationRepository] = await Promise.all([
    findRepository(user.id, repositoryFullName),
    findRepository(user.id, newRepositoryFullName),
  ]);
  if (!repository || !destinationRepository) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  try {
    const token = await getInstallationToken(destinationRepository.installation.installationId);
    const transferred = await transferIssue(owner, repo, number, newOwner, newRepo, token);
    const issue = await upsertIssueAndGetDisplay(destinationRepository, transferred);
    // 進捗の控えはDBにしか無いので、移動元の行を消す前に引き継ぐ（#6670）
    const carriedStatus = await carryProgressToTransferredIssue(
      { repositoryId: repository.id, number },
      transferred.id,
    );
    // 移動元の行を消す（#2406）。`upsertIssueAndGetDisplay`は移動後のIssue（GitHub上で別IDに
    // なっている）を書くだけなので、消さないと移動元の番号・URLのまま一覧に残り続ける。
    // `issues.transferred` Webhookでも同じ後始末をしているが、到着を待たずにここで消す。
    await deleteTransferredSourceIssue(repository.id, number, transferred.id);
    return NextResponse.json({
      issue: { ...issue, projectStatus: carriedStatus ?? issue.projectStatus },
    });
  } catch (error) {
    console.error(
      `[POST /api/issues/transfer] ${repositoryFullName}#${number} -> ${newRepositoryFullName}:`,
      error,
    );

    if (error instanceof IssueTransferPartialError) {
      // GitHub上では移動が完了しているため、移動元リポジトリを再同期して孤児化したDB行を
      // 消しておく（移動先への反映はできていないが、誤ったリポジトリに残り続ける状態は解消する）
      // 消す前に、もう一度だけ移動先を取り込んで進捗を引き継ぐ（#6670）。ここでも取得できなければ
      // 進捗は引き継げない（移動先は未設定になる）
      try {
        const newGithubIssueId = await importIssueByNumber(destinationRepository, error.newNumber);
        if (newGithubIssueId !== null) {
          await carryProgressToTransferredIssue(
            { repositoryId: repository.id, number },
            Number(newGithubIssueId),
          );
        }
      } catch (carryError) {
        console.error(
          `[POST /api/issues/transfer] failed to carry progress to ${newRepositoryFullName}#${error.newNumber}:`,
          carryError,
        );
      }
      try {
        await syncRepositoryIssues(repository);
      } catch (cleanupError) {
        console.error(
          `[POST /api/issues/transfer] cleanup failed for ${repositoryFullName}:`,
          cleanupError,
        );
      }
    }

    return NextResponse.json(
      { error: "github_api_error", message: error instanceof Error ? error.message : String(error) },
      { status: 502 },
    );
  }
}
