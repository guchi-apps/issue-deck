import { NextResponse } from "next/server";

import { requireUserId } from "@/lib/auth-user";
import { db } from "@/lib/db";
import { readDroppedPullRequests } from "@/lib/publish-flow/branch";
import { withGithubApiFeature } from "@/lib/github/api-usage";
import { getInstallationToken } from "@/lib/github/app-auth";
import { lookupBranchRefs } from "@/lib/github/branches-api";
import { deployWorkflowExists } from "@/lib/github/deploy-workflow-cache";
import { ACTIVE_ISSUE_PROGRESS_STATUSES, issueBranchName } from "@/lib/branch-flow";
import { getProgressStatusDef } from "@/lib/issue-progress";
import type { BranchFlowResponse, RepositoryBranchStatus } from "@/types/branch-flow";

export function GET() {
  return withGithubApiFeature("branch_flow", () => handleGET());
}

/**
 * リポジトリ横断のブランチ状況を返す（#1455）。
 *
 * 「ブランチ」画面のうち、**PRからは分からない部分だけ**をここで取りに行く。
 * PRの一覧は`/api/pull-requests`が、Issueの情報はDBキャッシュが既に持っているため、
 * この画面のために増えるGitHub APIの消費は**リポジトリあたり1回**（GraphQL）だけ。
 * リリース用workflowの有無だけは追加で問い合わせるが、10分間プロセス内にキャッシュされ、
 * ヘッダーのリリース状態取得と共有される（#1538）。
 *
 * 問い合わせるのは「進行中のIssueに対応するブランチ（`issue-<番号>`）が実在するか」と
 * 「`main`と`develop`の差分」。ブランチの列挙はしない（理由は`lib/github/branches-api.ts`）。
 *
 * PR一覧と同じく**キャッシュを持たない**。走るのは画面を開いたときと更新操作のとき、そして
 * ユーザーがブランチ画面で自動更新の間隔を選んでいればその周期（#1767。既定は自動更新しない。
 * 1巡の消費は上記のとおりリポジトリあたりGraphQL 1回で、間隔を短くするほど比例して増える）。
 */
async function handleGET() {
  const userId = await requireUserId();
  if (!userId) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  // 母集団はPR一覧（`/api/pull-requests`）と揃える。片方にしか出ないリポジトリがあると、
  // 同じ画面の中でPRとブランチの母集団が食い違う。
  const hiddenRepositoryIds = (
    await db.hiddenRepository.findMany({ where: { userId }, select: { repositoryId: true } })
  ).map((row) => row.repositoryId);

  const repositories = await db.repository.findMany({
    where: {
      archived: false,
      id: { notIn: hiddenRepositoryIds },
      installation: { userInstallations: { some: { userId } } },
    },
    orderBy: { fullName: "asc" },
    include: { installation: true },
  });

  if (repositories.length === 0) {
    const empty: BranchFlowResponse = {
      repositories: [],
      fetchedAt: new Date().toISOString(),
      failedRepositories: [],
    };
    return NextResponse.json(empty);
  }

  // 存在を確認するブランチは、進行中のIssueから組み立てる。これが「ブランチは上がっているが
  // PRがまだ無い」を出すための材料になる。マージ済みのIssueぶんは確認しない——ブランチが
  // 残っているかどうかを画面に出さないと決めたため（数百本残っているのが常態のため）。
  const activeIssues = await db.issue.findMany({
    where: {
      state: "OPEN",
      repositoryId: { in: repositories.map((repository) => repository.id) },
      projectStatus: {
        in: ACTIVE_ISSUE_PROGRESS_STATUSES.map((key) => getProgressStatusDef(key).projectStatus),
      },
    },
    select: { number: true, repositoryId: true },
  });

  const branchesByRepositoryId = new Map<string, string[]>();
  for (const issue of activeIssues) {
    const branches = branchesByRepositoryId.get(issue.repositoryId) ?? [];
    branches.push(issueBranchName(issue.number));
    branchesByRepositoryId.set(issue.repositoryId, branches);
  }

  // 同一installationのリポジトリ間でトークン取得を使い回す（PR一覧と同じ方針）。
  const tokenPromises = new Map<number, Promise<string>>();
  function tokenFor(installationId: number): Promise<string> {
    let token = tokenPromises.get(installationId);
    if (!token) {
      token = getInstallationToken(installationId);
      tokenPromises.set(installationId, token);
    }
    return token;
  }

  const failedRepositories: string[] = [];

  // 最後に公開した版（#4848）。公開PRのタイトルは版を含まないため、
  // 一覧の版をここで補う。取れなくても画面は版無しで出せるので、失敗は握りつぶす。
  const releasedVersionByRepository = await loadReleasedVersions(
    repositories.map((repository) => repository.fullName),
  );

  // 過去のリリースの版（#5154）。PR番号→版。取れなくても版無しで出せるので失敗は握りつぶす
  const releasedVersionByPrByRepository = await loadReleasedVersionsByPr(
    repositories.map((repository) => repository.fullName),
  );

  // 公開から外した変更（#5922）。読めなければ外していないものとして出す
  const droppedByRepository = await loadDroppedByReleasePr(repositories.map((repository) => repository.fullName)).catch((error) => {
    console.error("[GET /api/branch-flow] dropped pull request lookup failed", error);
    return new Map<string, Record<number, number[]>>();
  });

  const results = await Promise.all(
    repositories.map(async (repository): Promise<RepositoryBranchStatus | null> => {
      const checkedBranches = branchesByRepositoryId.get(repository.id) ?? [];
      try {
        const token = await tokenFor(repository.installation.installationId);
        const [lookup, hasDeployWorkflow] = await Promise.all([
          lookupBranchRefs(repository.ownerLogin, repository.name, checkedBranches, token),
          // 「本番へ再デプロイ」を出してよいかは、`deploy.yml`の有無で決める（#2020）。
          // 判定は起動側・デプロイ状況と同じキャッシュを通る。
          deployWorkflowExists(repository.ownerLogin, repository.name, token).catch((error) => {
            console.error(`[GET /api/branch-flow] deploy workflow ${repository.fullName}:`, error);
            return false;
          }),
        ]);

        return {
          repositoryFullName: repository.fullName,
          checkedBranches,
          existingBranches: lookup.existingBranches,
          developVsMain: lookup.developVsMain,
          hasDeployWorkflow,
          mainHead: lookup.mainHead,
          developHeadOid: lookup.developHeadOid,
          releasedVersion: releasedVersionByRepository.get(repository.fullName) ?? null,
          releasedVersionByPr: releasedVersionByPrByRepository.get(repository.fullName),
          droppedByReleasePr: droppedByRepository.get(repository.fullName),
        };
      } catch (error) {
        // 1リポジトリの取得失敗で画面全体を落とさない。取れなかったことだけを返す。
        console.error(`[GET /api/branch-flow] ${repository.fullName}:`, error);
        failedRepositories.push(repository.fullName);
        return null;
      }
    }),
  );

  const response: BranchFlowResponse = {
    repositories: results.filter((result) => result !== null),
    fetchedAt: new Date().toISOString(),
    failedRepositories: failedRepositories.sort((a, b) => a.localeCompare(b)),
  };
  return NextResponse.json(response);
}

/** リポジトリごとに、いちばん新しくmainへ公開した版を返す */
async function loadReleasedVersions(repositoryFullNames: string[]): Promise<Map<string, string>> {
  const byRepository = new Map<string, string>();
  try {
    const rows = await db.publication.findMany({
      where: { repositoryFullName: { in: repositoryFullNames }, mergeSha: { not: null }, version: { not: null } },
      orderBy: { sequence: "desc" },
      select: { repositoryFullName: true, version: true },
    });
    for (const row of rows) {
      if (row.version !== null && !byRepository.has(row.repositoryFullName)) byRepository.set(row.repositoryFullName, row.version);
    }
    // 旧方式（#6536で廃止）で公開した版。公開の記録が無いリポジトリだけ補う
    const legacy = await db.releaseVersionReservation.findMany({
      where: { repositoryFullName: { in: repositoryFullNames }, status: "consumed", consumedAt: { not: null } },
      orderBy: { consumedAt: "desc" },
      select: { repositoryFullName: true, version: true },
    });
    for (const row of legacy) {
      if (!byRepository.has(row.repositoryFullName)) byRepository.set(row.repositoryFullName, row.version);
    }
  } catch (error) {
    console.error("[GET /api/branch-flow] released version lookup failed", error);
  }
  return byRepository;
}

/**
 * リポジトリごとに、公開した版をリリースPR番号で引く表を返す（#5154）。
 * 版は公開の記録（`Publication`）に持つ。状態では絞らない——デプロイ中や、失敗して hotfix へ引き継いだ
 * 公開（`cancelled`）も、mainへ入った版は本番の版になっている（#5901）
 */
async function loadReleasedVersionsByPr(
  repositoryFullNames: string[],
): Promise<Map<string, Record<number, string>>> {
  const byRepository = new Map<string, Record<number, string>>();
  try {
    const publications = await db.publication.findMany({
      where: { repositoryFullName: { in: repositoryFullNames }, pullRequestNumber: { not: null }, version: { not: null } },
      select: { repositoryFullName: true, pullRequestNumber: true, version: true },
    });
    for (const row of publications) {
      if (row.pullRequestNumber === null || row.version === null) continue;
      const table = byRepository.get(row.repositoryFullName) ?? {};
      table[row.pullRequestNumber] = row.version;
      byRepository.set(row.repositoryFullName, table);
    }
    // 旧方式の公開は、適用済みの公開準備（PR番号）と使い切った予約版の一致で引く。公開の記録があれば上書きしない
    const [consumed, finalizations] = await Promise.all([
      db.releaseVersionReservation.findMany({
        where: { repositoryFullName: { in: repositoryFullNames }, status: "consumed" },
        select: { repositoryFullName: true, version: true },
      }),
      db.releaseCandidateFinalization.findMany({
        where: { repositoryFullName: { in: repositoryFullNames }, status: "applied", reservedVersion: { not: null } },
        orderBy: { createdAt: "asc" },
        select: { repositoryFullName: true, prNumber: true, reservedVersion: true },
      }),
    ]);
    const consumedKeys = new Set(consumed.map((row) => `${row.repositoryFullName}\u0000${row.version}`));
    for (const row of finalizations) {
      if (row.reservedVersion === null || !consumedKeys.has(`${row.repositoryFullName}\u0000${row.reservedVersion}`)) continue;
      const table = byRepository.get(row.repositoryFullName) ?? {};
      table[row.prNumber] ??= row.reservedVersion;
      byRepository.set(row.repositoryFullName, table);
    }
  } catch (error) {
    console.error("[GET /api/branch-flow] released version by PR lookup failed", error);
  }
  return byRepository;
}

/** リポジトリごとに、公開PR番号→その公開から外したPR番号を返す（#5922） */
async function loadDroppedByReleasePr(repositoryFullNames: string[]): Promise<Map<string, Record<number, number[]>>> {
  const byRepository = new Map<string, Record<number, number[]>>();
  const rows = await db.publication.findMany({
    where: {
      repositoryFullName: { in: repositoryFullNames },
      pullRequestNumber: { not: null },
      fixes: { some: { mode: "drop", status: "applied" } },
    },
    select: { repositoryFullName: true, pullRequestNumber: true, fixes: { select: { mode: true, status: true, instruction: true } } },
  });
  for (const row of rows) {
    if (row.pullRequestNumber === null) continue;
    const table = byRepository.get(row.repositoryFullName) ?? {};
    table[row.pullRequestNumber] = readDroppedPullRequests(row.fixes);
    byRepository.set(row.repositoryFullName, table);
  }
  return byRepository;
}
