/**
 * 公開リポジトリの新着コミットの点検（#6219）。
 *
 * #6213のpre-pushはホストを通るpushだけを見る。GitHub Actionsのコミット（リリースの版更新など）・
 * GitHubのWeb画面での編集・`core.hooksPath=/dev/null`でpushする`release-fix/*`・`--no-verify`の
 * pushは、公開された後も誰も気付けない。そこでissue-deckがGitHub APIで新着コミットを定期的に取り、
 * pre-pushと同じ照合（`inspectCommitPatch`の`mode=watch`）へ通す。**GitHubへは何も書かない。**
 *
 * - 契機はpollerの`POST /api/dispatch/claim`への相乗りで、`WATCH_INTERVAL_MS`に1回だけ走る
 *   （`claimPrivacyCommitWatchSlot`。複数のpollerが叩くので条件付き更新で1台だけが取る）。
 *   Webhook（`push`）にしなかったのは、App設定の手作業が要り、取りこぼした配信を拾う巡回が結局要るため
 * - ブランチごとに最後に点検し終えた先端を`PrivacyCommitWatch`へ持ち、前回..今回を`compare`で取る。
 *   **リポジトリを初めて見たときは先端を記録するだけ**（既存の履歴は#6213の一括点検の担当）。
 *   新しいブランチと、force pushで前回の先端が消えたブランチは、既定ブランチとの比較に落とす
 * - 1つのコミットは作業ブランチ→develop→release→mainと複数のブランチで「新着」になるので、照合し終えた
 *   SHAを`PrivacyScannedCommit`へ巡回をまたいで持ち、取得の前に除く
 * - マージコミットはメッセージだけを照合する。単一コミットAPIの差分は第1親との差で、取り込んだ
 *   コミットの行がすべて入る（それらは個別に照合される）。競合解消でだけ入った行は見落とす
 * - 単一コミットAPIは大きいファイルの`patch`を省く。その分は見落とす（`docs/privacy-guard.md`）
 */

import { db } from "@/lib/db";
import { getInstallationToken } from "@/lib/github/app-auth";
import { GITHUB_API, githubFetch } from "@/lib/github/request";
import { loadPrivacyTermValues } from "@/lib/privacy/check";
import { inspectCommitPatch, notifyCommitFinding } from "@/lib/privacy/commit-scan";
import type { PrivacyTermValue } from "@/lib/privacy/match";

/** 巡回の間隔。完了条件は「push直後（目安1時間以内）に気付ける」 */
export const WATCH_INTERVAL_MS = 15 * 60 * 1000;
/** 1回の巡回で取得する単一コミットの上限。残りは先端を進めずに次の巡回へ回す */
const MAX_COMMITS_PER_RUN = 300;
const PAGE_SIZE = 100;
/** `compare`のページを追う上限（100件×10）。超えた分は次の巡回へ回す */
const MAX_COMPARE_PAGES = 10;
/** 単一コミットのファイルのページを追う上限（GitHubは最大3000ファイル） */
const MAX_FILE_PAGES = 30;
const SCANNED_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

export type GithubCommitFile = { filename: string; patch?: string };

/**
 * GitHub APIの1コミットを、`parseGitLogPatch`が読む`git log -p`の形へ組み直す（純関数）。
 * マージコミットは`files`を渡さずメッセージだけにする。
 */
export function buildCommitPatch(sha: string, message: string, files: readonly GithubCommitFile[]): string {
  const parts = [`\x01${sha}\n${message}\x02\n`];
  for (const file of files) {
    if (!file.patch) continue;
    parts.push(`diff --git a/${file.filename} b/${file.filename}\n+++ b/${file.filename}\n${file.patch}\n`);
  }
  return parts.join("");
}

/** 複数のpollerが同時に叩いても、間隔ごとに1台だけが巡回を取る */
export async function claimPrivacyCommitWatchSlot(now: Date): Promise<boolean> {
  const threshold = new Date(now.getTime() - WATCH_INTERVAL_MS);
  const { count } = await db.appSetting.updateMany({
    where: {
      id: 1,
      OR: [{ privacyCommitWatchRanAt: null }, { privacyCommitWatchRanAt: { lt: threshold } }],
    },
    data: { privacyCommitWatchRanAt: now },
  });
  return count > 0;
}

type WatchRepository = {
  fullName: string;
  defaultBranch: string;
  installationId: string;
  githubInstallationId: number;
};

type CompareCommit = { sha: string; message: string; merge: boolean };

class NotFoundError extends Error {}

async function fetchJson<T>(url: string, token: string): Promise<T> {
  const response = await githubFetch(url, token);
  if (response.status === 404) throw new NotFoundError(url);
  if (!response.ok) throw new Error(`GitHub APIの取得に失敗しました（HTTP ${response.status}）`);
  return (await response.json()) as T;
}

async function listBranches(fullName: string, token: string): Promise<Map<string, string>> {
  const branches = new Map<string, string>();
  for (let page = 1; ; page++) {
    const rows = await fetchJson<{ name: string; commit: { sha: string } }[]>(
      `${GITHUB_API}/repos/${fullName}/branches?per_page=${PAGE_SIZE}&page=${page}`,
      token,
    );
    for (const row of rows) branches.set(row.name, row.commit.sha);
    if (rows.length < PAGE_SIZE) return branches;
  }
}

/** base..headのコミット（古い順）。ページを追い切れなかったら`complete: false` */
async function compareCommits(
  fullName: string,
  base: string,
  head: string,
  token: string,
): Promise<{ commits: CompareCommit[]; complete: boolean }> {
  const commits: CompareCommit[] = [];
  for (let page = 1; page <= MAX_COMPARE_PAGES; page++) {
    const body = await fetchJson<{
      total_commits: number;
      commits: { sha: string; parents: unknown[]; commit: { message: string } }[];
    }>(`${GITHUB_API}/repos/${fullName}/compare/${base}...${head}?per_page=${PAGE_SIZE}&page=${page}`, token);
    for (const commit of body.commits) {
      commits.push({ sha: commit.sha, message: commit.commit.message, merge: commit.parents.length > 1 });
    }
    if (body.commits.length < PAGE_SIZE || commits.length >= body.total_commits) {
      return { commits, complete: true };
    }
  }
  return { commits, complete: false };
}

async function fetchCommitFiles(fullName: string, sha: string, token: string): Promise<GithubCommitFile[]> {
  const files: GithubCommitFile[] = [];
  for (let page = 1; page <= MAX_FILE_PAGES; page++) {
    const body = await fetchJson<{ files?: GithubCommitFile[] }>(
      `${GITHUB_API}/repos/${fullName}/commits/${sha}?per_page=${PAGE_SIZE}&page=${page}`,
      token,
    );
    const rows = body.files ?? [];
    files.push(...rows);
    if (rows.length < PAGE_SIZE) break;
  }
  return files;
}

export type CommitWatchSummary = { repositories: number; scannedCommits: number; opened: number };

type RepositoryOutcome = { scannedCommits: number; opened: number; budgetLeft: number };

async function watchRepository(
  repository: WatchRepository,
  terms: readonly PrivacyTermValue[],
  budget: number,
  now: Date,
): Promise<RepositoryOutcome> {
  const { fullName } = repository;
  const token = await getInstallationToken(repository.githubInstallationId);
  const branches = await listBranches(fullName, token);
  const watches = await db.privacyCommitWatch.findMany({
    where: { repositoryFullName: fullName },
    select: { branch: true, sha: true },
  });

  // 初めて見るリポジトリは先端を記録するだけ（既存の履歴は一括点検の担当）
  if (watches.length === 0) {
    await db.privacyCommitWatch.createMany({
      data: [...branches].map(([branch, sha]) => ({ repositoryFullName: fullName, branch, sha })),
      skipDuplicates: true,
    });
    return { scannedCommits: 0, opened: 0, budgetLeft: budget };
  }

  const known = new Map(watches.map((watch) => [watch.branch, watch.sha]));
  const defaultHead = branches.get(repository.defaultBranch) ?? null;
  let scannedCommits = 0;
  let opened = 0;

  // 消えたブランチの記録を片付ける
  const gone = [...known.keys()].filter((branch) => !branches.has(branch));
  if (gone.length > 0) {
    await db.privacyCommitWatch.deleteMany({ where: { repositoryFullName: fullName, branch: { in: gone } } });
  }

  // 既定ブランチを先に回す。作業ブランチの新着の多くは既定ブランチ経由で照合済みになる
  const ordered = [...branches].sort(([a], [b]) =>
    a === repository.defaultBranch ? -1 : b === repository.defaultBranch ? 1 : 0,
  );
  for (const [branch, head] of ordered) {
    const previous = known.get(branch) ?? null;
    if (previous === head) continue;

    // 新しいブランチは既定ブランチとの差だけを見る。既定ブランチ自体が新しく現れたときは記録だけ
    let base = previous ?? (branch === repository.defaultBranch ? null : defaultHead);
    let compared: { commits: CompareCommit[]; complete: boolean } | null = null;
    if (base) {
      try {
        compared = await compareCommits(fullName, base, head, token);
      } catch (error) {
        // force pushで前回の先端が消えた。既定ブランチとの比較に落とす
        if (!(error instanceof NotFoundError) || !defaultHead || base === defaultHead) throw error;
        base = defaultHead;
        compared = await compareCommits(fullName, base, head, token);
      }
    }

    let complete = compared?.complete ?? true;
    const commits = compared?.commits ?? [];
    if (commits.length > 0) {
      const scanned = await db.privacyScannedCommit.findMany({
        where: { repositoryFullName: fullName, sha: { in: commits.map((commit) => commit.sha) } },
        select: { sha: true },
      });
      const done = new Set(scanned.map((row) => row.sha));
      for (const commit of commits) {
        if (done.has(commit.sha)) continue;
        if (!commit.merge && budget <= 0) {
          complete = false;
          break;
        }
        let files: GithubCommitFile[] = [];
        if (!commit.merge) {
          files = await fetchCommitFiles(fullName, commit.sha, token);
          budget -= 1;
        }
        const result = await inspectCommitPatch(
          { fullName, installationId: repository.installationId },
          buildCommitPatch(commit.sha, commit.message, files),
          "watch",
          { terms: [...terms], now },
        );
        opened += result.opened;
        scannedCommits += 1;
        done.add(commit.sha);
        await db.privacyScannedCommit.upsert({
          where: { repositoryFullName_sha: { repositoryFullName: fullName, sha: commit.sha } },
          create: { repositoryFullName: fullName, sha: commit.sha, scannedAt: now },
          update: {},
        });
      }
    }

    // 先端は照合し終えたときだけ進める。途中で切れたら次の巡回で続きから（照合済みのSHAは除かれる）
    if (complete) {
      await db.privacyCommitWatch.upsert({
        where: { repositoryFullName_branch: { repositoryFullName: fullName, branch } },
        create: { repositoryFullName: fullName, branch, sha: head },
        update: { sha: head },
      });
    }
  }
  return { scannedCommits, opened, budgetLeft: budget };
}

/**
 * 公開・非アーカイブの全リポジトリを1巡する。間隔が来ていなければ何もしない（null）。
 * 1リポジトリの失敗は他を止めない。
 */
export async function runPrivacyCommitWatch(now: Date = new Date()): Promise<CommitWatchSummary | null> {
  if (!(await claimPrivacyCommitWatchSlot(now))) return null;
  const terms = await loadPrivacyTermValues();
  // 語が無ければ照合しようがない。先端も記録しない（語を登録した後の初回で記録する）
  if (terms.length === 0) return { repositories: 0, scannedCommits: 0, opened: 0 };

  await db.privacyScannedCommit.deleteMany({
    where: { scannedAt: { lt: new Date(now.getTime() - SCANNED_RETENTION_MS) } },
  });

  const repositories = await db.repository.findMany({
    where: { private: false, archived: false },
    select: {
      fullName: true,
      defaultBranch: true,
      installationId: true,
      installation: { select: { installationId: true } },
    },
    orderBy: { fullName: "asc" },
  });

  const summary: CommitWatchSummary = { repositories: 0, scannedCommits: 0, opened: 0 };
  let budget = MAX_COMMITS_PER_RUN;
  for (const row of repositories) {
    const repository: WatchRepository = {
      fullName: row.fullName,
      defaultBranch: row.defaultBranch,
      installationId: row.installationId,
      githubInstallationId: row.installation.installationId,
    };
    try {
      const outcome = await watchRepository(repository, terms, budget, now);
      budget = outcome.budgetLeft;
      summary.repositories += 1;
      summary.scannedCommits += outcome.scannedCommits;
      summary.opened += outcome.opened;
      if (outcome.opened > 0) await notifyCommitFinding(repository, outcome.opened, "watch");
    } catch (error) {
      console.error("[privacy] 新着コミットの点検に失敗しました", repository.fullName, error);
    }
  }
  return summary;
}
